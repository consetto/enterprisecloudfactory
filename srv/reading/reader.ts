/**
 * Reading work items at intervals and keeping their last state (requirements CALM-02, CALM-03,
 * CALM-08; architecture, section 7.2).
 *
 * One read handles one kind of work item of one project:
 *   1. ask the work item system for what changed since the newest change seen, a little further
 *      back than that, so that a change the system showed late is not missed;
 *   2. compare each work item with its stored state and note what changed;
 *   3. store states, transitions and the new position together, or nothing.
 *
 * A read may run twice, on two instances or after a failure. Nothing here depends on it running
 * once: a state that is already stored yields no transition.
 */
import {
  attributeTransitions,
  canonicalJson,
  compareTimestamps,
  detectTransitions,
  type ExpectedWrite,
  type FieldValue,
  laterTimestamp,
  normaliseFields,
  stateHash,
  timestampBefore,
  WORK_ITEM_KINDS,
  type WorkItem,
  type WorkItemFields,
  type WorkItemKind,
  type WorkItemPort,
} from '@ecf/core';
import cds from '@sap/cds';

const PROJECTS = 'ecf.Projects';

/**
 * What the lists of the UI show of a work item, as columns beside its fields: a list is
 * filtered and sorted by the database, which does not look into the fields.
 */
export function listColumns(fields: WorkItemFields): {
  title: string | null;
  status: string | null;
  subStatus: string | null;
  approvalState: string | null;
  priority: number | null;
  assignee: string | null;
} {
  const text = (name: string, length: number) => {
    const value = fields[name];
    return typeof value === 'string' && value !== '' ? value.slice(0, length) : null;
  };
  const priority = Number(fields.priority);
  return {
    title: text('title', 600),
    status: text('status', 40),
    subStatus: text('subStatus', 40),
    approvalState: text('approvalState', 40),
    priority: fields.priority != null && Number.isInteger(priority) ? priority : null,
    assignee: text('assignee', 255),
  };
}

/**
 * Fills the columns for the lists where a state was stored before they existed. A state that
 * has its columns is left alone, so this does nothing the second time.
 */
export async function fillListColumns(): Promise<number> {
  const { SELECT, UPDATE } = cds.ql;
  const rows = (await cds.tx(() =>
    SELECT.from(STATES).columns('kind', 'ID', 'fields').where({ title: null }),
  )) as { kind: string; ID: string; fields: string }[];
  let filled = 0;
  for (const row of rows) {
    const columns = listColumns(JSON.parse(row.fields) as WorkItemFields);
    if (columns.title === null) continue;
    await cds.tx(() => UPDATE.entity(STATES).set(columns).where({ kind: row.kind, ID: row.ID }));
    filled += 1;
  }
  return filled;
}
const CURSORS = 'ecf.ReadCursors';
const STATES = 'ecf.WorkItemStates';
const TRANSITIONS = 'ecf.WorkItemTransitions';
const EXPECTED = 'ecf.ExpectedWrites';

/** How far a read reaches back behind the newest change seen, in milliseconds. */
export const DEFAULT_OVERLAP_MS = 120_000;

const LOG = cds.log('reading');

interface CursorRow {
  project_ID: string;
  kind: WorkItemKind;
  changedUpTo: string | null;
  baselineAt: string | null;
  revision: number;
  consecutiveFailures: number;
}

interface StateRow {
  kind: WorkItemKind;
  ID: string;
  changedAt: string;
  fields: string;
  hash: string;
}

interface ExpectedRow {
  ID: string;
  workItem: string;
  field: string;
  value: string;
}

export interface ReadOptions {
  overlapMs?: number;
}

/** What one read did. */
export interface ReadResult {
  projectId: string;
  kind: WorkItemKind;
  /**
   * `stored`: the result is in the database. `gave-way`: another read of the same work items
   * stored its result in the meantime, so this one was dropped. `failed`: see `error`.
   */
  outcome: 'stored' | 'gave-way' | 'failed';
  /** Work items the system returned. */
  read: number;
  /** Work items whose stored state changed, new ones included. */
  changed: number;
  /** Transitions noted. None during the baseline. */
  transitions: number;
  /** Whether this read was the baseline: the first complete storing of all work items. */
  baseline: boolean;
  /** Whether the system's answer was everything that matched at one moment. */
  complete: boolean;
  error?: string;
}

const chunks = <T>(list: readonly T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(list.length / size) }, (_, n) =>
    list.slice(n * size, (n + 1) * size),
  );

async function storeRead(
  cursor: CursorRow,
  items: readonly WorkItem[],
  complete: boolean,
): Promise<Omit<ReadResult, 'projectId' | 'kind' | 'read' | 'complete'>> {
  const { SELECT, INSERT, UPDATE } = cds.ql;
  const { project_ID: projectId, kind } = cursor;
  const key = { project_ID: projectId, kind };

  // Reads of the same work items store one after the other. A read that waited here while another
  // one stored finds a higher revision: what it read may be older than what is stored now.
  const locked = (await SELECT.one.from(CURSORS).where(key).forUpdate()) as CursorRow | undefined;
  if (!locked || locked.revision !== cursor.revision) {
    return { outcome: 'gave-way', changed: 0, transitions: 0, baseline: false };
  }

  const now = new Date().toISOString();
  const baseline = locked.baselineAt === null;
  const stored = new Map<string, StateRow>();
  const expected = new Map<string, ExpectedWrite[]>();
  for (const ids of chunks(
    items.map((item) => item.id),
    500,
  )) {
    for (const row of (await SELECT.from(STATES).where({
      kind,
      ID: { in: ids },
    })) as StateRow[]) {
      stored.set(row.ID, row);
    }
    const open = (await SELECT.from(EXPECTED)
      .where({ kind, workItem: { in: ids }, metAt: null, expiresAt: { '>': now } })
      .orderBy('writtenAt asc')) as ExpectedRow[];
    for (const row of open) {
      const writes = expected.get(row.workItem) ?? [];
      writes.push({ id: row.ID, field: row.field, value: JSON.parse(row.value) as FieldValue });
      expected.set(row.workItem, writes);
    }
  }

  let changed = 0;
  let transitions = 0;
  let newest: string | undefined;
  // Oldest change first, so that transitions are noted in the order the changes happened.
  for (const item of [...items].sort((a, b) => compareTimestamps(a.changedAt, b.changedAt))) {
    newest = laterTimestamp(newest, item.changedAt);
    const before = stored.get(item.id);
    const hash = stateHash(item);
    if (before?.hash === hash) continue;
    if (before && compareTimestamps(item.changedAt, before.changedAt) < 0) continue;

    const fields = normaliseFields(item.fields);
    const state = {
      project_ID: projectId,
      type: item.type,
      displayId: item.displayId,
      changedAt: item.changedAt,
      fields: canonicalJson(fields),
      hash,
      lastSeenAt: now,
      ...listColumns(fields),
    };
    if (before) {
      await UPDATE.entity(STATES).set(state).where({ kind, ID: item.id });
    } else {
      await INSERT.into(STATES).entries({ kind, ID: item.id, firstSeenAt: now, ...state });
    }
    changed += 1;

    // The baseline stores what is there. Nothing that was there before ECF looked is a change.
    if (baseline) continue;
    const found = attributeTransitions(
      detectTransitions(
        before ? (JSON.parse(before.fields) as WorkItemFields) : undefined,
        fields,
        item.type,
      ),
      expected.get(item.id) ?? [],
    );
    for (const transition of found) {
      await INSERT.into(TRANSITIONS).entries({
        ID: cds.utils.uuid(),
        kind,
        workItem: item.id,
        project_ID: projectId,
        field: transition.field,
        fromValue: canonicalJson(transition.from),
        toValue: canonicalJson(transition.to),
        origin: transition.origin,
        changedAt: item.changedAt,
        detectedAt: now,
      });
      if (transition.expectedWriteId !== undefined) {
        await UPDATE.entity(EXPECTED).set({ metAt: now }).where({ ID: transition.expectedWriteId });
      }
    }
    transitions += found.length;
  }

  // An answer that was not everything at one moment may lack a work item that changed before the
  // newest one in it. The position then stays where it was, and the next read asks again.
  const changedUpTo = complete
    ? (laterTimestamp(locked.changedUpTo ?? undefined, newest) ?? null)
    : locked.changedUpTo;
  await UPDATE.entity(CURSORS)
    .set({
      changedUpTo,
      baselineAt: locked.baselineAt ?? (complete ? now : null),
      revision: locked.revision + 1,
      lastAttemptAt: now,
      lastSuccessAt: now,
      consecutiveFailures: 0,
      lastError: null,
    })
    .where(key);
  return { outcome: 'stored', changed, transitions, baseline };
}

/** A reason for the cursor row: short, and without anything a work item says. */
function reason(error: unknown): string {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return message.replace(/\s+/g, ' ').slice(0, 500);
}

/**
 * Reads the work items of one kind of one connected project and stores what changed.
 * Never throws for a failed read: the failure is in the result, in the log and on the cursor.
 */
export async function readWorkItems(
  port: WorkItemPort,
  projectId: string,
  kind: WorkItemKind,
  options: ReadOptions = {},
): Promise<ReadResult> {
  const { SELECT, UPDATE } = cds.ql;
  const key = { project_ID: projectId, kind };
  const result = { projectId, kind, read: 0, changed: 0, transitions: 0, baseline: false };
  try {
    // Every access to the database here is a short transaction of its own, whatever the caller
    // has open: the request to the work item system in between can take seconds, and no
    // transaction and no connection may wait for it.
    const cursor = (await cds.tx(() => SELECT.one.from(CURSORS).where(key))) as
      | CursorRow
      | undefined;
    if (!cursor) throw new Error(`project ${projectId} is not connected`);
    const since =
      cursor.changedUpTo === null
        ? undefined
        : timestampBefore(cursor.changedUpTo, options.overlapMs ?? DEFAULT_OVERLAP_MS);

    const { items, complete } = await port.readChanged(kind, projectId, since);
    const stored = await cds.tx(() => storeRead(cursor, items, complete));
    return { ...result, ...stored, read: items.length, complete };
  } catch (error) {
    const text = reason(error);
    LOG.error('reading work items failed', { projectId, kind, reason: text });
    try {
      await cds.tx(async () => {
        const cursor = (await SELECT.one.from(CURSORS).where(key).forUpdate()) as
          | CursorRow
          | undefined;
        if (!cursor) return;
        await UPDATE.entity(CURSORS)
          .set({
            lastAttemptAt: new Date().toISOString(),
            consecutiveFailures: cursor.consecutiveFailures + 1,
            lastError: text,
          })
          .where(key);
      });
    } catch (second) {
      LOG.error('the failed read could not be noted', { projectId, kind, reason: reason(second) });
    }
    return { ...result, outcome: 'failed', complete: false, error: text };
  }
}

/** Reads all kinds of work items of every active project, one after the other. */
export async function readAllProjects(
  port: WorkItemPort,
  options: ReadOptions = {},
): Promise<ReadResult[]> {
  const projects = (await cds.tx(() =>
    cds.ql.SELECT.from(PROJECTS).columns('ID').where({ active: true }).orderBy('ID'),
  )) as { ID: string }[];
  const results: ReadResult[] = [];
  for (const project of projects) {
    for (const kind of WORK_ITEM_KINDS) {
      results.push(await readWorkItems(port, project.ID, kind, options));
    }
  }
  return results;
}
