/**
 * What the changes read from Cloud ALM mean for runs (architecture, section 7.2, step 5).
 *
 * The reader stores every change of a watched field as a transition. Here each transition is
 * looked at once: it can decide the gate a run waits at, start a run, or mean nothing. What was
 * done is noted on the transition, so that it is never done twice (NFR-09).
 */
import {
  APPEARED,
  conditionMet,
  type FieldValue,
  hasValue,
  openGate,
  type RunState,
  type Template,
  type Transition,
  type WorkItemFields,
  type WorkItemKind,
  type WorkItemPort,
} from '@ecf/core';
import cds from '@sap/cds';
import { templateOfRevision } from '../templates/templates.ts';
import {
  type Actor,
  applyToLockedRun,
  createRun,
  DECIDED_IN_CLOUD_ALM,
  ENGINE,
  inTransaction,
  type RunRow,
  runKey,
} from './store.ts';

const RUNS = 'ecf.Runs';
const STATES = 'ecf.WorkItemStates';
const TRANSITIONS = 'ecf.WorkItemTransitions';
const ACTIVATIONS = 'ecf.TemplateActivations';

const LOG = cds.log('runs');

interface TransitionRow {
  ID: string;
  kind: WorkItemKind;
  workItem: string;
  project_ID: string;
  field: string;
  fromValue: string;
  toValue: string;
  origin: 'external' | 'ecf';
  handledAt: string | null;
}

interface StateRow {
  kind: WorkItemKind;
  ID: string;
  project_ID: string;
  type: string;
  displayId: string;
  fields: string;
}

export type TransitionOutcome = 'started-run' | 'decided-gate' | 'ignored';

/** A request that cannot be carried out as asked; `status` is the HTTP status it deserves. */
export class RunError extends Error {
  override readonly name = 'RunError';
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** The stored state of a work item, locked: what the start of runs for it waits on. */
async function lockWorkItem(kind: WorkItemKind, id: string): Promise<StateRow | undefined> {
  return (await cds.ql.SELECT.one.from(STATES).where({ kind, ID: id }).forUpdate()) as
    | StateRow
    | undefined;
}

async function activeRuns(kind: WorkItemKind, workItem: string): Promise<RunRow[]> {
  return (await cds.ql.SELECT.from(RUNS)
    .where({ kind, workItem, activeKey: { '!=': null } })
    .forUpdate()) as RunRow[];
}

/** The template in use for a work item, with its version, or nothing. */
async function activeTemplate(
  port: WorkItemPort,
  item: StateRow,
): Promise<{ template: Template; revisionId: string } | undefined> {
  const object = port.objectOf(item.kind, item.type);
  if (!object) return undefined;
  const activation = (await cds.ql.SELECT.one
    .from(ACTIVATIONS)
    .columns('revision_ID')
    .where({ activeKey: `${item.project_ID}:${object}` })) as { revision_ID: string } | undefined;
  if (!activation) return undefined;
  return {
    template: await templateOfRevision(activation.revision_ID),
    revisionId: activation.revision_ID,
  };
}

async function handleOne(port: WorkItemPort, id: string): Promise<TransitionOutcome | undefined> {
  const { SELECT, UPDATE } = cds.ql;
  const row = (await SELECT.one.from(TRANSITIONS).where({ ID: id }).forUpdate()) as
    | TransitionRow
    | undefined;
  if (!row || row.handledAt !== null) return undefined;
  const mark = async (outcome: TransitionOutcome, reason?: string, runId?: string) => {
    await UPDATE.entity(TRANSITIONS)
      .set({
        handledAt: new Date().toISOString(),
        outcome,
        reason: reason ?? null,
        run_ID: runId ?? null,
      })
      .where({ ID: id });
    return outcome;
  };

  const item = await lockWorkItem(row.kind, row.workItem);
  if (!item) return mark('ignored', 'The work item is not stored.');
  const transition: Transition = {
    field: row.field,
    from: JSON.parse(row.fromValue) as FieldValue,
    to: JSON.parse(row.toValue) as FieldValue,
  };
  const runs = await activeRuns(row.kind, row.workItem);

  // 1. A decision at the gate a run waits at (D35, CALM-13).
  for (const run of runs) {
    const template = await templateOfRevision(run.revision_ID);
    const state = JSON.parse(run.state) as RunState;
    const approval = openGate(template, state)?.approval;
    if (approval?.channel !== 'cloud-alm' || approval.field !== row.field) continue;
    const outcome = hasValue(transition.to, approval.approved)
      ? 'approved'
      : approval.rejected !== undefined && hasValue(transition.to, approval.rejected)
        ? 'rejected'
        : undefined;
    if (!outcome) continue;
    if (row.origin === 'ecf') {
      return mark('ignored', 'ECF wrote this value itself; it is no decision of a person.', run.ID);
    }
    await applyToLockedRun(run, template, {
      event: {
        type: 'decision',
        stage: state.stage,
        round: state.rounds[state.stage] ?? 0,
        outcome,
        by: DECIDED_IN_CLOUD_ALM,
        channel: 'cloud-alm',
      },
      actor: ENGINE,
      decision: { evidence: row.ID },
    });
    return mark('decided-gate', undefined, run.ID);
  }

  // 2. The start of a run (TPL-05, RUN-01).
  const active = await activeTemplate(port, item);
  if (!active) return mark('ignored', 'No template is active for this work item.');
  const { template, revisionId } = active;
  if (!conditionMet(template.start.when, transition, JSON.parse(item.fields) as WorkItemFields)) {
    return mark('ignored', 'Not the change that starts a run.');
  }
  if (row.origin === 'ecf' && template.start.ownChanges !== true) {
    return mark('ignored', 'ECF made this change itself.');
  }
  const running = runs.find((run) => run.activeKey === runKey(template.id, row.kind, row.workItem));
  if (running) return mark('ignored', 'A run is already active for this work item.', running.ID);

  const run = await createRun(
    { projectId: item.project_ID, kind: item.kind, id: item.ID, displayId: item.displayId },
    revisionId,
    template,
    ENGINE,
  );
  return mark(
    'started-run',
    row.field === APPEARED ? 'The work item appeared.' : undefined,
    run.id,
  );
}

export interface TransitionsHandled {
  started: number;
  decided: number;
  ignored: number;
  failed: number;
}

/**
 * Looks at the transitions nobody has looked at yet, oldest first. Each one is handled in a
 * transaction of its own; one that fails stays for the next time and holds up no other.
 */
export async function handleTransitions(
  port: WorkItemPort,
  options: { limit?: number } = {},
): Promise<TransitionsHandled> {
  const open = (await cds.tx(() =>
    cds.ql.SELECT.from(TRANSITIONS)
      .columns('ID')
      .where({ handledAt: null })
      .orderBy('detectedAt asc', 'ID asc')
      .limit(options.limit ?? 500),
  )) as { ID: string }[];
  const result: TransitionsHandled = { started: 0, decided: 0, ignored: 0, failed: 0 };
  for (const { ID } of open) {
    try {
      const outcome = await cds.tx(() => handleOne(port, ID));
      if (outcome === 'started-run') result.started += 1;
      else if (outcome === 'decided-gate') result.decided += 1;
      else if (outcome === 'ignored') result.ignored += 1;
    } catch (error) {
      result.failed += 1;
      LOG.error('handling a transition failed', { transition: ID, error });
    }
  }
  return result;
}

/**
 * Starts a run by hand (TPL-05), for a work item that reached its state before ECF looked, or
 * whose run ended.
 */
export async function startRunFor(
  port: WorkItemPort,
  kind: WorkItemKind,
  workItemId: string,
  person: Actor,
): Promise<string> {
  return inTransaction(async () => {
    const item = await lockWorkItem(kind, workItemId);
    if (!item) {
      throw new RunError(404, 'ECF has not read such a work item from a connected project.');
    }
    const active = await activeTemplate(port, item);
    if (!active) throw new RunError(409, 'No template is active for this work item.');
    const runs = await activeRuns(kind, workItemId);
    if (runs.some((run) => run.activeKey === runKey(active.template.id, kind, workItemId))) {
      throw new RunError(409, 'A run is already active for this work item.');
    }
    const run = await createRun(
      { projectId: item.project_ID, kind: item.kind, id: item.ID, displayId: item.displayId },
      active.revisionId,
      active.template,
      person,
    );
    return run.id;
  });
}
