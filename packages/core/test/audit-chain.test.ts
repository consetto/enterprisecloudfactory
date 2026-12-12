import { describe, expect, it } from 'vitest';
import {
  type AuditEvent,
  type AuditEventInput,
  appendEvent,
  canonicalJson,
  GENESIS_HASH,
  hashEvent,
  verifyChain,
} from '../src/index.ts';

const input = (n: number, details?: AuditEventInput['details']): AuditEventInput => ({
  time: `2026-11-29T10:00:${String(n).padStart(2, '0')}.000Z`,
  actor: { kind: 'person', id: 'reviewer@example.test' },
  action: 'gate.decided',
  subject: { type: 'run', id: `run-${n}` },
  ...(details === undefined ? {} : { details }),
});

function chain(length: number): AuditEvent[] {
  const events: AuditEvent[] = [];
  for (let n = 1; n <= length; n++) {
    events.push(appendEvent(events.at(-1), input(n, { outcome: 'approved', commit: `c${n}` })));
  }
  return events;
}

describe('canonicalJson', () => {
  it('does not depend on the order in which keys were written', () => {
    expect(canonicalJson({ b: 1, a: { d: [1, 2], c: null } })).toBe(
      canonicalJson({ a: { c: null, d: [1, 2] }, b: 1 }),
    );
    expect(canonicalJson({ b: 1, a: true })).toBe('{"a":true,"b":1}');
  });

  it('keeps the order of arrays, which carries meaning', () => {
    expect(canonicalJson([2, 1])).not.toBe(canonicalJson([1, 2]));
  });

  it('refuses values that JSON would change silently', () => {
    expect(() => canonicalJson({ a: Number.NaN })).toThrow(TypeError);
    expect(() => canonicalJson({ a: Number.POSITIVE_INFINITY })).toThrow(TypeError);
    expect(() => canonicalJson({ a: undefined })).toThrow(TypeError);
    expect(() => canonicalJson({ a: new Date(0) })).toThrow(TypeError);
    expect(() => canonicalJson({ a: () => 1 })).toThrow(TypeError);
  });

  it('escapes text the way JSON does', () => {
    expect(canonicalJson('a"b\n')).toBe('"a\\"b\\n"');
  });
});

describe('appendEvent', () => {
  it('starts a chain at sequence 1 on the genesis hash', () => {
    const first = appendEvent(undefined, input(1));
    expect(first.sequence).toBe(1);
    expect(first.previousHash).toBe(GENESIS_HASH);
    expect(first.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(first.details).toEqual({});
  });

  it('links each event to its predecessor', () => {
    const [a, b, c] = chain(3) as [AuditEvent, AuditEvent, AuditEvent];
    expect(b.sequence).toBe(2);
    expect(b.previousHash).toBe(a.hash);
    expect(c.previousHash).toBe(b.hash);
  });

  it('gives the same content a different hash at a different place', () => {
    const same = input(1);
    const first = appendEvent(undefined, same);
    const second = appendEvent(first, same);
    expect(second.hash).not.toBe(first.hash);
  });

  it('hashes absent details like empty details', () => {
    expect(hashEvent(1, GENESIS_HASH, input(1))).toBe(hashEvent(1, GENESIS_HASH, input(1, {})));
  });

  it('refuses content it could not verify later', () => {
    expect(() => appendEvent(undefined, { ...input(1), time: '29.11.2026 10:00' })).toThrow(
      TypeError,
    );
    for (const time of [
      '2026-11-29T10:00:00+01:00',
      '2026-11-29T10:00:00Z',
      '2026-11-29T10:00:00.0000000Z',
      '2026-02-30T10:00:00.000Z',
    ]) {
      expect(() => appendEvent(undefined, { ...input(1), time }), time).toThrow(TypeError);
    }
    expect(() => appendEvent(undefined, { ...input(1), action: '' })).toThrow(TypeError);
    expect(() =>
      appendEvent(undefined, { ...input(1), actor: { kind: 'person', id: '' } }),
    ).toThrow(TypeError);
    expect(() => appendEvent(undefined, input(1, { n: Number.NaN } as never))).toThrow(TypeError);
  });

  it('refuses a head that cannot be a stored event', () => {
    expect(() => appendEvent({ sequence: 0, hash: GENESIS_HASH }, input(1))).toThrow(RangeError);
    expect(() => appendEvent({ sequence: 1, hash: 'abc' }, input(1))).toThrow(TypeError);
  });
});

describe('verifyChain', () => {
  it('accepts an empty record and an intact chain', () => {
    expect(verifyChain([])).toEqual({ ok: true, count: 0, head: undefined });
    const events = chain(5);
    const last = events[4] as AuditEvent;
    expect(verifyChain(events)).toEqual({
      ok: true,
      count: 5,
      head: { sequence: 5, hash: last.hash },
    });
  });

  it('verifies a long record in portions', () => {
    const events = chain(6);
    const firstPart = verifyChain(events.slice(0, 3));
    expect(firstPart.ok).toBe(true);
    if (!firstPart.ok) return;
    expect(verifyChain(events.slice(3), firstPart.head)).toMatchObject({ ok: true, count: 3 });
  });

  it('finds changed content', () => {
    const events = chain(4);
    const tampered = events.map((event) =>
      event.sequence === 3 ? { ...event, details: { outcome: 'rejected', commit: 'c3' } } : event,
    );
    expect(verifyChain(tampered)).toEqual({
      ok: false,
      verified: 2,
      brokenAt: 3,
      reason: 'content-hash-mismatch',
    });
  });

  it('finds a changed actor even when the hash was recomputed for that event alone', () => {
    const events = chain(4);
    const second = events[1] as AuditEvent;
    const forgedInput = { ...second, actor: { kind: 'person' as const, id: 'someone.else' } };
    const forged = { ...forgedInput, hash: hashEvent(2, second.previousHash, forgedInput) };
    const tampered = events.map((event) => (event.sequence === 2 ? forged : event));
    expect(verifyChain(tampered)).toEqual({
      ok: false,
      verified: 2,
      brokenAt: 3,
      reason: 'previous-hash-mismatch',
    });
  });

  it('finds a removed event', () => {
    const events = chain(4).filter((event) => event.sequence !== 2);
    expect(verifyChain(events)).toMatchObject({ ok: false, brokenAt: 3, reason: 'sequence-gap' });
  });

  it('finds reordered events', () => {
    const [a, b, c] = chain(3) as [AuditEvent, AuditEvent, AuditEvent];
    expect(verifyChain([a, c, b])).toMatchObject({
      ok: false,
      verified: 1,
      reason: 'sequence-gap',
    });
  });

  it('finds a record that does not start at the beginning', () => {
    expect(verifyChain(chain(3).slice(1))).toMatchObject({ ok: false, reason: 'sequence-gap' });
  });

  it('reports an event whose content cannot be hashed', () => {
    const events = chain(2);
    const broken = { ...(events[1] as AuditEvent), details: { n: Number.NaN } as never };
    expect(verifyChain([events[0] as AuditEvent, broken])).toMatchObject({
      ok: false,
      brokenAt: 2,
      reason: 'unreadable-event',
    });
  });
});
