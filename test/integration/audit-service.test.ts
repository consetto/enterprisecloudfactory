import cds from '@sap/cds';
import { beforeEach, describe, expect, it } from 'vitest';
import { recordAuditEvent } from '../../srv/audit/audit-store.ts';
import { as, backend, emptyAuditRecord } from './support.ts';

const { test, sql } = backend();
const { GET, POST, PATCH, DELETE } = test;

const EVENTS = '/odata/v4/audit/Events';

/** The HTTP status a request is refused with. */
async function refusal(request: Promise<unknown>): Promise<number | undefined> {
  try {
    await request;
  } catch (error) {
    return (error as { response?: { status?: number } }).response?.status;
  }
  return undefined;
}

/** One event in the record, as a step of a run leaves it. */
const recorded = () =>
  recordAuditEvent({
    actor: { kind: 'agent', id: 'requirement-review' },
    action: 'step.finished',
    subject: { type: 'run', id: 'run-1' },
    details: { findings: 2 },
  });

// Every test starts with an empty record, and puts in what it is about.
beforeEach(() => emptyAuditRecord(sql));

describe('audit service', () => {
  it('answers the liveness check without sign-in and without detail', async () => {
    const { status, data } = await GET('/health');
    expect(status).toBe(200);
    expect(data).toEqual({ status: 'UP' });
  });

  it('answers the readiness check without sign-in and without detail', async () => {
    expect((await GET('/ready')).data).toEqual({ status: 'UP' });

    // A database that was not deployed completely: the instance must not take requests.
    await sql('DELETE FROM ecf_AuditChainLock');
    try {
      await GET('/ready');
      expect.unreachable('an instance without a complete database reported ready');
    } catch (error) {
      const { response } = error as { response: { status: number; data: unknown } };
      expect(response.status).toBe(503);
      expect(response.data).toEqual({ status: 'DOWN' });
    } finally {
      await sql('INSERT INTO ecf_AuditChainLock (ID) VALUES (1)');
    }
    expect((await GET('/ready')).status).toBe(200);
  });

  it('shows the record to an auditor', async () => {
    await recorded();
    const { data } = await GET(`${EVENTS}?$orderby=sequence`, as('auditor'));
    expect(data.value).toHaveLength(1);
    // A 64-bit number travels as text in OData, so that no client rounds it.
    expect(data.value[0]).toMatchObject({
      sequence: '1',
      actorKind: 'agent',
      actorId: 'requirement-review',
      action: 'step.finished',
      subjectType: 'run',
      subjectId: 'run-1',
      details: '{"findings":2}',
    });
  });

  it('shows the record to nobody else', async () => {
    await recorded();
    expect(await refusal(GET(EVENTS))).toBe(401);
    for (const user of ['viewer', 'developer', 'reviewer', 'process-admin', 'system-admin']) {
      expect(await refusal(GET(EVENTS, as(user))), user).toBe(403);
    }
    // A user the configuration does not know cannot sign in at all.
    expect(await refusal(GET(EVENTS, as('mallory')))).toBe(401);
  });

  it('offers no way to write the record, not even to an auditor', async () => {
    const first = await recorded();
    const event = {
      sequence: 2,
      time: '2026-11-29T10:00:00.000Z',
      actorKind: 'person',
      actorId: 'auditor',
      action: 'forged',
      subjectType: 'run',
      subjectId: 'run-1',
      details: '{}',
      // An event that would continue the chain: it is the service that refuses, not the chain.
      previousHash: first.hash,
      hash: 'f'.repeat(64),
    };
    expect(await refusal(POST(EVENTS, event, as('auditor')))).toBe(405);
    expect(await refusal(PATCH(`${EVENTS}(1)`, { actorId: 'x' }, as('auditor')))).toBe(405);
    expect(await refusal(DELETE(`${EVENTS}(1)`, as('auditor')))).toBe(405);
    expect((await sql('SELECT count(*) AS n FROM ecf_AuditEvents')).rows[0].n).toBe('1');
  });

  it('verifies the record on request and keeps the outcome', async () => {
    await recorded();
    const { data } = await POST('/odata/v4/audit/verify', {}, as('auditor'));
    expect(data).toMatchObject({
      requestedBy: 'auditor',
      intact: true,
      verified: '1',
      headSequence: '1',
    });
    const list = await GET('/odata/v4/audit/Verifications', as('auditor'));
    expect(list.data.value).toHaveLength(1);
    expect(await refusal(POST('/odata/v4/audit/verify', {}, as('system-admin')))).toBe(403);
  });

  it('does not expose the internal tasks over HTTP', async () => {
    expect(await refusal(POST('/odata/v4/audit-tasks/verifyRecord', {}, as('auditor')))).toBe(404);
  });

  it('verifies the record as the system when the scheduled task fires', async () => {
    await recorded();
    const tasks = await cds.connect.to('AuditTasks');
    await tasks.emit('verifyRecord', {});
    const stored = await sql(
      "SELECT intact, verified FROM ecf_AuditVerifications WHERE requestedBy = 'system'",
    );
    expect(stored.rows).toEqual([{ intact: true, verified: '1' }]);
  });
});
