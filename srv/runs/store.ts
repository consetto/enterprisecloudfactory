/**
 * Runs in the database (requirements 7.3; architecture, section 7.1).
 *
 * The run engine of the core domain decides; this module does what it decided, in one transaction
 * per event: lock the run, let the engine decide, store the new state, the history and the
 * records beside it, and hand the steps to be carried out to the queue. State and intent change
 * together or not at all, so a run survives the death of an instance at any point.
 *
 * Locks are always taken in the same order: the run, then its step executions, and the audit
 * record last.
 */
import {
  type AuditEntry,
  askedOf,
  canonicalJson,
  currentStep,
  decide,
  type Effect,
  executorKey,
  type FieldValue,
  findStep,
  type HistoryEntry,
  hasValue,
  initialState,
  type JsonValue,
  openGate,
  type RunEvent,
  type RunState,
  type RunStatus,
  statusOf,
  steeredBy,
  type Template,
} from '@ecf/core';
import cds from '@sap/cds';
import { recordAuditEvent } from '../audit/audit-store.ts';
import { personDirectory } from '../ports.ts';
import { templateOfRevision } from '../templates/templates.ts';

const RUNS = 'ecf.Runs';
const STAGES = 'ecf.StageInstances';
const STEPS = 'ecf.StepExecutions';
const EVENTS = 'ecf.RunEvents';
const DECISIONS = 'ecf.Decisions';
const STATES = 'ecf.WorkItemStates';
const TRANSITIONS = 'ecf.WorkItemTransitions';

/** How a decision is attributed when it was read from Cloud ALM, which names no person (GOV-11). */
export const DECIDED_IN_CLOUD_ALM = 'decided in Cloud ALM';
/** What a run that was rejected there says: the sentence, without a person. */
export const REJECTED_IN_CLOUD_ALM = 'Rejected in Cloud ALM.';

/** Who made something happen in a run. */
export interface Actor {
  readonly kind: 'person' | 'system';
  readonly id: string;
}

export const ENGINE: Actor = { kind: 'system', id: 'run-engine' };

export interface RunRow {
  ID: string;
  project_ID: string;
  kind: 'task' | 'feature';
  workItem: string;
  displayId: string;
  template: string;
  revision_ID: string;
  status: RunStatus;
  stage: string;
  round: number;
  state: string;
  events: number;
  startedAt: string;
  activeKey: string | null;
  /** What a process admin set as the cost limit of this run, or nothing. */
  costLimit?: number | string | null;
}

/** What belongs to a decision beside the event the engine sees (GOV-01). */
export interface DecisionRecord {
  /** The transition the decision was read from, when it came from Cloud ALM. */
  readonly evidence?: string;
  /** The exact revision decided on, where the channel has one. */
  readonly revision?: string;
  readonly comment?: string;
}

interface Happening {
  readonly event: RunEvent;
  readonly actor: Actor;
  readonly decision?: DecisionRecord;
}

/** What applying an event to a run led to. */
export interface Applied {
  readonly status: RunStatus;
  /** Why the event changed nothing, when it did not. */
  readonly ignored?: string;
}

/** The lines of the history that also go to the audit record (GOV-01, GOV-04). */
const AUDITED: ReadonlySet<HistoryEntry['what']> = new Set([
  'run.started',
  'run.ended',
  'run.paused',
  'run.held',
  'run.resumed',
  'run.item-changed',
  'run.retried',
  'stage.started',
  'gate.decided',
  // A person in place of an AI review: who, at which step, and what they wrote.
  'step.waived',
]);

export async function inTransaction<T>(work: () => Promise<T>): Promise<T> {
  const context = cds.context as { tx?: unknown } | undefined;
  return context?.tx ? work() : cds.tx(work);
}

/** The run, locked until the transaction ends. Everything that changes a run starts here. */
export async function lockRun(runId: string): Promise<RunRow | undefined> {
  return (await cds.ql.SELECT.one.from(RUNS).where({ ID: runId }).forUpdate()) as
    | RunRow
    | undefined;
}

const stageKey = (run: RunRow, entry: { stage?: string; round?: number }) => ({
  run_ID: run.ID,
  stage: entry.stage,
  round: entry.round,
});

async function noteStage(run: RunRow, entry: HistoryEntry, now: string): Promise<void> {
  const { INSERT, UPDATE } = cds.ql;
  const update = (set: Record<string, unknown>) =>
    UPDATE.entity(STAGES).set(set).where(stageKey(run, entry));
  switch (entry.what) {
    case 'stage.entered':
      await INSERT.into(STAGES).entries({
        ID: cds.utils.uuid(),
        ...stageKey(run, entry),
        state: 'active',
        enteredAt: now,
      });
      break;
    case 'stage.awaiting-start':
      await update({ state: 'awaiting-start' });
      break;
    case 'stage.started':
      await update({ state: 'active', accountable: entry.details?.accountable ?? null });
      break;
    case 'gate.opened': {
      const limit = entry.details?.timeLimitMs;
      await update({
        state: 'awaiting-decision',
        gateOpenedAt: now,
        gateDueAt:
          typeof limit === 'number' ? new Date(Date.parse(now) + limit).toISOString() : null,
        overdueAt: null,
      });
      break;
    }
    case 'gate.overdue':
      await update({ overdueAt: now });
      break;
    case 'stage.passed':
      await update({ state: 'passed', leftAt: now });
      break;
    case 'stage.rejected':
      await update({ state: 'rejected', leftAt: now });
      break;
    case 'run.item-changed':
    case 'run.revision-changed':
      // A run that goes on, or that the next line ends, leaves no stage here.
      if (entry.what === 'run.item-changed' && entry.details?.next !== 'return') break;
      // The stage the run was in worked on a revision that is no longer the one: it is left
      // without a result. A stage that waited for the commit was rejected and left before.
      await UPDATE.entity(STAGES)
        .set({ state: 'superseded', leftAt: now })
        .where({ run_ID: run.ID, leftAt: null });
      break;
    case 'run.ended':
      // The stage the run was in when it ended, unless it had passed or was rejected just before.
      await UPDATE.entity(STAGES)
        .set({ state: 'ended', leftAt: now })
        .where({ run_ID: run.ID, leftAt: null });
      break;
    default:
  }
}

/** The assignee of the run's work item as a person of ECF, when they hold the role. */
async function accountableFor(run: RunRow, role: string): Promise<string | null> {
  const directory = personDirectory();
  if (!directory) return null;
  const state = (await cds.ql.SELECT.one
    .from(STATES)
    .columns('fields')
    .where({ kind: run.kind, ID: run.workItem })) as { fields: string } | undefined;
  const assignee = state ? (JSON.parse(state.fields) as Record<string, FieldValue>).assignee : null;
  if (typeof assignee !== 'string' || assignee === '') return null;
  const person = await directory.find(assignee);
  return person?.roles.includes(role) ? person.id : null;
}

/**
 * A decision that Cloud ALM already holds when a gate opens (CALM-13): the person approved while
 * the run was still busy. In the first round the state of the work item counts. A stage the run
 * returned to needs a new decision: a change read after the stage was entered again.
 */
async function decisionAlreadyTaken(
  run: RunRow,
  template: Template,
  state: RunState,
): Promise<Happening | undefined> {
  const approval = openGate(template, state)?.approval;
  if (approval?.channel !== 'cloud-alm') return undefined;
  const { SELECT } = cds.ql;
  const item = (await SELECT.one
    .from(STATES)
    .columns('fields')
    .where({ kind: run.kind, ID: run.workItem })) as { fields: string } | undefined;
  if (!item) return undefined;
  const value = (JSON.parse(item.fields) as Record<string, FieldValue>)[approval.field];
  const outcome = hasValue(value, approval.approved)
    ? 'approved'
    : approval.rejected !== undefined && hasValue(value, approval.rejected)
      ? 'rejected'
      : undefined;
  if (!outcome) return undefined;

  const round = state.rounds[state.stage] ?? 0;
  const latest = (await SELECT.one
    .from(TRANSITIONS)
    .columns('ID', 'detectedAt', 'origin')
    .where({ kind: run.kind, workItem: run.workItem, field: approval.field })
    .orderBy('detectedAt desc')) as { ID: string; detectedAt: string; origin: string } | undefined;
  // What ECF wrote itself is no decision of a person.
  if (latest?.origin === 'ecf') return undefined;
  if (round > 1) {
    const stage = (await SELECT.one
      .from(STAGES)
      .columns('enteredAt')
      .where({ run_ID: run.ID, stage: state.stage, round })) as { enteredAt: string } | undefined;
    if (!latest || !stage || Date.parse(latest.detectedAt) < Date.parse(stage.enteredAt)) {
      return undefined;
    }
  }
  return {
    event: {
      type: 'decision',
      stage: state.stage,
      round,
      outcome,
      by: DECIDED_IN_CLOUD_ALM,
      ...(outcome === 'rejected' ? { why: REJECTED_IN_CLOUD_ALM } : {}),
      channel: 'cloud-alm',
    },
    actor: ENGINE,
    decision: {
      ...(latest ? { evidence: latest.ID } : {}),
      comment: 'Read from the work item when the gate opened.',
    },
  };
}

/**
 * @param state The state the run has after the event the effect belongs to.
 */
async function carryOut(
  run: RunRow,
  template: Template,
  effect: Effect,
  now: string,
  state: RunState,
) {
  const { INSERT, UPDATE } = cds.ql;
  switch (effect.type) {
    case 'dispatch-step': {
      const found = findStep(template, effect.step);
      const ID = cds.utils.uuid();
      await INSERT.into(STEPS).entries({
        ID,
        run_ID: run.ID,
        stage: effect.stage,
        round: effect.round,
        step: effect.step,
        attempt: effect.attempt,
        executor: found ? executorKey(found.step) : 'unknown',
        state: 'pending',
        timeLimitMs: effect.timeLimitMs,
        dispatchedAt: now,
      });
      await enqueueStep(ID);
      return undefined;
    }
    case 'withdraw-step': {
      const reasons = {
        cancelled: 'The run ended before the step did.',
        lost: 'The execution was lost: the instance that ran it gave no sign of life.',
        overdue: 'The step ran past its time limit.',
        superseded: 'What the step worked from changed.',
      };
      // The execution that failed the run says what the run says: with it the reason tells a
      // person what to do, and it is the reason of the execution that people are shown.
      const failed = state.failure?.step === effect.step ? state.failure.reason : undefined;
      await UPDATE.entity(STEPS)
        .set({
          state: effect.why === 'cancelled' || effect.why === 'superseded' ? 'withdrawn' : 'failed',
          endedAt: now,
          reason: (failed ?? reasons[effect.why]).slice(0, 1000),
        })
        .where({
          run_ID: run.ID,
          stage: effect.stage,
          round: effect.round,
          step: effect.step,
          attempt: effect.attempt,
          state: { in: ['pending', 'running', 'waiting'] },
        });
      return undefined;
    }
    case 'find-accountable': {
      const person = await accountableFor(run, effect.role);
      return {
        event: {
          type: 'accountable-found',
          stage: effect.stage,
          round: effect.round,
          person,
        },
        actor: ENGINE,
      } satisfies Happening;
    }
  }
}

/** Hands a step execution to the queue, in the current transaction. */
export async function enqueueStep(executionId: string): Promise<void> {
  const tasks = await cds.connect.to('RunTasks');
  await cds.queued(tasks).emit('dispatchStep', { execution: executionId });
}

/**
 * Applies what happened to a locked run and stores the outcome. Must run in the transaction that
 * holds the lock.
 */
export async function applyToLockedRun(
  run: RunRow,
  template: Template,
  first: Happening,
): Promise<Applied> {
  const { INSERT, UPDATE } = cds.ql;
  let state = JSON.parse(run.state) as RunState;
  let sequence = run.events;
  let ignored: string | undefined;
  const audits: AuditEntry[] = [];
  const now = new Date().toISOString();

  const queue: Happening[] = [first];
  for (let happening = queue.shift(); happening; happening = queue.shift()) {
    const { event, actor } = happening;
    const decided = decide(template, state, event);
    if (decided.ignored !== undefined) {
      if (happening === first) ignored = decided.ignored;
      continue;
    }
    state = decided.state;

    if (event.type === 'decision') {
      await INSERT.into(DECISIONS).entries({
        ID: cds.utils.uuid(),
        run_ID: run.ID,
        stage: event.stage,
        round: event.round,
        outcome: event.outcome,
        channel: event.channel,
        person: event.by,
        revision: happening.decision?.revision ?? null,
        comment: happening.decision?.comment ?? null,
        time: now,
        evidence_ID: happening.decision?.evidence ?? null,
      });
    }

    for (const entry of decided.history) {
      sequence += 1;
      const details = (entry.details ?? {}) as { [key: string]: JsonValue };
      await INSERT.into(EVENTS).entries({
        run_ID: run.ID,
        sequence,
        time: now,
        what: entry.what,
        stage: entry.stage ?? null,
        round: entry.round ?? null,
        step: entry.step ?? null,
        attempt: entry.attempt ?? null,
        actorKind: actor.kind,
        actorId: actor.id,
        details: canonicalJson(details),
      });
      await noteStage(run, entry, now);
      if (entry.what === 'step.waived') {
        // The execution failed and stays failed, with no check that passed. Its row says who
        // went on without it, where the result of a step is shown.
        await UPDATE.entity(STEPS)
          .set({ summary: `No AI review: continued by ${String(details.by)}.`.slice(0, 1000) })
          .where({
            run_ID: run.ID,
            stage: entry.stage,
            round: entry.round,
            step: entry.step,
            attempt: entry.attempt,
            state: 'failed',
          });
      }
      if (AUDITED.has(entry.what)) {
        audits.push({
          actor,
          action: entry.what,
          subject: { type: 'run', id: run.ID },
          details: {
            ...details,
            template: run.template,
            workItem: run.displayId,
            ...(entry.stage === undefined ? {} : { stage: entry.stage, round: entry.round ?? 0 }),
            ...(entry.step === undefined ? {} : { step: entry.step }),
          },
        });
      }
    }

    for (const effect of decided.effects) {
      const next = await carryOut(run, template, effect, now, state);
      if (next) queue.push(next);
    }
    if (decided.history.some((entry) => entry.what === 'gate.opened')) {
      const taken = await decisionAlreadyTaken(run, template, state);
      if (taken) queue.push(taken);
    }
  }

  const status = statusOf(state);
  if (ignored !== undefined && sequence === run.events) return { status, ignored };

  const step =
    state.failure?.step ??
    (state.waiting === 'step' ? currentStep(template, state)?.id : undefined);
  await UPDATE.entity(RUNS)
    .set({
      status,
      stage: state.stage,
      round: state.rounds[state.stage] ?? 0,
      step: step ?? null,
      overdue: state.overdue,
      state: canonicalJson(state as unknown as JsonValue),
      events: sequence,
      changedAt: now,
      accountable: state.accountable[state.stage] ?? null,
      steeredBy: steeredBy(template, state.stage),
      askedOf: askedOf(template, state) ?? null,
      ...(state.end
        ? {
            endedAt: now,
            endReason: state.end.reason,
            endDetail: state.end.detail?.slice(0, 500) ?? null,
            activeKey: null,
          }
        : {}),
    })
    .where({ ID: run.ID });
  // Last, because the audit record is locked from the first append to the end of the transaction.
  for (const audit of audits) await recordAuditEvent(audit);
  return { status };
}

/** Applies what happened to a run: locks it, decides, stores. */
export async function applyRunEvent(
  runId: string,
  event: RunEvent,
  actor: Actor,
  decision?: DecisionRecord,
): Promise<Applied | undefined> {
  return inTransaction(async () => {
    const run = await lockRun(runId);
    if (!run) return undefined;
    const template = await templateOfRevision(run.revision_ID);
    return applyToLockedRun(
      run,
      template,
      decision ? { event, actor, decision } : { event, actor },
    );
  });
}

/**
 * Creates a run and starts it. The caller holds the lock on the work item's stored state and has
 * made sure no run of this template is active for it; the database refuses a second one too.
 */
export async function createRun(
  item: { projectId: string; kind: 'task' | 'feature'; id: string; displayId: string },
  revisionId: string,
  template: Template,
  actor: Actor,
): Promise<{ id: string } & Applied> {
  const now = new Date().toISOString();
  const state = initialState(template);
  const row: RunRow = {
    ID: cds.utils.uuid(),
    project_ID: item.projectId,
    kind: item.kind,
    workItem: item.id,
    displayId: item.displayId,
    template: template.id,
    revision_ID: revisionId,
    status: 'running',
    stage: state.stage,
    round: 0,
    state: canonicalJson(state as unknown as JsonValue),
    events: 0,
    startedAt: now,
    activeKey: runKey(template.id, item.kind, item.id),
  };
  await cds.ql.INSERT.into(RUNS).entries({
    ...row,
    steeredBy: steeredBy(template, state.stage),
    changedAt: now,
    startedBy: actor.kind === 'person' ? actor.id : 'transition',
  });
  const applied = await applyToLockedRun(row, template, { event: { type: 'start' }, actor });
  return { id: row.ID, ...applied };
}

/** What the database allows once: an active run of a template for a work item (RUN-01). */
export const runKey = (template: string, kind: string, workItem: string) =>
  `${template}:${kind}:${workItem}`;
