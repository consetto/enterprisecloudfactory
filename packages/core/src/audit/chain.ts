/**
 * The audit record of Enterprise Cloud Factory as a hash chain.
 *
 * Every event carries the hash of its predecessor and its own hash over a canonical form of its
 * content. Changing, removing or reordering a stored event breaks the chain from that point on,
 * and `verifyChain` reports where. The record is append-only: this module offers no way to change
 * an event (requirements GOV-05, architecture AD-15).
 */
import { createHash } from 'node:crypto';

/** A value that survives a round trip through JSON unchanged. */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { readonly [key: string]: JsonValue };

/** Who did something. An agent never appears as a person, and the system is neither. */
export interface AuditActor {
  readonly kind: 'person' | 'agent' | 'system';
  readonly id: string;
}

/** What an event is about, for example a run, a gate or a template activation. */
export interface AuditSubject {
  readonly type: string;
  readonly id: string;
}

/** The content of an event as its author supplies it. */
export interface AuditEventInput {
  /** ISO 8601 timestamp in UTC with millisecond precision, as `Date.prototype.toISOString` writes it. */
  readonly time: string;
  readonly actor: AuditActor;
  /** A stable verb in dotted form, for example `gate.decided`. */
  readonly action: string;
  readonly subject: AuditSubject;
  readonly details?: { readonly [key: string]: JsonValue };
}

/** A stored event: its content plus its place in the chain. */
export interface AuditEvent extends AuditEventInput {
  /** Starts at 1 and grows by one per event. */
  readonly sequence: number;
  /** Hash of the predecessor, or `GENESIS_HASH` for the first event. */
  readonly previousHash: string;
  /** SHA-256 over the canonical form of sequence, previous hash and content, as lowercase hex. */
  readonly hash: string;
}

/** The link an appended event needs from its predecessor. */
export type ChainHead = Pick<AuditEvent, 'sequence' | 'hash'>;

/** The predecessor hash of the first event of a chain. */
export const GENESIS_HASH = '0'.repeat(64);

/**
 * One instant has exactly one accepted text. A store may keep the time in a timestamp column and
 * must be able to write the same text again when it reads the event.
 */
const ISO_UTC_MILLIS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * Serialises a value so that equal content always yields the same text: object keys in code-point
 * order, no whitespace, and nothing that JSON would silently change. A value JSON cannot represent
 * faithfully is refused, because a hash over a lossy form would verify content that was never
 * stored.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'string':
      return JSON.stringify(value);
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) throw new TypeError(`not representable in JSON: ${value}`);
      return JSON.stringify(value);
    case 'object':
      if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
      if (Object.getPrototypeOf(value) !== Object.prototype) {
        throw new TypeError('only plain objects can be put into an audit event');
      }
      return `{${Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, member]) => `${JSON.stringify(key)}:${canonicalJson(member)}`)
        .join(',')}}`;
    default:
      throw new TypeError(`not representable in JSON: ${typeof value}`);
  }
}

function isCanonicalTime(time: unknown): boolean {
  if (typeof time !== 'string' || !ISO_UTC_MILLIS.test(time)) return false;
  const instant = new Date(time);
  // Rejects dates that do not exist, such as 30 February, which `Date` would move to March.
  return !Number.isNaN(instant.getTime()) && instant.toISOString() === time;
}

function assertInput(input: AuditEventInput): void {
  if (!isCanonicalTime(input.time)) {
    throw new TypeError(
      `time must be an ISO 8601 timestamp in UTC with milliseconds, got "${input.time}"`,
    );
  }
  if (!['person', 'agent', 'system'].includes(input.actor.kind)) {
    throw new TypeError(`unknown actor kind "${input.actor.kind}"`);
  }
  for (const [name, text] of [
    ['actor.id', input.actor.id],
    ['action', input.action],
    ['subject.type', input.subject.type],
    ['subject.id', input.subject.id],
  ] as const) {
    if (typeof text !== 'string' || text.length === 0) {
      throw new TypeError(`${name} must not be empty`);
    }
  }
}

/** The content of an event in the shape that is hashed. Optional details default to none. */
function hashedForm(sequence: number, previousHash: string, input: AuditEventInput): unknown {
  return {
    sequence,
    previousHash,
    time: input.time,
    actor: { kind: input.actor.kind, id: input.actor.id },
    action: input.action,
    subject: { type: input.subject.type, id: input.subject.id },
    details: input.details ?? {},
  };
}

/** The hash an event with this content has at this place in the chain. */
export function hashEvent(sequence: number, previousHash: string, input: AuditEventInput): string {
  return createHash('sha256')
    .update(canonicalJson(hashedForm(sequence, previousHash, input)), 'utf8')
    .digest('hex');
}

/**
 * Builds the event that follows `head`, or the first event of a chain when there is no head.
 * The caller stores the result as it is; nothing else may compute a sequence or a hash.
 */
export function appendEvent(head: ChainHead | undefined, input: AuditEventInput): AuditEvent {
  assertInput(input);
  if (head !== undefined) {
    if (!Number.isSafeInteger(head.sequence) || head.sequence < 1) {
      throw new RangeError(`head has an invalid sequence: ${head.sequence}`);
    }
    if (!SHA256_HEX.test(head.hash)) throw new TypeError('head has an invalid hash');
  }
  const sequence = head === undefined ? 1 : head.sequence + 1;
  const previousHash = head === undefined ? GENESIS_HASH : head.hash;
  const details = input.details ?? {};
  // Fail now, not at the next verification, if the details cannot be hashed faithfully.
  const hash = hashEvent(sequence, previousHash, { ...input, details });
  return {
    sequence,
    previousHash,
    hash,
    time: input.time,
    actor: { kind: input.actor.kind, id: input.actor.id },
    action: input.action,
    subject: { type: input.subject.type, id: input.subject.id },
    details,
  };
}

/** Why a chain does not verify. */
export type ChainBreak =
  | 'sequence-gap'
  | 'previous-hash-mismatch'
  | 'content-hash-mismatch'
  | 'unreadable-event';

export type ChainVerification =
  | { readonly ok: true; readonly count: number; readonly head: ChainHead | undefined }
  | {
      readonly ok: false;
      /** Number of events that verified before the break. */
      readonly verified: number;
      /** The sequence the break was found at. */
      readonly brokenAt: number;
      readonly reason: ChainBreak;
    };

/**
 * Verifies events in the order given, which must be ascending by sequence.
 *
 * Without `after`, the events must start a chain. With `after`, they must continue from that head,
 * which allows a long record to be verified in portions.
 */
export function verifyChain(events: readonly AuditEvent[], after?: ChainHead): ChainVerification {
  let expectedSequence = after === undefined ? 1 : after.sequence + 1;
  let expectedPrevious = after === undefined ? GENESIS_HASH : after.hash;
  let head: ChainHead | undefined = after;
  let verified = 0;
  for (const event of events) {
    const brokenAt = Number.isSafeInteger(event.sequence) ? event.sequence : expectedSequence;
    if (event.sequence !== expectedSequence) {
      return { ok: false, verified, brokenAt, reason: 'sequence-gap' };
    }
    if (event.previousHash !== expectedPrevious) {
      return { ok: false, verified, brokenAt, reason: 'previous-hash-mismatch' };
    }
    let actual: string;
    try {
      actual = hashEvent(event.sequence, event.previousHash, event);
    } catch {
      return { ok: false, verified, brokenAt, reason: 'unreadable-event' };
    }
    if (actual !== event.hash) {
      return { ok: false, verified, brokenAt, reason: 'content-hash-mismatch' };
    }
    head = { sequence: event.sequence, hash: event.hash };
    expectedSequence += 1;
    expectedPrevious = event.hash;
    verified += 1;
  }
  return { ok: true, count: verified, head };
}
