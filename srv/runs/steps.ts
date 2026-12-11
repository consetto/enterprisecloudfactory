/**
 * Carrying out the steps of runs (architecture, section 7.1).
 *
 * The engine hands a step execution to the queue; this module takes it from there, calls the
 * executor of the step, and gives the result back to the engine. The call to the executor runs
 * outside any database transaction: it may take minutes.
 *
 * A step is carried out at least once. That it has its effect once is the executor's part, by the
 * key of the request; that its result counts once is the engine's.
 */
import {
  findStep,
  type OutputValue,
  type ResultDefinition,
  type RunState,
  resultProblem,
  type StepRequest,
  type StepResult,
} from '@ecf/core';
import cds from '@sap/cds';
import { agentsStopped } from '../agents/settings.ts';
import { stepExecutor, stepExecutors } from '../ports.ts';
import { fileOfRevision, templateOfRevision } from '../templates/templates.ts';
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
  return cds.tx(async () => {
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

    await together?.();
    const template = await templateOfRevision(run.revision_ID);
    const step = findStep(template, row.step)?.step;
    // An invalid result is a failed step (AI-02).
    const problem = step ? resultProblem(step, result, installedResults()) : undefined;
    const final: StepResult =
      problem === undefined ? result : { outcome: 'failed', reason: `Invalid result. ${problem}` };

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
    return { taken: applied.ignored === undefined, ...applied };
  });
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

const OVERDUE = Symbol('overdue');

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
    let result: StepResult | 'accepted' | typeof OVERDUE;
    if (!step) {
      result = { outcome: 'failed', reason: `The template has no step "${row.step}".` };
    } else if (!executor) {
      result = {
        outcome: 'failed',
        reason: `Nothing is installed that runs steps of the kind "${row.executor}".`,
      };
    } else if (step.type === 'agent' && (await agentsStopped())) {
      // The kill switch (AI-11): no agent step starts. A contributor retries when it is lifted.
      result = { outcome: 'failed', reason: 'An administrator has stopped all agent steps.' };
    } else {
      const state = JSON.parse(run.state) as RunState;
      const signal = AbortSignal.timeout(row.timeLimitMs);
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
          .tx(() =>
            UPDATE.entity(STEPS)
              .set({ heartbeatAt: new Date().toISOString() })
              .where({ ID: executionId, state: 'running' }),
          )
          .catch((error) =>
            LOG.warn('no heartbeat written', { executionId, reason: reasonOf(error) }),
          );
      }, heartbeatMs());
      beat.unref();
      const overdue = new Promise<typeof OVERDUE>((resolve) => {
        signal.addEventListener('abort', () => resolve(OVERDUE), { once: true });
      });
      try {
        result = await Promise.race([executor.execute(request), overdue]);
      } catch (error) {
        result = signal.aborted ? OVERDUE : { outcome: 'failed', reason: reasonOf(error) };
      }
    }
    clearInterval(beat);

    if (result === OVERDUE) {
      await giveUpStep(executionId, 'overdue');
    } else if (result === 'accepted') {
      // The work goes on elsewhere and reports back. Until then only the time limit watches it.
      await cds.tx(() =>
        UPDATE.entity(STEPS).set({ state: 'waiting' }).where({ ID: executionId, state: 'running' }),
      );
    } else {
      await reportStepResult(executionId, result);
    }
  } catch (error) {
    // Nothing is thrown at the queue: a programming error there stops the whole instance. The
    // execution stays open without a heartbeat, and the sweep starts it again.
    LOG.error('carrying out a step failed', { executionId, reason: reasonOf(error) });
  } finally {
    clearInterval(beat);
  }
}
