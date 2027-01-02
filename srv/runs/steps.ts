/**
 * Carrying out the steps of runs (architecture, section 7.1).
 *
 * The engine hands a step execution to the queue; this module takes it from there, calls the
 * executor of the step, and gives the result back to the engine. The call to the executor runs
 * outside any database transaction: it may take minutes.
 *
 * It also runs after the queue was answered. The queue carries out its messages in groups and
 * takes the next group when the last one is done, so a step that the queue waited for would hold
 * up everything else of the instance for as long as it takes: the reading of Cloud ALM, the
 * sweep, the steps of other runs. Nothing is lost by answering early. A step that is at work
 * says so with its sign of life, and the sweep starts one again whose instance died.
 *
 * A step is carried out at least once. That it has its effect once is the executor's part, by the
 * key of the request; that its result counts once is the engine's.
 */
import {
  executorKey,
  findStep,
  type OutputValue,
  type ResultDefinition,
  type RunState,
  resultProblem,
  type Step,
  type StepRequest,
  type StepResult,
  type Template,
} from '@ecf/core';
import cds from '@sap/cds';
import { useRefused } from '../agents/allowed.ts';
import { AGENTS_STOPPED_REASON, agentsStopped, stoppedForAgents } from '../agents/settings.ts';
import { heldForKey } from '../operations/keys.ts';
import { stepExecutor, stepExecutors } from '../ports.ts';
import { fileOfRevision, templateOfRevision } from '../templates/templates.ts';
import { refusedForCost } from './cost.ts';
import {
  type Actor,
  type Applied,
  applyToLockedRun,
  ENGINE,
  lockRun,
  type RunRow,
} from './store.ts';

const RUNS = 'ecf.Runs';
const STEPS = 'ecf.StepExecutions';

const LOG = cds.log('runs');

export interface ExecutionRow {
  ID: string;
  run_ID: string;
  stage: string;
  round: number;
  step: string;
  attempt: number;
  executor: string;
  state: 'pending' | 'running' | 'waiting' | 'succeeded' | 'failed' | 'withdrawn';
  timeLimitMs: number;
  dispatchedAt: string;
  dispatches: number;
  heartbeatAt: string | null;
  dueAt: string | null;
}

/** How often the instance that runs a step says that it is alive, in milliseconds. */
export function heartbeatMs(): number {
  const seconds = (cds.env as { ecf?: { runs?: { heartbeatSeconds?: number } } }).ecf?.runs
    ?.heartbeatSeconds;
  return typeof seconds === 'number' && seconds > 0 ? seconds * 1000 : 15_000;
}

/** A reason for a row and a log line: one line, no stack. */
function reasonOf(error: unknown): string {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return message.replace(/\s+/g, ' ').slice(0, 1000);
}

const at = (row: ExecutionRow) => ({
  stage: row.stage,
  round: row.round,
  step: row.step,
  attempt: row.attempt,
});

/** What an installation lacks when nothing runs the steps of a kind, where that is known. */
const LACKING: Record<string, string> = {
  'agent:backend': 'this installation has no key for the model',
  'agent:runner': 'this installation has no GitHub App',
};

/** Why a step cannot run for which nothing is installed, and who can change that. */
function nothingInstalled(kind: string): string {
  const lacking = LACKING[kind];
  return `Nothing is installed that runs steps of the kind "${kind}"${lacking === undefined ? '' : `: ${lacking}`}. A system admin completes the configuration. Retry the step then.`;
}

/**
 * Why a step of a run cannot start now, or nothing when it can: nothing is installed that runs
 * it, a system admin has stopped all agent steps (AI-11) or does not allow what the step uses
 * (AI-10), or the run has cost what it may.
 *
 * Asked when an execution is claimed, and before a retry by a person is taken. A retry that
 * would fail at once for the same reason is refused instead, and uses up no attempt.
 *
 * @param kind The kind of executor the step was dispatched to, when it is known.
 */
export async function startRefused(
  run: { ID: string; project_ID: string; costLimit?: number | string | null },
  template: Pick<Template, 'limits'>,
  step: Step,
  kind: string = executorKey(step),
): Promise<string | undefined> {
  const executor = stepExecutor(kind);
  if (!executor) return nothingInstalled(kind);
  // The kill switch (AI-11): no agent step starts. It is started again when the switch is lifted.
  if (step.type === 'agent' && (await agentsStopped())) return AGENTS_STOPPED_REASON;
  // What a system admin allows for the installation and the project (AI-10).
  const use = step.type === 'agent' ? executor.uses?.(step) : undefined;
  const notAllowed = use && useRefused(use, run.project_ID);
  if (notAllowed) return notAllowed;
  // The limit of the whole run (AI-11). The step is retried when a process admin has raised it.
  return refusedForCost(run, template, step);
}

/**
 * Does a piece of work again after a pause when it fails, and gives up after the last pause.
 * For work that changes nothing when it is done twice, and whose failure would cost much: the
 * result of a step that took minutes is not thrown away because the database did not answer once.
 *
 * @param pauses How long to wait before each further try, in milliseconds.
 */
export async function persistently<T>(
  what: string,
  work: () => Promise<T>,
  pauses: readonly number[] = [1000, 5000, 15_000],
): Promise<T> {
  for (let tried = 0; ; tried += 1) {
    try {
      return await work();
    } catch (error) {
      const pause = pauses[tried];
      if (pause === undefined) throw error;
      LOG.warn(`${what} failed and is tried again`, { reason: reasonOf(error), afterMs: pause });
      await new Promise((resolve) => setTimeout(resolve, pause));
    }
  }
}

function installedResults(): Record<string, ResultDefinition> {
  const results: Record<string, ResultDefinition> = {};
  for (const executor of stepExecutors().values()) Object.assign(results, executor.results);
  return results;
}

/**
 * Gives the result of a step execution to the run. Used for steps carried out here and for those
 * that report back later, such as a job in the CI runner.
 *
 * A result for an execution that is no longer open is not taken: it arrived twice, after the time
 * limit, or after the run was cancelled.
 *
 * All of it is one transaction. An instance that dies leaves a result taken with all that belongs
 * to it, or not taken at all, and then it is taken again.
 */
export async function reportStepResult(
  executionId: string,
  result: StepResult,
  actor: Actor = ENGINE,
  /**
   * What belongs to the result and is written with it or not at all: the record of the work, and
   * the note that its result was taken. Not called for a result that is not taken.
   */
  together?: () => Promise<void>,
): Promise<Applied & { taken: boolean }> {
  /** A step that failed, for the log: said once its record is written. */
  let failure: Record<string, unknown> | undefined;
  const reported = await cds.tx(async (): Promise<Applied & { taken: boolean }> => {
    const { SELECT, UPDATE } = cds.ql;
    const found = (await SELECT.one.from(STEPS).columns('run_ID').where({ ID: executionId })) as
      | { run_ID: string }
      | undefined;
    const run = found && (await lockRun(found.run_ID));
    if (!run) return { taken: false, status: 'stopped', ignored: 'There is no such execution.' };
    const row = (await SELECT.one.from(STEPS).where({ ID: executionId }).forUpdate()) as
      | ExecutionRow
      | undefined;
    if (!row || (row.state !== 'running' && row.state !== 'waiting')) {
      return {
        taken: false,
        status: run.status,
        ignored: `The execution is ${row?.state ?? 'gone'}; it takes no result.`,
      };
    }

    // The result is judged first: that reads only. What is written with it, the record of
    // the work with its entry in the audit record, comes after, in the order of the locks.
    const template = await templateOfRevision(run.revision_ID);
    const step = findStep(template, row.step)?.step;
    // An invalid result is a failed step (AI-02).
    const problem = step ? resultProblem(step, result, installedResults()) : undefined;
    const final: StepResult =
      problem === undefined ? result : { outcome: 'failed', reason: `Invalid result. ${problem}` };
    await together?.();

    await UPDATE.entity(STEPS)
      .set({
        state: final.outcome,
        endedAt: new Date().toISOString(),
        ...(final.outcome === 'succeeded'
          ? {
              outputs: JSON.stringify(final.outputs ?? {}),
              checks: final.checks ?? null,
              summary: final.summary?.slice(0, 1000) ?? null,
            }
          : { reason: final.reason.slice(0, 1000) }),
      })
      .where({ ID: executionId });
    const applied = await applyToLockedRun(run, template, {
      event: { type: 'step-finished', ...at(row), result: final },
      actor,
    });
    if (final.outcome === 'failed') {
      failure = { run: row.run_ID, ...at(row), executionId, reason: final.reason.slice(0, 1000) };
    }
    return { taken: applied.ignored === undefined, ...applied };
  });
  // Who operates the installation reads the log, not the runs: a step that failed is said
  // there too, with the reason the run shows.
  if (failure) LOG.warn('a step failed', failure);
  return reported;
}

/** Tells the run that an execution is lost or overdue, when it still is open. */
export async function giveUpStep(
  executionId: string,
  why: 'lost' | 'overdue',
  stillSo: (row: ExecutionRow) => boolean = () => true,
): Promise<boolean> {
  return cds.tx(async () => {
    const { SELECT } = cds.ql;
    const found = (await SELECT.one.from(STEPS).columns('run_ID').where({ ID: executionId })) as
      | { run_ID: string }
      | undefined;
    const run = found && (await lockRun(found.run_ID));
    if (!run) return false;
    const row = (await SELECT.one.from(STEPS).where({ ID: executionId }).forUpdate()) as
      | ExecutionRow
      | undefined;
    if (!row || !['pending', 'running', 'waiting'].includes(row.state) || !stillSo(row)) {
      return false;
    }
    const template = await templateOfRevision(run.revision_ID);
    const applied = await applyToLockedRun(run, template, {
      event: { type: why === 'lost' ? 'step-lost' : 'step-overdue', ...at(row) },
      actor: ENGINE,
    });
    return applied.ignored === undefined;
  });
}

/**
 * Notes that the work of a step goes on elsewhere and reports back, in the transaction it is
 * called in. An executor calls it together with its own note that the work was started: an
 * instance that dies right after leaves a step that waits for its work, and not one that seems
 * lost while its work goes on and is then done a second time.
 */
export function stepWaits(request: StepRequest) {
  return cds.ql.UPDATE.entity(STEPS).set({ state: 'waiting' }).where({
    run_ID: request.run.id,
    stage: request.stage,
    round: request.round,
    step: request.step.id,
    attempt: request.attempt,
    state: 'running',
  });
}

/** The sign of life of an execution its instance let go of: long past, so that it counts as lost. */
const LET_GO = new Date(0).toISOString();

const OVERDUE = Symbol('overdue');
/** The execution is no longer this instance's to carry out: given up, withdrawn or cancelled. */
const WITHDRAWN = Symbol('withdrawn');

interface RunSettings {
  parallelSteps?: number;
  askAgainSeconds?: number;
}
const runSettings = (): RunSettings =>
  (cds.env as { ecf?: { runs?: RunSettings } }).ecf?.runs ?? {};

/**
 * How many steps one instance carries out at the same time. A step can be an agent with a model
 * call, a deployment, or a lint of a repository in a process of its own: more of them than this
 * at once would take the memory and the database connections of the instance.
 */
export function parallelSteps(): number {
  const limit = runSettings().parallelSteps;
  return typeof limit === 'number' && limit >= 1 ? Math.floor(limit) : 6;
}

/** After how long a step is asked for again that found the instance busy, in milliseconds. */
function askAgainMs(): number {
  const seconds = runSettings().askAgainSeconds;
  return typeof seconds === 'number' && seconds > 0 ? seconds * 1000 : 10_000;
}

// On the global object, like the ports: a test and the backend it starts load this file
// separately and must still count the same steps.
const AT_WORK = Symbol.for('ecf.runs.steps-at-work');
const holder = globalThis as { [AT_WORK]?: Set<string> };
const atWork = (): Set<string> => {
  holder[AT_WORK] ??= new Set<string>();
  return holder[AT_WORK];
};

/** The step executions this instance carries out at the moment. */
export function stepsAtWork(): number {
  return atWork().size;
}

/**
 * Takes a step execution the queue delivered: starts it and returns, so that the queue goes on
 * with what else it has. An instance that carries out as many steps as it may leaves the
 * execution where it is and asks the queue for it again a little later; another instance may
 * take it then.
 */
export async function takeStep(executionId: string): Promise<void> {
  const working = atWork();
  if (working.has(executionId)) return;
  if (working.size >= parallelSteps()) {
    await cds.tx(async () => {
      const { UPDATE } = cds.ql;
      // Asked for again: for the sweep it is no step that nobody took from the queue.
      const waiting = await UPDATE.entity(STEPS)
        .set({ dispatchedAt: new Date().toISOString() })
        .where({ ID: executionId, state: 'pending' });
      if (waiting === 0) return;
      const tasks = (await cds.connect.to('RunTasks')) as unknown as {
        schedule(
          event: string,
          data: object,
        ): { after(delay: string): { as(name: string): Promise<unknown> } };
      };
      // Under a name of its own: the queue keeps one task of a name, and without one every
      // waiting step would take the place of the one asked for before it.
      await tasks
        .schedule('dispatchStep', { execution: executionId })
        .after(`${askAgainMs()}ms`)
        .as(`ecf-dispatch-${executionId}`);
    });
    return;
  }
  working.add(executionId);
  // Not awaited: see the head of this file. `runStep` never throws.
  void runStep(executionId).finally(() => working.delete(executionId));
}

/**
 * Carries out one step execution that the queue delivered. Never throws: whatever goes wrong
 * becomes the result of the step, or is found by the sweep.
 */
export async function runStep(executionId: string): Promise<void> {
  const { SELECT, UPDATE } = cds.ql;
  let beat: NodeJS.Timeout | undefined;
  try {
    // Claim it. A second delivery of the same execution finds it claimed and does nothing.
    const claimed = await cds.tx(async () => {
      const row = (await SELECT.one.from(STEPS).where({ ID: executionId }).forUpdate()) as
        | ExecutionRow
        | undefined;
      if (row?.state !== 'pending') return undefined;
      const now = Date.now();
      await UPDATE.entity(STEPS)
        .set({
          state: 'running',
          startedAt: new Date(now).toISOString(),
          heartbeatAt: new Date(now).toISOString(),
          dueAt: new Date(now + row.timeLimitMs).toISOString(),
        })
        .where({ ID: executionId });
      const run = (await SELECT.one.from(RUNS).where({ ID: row.run_ID })) as RunRow;
      const template = await templateOfRevision(run.revision_ID);
      return { row, run, template };
    });
    if (!claimed) return;
    const { row, run, template } = claimed;

    const step = findStep(template, row.step)?.step;
    const executor = stepExecutor(row.executor);
    // Why the step does not start, or nothing: see `startRefused`.
    const refused = step
      ? await startRefused(run, template, step, row.executor)
      : `The template has no step "${row.step}". The run cannot go on; cancel it.`;
    let result: StepResult | 'accepted' | typeof OVERDUE | typeof WITHDRAWN;
    const started = step !== undefined && executor !== undefined && refused === undefined;
    if (!step || !executor || refused !== undefined) {
      result = { outcome: 'failed', reason: refused ?? nothingInstalled(row.executor) };
    } else {
      const state = JSON.parse(run.state) as RunState;
      const timeLimit = AbortSignal.timeout(row.timeLimitMs);
      // Aborted as well when the execution is taken from this instance while it works: the run
      // was cancelled, or the sweep gave the execution up. An executor that listens stops then,
      // instead of working on for a result nobody takes.
      const withdrawn = new AbortController();
      const signal = AbortSignal.any([timeLimit, withdrawn.signal]);
      const request: StepRequest = {
        key: `${run.ID}:${row.stage}:${row.round}:${row.step}:${row.attempt}`,
        run: {
          id: run.ID,
          project: run.project_ID,
          template: run.template,
          workItem: { kind: run.kind, id: run.workItem, displayId: run.displayId },
        },
        stage: row.stage,
        round: row.round,
        step,
        attempt: row.attempt,
        accountable: state.accountable[row.stage] ?? null,
        outputs: state.outputs as Record<string, Record<string, OutputValue>>,
        file: async (path) => await cds.tx(() => fileOfRevision(run.revision_ID, path)),
        signal,
      };
      beat = setInterval(() => {
        cds
          .tx(async () => {
            // Not one that was let go when this instance was told to stop: it stays silent.
            const alive = await UPDATE.entity(STEPS)
              .set({ heartbeatAt: new Date().toISOString() })
              .where({ ID: executionId, state: 'running', heartbeatAt: { '!=': LET_GO } });
            if (alive !== 0) return;
            // Not this instance's any more. Work that goes on elsewhere and reports back is no
            // reason to stop; anything else is.
            const now = (await SELECT.one
              .from(STEPS)
              .columns('state')
              .where({ ID: executionId })) as { state: string } | undefined;
            if (now?.state !== 'waiting') withdrawn.abort();
          })
          .catch((error) =>
            LOG.warn('no heartbeat written', { executionId, reason: reasonOf(error) }),
          );
      }, heartbeatMs());
      beat.unref();
      const ended = new Promise<typeof OVERDUE | typeof WITHDRAWN>((resolve) => {
        timeLimit.addEventListener('abort', () => resolve(OVERDUE), { once: true });
        withdrawn.signal.addEventListener('abort', () => resolve(WITHDRAWN), { once: true });
      });
      try {
        result = await Promise.race([executor.execute(request), ended]);
      } catch (error) {
        result = withdrawn.signal.aborted
          ? WITHDRAWN
          : timeLimit.aborted
            ? OVERDUE
            : { outcome: 'failed', reason: reasonOf(error) };
      }
    }

    // The sign of life goes on until the outcome is stored, and storing is tried again when it
    // fails: the work is done, and a database that does not answer for a moment would otherwise
    // have the sweep take the step for lost and start it again, an agent with its cost.
    if (result === WITHDRAWN) {
      // The run has moved on without this execution. Its result would not be taken.
      LOG.info('stopped a step that was taken from this instance', { executionId });
    } else if (result === OVERDUE) {
      await persistently('giving up an overdue step', () => giveUpStep(executionId, 'overdue'));
    } else if (result === 'accepted') {
      // The work goes on elsewhere and reports back. Until then only the time limit watches it.
      await persistently('noting that a step waits for its work', () =>
        cds.tx(() =>
          UPDATE.entity(STEPS)
            .set({ state: 'waiting' })
            .where({ ID: executionId, state: 'running' }),
        ),
      );
    } else {
      // A step that failed because a connection refuses the key of ECF is held (RUN-16).
      const outcome = await heldForKey(result, run.project_ID, row.executor, started);
      await persistently('storing the result of a step', () =>
        reportStepResult(executionId, outcome),
      );
    }
  } catch (error) {
    // Nothing is thrown at the queue: a programming error there stops the whole instance. The
    // execution stays open without a heartbeat, and the sweep starts it again.
    LOG.error('carrying out a step failed', { executionId, reason: reasonOf(error) });
  } finally {
    clearInterval(beat);
  }
}

/**
 * Starts again the steps that failed because a system admin had stopped all agent steps, also
 * those whose agent was at work then, once agent steps are allowed again. Each run is retried in a transaction of its own, and looked at
 * again under its lock: a run a person has retried or cancelled meanwhile is left alone. A run
 * that is paused is not retried; it shows the failure when it is resumed.
 *
 * @returns How many runs were retried.
 */
export async function retryStoppedSteps(): Promise<number> {
  const { SELECT } = cds.ql;
  const failed = (await cds.tx(() =>
    SELECT.from(RUNS).columns('ID', 'state').where({ status: 'failed' }),
  )) as { ID: string; state: string }[];
  let retried = 0;
  for (const { ID, state } of failed) {
    if (!stoppedForAgents((JSON.parse(state) as RunState).failure?.reason)) continue;
    try {
      const applied = await cds.tx(async () => {
        const run = await lockRun(ID);
        if (!run || !stoppedForAgents((JSON.parse(run.state) as RunState).failure?.reason)) {
          return undefined;
        }
        const template = await templateOfRevision(run.revision_ID);
        return applyToLockedRun(run, template, { event: { type: 'retry' }, actor: ENGINE });
      });
      if (applied && applied.ignored === undefined) retried += 1;
    } catch (error) {
      LOG.error('a step that agents were stopped for could not be started again', {
        run: ID,
        reason: reasonOf(error),
      });
    }
  }
  return retried;
}

/**
 * Lets go of the steps this instance carries out, when it is stopped: their sign of life is set
 * to a time long past, so that the next sweep gives them up at once and the engine starts them
 * again on another instance, and not a minute later. A step whose work goes on elsewhere is not
 * touched. Called once when the instance shuts down; it has about a second for it.
 *
 * @returns How many executions were let go.
 */
export async function releaseStepsAtWork(): Promise<number> {
  const mine = [...atWork()];
  if (mine.length === 0) return 0;
  const released = await cds.tx(() =>
    cds.ql.UPDATE.entity(STEPS)
      .set({ heartbeatAt: LET_GO })
      .where({ ID: { in: mine }, state: 'running' }),
  );
  const count = typeof released === 'number' ? released : mine.length;
  if (count > 0) LOG.info('let go of the steps at work, for the sweep to start again', { count });
  return count;
}
