/**
 * The audit record in the database.
 *
 * This is the only module that writes `ecf.AuditEvents`. It computes nothing itself: sequence and
 * hashes come from the core domain. Its own job is to make appends safe when several transactions
 * and several instances write at the same time.
 */
import {
  type AuditEntry,
  type AuditEvent,
  type AuditRecorder,
  appendEvent,
  type ChainHead,
  type ChainVerification,
  canonicalJson,
  type JsonValue,
  verifyChain,
} from '@ecf/core';
import cds from '@sap/cds';

const EVENTS = 'ecf.AuditEvents';
const LOCK = 'ecf.AuditChainLock';
const VERIFICATIONS = 'ecf.AuditVerifications';
const LOCK_ID = 1;
const DEFAULT_PORTION = 1000;

const LOG = cds.log('audit');

/** A row of `ecf.AuditEvents` as the database returns it. */
interface AuditEventRow {
  sequence: number | string;
  time: string | Date;
  actorKind: string;
  actorId: string;
  action: string;
  subjectType: string;
  subjectId: string;
  details: string;
  previousHash: string;
  hash: string;
}

function rowFromEvent(event: AuditEvent): AuditEventRow {
  return {
    sequence: event.sequence,
    time: event.time,
    actorKind: event.actor.kind,
    actorId: event.actor.id,
    action: event.action,
    subjectType: event.subject.type,
    subjectId: event.subject.id,
    details: canonicalJson(event.details ?? {}),
    previousHash: event.previousHash,
    hash: event.hash,
  };
}

/**
 * Turns a stored row back into the event that was hashed. The database keeps the time in a
 * timestamp column and may return it with more digits than were written; the core accepts exactly
 * one text per instant, so the conversion below restores it.
 */
export function eventFromRow(row: AuditEventRow): AuditEvent {
  const sequence = Number(row.sequence);
  if (!Number.isSafeInteger(sequence)) {
    throw new RangeError(`audit event has a sequence that cannot be read: ${row.sequence}`);
  }
  return {
    sequence,
    time: new Date(row.time).toISOString(),
    actor: { kind: row.actorKind as AuditEvent['actor']['kind'], id: row.actorId },
    action: row.action,
    subject: { type: row.subjectType, id: row.subjectId },
    details: JSON.parse(row.details) as { [key: string]: JsonValue },
    previousHash: row.previousHash,
    hash: row.hash,
  };
}

async function appendInCurrentTransaction(entry: AuditEntry): Promise<AuditEvent> {
  const { SELECT, INSERT } = cds.ql;
  // Wait here until every earlier append has committed or rolled back. Only then is the newest
  // event the true predecessor.
  const lock = await SELECT.one.from(LOCK).where({ ID: LOCK_ID }).forUpdate();
  if (!lock) {
    throw new Error('The audit chain lock is missing: the database was not deployed completely');
  }
  const last = (await SELECT.one
    .from(EVENTS)
    .columns('sequence', 'hash')
    .orderBy('sequence desc')) as Pick<AuditEventRow, 'sequence' | 'hash'> | undefined;
  const head: ChainHead | undefined = last
    ? { sequence: Number(last.sequence), hash: last.hash }
    : undefined;
  // The time is taken while the lock is held, so times never run backwards along the chain on one
  // clock.
  const event = appendEvent(head, { ...entry, time: new Date().toISOString() });
  await INSERT.into(EVENTS).entries(rowFromEvent(event));
  return event;
}

/**
 * Appends an event to the audit record.
 *
 * Inside a transaction the event joins it: the change and its record commit together or not at
 * all. Outside a transaction the event is stored in a transaction of its own.
 *
 * The transaction holds the chain lock from here to its end, so record late and commit soon.
 */
export async function recordAuditEvent(entry: AuditEntry): Promise<AuditEvent> {
  const context = cds.context as { tx?: unknown } | undefined;
  if (context?.tx) return appendInCurrentTransaction(entry);
  return cds.tx(() => appendInCurrentTransaction(entry));
}

/** The audit record as the port of the core domain. */
export const auditRecorder: AuditRecorder = { record: recordAuditEvent };

/**
 * Verifies the whole audit record, reading it in portions so that its size does not matter.
 * Reads only; see `runAuditVerification` for the variant that stores and reports the outcome.
 */
export async function verifyAuditRecord(
  options: { portion?: number } = {},
): Promise<ChainVerification> {
  const { SELECT } = cds.ql;
  const portion = options.portion ?? DEFAULT_PORTION;
  let head: ChainHead | undefined;
  let count = 0;
  for (;;) {
    const rows = (await SELECT.from(EVENTS)
      .where({ sequence: { '>': head?.sequence ?? 0 } })
      .orderBy('sequence asc')
      .limit(portion)) as AuditEventRow[];
    if (rows.length === 0) break;
    let events: AuditEvent[];
    try {
      events = rows.map(eventFromRow);
    } catch {
      // A row that cannot even be read is found again, with its position, one event at a time.
      return verifyRowByRow(rows, head, count);
    }
    const result = verifyChain(events, head);
    if (!result.ok) return { ...result, verified: count + result.verified };
    head = result.head;
    count += result.count;
    if (rows.length < portion) break;
  }
  return { ok: true, count, head };
}

function verifyRowByRow(
  rows: AuditEventRow[],
  start: ChainHead | undefined,
  verifiedBefore: number,
): ChainVerification {
  let head = start;
  let verified = verifiedBefore;
  for (const row of rows) {
    let event: AuditEvent;
    try {
      event = eventFromRow(row);
    } catch {
      const sequence = Number(row.sequence);
      return {
        ok: false,
        verified,
        brokenAt: Number.isSafeInteger(sequence) ? sequence : (head?.sequence ?? 0) + 1,
        reason: 'unreadable-event',
      };
    }
    const result = verifyChain([event], head);
    if (!result.ok) return { ...result, verified };
    head = result.head;
    verified += 1;
  }
  return { ok: true, count: verified, head };
}

/** Whether the database is ready for appends: the lock row of a complete deployment exists. */
export async function auditStoreReady(): Promise<boolean> {
  const lock = await cds.ql.SELECT.one.from(LOCK).where({ ID: LOCK_ID });
  return lock !== undefined && lock !== null;
}

/** A row of `ecf.AuditVerifications`. */
export interface AuditVerificationRow {
  ID: string;
  startedAt: string;
  finishedAt: string;
  requestedBy: string;
  intact: boolean;
  verified: number;
  headSequence: number | null;
  headHash: string | null;
  brokenAt: number | null;
  reason: string | null;
}

/**
 * Verifies the audit record, stores the outcome and writes it to the log.
 *
 * The log line of an intact record names the newest event and its hash. A log system outside the
 * database thereby holds a copy of the head, which the chain alone cannot give: removing the
 * newest events leaves a shorter chain that still verifies.
 */
export async function runAuditVerification(requestedBy: string): Promise<AuditVerificationRow> {
  const { INSERT } = cds.ql;
  const startedAt = new Date().toISOString();
  const result = await verifyAuditRecord();
  const row: AuditVerificationRow = {
    ID: cds.utils.uuid(),
    startedAt,
    finishedAt: new Date().toISOString(),
    requestedBy,
    intact: result.ok,
    verified: result.ok ? result.count : result.verified,
    headSequence: result.ok ? (result.head?.sequence ?? null) : null,
    headHash: result.ok ? (result.head?.hash ?? null) : null,
    brokenAt: result.ok ? null : result.brokenAt,
    reason: result.ok ? null : result.reason,
  };
  await INSERT.into(VERIFICATIONS).entries(row);
  if (result.ok) {
    LOG.info('audit record intact', {
      verified: row.verified,
      headSequence: row.headSequence,
      headHash: row.headHash,
    });
  } else {
    LOG.error('audit record broken', {
      verified: row.verified,
      brokenAt: row.brokenAt,
      reason: row.reason,
    });
  }
  return row;
}
