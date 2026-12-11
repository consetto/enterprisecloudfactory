import { APPEARED, type WorkItem } from '@ecf/core';
import cds from '@sap/cds';
import { beforeEach, describe, expect, it } from 'vitest';
import { setWorkItemPort } from '../../srv/ports.ts';
import { expectWrite } from '../../srv/reading/expected-writes.ts';
import { readAllProjects, readWorkItems } from '../../srv/reading/reader.ts';
import { FakeWorkItems } from './fake-work-items.ts';
import { as, backend } from './support.ts';

const port = new FakeWorkItems();
setWorkItemPort(port);
const { test, sql } = backend();
const { POST, GET } = test;

let projectNumber = 0;
/** A project of its own for every test, connected and with nothing read yet. */
async function connectedProject(): Promise<string> {
  projectNumber += 1;
  const id = `00000000-0000-0000-0000-${String(projectNumber).padStart(12, '0')}`;
  port.projects.set(id, { id, name: `Project ${projectNumber}` });
  await POST('/odata/v4/admin/connectProject', { projectId: id }, as('administrator'));
  return id;
}

const at = (minute: number, second = 0) =>
  `2026-11-29T10:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}.000000000Z`;

function requirement(projectId: string, n: number, changes: Partial<WorkItem> = {}): WorkItem {
  return {
    kind: 'task',
    id: `${projectId.slice(0, 24)}${String(n).padStart(4, '0')}${projectId.slice(28)}`,
    projectId,
    type: 'CALMREQU',
    displayId: `3-${n}`,
    changedAt: at(0, n),
    fields: { title: `Requirement ${n}`, status: 'OPEN', approvalState: null, tags: ['ECF'] },
    ...changes,
  };
}

const rows = async (query: string) => (await sql(query)).rows;
const transitionsOf = (projectId: string) =>
  rows(
    `SELECT workItem, field, fromValue, toValue, origin FROM ecf_WorkItemTransitions
      WHERE project_ID = '${projectId}' ORDER BY detectedAt, field`,
  );
const cursor = async (projectId: string, kind = 'task') =>
  (
    await rows(
      `SELECT * FROM ecf_ReadCursors WHERE project_ID = '${projectId}' AND kind = '${kind}'`,
    )
  )[0];

beforeEach(() => {
  port.complete = true;
  port.failure = undefined;
  port.meanwhile = undefined;
  port.asked = [];
});

describe('the overview of the installation, for the page of the administrator', () => {
  it('says what the installation is connected to, and holds no key and no address of a system', async () => {
    const read = async () =>
      JSON.parse((await GET('/odata/v4/admin/installation()', as('administrator'))).data.value);
    expect(await read()).toEqual({
      // The stand-in for Cloud ALM of this file writes; no git provider, model or system is set.
      cloudAlm: { connected: true, writes: true },
      git: { connected: false, provider: null, deliveries: false },
      model: { connected: false, product: null, model: null, endpoint: null },
      systems: [],
      address: null,
      agentsStopped: false,
    });
    await POST('/odata/v4/admin/stopAgents', {}, as('administrator'));
    try {
      expect((await read()).agentsStopped).toBe(true);
    } finally {
      await POST('/odata/v4/admin/allowAgents', {}, as('administrator'));
    }
    // Only an administrator reads it.
    for (const user of ['viewer', 'contributor', 'approver', 'process-owner', 'auditor']) {
      const answer = await GET('/odata/v4/admin/installation()', {
        ...as(user),
        validateStatus: () => true,
      });
      expect(answer.status, user).toBe(403);
    }
  });
});

describe('connecting a project', () => {
  it('stores the project with a reading position per kind of work item, and who did it', async () => {
    const id = await connectedProject();
    const { data } = await GET(`/odata/v4/admin/Projects('${id}')`, as('administrator'));
    expect(data).toMatchObject({ ID: id, name: `Project ${projectNumber}`, active: true });
    expect(data.connectedBy).toBe('administrator');

    const status = await GET(
      `/odata/v4/admin/ReadingStatus?$filter=project_ID eq '${id}'&$orderby=kind`,
      as('administrator'),
    );
    expect(status.data.value).toMatchObject([
      { kind: 'feature', changedUpTo: null, baselineAt: null, revision: 0 },
      { kind: 'task', changedUpTo: null, baselineAt: null, revision: 0 },
    ]);

    const audit = await rows(
      `SELECT actorKind, actorId, action, details FROM ecf_AuditEvents WHERE subjectId = '${id}'`,
    );
    expect(audit).toEqual([
      {
        actorkind: 'person',
        actorid: 'administrator',
        action: 'project.connected',
        details: `{"again":false,"name":"Project ${projectNumber}"}`,
      },
    ]);
  });

  it('refuses a project Cloud ALM does not have, a second connection, and anyone but an administrator', async () => {
    const status = (request: Promise<unknown>) =>
      request.then(
        () => 200,
        (error: { response?: { status?: number } }) => error.response?.status,
      );
    const unknown = { projectId: '99999999-9999-9999-9999-999999999999' };
    expect(await status(POST('/odata/v4/admin/connectProject', unknown, as('administrator')))).toBe(
      404,
    );
    const id = await connectedProject();
    const again = POST('/odata/v4/admin/connectProject', { projectId: id }, as('administrator'));
    expect(await status(again)).toBe(409);
    for (const user of ['viewer', 'contributor', 'approver', 'process-owner', 'auditor']) {
      const request = POST('/odata/v4/admin/connectProject', { projectId: id }, as(user));
      expect(await status(request), user).toBe(403);
    }
    expect(await status(POST('/odata/v4/admin/connectProject', { projectId: id }))).toBe(401);
    // Nothing of the refused requests was stored or recorded.
    expect(
      await rows(`SELECT count(*) AS n FROM ecf_Projects WHERE ID = '${unknown.projectId}'`),
    ).toEqual([{ n: '0' }]);
    expect(
      await rows(`SELECT count(*) AS n FROM ecf_AuditEvents WHERE subjectId = '${id}'`),
    ).toEqual([{ n: '1' }]);
  });

  it('stops reading a disconnected project, keeps what was read, and continues when connected again', async () => {
    const id = await connectedProject();
    port.put(requirement(id, 1));
    await readWorkItems(port, id, 'task');
    await POST(`/odata/v4/admin/Projects('${id}')/disconnect`, {}, as('administrator'));

    port.asked = [];
    await readAllProjects(port);
    expect(port.asked.filter((call) => call.projectId === id)).toEqual([]);
    expect(
      await rows(`SELECT count(*) AS n FROM ecf_WorkItemStates WHERE project_ID = '${id}'`),
    ).toEqual([{ n: '1' }]);

    await POST('/odata/v4/admin/connectProject', { projectId: id }, as('administrator'));
    expect((await cursor(id)).baselineat).not.toBeNull();
    const actions = await rows(
      `SELECT action FROM ecf_AuditEvents WHERE subjectId = '${id}' ORDER BY sequence`,
    );
    expect(actions.map((row) => row.action)).toEqual([
      'project.connected',
      'project.disconnected',
      'project.connected',
    ]);
  });
});

describe('reading work items', () => {
  it('first stores what is there, without calling any of it a change', async () => {
    const id = await connectedProject();
    port.put(requirement(id, 1));
    port.put(requirement(id, 2, { fields: { title: 'Two', status: 'IN_PROGRESS', tags: [] } }));

    const result = await readWorkItems(port, id, 'task');
    expect(result).toMatchObject({
      outcome: 'stored',
      read: 2,
      changed: 2,
      transitions: 0,
      baseline: true,
      complete: true,
    });
    expect(port.asked).toEqual([{ kind: 'task', projectId: id, since: undefined }]);
    expect(await transitionsOf(id)).toEqual([]);
    const state = await cursor(id);
    expect(state.changedupto).toBe(at(0, 2));
    expect(state.baselineat).not.toBeNull();
    expect(state.revision).toBe(1);
    const stored = await rows(
      `SELECT displayId, type, fields FROM ecf_WorkItemStates WHERE project_ID = '${id}' ORDER BY displayId`,
    );
    expect(stored).toEqual([
      {
        displayid: '3-1',
        type: 'CALMREQU',
        fields: '{"status":"OPEN","tags":["ECF"],"title":"Requirement 1"}',
      },
      {
        displayid: '3-2',
        type: 'CALMREQU',
        fields: '{"status":"IN_PROGRESS","tags":[],"title":"Two"}',
      },
    ]);
  });

  it('notes each changed field once, however often the same state is read', async () => {
    const id = await connectedProject();
    port.put(requirement(id, 1));
    await readWorkItems(port, id, 'task');

    port.put(
      requirement(id, 1, {
        changedAt: at(5),
        fields: {
          title: 'Requirement 1',
          status: 'IN_PROGRESS',
          approvalState: 'READY_4_APPR',
          tags: ['ECF'],
        },
      }),
    );
    const first = await readWorkItems(port, id, 'task');
    expect(first).toMatchObject({ outcome: 'stored', changed: 1, transitions: 2, baseline: false });
    // The read reached back behind the newest change it had seen.
    expect(port.asked.at(-1)?.since).toBe('2026-11-29T09:58:01.000Z');

    const second = await readWorkItems(port, id, 'task');
    // The work item is returned again, because the read overlaps the last one; nothing changed.
    expect(second).toMatchObject({ outcome: 'stored', read: 1, changed: 0, transitions: 0 });
    expect(await transitionsOf(id)).toEqual([
      {
        workitem: expect.any(String),
        field: 'approvalState',
        fromvalue: 'null',
        tovalue: '"READY_4_APPR"',
        origin: 'external',
      },
      {
        workitem: expect.any(String),
        field: 'status',
        fromvalue: '"OPEN"',
        tovalue: '"IN_PROGRESS"',
        origin: 'external',
      },
    ]);
    expect((await cursor(id)).changedupto).toBe(at(5));
  });

  it('notes a work item created after the baseline as appeared', async () => {
    const id = await connectedProject();
    port.put(requirement(id, 1));
    await readWorkItems(port, id, 'task');
    port.put(requirement(id, 2, { changedAt: at(3) }));
    await readWorkItems(port, id, 'task');
    expect(await transitionsOf(id)).toMatchObject([
      { field: APPEARED, fromvalue: 'null', tovalue: '"CALMREQU"', origin: 'external' },
    ]);
  });

  it('finds a change that did not move the change time, as long as the work item is read', async () => {
    // Tags, comments and links do not move the change time of a task in Cloud ALM.
    const id = await connectedProject();
    port.put(requirement(id, 1));
    await readWorkItems(port, id, 'task');
    port.put(
      requirement(id, 1, {
        fields: { title: 'Requirement 1', status: 'OPEN', tags: ['ECF', 'Wave 1'] },
      }),
    );
    await readWorkItems(port, id, 'task');
    expect(await transitionsOf(id)).toMatchObject([
      { field: 'tags', fromvalue: '["ECF"]', tovalue: '["ECF","Wave 1"]' },
    ]);
  });

  it('keeps tasks and features of a project apart', async () => {
    const id = await connectedProject();
    port.put(requirement(id, 1));
    port.put({
      kind: 'feature',
      id: `${id.slice(0, 24)}9001${id.slice(28)}`,
      projectId: id,
      type: 'CALMFEAT',
      displayId: '6-1',
      changedAt: '2026-11-29T10:00:00Z',
      fields: { title: 'F', status: 'CREATED', tags: [] },
    });
    const results = (await readAllProjects(port)).filter((result) => result.projectId === id);
    expect(results.map((result) => [result.kind, result.read, result.outcome])).toEqual([
      ['task', 1, 'stored'],
      ['feature', 1, 'stored'],
    ]);
    expect((await cursor(id, 'feature')).changedupto).toBe('2026-11-29T10:00:00Z');
    expect((await cursor(id, 'task')).changedupto).toBe(at(0, 1));
  });
});

describe('changes ECF made itself', () => {
  it('are told from changes of others by the value ECF wrote', async () => {
    const id = await connectedProject();
    const item = requirement(id, 1);
    port.put(item);
    await readWorkItems(port, id, 'task');

    await expectWrite(item, 'status', 'IN_REVIEW');
    port.put({
      ...item,
      changedAt: at(1),
      fields: { ...item.fields, status: 'IN_REVIEW', tags: ['ECF', 'Urgent'] },
    });
    await readWorkItems(port, id, 'task');
    expect(await transitionsOf(id)).toMatchObject([
      { field: 'status', tovalue: '"IN_REVIEW"', origin: 'ecf' },
      // A person added a tag in the same minute: that one is not ECF's.
      { field: 'tags', origin: 'external' },
    ]);

    // The expectation is used up: when a person later sets the same status again, it is theirs.
    port.put({
      ...item,
      changedAt: at(2),
      fields: { ...item.fields, status: 'OPEN', tags: ['ECF', 'Urgent'] },
    });
    await readWorkItems(port, id, 'task');
    port.put({
      ...item,
      changedAt: at(3),
      fields: { ...item.fields, status: 'IN_REVIEW', tags: ['ECF', 'Urgent'] },
    });
    await readWorkItems(port, id, 'task');
    const origins = (await transitionsOf(id))
      .filter((row) => row.field === 'status')
      .map((row) => row.origin);
    expect(origins).toEqual(['ecf', 'external', 'external']);
  });

  it('are not assumed when the value read is another one, or the expectation is too old', async () => {
    const id = await connectedProject();
    const item = requirement(id, 1);
    port.put(item);
    await readWorkItems(port, id, 'task');

    // ECF wrote "in review", but a person set "blocked" before the next read.
    await expectWrite(item, 'status', 'IN_REVIEW');
    port.put({ ...item, changedAt: at(1), fields: { ...item.fields, status: 'BLOCKED' } });
    await readWorkItems(port, id, 'task');

    // An expectation that has run out explains nothing.
    await expectWrite(item, 'status', 'DONE', { validForMs: -1 });
    port.put({ ...item, changedAt: at(2), fields: { ...item.fields, status: 'DONE' } });
    await readWorkItems(port, id, 'task');

    expect((await transitionsOf(id)).map((row) => [row.tovalue, row.origin])).toEqual([
      ['"BLOCKED"', 'external'],
      ['"DONE"', 'external'],
    ]);
  });
});

describe('reads that go wrong', () => {
  it('note a failure of Cloud ALM, move nothing, and recover with the next read', async () => {
    const id = await connectedProject();
    port.put(requirement(id, 1));
    await readWorkItems(port, id, 'task');
    const before = await cursor(id);

    port.failure = new Error('HTTP error 503: Service Unavailable');
    const failed = await readWorkItems(port, id, 'task');
    expect(failed).toMatchObject({
      outcome: 'failed',
      error: 'Error: HTTP error 503: Service Unavailable',
    });
    await readWorkItems(port, id, 'task');
    const during = await cursor(id);
    expect(during.consecutivefailures).toBe(2);
    expect(during.lasterror).toBe('Error: HTTP error 503: Service Unavailable');
    expect(during.changedupto).toBe(before.changedupto);
    expect(during.revision).toBe(before.revision);

    port.failure = undefined;
    expect(await readWorkItems(port, id, 'task')).toMatchObject({ outcome: 'stored' });
    const after = await cursor(id);
    expect(after.consecutivefailures).toBe(0);
    expect(after.lasterror).toBeNull();
  });

  it('store all of a read or nothing of it', async () => {
    const id = await connectedProject();
    port.put(requirement(id, 1));
    await readWorkItems(port, id, 'task');

    // The second work item cannot be stored: its type is longer than the column.
    port.put(
      requirement(id, 1, {
        changedAt: at(1),
        fields: { title: 'Requirement 1', status: 'DONE', tags: ['ECF'] },
      }),
    );
    port.put(
      requirement(id, 2, { changedAt: at(2), type: 'A_TYPE_THAT_IS_FAR_TOO_LONG_TO_STORE' }),
    );
    const failed = await readWorkItems(port, id, 'task');
    expect(failed.outcome).toBe('failed');

    // The first work item of that read was not stored either, and no transition was noted.
    expect(await transitionsOf(id)).toEqual([]);
    const stored = await rows(`SELECT fields FROM ecf_WorkItemStates WHERE project_ID = '${id}'`);
    expect(stored).toEqual([
      { fields: '{"status":"OPEN","tags":["ECF"],"title":"Requirement 1"}' },
    ]);
    expect((await cursor(id)).changedupto).toBe(at(0, 1));
    expect((await cursor(id)).consecutivefailures).toBe(1);
  });

  it('do not move on when the answer was not everything at one moment', async () => {
    const id = await connectedProject();
    port.put(requirement(id, 1));
    port.complete = false;
    const first = await readWorkItems(port, id, 'task');
    expect(first).toMatchObject({ outcome: 'stored', changed: 1, baseline: true, complete: false });
    // What was read is stored, but the baseline is not finished and the position has not moved.
    expect(await cursor(id)).toMatchObject({ changedupto: null, baselineat: null, revision: 1 });

    port.complete = true;
    port.put(requirement(id, 2, { changedAt: at(1) }));
    const second = await readWorkItems(port, id, 'task');
    // Still the baseline: the work item that was missed is stored, not called a change.
    expect(second).toMatchObject({ baseline: true, changed: 1, transitions: 0 });
    expect(port.asked.at(-1)?.since).toBeUndefined();
    expect((await cursor(id)).changedupto).toBe(at(1));
    expect(await transitionsOf(id)).toEqual([]);
  });

  it('give way when another read of the same work items stored first', async () => {
    const id = await connectedProject();
    const item = requirement(id, 1);
    port.put(item);
    await readWorkItems(port, id, 'task');

    port.put({ ...item, changedAt: at(1), fields: { ...item.fields, status: 'IN_PROGRESS' } });
    // While the first read waits for Cloud ALM, a second one reads a newer state and stores it.
    let inner: Awaited<ReturnType<typeof readWorkItems>> | undefined;
    port.meanwhile = async () => {
      port.put({ ...item, changedAt: at(2), fields: { ...item.fields, status: 'DONE' } });
      inner = await readWorkItems(port, id, 'task');
    };
    const outer = await readWorkItems(port, id, 'task');

    expect(inner).toMatchObject({ outcome: 'stored', transitions: 1 });
    // The first read holds the older state. Storing it would turn "done" back into "in progress".
    expect(outer).toMatchObject({ outcome: 'gave-way', changed: 0, transitions: 0 });
    expect((await transitionsOf(id)).map((row) => row.tovalue)).toEqual(['"DONE"']);
    expect(
      (await rows(`SELECT fields FROM ecf_WorkItemStates WHERE project_ID = '${id}'`))[0].fields,
    ).toContain('"status":"DONE"');
  });

  it('refuse to read a project that is not connected', async () => {
    const result = await readWorkItems(port, '77777777-7777-7777-7777-777777777777', 'task');
    expect(result).toMatchObject({
      outcome: 'failed',
      error: expect.stringContaining('not connected'),
    });
    expect(port.asked).toEqual([]);
  });
});

describe('the scheduled reading', () => {
  it('reads every connected project through the connection of this process', async () => {
    const id = await connectedProject();
    port.put(requirement(id, 1));
    const tasks = await cds.connect.to('ReadingTasks');
    await tasks.emit('readCloudAlm', {});
    expect(port.asked.filter((call) => call.projectId === id).map((call) => call.kind)).toEqual([
      'task',
      'feature',
    ]);
    expect((await cursor(id)).baselineat).not.toBeNull();
  });
});
