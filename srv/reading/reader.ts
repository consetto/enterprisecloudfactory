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
  type PortFailure,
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

/**
 * How many projects are read at the same time. The request budget of the connection paces
 * the requests whoever makes them; this bounds how long one slow project holds the others up.
 */
const PROJECTS_AT_ONCE = 3;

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
  project_ID: string;
  changedAt: string;
  fields: string;
  hash: string;
  goneAt: string | null;
}

interface ExpectedRow {
  ID: string;
  workItem: string;
  field: string;
  value: string;
}

export interface ReadOptions {
  overlapMs?: number;
  /**
   * Reads everything and compares it with what is stored (CALM-04): what moved no change time,
   * such as a tag, and what is no longer there.
   */
  whole?: boolean;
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
  /** Work items that are stored and that a complete reading did not bring. */
  gone?: number;
  /** Transitions noted. None during the baseline. */
  transitions: number;
  /** Whether this read was the baseline: the first complete storing of all work items. */
  baseline: boolean;
  /** Whether the system's answer was everything that matched at one moment. */
  complete: boolean;
  error?: string;
  /**
   * Whether the failure is about the connection as a whole and not about this project: the
   * other projects would meet it as well.
   */
  general?: boolean;
  /**
   * Work items the system returned and ECF could not read, each with its key and the reason.
   * The others were stored; the position stays, so that these are asked for again.
   */
  unreadable?: readonly string[];
}

const chunks = <T>(list: readonly T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(list.length / size) }, (_, n) =>
    list.slice(n * size, (n + 1) * size),
  );

/** What the cursor says of work items that could not be read. No work item text. */
const leftOut = (unreadable: readonly string[]) =>
  `${unreadable.length} work item(s) of Cloud ALM could not be read and were left out; the others were stored. ${unreadable.join('; ')}`
    .replace(/\s+/g, ' ')
    .slice(0, 500);

async function storeRead(
  cursor: CursorRow,
  items: readonly WorkItem[],
  complete: boolean,
  unreadable: readonly string[] = [],
  whole = false,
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
    // It is there, and in this project: also when nothing ECF watches has changed on it.
    if (before && (before.goneAt !== null || before.project_ID !== projectId)) {
      await UPDATE.entity(STATES)
        .set({ goneAt: null, project_ID: projectId })
        .where({ kind, ID: item.id });
    }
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

  // What a complete answer lacks is no longer there. A work item ECF could not read is there.
  let gone = 0;
  if (whole && complete && unreadable.length === 0) {
    const here = new Set(items.map((item) => item.id));
    const known = (await SELECT.from(STATES)
      .columns('ID')
      .where({ kind, project_ID: projectId, goneAt: null })) as { ID: string }[];
    const lacking = known.map((row) => row.ID).filter((id) => !here.has(id));
    for (const ids of chunks(lacking, 500)) {
      await UPDATE.entity(STATES)
        .set({ goneAt: now })
        .where({ kind, ID: { in: ids } });
    }
    gone = lacking.length;
  }

  // An answer that was not everything at one moment may lack a work item that changed before the
  // newest one in it. The position then stays where it was, and the next read asks again. So
  // it does while a work item could not be read: it is asked for until it can be.
  const changedUpTo =
    complete && unreadable.length === 0
      ? (laterTimestamp(locked.changedUpTo ?? undefined, newest) ?? null)
      : locked.changedUpTo;
  await UPDATE.entity(CURSORS)
    .set({
      changedUpTo,
      baselineAt: locked.baselineAt ?? (complete ? now : null),
      revision: locked.revision + 1,
      lastAttemptAt: now,
      lastSuccessAt: now,
      // A work item that is left out is shown where a failed read is shown, with its key:
      // the read stored the others, and somebody has to look at this one.
      consecutiveFailures: unreadable.length === 0 ? 0 : locked.consecutiveFailures + 1,
      lastError: unreadable.length === 0 ? null : leftOut(unreadable),
    })
    .where(key);
  return { outcome: 'stored', changed, transitions, baseline, ...(whole ? { gone } : {}) };
}

/**
 * A reason for the cursor row: short, without anything a work item says, and with what to do
 * where the adapter of the work item system knows it.
 */
function failureOf(port: WorkItemPort | undefined, error: unknown): PortFailure {
  const known = port?.failureOf?.(error);
  if (known) return { text: known.text.replace(/\s+/g, ' ').slice(0, 500), general: known.general };
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return { text: message.replace(/\s+/g, ' ').slice(0, 500), general: false };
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
      options.whole || cursor.changedUpTo === null
        ? undefined
        : timestampBefore(cursor.changedUpTo, options.overlapMs ?? DEFAULT_OVERLAP_MS);

    const { items, complete, unreadable = [] } = await port.readChanged(kind, projectId, since);
    const stored = await cds.tx(() =>
      storeRead(cursor, items, complete, unreadable, options.whole),
    );
    if (unreadable.length > 0 && stored.outcome === 'stored') {
      LOG.warn('work items could not be read and were left out', { projectId, kind, unreadable });
    }
    return {
      ...result,
      ...stored,
      read: items.length,
      complete,
      ...(unreadable.length > 0 ? { unreadable } : {}),
    };
  } catch (error) {
    const { text, general } = failureOf(port, error);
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
      LOG.error('the failed read could not be noted', {
        projectId,
        kind,
        reason: failureOf(undefined, second).text,
      });
    }
    return {
      ...result,
      outcome: 'failed',
      complete: false,
      error: text,
      ...(general ? { general } : {}),
    };
  }
}

/**
 * Reads all kinds of work items of every active project: a few projects at the same time,
 * the kinds of one project one after the other.
 *
 * A failure that is not about one project ends the cycle: with no connection, or a sign-in
 * that is refused, every further read would wait for the same failure, each for its whole
 * time limit, and the next cycle would start before this one ended. The projects that were
 * not read are read by the next cycle; their positions did not move.
 *
 * @returns What each read did, in the order of the projects. Reads that were left out are
 *   not among them.
 */
export async function readAllProjects(
  port: WorkItemPort,
  options: ReadOptions = {},
): Promise<ReadResult[]> {
  const projects = (await cds.tx(() =>
    cds.ql.SELECT.from(PROJECTS).columns('ID').where({ active: true }).orderBy('ID'),
  )) as { ID: string }[];
  const results: ReadResult[][] = projects.map(() => []);
  let next = 0;
  let ended: string | undefined;
  const readNext = async () => {
    while (ended === undefined && next < projects.length) {
      const index = next;
      next += 1;
      for (const kind of WORK_ITEM_KINDS) {
        if (ended !== undefined) break;
        const result = await readWorkItems(
          port,
          (projects[index] as { ID: string }).ID,
          kind,
          options,
        );
        results[index]?.push(result);
        if (result.general) ended = result.error ?? '';
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(PROJECTS_AT_ONCE, projects.length) }, () => readNext()),
  );
  const read = results.flat();
  if (ended !== undefined) {
    LOG.warn('the reading of the projects ended early: the failure is not about one project', {
      reason: ended,
      notRead: projects.length * WORK_ITEM_KINDS.length - read.length,
    });
  }
  return read;
}
