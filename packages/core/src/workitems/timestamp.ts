/**
 * Change times as Cloud ALM writes them.
 *
 * Cloud ALM gives times in UTC with a varying number of fraction digits: seconds for a feature,
 * nanoseconds for a task. They are kept as the text Cloud ALM sent, because that text goes back
 * into the next filter, and compared here without losing the digits a `Date` cannot hold.
 */

const TIMESTAMP = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z$/;

interface Instant {
  seconds: number;
  nanos: number;
}

function parse(timestamp: string): Instant {
  const match = TIMESTAMP.exec(timestamp);
  const seconds = match ? Date.parse(`${match[1]}Z`) / 1000 : Number.NaN;
  // A day no month has, the 30th of February, is read by the platform as a day of the next
  // month: a time is one only when it is written back as it came.
  if (
    !match ||
    Number.isNaN(seconds) ||
    new Date(seconds * 1000).toISOString().slice(0, 19) !== match[1]
  ) {
    throw new TypeError(`not a UTC timestamp as Cloud ALM writes it: "${timestamp}"`);
  }
  return { seconds, nanos: Number((match[2] ?? '').padEnd(9, '0')) };
}

/** Whether a text is a change time this module can compare. */
export function isTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    parse(value);
    return true;
  } catch {
    return false;
  }
}

/** Negative when `a` is earlier than `b`, positive when later, zero when they are the same instant. */
export function compareTimestamps(a: string, b: string): number {
  const first = parse(a);
  const second = parse(b);
  return first.seconds - second.seconds || first.nanos - second.nanos;
}

/** The later of two change times; an absent one loses. */
export function laterTimestamp(a: string | undefined, b: string | undefined): string | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return compareTimestamps(a, b) >= 0 ? a : b;
}

/**
 * A time the given number of milliseconds before a change time, for a filter that reads a little
 * further back than the newest change seen. Whole milliseconds are enough for such a bound.
 */
export function timestampBefore(timestamp: string, milliseconds: number): string {
  const { seconds, nanos } = parse(timestamp);
  return new Date(seconds * 1000 + Math.floor(nanos / 1_000_000) - milliseconds).toISOString();
}
