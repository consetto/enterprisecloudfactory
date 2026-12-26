import type { AuditEntry } from '@ecf/core';
import cds from '@sap/cds';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  recordAuditEvent,
  runAuditVerification,
  verifyAuditRecord,
} from '../../srv/audit/audit-store.ts';
import { backend, emptyAuditRecord } from './support.ts';

const { sql } = backend();

const entry = (n: number): AuditEntry => ({
  actor: { kind: 'person', id: 'reviewer@example.test' },
  action: 'gate.decided',
  subject: { type: 'run', id: `run-${n}` },
  details: { outcome: 'approved', commit: `c${n}` },
});

const storedSequences = async () =>
  (await sql('SELECT sequence FROM ecf_AuditEvents ORDER BY sequence')).rows.map((row) =>
    Number(row.sequence),
  );

/** A record of so many events, as a test finds it that is about something else. */
const filled = async (events: number) => {
  for (let n = 1; n <= events; n += 1) await recordAuditEvent(entry(n));
};

// Every test starts with an empty record, and puts in what it is about.
beforeEach(() => emptyAuditRecord(sql));

describe('audit record in PostgreSQL', () => {
  it('verifies an empty record', async () => {
    expect(await verifyAuditRecord()).toEqual({ ok: true, count: 0, head: undefined });
  });

  it('appends events as a chain', async () => {
    const before = Date.now();
    const first = await recordAuditEvent(entry(1));
    const second = await recordAuditEvent(entry(2));
    expect(first.sequence).toBe(1);
    expect(second.sequence).toBe(2);
    expect(second.previousHash).toBe(first.hash);
    // The store sets the time; a caller cannot.
    expect(Date.parse(first.time)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(second.time)).toBeGreaterThanOrEqual(Date.parse(first.time));
    expect(await verifyAuditRecord()).toEqual({
      ok: true,
      count: 2,
      head: { sequence: 2, hash: second.hash },
    });
  });

  it('stores an event together with the change it describes, or not at all', async () => {
    await filled(2);
    await expect(
      cds.tx(async () => {
        await recordAuditEvent(entry(99));
        throw new Error('the change failed');
      }),
    ).rejects.toThrow('the change failed');
    expect(await storedSequences()).toEqual([1, 2]);

    await cds.tx(async () => {
      await recordAuditEvent(entry(3));
      // Not committed yet: a second connection does not see it.
      expect(await storedSequences()).toEqual([1, 2]);
    });
    expect(await storedSequences()).toEqual([1, 2, 3]);
  });

  it('keeps one chain when many transactions append at the same time', async () => {
    const events = await Promise.all(
      Array.from({ length: 25 }, (_, n) => recordAuditEvent(entry(100 + n))),
    );
    expect(events.map((event) => event.sequence).sort((a, b) => a - b)).toEqual(
      Array.from({ length: 25 }, (_, n) => 1 + n),
    );
    expect(await verifyAuditRecord({ portion: 7 })).toMatchObject({ ok: true, count: 25 });
  });

  it('refuses in the database to change, delete or empty the record', async () => {
    await filled(3);
    await expect(
      sql("UPDATE ecf_AuditEvents SET actorId = 'x' WHERE sequence = 2"),
    ).rejects.toThrow(/append-only/);
    await expect(sql('DELETE FROM ecf_AuditEvents WHERE sequence = 2')).rejects.toThrow(
      /append-only/,
    );
    await expect(sql('TRUNCATE ecf_AuditEvents')).rejects.toThrow(/append-only/);
    const { UPDATE, DELETE } = cds.ql;
    await expect(
      UPDATE.entity('ecf.AuditEvents').set({ actorId: 'x' }).where({ sequence: 2 }),
    ).rejects.toThrow(/append-only/);
    await expect(DELETE.from('ecf.AuditEvents').where({ sequence: 2 })).rejects.toThrow(
      /append-only/,
    );
    expect(await verifyAuditRecord()).toMatchObject({ ok: true, count: 3 });
    expect(await storedSequences()).toEqual([1, 2, 3]);
  });

  it('refuses in the database an event that does not continue the chain', async () => {
    const insert = (sequence: number, previousHash: string) =>
      sql(
        `INSERT INTO ecf_AuditEvents
           (sequence, time, actorKind, actorId, action, subjectType, subjectId, details, previousHash, hash)
         VALUES (${sequence}, now(), 'person', 'x', 'forged', 'run', 'r', '{}', '${previousHash}', '${'f'.repeat(64)}')`,
      );
    await filled(3);
    const head = (await sql('SELECT hash FROM ecf_AuditEvents WHERE sequence = 3')).rows[0].hash;
    // A gap, a second event at a taken place, and a wrong predecessor.
    await expect(insert(5, head)).rejects.toThrow(/does not continue the chain/);
    await expect(insert(3, head)).rejects.toThrow(/does not continue the chain|duplicate key/);
    await expect(insert(4, '0'.repeat(64))).rejects.toThrow(/does not continue the chain/);
    expect(await storedSequences()).toEqual([1, 2, 3]);
    // What does continue it is taken: the refusals above were for the chain, not for the row.
    await insert(4, head);
    expect(await storedSequences()).toEqual([1, 2, 3, 4]);
  });

  it('stores and reports the outcome of a verification', async () => {
    await filled(3);
    const outcome = await runAuditVerification('auditor');
    expect(outcome).toMatchObject({
      requestedBy: 'auditor',
      intact: true,
      verified: 3,
      headSequence: 3,
      brokenAt: null,
      reason: null,
    });
    expect(outcome.headHash).toMatch(/^[0-9a-f]{64}$/);
    const stored = await sql('SELECT intact, verified FROM ecf_AuditVerifications');
    expect(stored.rows).toHaveLength(1);
  });

  it('finds an event that was changed behind the protection', async () => {
    await filled(14);
    // What a database owner could do: switch the protection off, change a row, switch it on again.
    await sql('ALTER TABLE ecf_AuditEvents DISABLE TRIGGER ecf_audit_events_no_change');
    await sql("UPDATE ecf_AuditEvents SET actorId = 'someone.else' WHERE sequence = 12");
    await sql('ALTER TABLE ecf_AuditEvents ENABLE TRIGGER ecf_audit_events_no_change');

    expect(await verifyAuditRecord({ portion: 5 })).toEqual({
      ok: false,
      verified: 11,
      brokenAt: 12,
      reason: 'content-hash-mismatch',
    });
    expect(await runAuditVerification('system')).toMatchObject({
      intact: false,
      verified: 11,
      brokenAt: 12,
      reason: 'content-hash-mismatch',
      headSequence: null,
    });
  });

  it('finds a removed event', async () => {
    await filled(7);
    await sql('ALTER TABLE ecf_AuditEvents DISABLE TRIGGER ecf_audit_events_no_change');
    await sql('DELETE FROM ecf_AuditEvents WHERE sequence = 5');
    await sql('ALTER TABLE ecf_AuditEvents ENABLE TRIGGER ecf_audit_events_no_change');

    expect(await verifyAuditRecord()).toEqual({
      ok: false,
      verified: 4,
      brokenAt: 6,
      reason: 'sequence-gap',
    });
  });
});
