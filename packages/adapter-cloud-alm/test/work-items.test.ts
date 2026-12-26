import { MockAgent } from 'undici';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CloudAlmWorkItems,
  createCloudAlmClients,
  featureFromCloudAlm,
  taskFromCloudAlm,
} from '../src/index.ts';

const API = 'https://acme.eu10.alm.cloud.sap';
const PROJECT = '11111111-1111-1111-1111-111111111111';
const OTHER_PROJECT = '22222222-2222-2222-2222-222222222222';

/** A task as the Tasks interface returns it in a list, reduced to what matters here. */
const task = (n: number, changes: Record<string, unknown> = {}) => ({
  id: `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`,
  projectId: PROJECT,
  title: `Requirement ${n}`,
  type: 'CALMREQU',
  status: 'CIPREQUOPEN',
  subStatus: 'CREATED',
  approvalState: null,
  assigneeId: null,
  assigneeName: null,
  priorityId: 30,
  parentId: null,
  releaseId: null,
  scopeId: null,
  obsolete: false,
  displayId: `3-${n}`,
  tags: ['ECF'],
  customField1: null,
  customField2: 'ecf-stage:review',
  lastChangedTimestamp: `2026-10-28T20:56:${String(n).padStart(2, '0')}.963333100Z`,
  ...changes,
});

describe('work items of Cloud ALM in the names of ECF', () => {
  it('translates a task and leaves out what ECF does not watch', () => {
    expect(taskFromCloudAlm(task(7))).toEqual({
      kind: 'task',
      id: '00000000-0000-0000-0000-000000000007',
      projectId: PROJECT,
      type: 'CALMREQU',
      displayId: '3-7',
      changedAt: '2026-10-28T20:56:07.963333100Z',
      fields: expect.objectContaining({
        title: 'Requirement 7',
        status: 'CIPREQUOPEN',
        subStatus: 'CREATED',
        approvalState: null,
        assignee: null,
        priority: 30,
        obsolete: false,
        tags: ['ECF'],
        customField2: 'ecf-stage:review',
        customField20: null,
      }),
    });
    // The name of a person is not watched: the id is enough to see that the assignee changed.
    expect(Object.keys(taskFromCloudAlm(task(7)).fields)).not.toContain('assigneeName');
  });

  it('translates a feature', () => {
    const feature = featureFromCloudAlm({
      uuid: 'e0e04d33-598b-4d0e-92eb-66791487867f',
      displayId: '6-33',
      title: 'Delivery note in two languages',
      projectId: PROJECT,
      modifiedAt: '2026-11-29T19:58:56Z',
      scopeId: null,
      statusCode: 'IN_REALIZATION',
      priorityCode: 30,
      type: 'CALMFEAT',
      responsibleId: null,
      releaseId: null,
      workstreamId: 'NTOP',
      tags: [],
    });
    expect(feature).toMatchObject({
      kind: 'feature',
      id: 'e0e04d33-598b-4d0e-92eb-66791487867f',
      type: 'CALMFEAT',
      displayId: '6-33',
      changedAt: '2026-11-29T19:58:56Z',
      fields: { status: 'IN_REALIZATION', priority: 30, workstream: 'NTOP', tags: [] },
    });
  });

  it('refuses a record it cannot read instead of storing half of it', () => {
    expect(() => taskFromCloudAlm(task(1, { id: undefined }))).toThrow(/"id" is missing/);
    expect(() => taskFromCloudAlm(task(1, { lastChangedTimestamp: 'yesterday' }))).toThrow(
      /not a time in UTC/,
    );
    expect(() => taskFromCloudAlm(task(1, { status: { code: 'x' } }))).toThrow(/cannot watch/);
    expect(() => taskFromCloudAlm(task(1, { tags: [1, 2] }))).toThrow(/cannot watch/);
    expect(() => taskFromCloudAlm('<html>')).toThrow(/not an object/);
  });
});

describe('reading changed work items', () => {
  let agent: MockAgent;
  let port: CloudAlmWorkItems;

  beforeEach(() => {
    agent = new MockAgent();
    agent.disableNetConnect();
    agent
      .get('https://acme.authentication.eu10.hana.ondemand.com')
      .intercept({ path: '/oauth/token', method: 'POST' })
      .reply(200, { access_token: 'tok', expires_in: 3600 })
      .persist();
    const clients = createCloudAlmClients(
      { tenant: 'acme', region: 'eu10', clientId: 'id', clientSecret: 'secret' },
      { dispatcher: agent },
    );
    port = new CloudAlmWorkItems(clients, { pageSize: 2 });
  });

  afterEach(async () => {
    // A leftover answer is a request the code did not make. The token answer may stay unused: a
    // read that is refused before anything is sent asks for no token either.
    const unused = agent.pendingInterceptors().filter((answer) => answer.path !== '/oauth/token');
    expect(unused.map((answer) => answer.path)).toEqual([]);
    await agent.close();
  });

  const tasksPage = (offset: number, since: string | undefined, rows: unknown[]) =>
    agent
      .get(API)
      .intercept({
        path:
          `/api/calm-tasks/v1/tasks?projectId=${PROJECT}` +
          (since ? `&lastChangedTimestamp=${encodeURIComponent(`gt:${since}`)}` : '') +
          `&limit=2&offset=${offset}`,
      })
      .reply(200, rows);

  it('asks for the tasks of the project changed after the given time', async () => {
    const since = '2026-10-28T20:00:00.000Z';
    tasksPage(0, since, [task(1)]);
    const read = await port.readChanged('task', PROJECT, since);
    expect(read.complete).toBe(true);
    expect(read.items.map((item) => item.displayId)).toEqual(['3-1']);
  });

  it('reads several pages twice and accepts them when both passes agree', async () => {
    for (let pass = 0; pass < 2; pass++) {
      tasksPage(0, undefined, [task(1), task(2)]);
      tasksPage(2, undefined, [task(3)]);
    }
    const read = await port.readChanged('task', PROJECT);
    expect(read.complete).toBe(true);
    expect(read.items.map((item) => item.displayId).sort()).toEqual(['3-1', '3-2', '3-3']);
  });

  it('reads again when a work item changed between the pages', async () => {
    // First pass: task 2 is on page one. It changes; in the second and third pass both agree.
    tasksPage(0, undefined, [task(1), task(2)]);
    tasksPage(2, undefined, [task(3)]);
    const changed = task(2, { status: 'CIPREQUINP', lastChangedTimestamp: '2026-10-28T21:00:00Z' });
    for (let pass = 0; pass < 2; pass++) {
      tasksPage(0, undefined, [task(1), task(3)]);
      tasksPage(2, undefined, [changed]);
    }
    const read = await port.readChanged('task', PROJECT);
    expect(read.complete).toBe(true);
    expect(read.items.find((item) => item.displayId === '3-2')?.fields.status).toBe('CIPREQUINP');
  });

  it('says so when the passes never agree, and still returns what it read', async () => {
    for (let pass = 0; pass < 3; pass++) {
      tasksPage(0, undefined, [task(1), task(2)]);
      tasksPage(2, undefined, [task(3, { lastChangedTimestamp: `2026-10-28T21:00:0${pass}Z` })]);
    }
    const read = await port.readChanged('task', PROJECT);
    expect(read.complete).toBe(false);
    expect(read.items).toHaveLength(3);
  });

  it('returns a work item once when a page boundary moved it into two pages', async () => {
    for (let pass = 0; pass < 2; pass++) {
      tasksPage(0, undefined, [task(1), task(2)]);
      tasksPage(2, undefined, [task(2), task(3)]);
      tasksPage(4, undefined, []);
    }
    const read = await port.readChanged('task', PROJECT);
    expect(read.items).toHaveLength(3);
  });

  it('goes on behind the rows that came when Cloud ALM gives fewer than it was asked for', async () => {
    // Asked for 100 a page, the interface gives 60 at most: a page that is not full is not
    // the last one then, and the next starts where this one ended.
    const capped = new CloudAlmWorkItems(
      createCloudAlmClients(
        { tenant: 'acme', region: 'eu10', clientId: 'id', clientSecret: 'secret' },
        { dispatcher: agent },
      ),
      { pageSize: 100 },
    );
    const rows = Array.from({ length: 130 }, (_, n) =>
      task(n + 1, { lastChangedTimestamp: `2026-10-28T20:${String(n % 60).padStart(2, '0')}:00Z` }),
    );
    const asked: number[] = [];
    agent
      .get(API)
      .intercept({ path: (path) => path.startsWith('/api/calm-tasks/v1/tasks?') })
      .reply(200, (request) => {
        const offset = Number(new URL(String(request.path), API).searchParams.get('offset'));
        asked.push(offset);
        return rows.slice(offset, offset + 60);
      })
      .times(6);
    const read = await capped.readChanged('task', PROJECT);
    expect(asked).toEqual([0, 60, 120, 0, 60, 120]);
    expect(read.complete).toBe(true);
    expect(read.items).toHaveLength(130);
  });

  it('ends with an error when Cloud ALM returns the same rows wherever it is asked to start', async () => {
    tasksPage(0, undefined, [task(1), task(2)]);
    tasksPage(2, undefined, [task(1), task(2)]);
    await expect(port.readChanged('task', PROJECT)).rejects.toThrow(
      'holds nothing the pages before did not hold',
    );
  });

  it('takes a link to a next page of features for more, whatever the number of rows', async () => {
    const feature = (n: number) => ({
      uuid: `e0e04d33-598b-4d0e-92eb-${String(n).padStart(12, '0')}`,
      displayId: `6-${n}`,
      title: 'F',
      projectId: PROJECT,
      modifiedAt: `2026-11-29T19:58:0${n}Z`,
      statusCode: 'CREATED',
      type: 'CALMFEAT',
      tags: [],
    });
    const skips: string[] = [];
    agent
      .get(API)
      .intercept({ path: (path) => path.startsWith('/api/calm-features/v1/Features?') })
      .reply(200, (request) => {
        const skip = new URL(String(request.path), API).searchParams.get('$skip') ?? '';
        skips.push(skip);
        return skip === '0'
          ? { value: [feature(1)], '@nextLink': 'Features?$skiptoken=1' }
          : { value: [feature(2)] };
      })
      .times(4);
    const read = await port.readChanged('feature', PROJECT);
    expect(skips).toEqual(['0', '1', '0', '1']);
    expect(read.items.map((item) => item.displayId)).toEqual(['6-1', '6-2']);
    expect(read.complete).toBe(true);
  });

  it('leaves out a record it cannot read, names it, and gives the others', async () => {
    const bad = task(2, { customField3: { nested: 'the text of a person' } });
    tasksPage(0, undefined, [task(1), bad]);
    tasksPage(2, undefined, [task(3), { ...task(4), type: undefined }]);
    tasksPage(4, undefined, []);
    tasksPage(0, undefined, [task(1), bad]);
    tasksPage(2, undefined, [task(3), { ...task(4), type: undefined }]);
    tasksPage(4, undefined, []);
    const read = await port.readChanged('task', PROJECT);
    expect(read.items.map((item) => item.displayId)).toEqual(['3-1', '3-3']);
    // The two passes agree on what could be read. The key and the field are named, and
    // nothing of what the record says.
    expect(read.complete).toBe(true);
    expect(read.unreadable).toEqual([
      'task 00000000-0000-0000-0000-000000000002: field "customField3" has a value ECF cannot watch',
      'task 00000000-0000-0000-0000-000000000004: "type" is missing',
    ]);
    // An answer without such a record has no list of them.
    tasksPage(0, undefined, [task(1)]);
    expect(await port.readChanged('task', PROJECT)).toEqual({
      items: [expect.objectContaining({ displayId: '3-1' })],
      complete: true,
    });
  });

  it('lists the projects Cloud ALM shows, by name, and leaves out what has no id of one', async () => {
    agent
      .get(API)
      .intercept({ path: '/api/calm-projects/v1/projects' })
      .reply(200, [
        { id: OTHER_PROJECT, name: 'Rollout' },
        { id: PROJECT, name: ' Finance ' },
        { id: '33333333-3333-3333-3333-333333333333' },
        { id: 'no id', name: 'x' },
        null,
      ]);
    expect(await port.listProjects()).toEqual([
      // A project without a name is shown by its id.
      { id: '33333333-3333-3333-3333-333333333333', name: '33333333-3333-3333-3333-333333333333' },
      { id: PROJECT, name: 'Finance' },
      { id: OTHER_PROJECT, name: 'Rollout' },
    ]);
    agent.get(API).intercept({ path: '/api/calm-projects/v1/projects' }).reply(200, { value: [] });
    await expect(port.listProjects()).rejects.toThrow('did not return a list of projects');
  });

  it('asks for the features of the project in a fixed order', async () => {
    const since = '2026-11-29T19:00:00Z';
    agent
      .get(API)
      .intercept({
        path: (path) => {
          const url = new URL(path, API);
          return (
            url.pathname === '/api/calm-features/v1/Features' &&
            url.searchParams.get('$filter') ===
              `projectId eq ${PROJECT} and modifiedAt gt ${since}` &&
            url.searchParams.get('$orderby') === 'modifiedAt asc,uuid asc' &&
            url.searchParams.get('$top') === '2' &&
            url.searchParams.get('$skip') === '0' &&
            (url.searchParams.get('$select') ?? '').split(',').includes('statusCode')
          );
        },
      })
      .reply(200, {
        value: [
          {
            uuid: 'e0e04d33-598b-4d0e-92eb-66791487867f',
            displayId: '6-33',
            title: 'F',
            projectId: PROJECT,
            modifiedAt: '2026-11-29T19:58:56Z',
            statusCode: 'CREATED',
            priorityCode: 30,
            type: 'CALMFEAT',
            tags: [],
          },
        ],
      });
    const read = await port.readChanged('feature', PROJECT, since);
    expect(read).toMatchObject({ complete: true, items: [{ kind: 'feature', displayId: '6-33' }] });
  });

  it('refuses a work item of another project than the one it asked for', async () => {
    tasksPage(0, undefined, [task(1, { projectId: OTHER_PROJECT })]);
    await expect(port.readChanged('task', PROJECT)).rejects.toThrow(/another project/);
  });

  it('refuses an answer that is no list', async () => {
    tasksPage(0, undefined, { error: 'x' } as never);
    await expect(port.readChanged('task', PROJECT)).rejects.toThrow(/list of tasks/);
  });

  it('sends nothing for a project id or a time that is not one', async () => {
    // No answer is announced: a request that left would fail differently.
    await expect(port.readChanged('task', `${PROJECT}&type=CALMDEF`)).rejects.toThrow(TypeError);
    await expect(port.readChanged('feature', "x' or 1 eq 1")).rejects.toThrow(TypeError);
    await expect(port.readChanged('feature', PROJECT, '2026 or 1 eq 1')).rejects.toThrow(TypeError);
    expect(await port.findProject('../tasks')).toBeUndefined();
  });

  it('finds a project, and reports one it cannot see as not there', async () => {
    const projects = agent.get(API);
    projects
      .intercept({ path: `/api/calm-projects/v1/projects/${PROJECT}` })
      .reply(200, { id: PROJECT, name: 'Rollout' });
    projects.intercept({ path: `/api/calm-projects/v1/projects/${OTHER_PROJECT}` }).reply(404, '');
    expect(await port.findProject(PROJECT)).toEqual({ id: PROJECT, name: 'Rollout' });
    expect(await port.findProject(OTHER_PROJECT)).toBeUndefined();
  });

  it('reads the people of the teams of a project, each once, whatever their role', async () => {
    const TEAM = '33333333-3333-3333-3333-333333333333';
    const SECOND = '44444444-4444-4444-4444-444444444444';
    const projects = agent.get(API);
    projects.intercept({ path: `/api/calm-projects/v1/projects/${PROJECT}/teams` }).reply(200, [
      { id: TEAM, name: 'Default', isDefault: true },
      { id: SECOND, name: 'Extern', isDefault: false },
      { id: '../tasks', name: 'no id' },
    ]);
    projects.intercept({ path: `/api/calm-projects/v1/teams/${TEAM}/roles` }).reply(200, [
      {
        roleId: 'r1',
        roleName: 'Project Lead',
        members: [{ userId: 'Ada@Example.com', userEmail: 'Ada@Example.com' }],
      },
      {
        roleId: 'r2',
        roleName: 'Developer',
        members: [
          { userId: 'ada@example.com', userEmail: 'ada@example.com' },
          { userId: 'P000123', userEmail: ' Ben@example.com ' },
          { userId: 'cleo@example.com' },
          { userId: 'P000999' },
        ],
      },
      { roleId: 'r3', roleName: 'Tester', members: [] },
    ]);
    projects
      .intercept({ path: `/api/calm-projects/v1/teams/${SECOND}/roles` })
      .reply(200, [{ roleId: 'r1', members: [{ userEmail: 'dora@example.org' }] }]);
    expect(await port.teamOf(PROJECT)).toEqual([
      'ada@example.com',
      'ben@example.com',
      'cleo@example.com',
      'dora@example.org',
    ]);
  });

  it('does not take a team it could not read for an empty one', async () => {
    const projects = agent.get(API);
    projects
      .intercept({ path: `/api/calm-projects/v1/projects/${OTHER_PROJECT}/teams` })
      .reply(403, '');
    await expect(port.teamOf(OTHER_PROJECT)).rejects.toThrow();
    await expect(port.teamOf('../tasks')).rejects.toThrow(TypeError);
  });
});

describe('what a work item is for process templates', () => {
  const items = new CloudAlmWorkItems({} as never);

  it('takes a task of the requirement type for a requirement, and no other task', () => {
    expect(items.objectOf('task', 'CALMREQU')).toBe('requirement');
    for (const type of ['CALMUS', 'CALMDEF', 'CALMTASK', 'calmrequ', '']) {
      expect(items.objectOf('task', type), type).toBeUndefined();
    }
  });

  it('takes every feature for a feature', () => {
    expect(items.objectOf('feature', 'anything')).toBe('feature');
  });
});
