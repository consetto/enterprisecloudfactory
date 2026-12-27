/**
 * Who reaches which project (requirements NFR-01, D30).
 *
 * Two projects, each with one row in every table the run service shows. The rows are made from
 * the model, so that an entity added later is tried as well: until someone says which project
 * its rows belong to, the service refuses to show it, and this test fails.
 */
import { randomUUID } from 'node:crypto';
import type { GitProviderPort } from '@ecf/core';
import cds from '@sap/cds';
import { beforeAll, describe, expect, it } from 'vitest';
import { FIXED_LISTS, READ_RULES, readTeam, readTeams } from '../../srv/access/project-access.ts';
import { forgetOpenPullRequests } from '../../srv/git/pull-requests.ts';
import { setGitProvider, setWorkItemPort } from '../../srv/ports.ts';
import { FakeWorkItems } from './fake-work-items.ts';
import { as, backend } from './support.ts';

const port = new FakeWorkItems();
setWorkItemPort(port);
// A git provider that only notes that it was asked for a repository.
const askedOfGit: string[] = [];
setGitProvider({
  label: 'Git for tests',
  capabilities: { checkRuns: true, protection: true, appIdentity: true },
  repository(name: string) {
    askedOfGit.push(name);
    throw new Error('The git provider was asked.');
  },
} as unknown as GitProviderPort);

const { test, sql } = backend({
  checkedAccess: true,
  users: {
    // In the team of project A. The sign-in writes the address in its own case.
    ada: { roles: ['Developer'], attr: { email: 'Ada@Example.com' } },
    // In the team of project B.
    ben: { roles: ['Developer', 'RequirementEngineer'], attr: { email: 'ben@example.com' } },
    // In no team, with every role but the system admin's.
    cleo: {
      roles: ['Viewer', 'RequirementEngineer', 'Developer', 'Reviewer', 'ProcessAdmin', 'Auditor'],
      attr: { email: 'cleo@example.com' },
    },
    // A sign-in that gives no address.
    dora: { roles: ['Viewer'] },
  },
});
const { GET, POST } = test;
const ADMIN = '/odata/v4/admin';
const RUNS = '/odata/v4/run';
const NOT_THERE = 'ECF has nothing of that name, or you do not reach the project it belongs to.';

interface Seeded {
  project: string;
  run: string;
  requirement: string;
  feature: string;
  invocation: string;
}
const A: Seeded = {
  project: '00000000-0000-0000-00aa-000000000001',
  run: randomUUID(),
  requirement: randomUUID(),
  feature: randomUUID(),
  invocation: randomUUID(),
};
const B: Seeded = {
  project: '00000000-0000-0000-00bb-000000000002',
  run: randomUUID(),
  requirement: randomUUID(),
  feature: randomUUID(),
  invocation: randomUUID(),
};
/** Everything a row of a project can name to say where it belongs. */
const namesOf = (seeded: Seeded) => new Set(Object.values(seeded));

interface Element {
  type?: string;
  key?: boolean;
  notNull?: boolean;
  virtual?: boolean;
  isAssociation?: boolean;
}
const definitions = () =>
  cds.model?.definitions as unknown as Record<
    string,
    { kind: string; elements: Record<string, Element>; actions?: Record<string, { kind: string }> }
  >;

/** A row with every column a table demands, and the columns given. */
function row(entity: string, tag: string, given: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const [name, element] of Object.entries(definitions()[entity]?.elements ?? {})) {
    if (element.isAssociation || element.virtual || !(element.key || element.notNull)) continue;
    out[name] =
      element.type === 'cds.UUID'
        ? randomUUID()
        : element.type === 'cds.Integer' || element.type === 'cds.Decimal'
          ? 1
          : element.type === 'cds.Boolean'
            ? false
            : element.type === 'cds.Timestamp'
              ? '2026-12-21T10:00:00.000Z'
              : element.type === 'cds.LargeString'
                ? '{}'
                : tag;
  }
  return { ...out, ...given };
}

/** One row for a project in every table behind the run service. */
async function seed(seeded: Seeded, tag: string) {
  const run = { run_ID: seeded.run };
  const rows: [string, Record<string, unknown>][] = [
    [
      'ecf.WorkItemStates',
      {
        kind: 'task',
        ID: seeded.requirement,
        project_ID: seeded.project,
        type: 'CALMREQU',
        displayId: `3-${tag}`,
        fields: JSON.stringify({ title: `Requirement ${tag}`, status: 'CIPREQUINP', tags: [] }),
      },
    ],
    [
      'ecf.WorkItemStates',
      {
        kind: 'feature',
        ID: seeded.feature,
        project_ID: seeded.project,
        type: 'CALMFEAT',
        displayId: `6-${tag}`,
        fields: JSON.stringify({ title: `Feature ${tag}`, status: 'IN_REALIZATION', tags: [] }),
      },
    ],
    [
      'ecf.Runs',
      {
        ID: seeded.run,
        project_ID: seeded.project,
        kind: 'task',
        workItem: seeded.requirement,
        displayId: `3-${tag}`,
        status: 'failed',
        stage: 'review',
        steeredBy: 'Developer',
        // Who can retry the failed step: what the lists and the notifications go by.
        askedOf: 'Developer',
        state: JSON.stringify({ stage: 'review', rounds: {}, waiting: null }),
      },
    ],
    ['ecf.StageInstances', run],
    ['ecf.StepExecutions', { ...run, state: 'failed' }],
    ['ecf.RunEvents', run],
    ['ecf.Decisions', run],
    [
      'ecf.WorkItemTransitions',
      { kind: 'task', workItem: seeded.requirement, project_ID: seeded.project },
    ],
    ['ecf.RunPullRequests', { ...run, repository: `acme/${tag}`, state: 'open' }],
    ['ecf.RunPullRequestsPast', { ...run, repository: `acme/${tag}`, number: 2 }],
    ['ecf.RunFeatures', { ...run, feature: seeded.feature }],
    ['ecf.RunnerJobs', run],
    ['ecf.AgentInvocations', { ...run, ID: seeded.invocation }],
    ['ecf.AgentToolCalls', { invocation_ID: seeded.invocation }],
    ['ecf.Artifacts', run],
    ['ecf.Deployments', run],
    ['ecf.DeployedObjects', run],
    ['ecf.Publications', { ...run, workItemKind: 'task', workItem: seeded.requirement }],
    ['ecf.OpenPullRequests', { project_ID: seeded.project }],
    ['ecf.WorkItemTransports', { kind: 'task', workItem: seeded.requirement }],
  ];
  await cds.tx(async () => {
    for (const [entity, given] of rows) {
      await cds.ql.INSERT.into(entity).entries(row(entity, tag, given));
    }
  });
}

/** Rows that are reached only over the row they belong to, with the address they are read at. */
const OVER: Record<string, string> = { AgentToolCalls: 'AgentCalls?$expand=toolCalls' };

/** The entities of the run service that hold rows of projects: all but the fixed lists. */
const entitySets = () =>
  Object.entries(definitions())
    .filter(([name, definition]) => name.startsWith('RunService.') && definition.kind === 'entity')
    .map(([name]) => name.slice('RunService.'.length))
    .filter((name) => !FIXED_LISTS.has(name))
    .sort();

/** The rows of an entity set as a person gets them. */
const rowsOf = async (set: string, user: string): Promise<Record<string, unknown>[]> => {
  const over = OVER[set];
  if (over === undefined) return (await GET(`${RUNS}/${set}`, as(user))).data.value;
  // Not an address of its own: read with the rows it hangs on.
  const parents = (await GET(`${RUNS}/${over}`, as(user))).data.value as Record<
    string,
    Record<string, unknown>[]
  >[];
  return parents.flatMap((parent) => parent.toolCalls ?? []);
};

/** How a request was refused. */
const refused = async (request: Promise<unknown>) => {
  try {
    await request;
    return { status: 200, message: '' };
  } catch (error) {
    const response = (
      error as { response?: { status: number; data?: { error?: { message?: string } } } }
    ).response;
    return { status: response?.status ?? 0, message: response?.data?.error?.message ?? '' };
  }
};

const access = async (project: string) =>
  (await GET(`${ADMIN}/Projects('${project}')/access()`, as('system-admin'))).data.value as {
    person: string;
    team: boolean;
    decided: string | null;
    reaches: boolean;
  }[];
const decide = (project: string, what: string, person: string) =>
  POST(`${ADMIN}/Projects('${project}')/${what}`, { person }, as('system-admin'));

beforeAll(async () => {
  port.projects.set(A.project, { id: A.project, name: 'Project A' });
  port.projects.set(B.project, { id: B.project, name: 'Project B' });
  port.teams.set(A.project, ['ada@example.com', 'lead@example.com']);
  port.teams.set(B.project, ['Ben@Example.com']);
  // Connecting a project reads its team at once.
  await POST(`${ADMIN}/connectProject`, { projectId: A.project }, as('system-admin'));
  await POST(`${ADMIN}/connectProject`, { projectId: B.project }, as('system-admin'));
  await seed(A, 'a');
  await seed(B, 'b');
});

describe('what the run service shows', () => {
  it('knows for every entity which project a row belongs to', () => {
    expect(entitySets().filter((set) => READ_RULES[set] === undefined)).toEqual([]);
    expect(entitySets().length).toBeGreaterThan(20);
  });

  it('opens to everyone only the fixed lists, which are in no table and name no project', async () => {
    for (const list of FIXED_LISTS) {
      // Not stored: nothing of a project can get into them.
      expect(
        (definitions()[`RunService.${list}`] as unknown as Record<string, unknown>)[
          '@cds.persistence.skip'
        ],
        list,
      ).toBe(true);
      const rows = await rowsOf(list, 'cleo');
      expect(rows.length, list).toBeGreaterThan(0);
      expect(
        rows.every((entry) => ['code,name', 'name'].includes(Object.keys(entry).sort().join())),
        list,
      ).toBe(true);
      expect(await rowsOf(list, 'dora'), list).toEqual(rows);
    }
    expect(await rowsOf('WorkItemKinds', 'ada')).toEqual([
      { code: 'task', name: 'Requirement' },
      { code: 'feature', name: 'Feature' },
    ]);
    expect((await GET(`${RUNS}/SystemRoles('sandbox')`, as('ada'))).data).toMatchObject({
      code: 'sandbox',
      name: 'Sandbox',
    });
    // What a value help asks of a list: a part of a name, a count, a page.
    const states = async (query: string) =>
      (await GET(`${RUNS}/RunStates?${query}`, as('ada'))).data as {
        '@odata.count'?: number;
        value: { name: string }[];
      };
    expect((await states('$search=wait')).value.map((state) => state.name)).toEqual([
      'Waits to be started',
      'Waits for approval',
      'Waits for a change',
    ]);
    expect(
      (await states("$filter=contains(name,'work') or name eq 'Done'")).value.map(
        (state) => state.name,
      ),
    ).toEqual(['In work', 'Done']);
    // Eight states of a run, and the one of a feature whose check is outdated.
    expect(await states('$count=true&$top=2&$skip=1')).toMatchObject({
      '@odata.count': 9,
      value: [{ name: 'In work' }, { name: 'Waits for approval' }],
    });
  });

  it('is, for a person of a team, what belongs to the projects of that team, in every entity', async () => {
    for (const set of entitySets().filter((name) => name !== 'OpenPullRequests')) {
      const column = READ_RULES[set]?.column ?? '';
      for (const [user, own] of [
        ['ada', A],
        ['ben', B],
      ] as const) {
        const rows = await rowsOf(set, user);
        expect(rows.length, `${set} for ${user}`).toBeGreaterThan(0);
        const foreign = rows.filter((entry) => !namesOf(own).has(String(entry[column])));
        expect(foreign, `${set} for ${user}`).toEqual([]);
      }
    }
  });

  it('is nothing for a person no team names, whatever roles they hold', async () => {
    for (const set of entitySets().filter((name) => name !== 'OpenPullRequests')) {
      expect(await rowsOf(set, 'cleo'), set).toEqual([]);
      expect(await rowsOf(set, 'dora'), set).toEqual([]);
    }
  });

  it('is everything for a system admin', async () => {
    for (const set of entitySets().filter((name) => name !== 'OpenPullRequests')) {
      const column = READ_RULES[set]?.column ?? '';
      const named = (await rowsOf(set, 'system-admin')).map((entry) => String(entry[column]));
      expect(
        named.some((name) => namesOf(A).has(name)),
        set,
      ).toBe(true);
      expect(
        named.some((name) => namesOf(B).has(name)),
        set,
      ).toBe(true);
    }
  });

  it('does not show a row of another project by its key, or over a row of it', async () => {
    expect((await GET(`${RUNS}/Runs(${A.run})`, as('ada'))).data.ID).toBe(A.run);
    for (const address of [
      `Runs(${B.run})`,
      `Projects('${B.project}')`,
      `Requirements('${B.requirement}')`,
      `Features('${B.feature}')`,
      `PullRequests(${B.run})`,
      `Runs(${B.run})/project`,
      `Runs(${B.run})/feature`,
    ]) {
      expect((await refused(GET(`${RUNS}/${address}`, as('ada')))).status, address).toBe(404);
    }
    // Asked with a filter, counted, or expanded: the same rows.
    const filtered = await GET(`${RUNS}/Runs?$filter=ID eq ${B.run}&$count=true`, as('ada'));
    expect(filtered.data).toMatchObject({ '@odata.count': 0, value: [] });
    expect((await GET(`${RUNS}/Runs/$count`, as('ada'))).data).toBe(1);
    const expanded = await GET(`${RUNS}/Stages?$expand=run($expand=project)`, as('ada'));
    expect(
      (expanded.data.value as { run: { project: { ID: string } } }[]).map(
        (stage) => stage.run.project.ID,
      ),
    ).toEqual([A.project]);
  });

  it('asks the git provider for the open pull requests of a project only for a person who reaches it', async () => {
    const open = (project: string, user: string) =>
      refused(GET(`${RUNS}/OpenPullRequests?$filter=project eq '${project}'`, as(user)));
    forgetOpenPullRequests();
    askedOfGit.length = 0;
    // For the project she reaches the read goes on, here to a project without a repository.
    expect((await open(A.project, 'ada')).status).toBe(409);
    // Both projects with a repository: the provider would be asked for either.
    await sql(`UPDATE ecf_Projects SET repository = 'acme/' || lower(right(name, 1))`);
    try {
      expect(await open(B.project, 'ada')).toEqual({ status: 200, message: '' });
      expect(
        (await GET(`${RUNS}/OpenPullRequests?$filter=project eq '${B.project}'`, as('ada'))).data
          .value,
      ).toEqual([]);
      expect(askedOfGit).toEqual([]);
      // For her own project it is asked, and for his by him.
      expect((await open(A.project, 'ada')).status).toBeGreaterThanOrEqual(500);
      expect(askedOfGit).toEqual(['acme/a']);
      expect((await open(B.project, 'ben')).status).toBeGreaterThanOrEqual(500);
      expect(askedOfGit).toEqual(['acme/a', 'acme/b']);
    } finally {
      await sql('UPDATE ecf_Projects SET repository = NULL');
      forgetOpenPullRequests();
    }
  });
});

describe('what a person does in the run service', () => {
  it('is refused on a row of another project as on a row that is not there', async () => {
    const reads = [
      `Runs(${B.run})/change()`,
      `Features('${B.feature}')/page()`,
      `Features('${B.feature}')/file(path='src/a.abap')`,
      `Features('${B.feature}')/version(path='src/a.abap',commit='abc')`,
      `Requirements('${B.requirement}')/page()`,
    ];
    for (const address of reads) {
      expect(await refused(GET(`${RUNS}/${address}`, as('ada'))), address).toEqual({
        status: 404,
        message: NOT_THERE,
      });
    }
    const operations: [string, object][] = [
      ['pause', {}],
      ['resume', {}],
      ['cancel', {}],
      ['retry', {}],
      ['startStage', {}],
      ['attachPullRequest', { number: 1 }],
      ['nameTransport', { request: 'A4HK900123' }],
      ['nameFeature', { feature: B.feature }],
      ['continueWithoutReview', { note: 'Reviewed it myself.' }],
    ];
    for (const [operation, data] of operations) {
      expect(
        await refused(POST(`${RUNS}/Runs(${B.run})/${operation}`, data, as('ada'))),
        operation,
      ).toEqual({ status: 404, message: NOT_THERE });
      // On a run of her own project the operation gets further, whatever it says then.
      const own = await refused(POST(`${RUNS}/Runs(${A.run})/${operation}`, data, as('ada')));
      expect(own.message, operation).not.toBe(NOT_THERE);
    }
    // Every operation the model has on a row was tried here.
    const bound = Object.entries(definitions())
      .filter(([name]) => name.startsWith('RunService.'))
      .flatMap(([, definition]) => Object.keys(definition.actions ?? {}));
    // Raising the cost limit is for process admins: one who is in no team does not reach the run.
    expect(
      await refused(POST(`${RUNS}/Runs(${B.run})/raiseCostLimit`, { limit: 50 }, as('cleo'))),
    ).toEqual({ status: 404, message: NOT_THERE });
    expect(
      (await refused(POST(`${RUNS}/Runs(${B.run})/raiseCostLimit`, { limit: 50 }, as('ada'))))
        .status,
    ).toBe(403);
    const tried = [
      ...operations.map(([name]) => name),
      'raiseCostLimit',
      'change',
      'page',
      'file',
      'version',
    ];
    expect(bound.filter((name) => !tried.includes(name))).toEqual([]);
    // Nothing happened to the run of the other project.
    const state = await sql(`SELECT status, events FROM ecf_Runs WHERE ID = '${B.run}'`);
    expect(state.rows[0]).toMatchObject({ status: 'failed', events: 1 });
  });

  it('answers more pages at once than the database has connections', async () => {
    // A page asks Cloud ALM for its text. While it waits for the answer it holds no connection
    // of the database: a request that kept one for its whole length, and needed a second for
    // what it reads apart, would with enough requests at once leave none for anyone.
    const pool = (cds.env.requires.db as { pool?: { max?: number } }).pool?.max ?? 10;
    // A requirement and a feature of her project that ECF has read and not worked on.
    const requirement = randomUUID();
    const feature = randomUUID();
    await cds.tx(async () => {
      for (const [kind, ID, type] of [
        ['task', requirement, 'CALMREQU'],
        ['feature', feature, 'CALMFEAT'],
      ] as const) {
        await cds.ql.INSERT.into('ecf.WorkItemStates').entries(
          row('ecf.WorkItemStates', 'c', {
            kind,
            ID,
            type,
            project_ID: A.project,
            fields: JSON.stringify({ title: 'Read only', status: 'CREATED', tags: [] }),
          }),
        );
      }
    });
    const read = port.readDetail.bind(port);
    port.readDetail = async (ref) => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return read(ref);
    };
    try {
      const pages = await Promise.all(
        Array.from({ length: pool + 4 }, () =>
          GET(`${RUNS}/Requirements('${requirement}')/page()`, as('ada')),
        ),
      );
      expect(pages.map((page: { status: number }) => page.status)).toEqual(pages.map(() => 200));
      const features = await Promise.all(
        Array.from({ length: pool + 4 }, () =>
          GET(`${RUNS}/Features('${feature}')/page()`, as('ada')),
        ),
      );
      expect(features.map((page: { status: number }) => page.status)).toEqual(
        features.map(() => 200),
      );
    } finally {
      port.readDetail = read;
      await sql(`DELETE FROM ecf_WorkItemStates WHERE ID IN ('${requirement}', '${feature}')`);
    }
  });

  it('starts no run for a work item of a project the person does not reach', async () => {
    const start = (user: string, workItem: string) =>
      refused(POST(`${RUNS}/start`, { kind: 'task', workItem }, as(user)));
    expect(await start('ada', B.requirement)).toEqual({ status: 404, message: NOT_THERE });
    expect(await start('cleo', A.requirement)).toEqual({ status: 404, message: NOT_THERE });
    expect((await start('ada', A.requirement)).message).not.toBe(NOT_THERE);
    const runs = await sql('SELECT count(*)::int AS n FROM ecf_Runs');
    expect(runs.rows[0].n).toBe(2);
  });

  it('counts for the home page only what the person reaches', async () => {
    const overview = async (user: string, project?: string) =>
      (
        await GET(`${RUNS}/overview()`, {
          ...as(user),
          ...(project ? { headers: { 'ECF-Project': project } } : {}),
        })
      ).data;
    expect(await overview('system-admin')).toMatchObject({
      active: 2,
      failed: 2,
      requirements: 2,
      features: 2,
      pullRequests: 4,
    });
    expect(await overview('ada')).toMatchObject({
      active: 1,
      failed: 1,
      requirements: 1,
      features: 1,
      pullRequests: 2,
    });
    expect(await overview('cleo')).toMatchObject({ active: 0, requirements: 0, features: 0 });
    // All numbers in one transaction, so with one connection of the database: beside it only
    // the reading of what the person reaches, which a system admin needs not.
    let begun = 0;
    const count = () => {
      begun += 1;
    };
    cds.db.before('BEGIN', count);
    try {
      await overview('system-admin');
      expect(begun).toBe(1);
      await overview('ada');
      expect(begun).toBe(3);
    } finally {
      (cds.db as unknown as { handlers: { before: { handler: unknown }[] } }).handlers.before = (
        cds.db as unknown as { handlers: { before: { handler: unknown }[] } }
      ).handlers.before.filter((entry) => entry.handler !== count);
    }
    // The selector of the UI narrows; it does not open another project.
    expect(await overview('ada', B.project)).toMatchObject({ active: 0, requirements: 0 });
    expect(await overview('system-admin', B.project)).toMatchObject({ active: 1, features: 1 });
  });

  it('keeps no project as the choice of a person who does not reach it', async () => {
    const save = (user: string, project: string) =>
      refused(POST(`${RUNS}/saveSettings`, { theme: 'light', project }, as(user)));
    expect(await save('ada', B.project)).toEqual({
      status: 400,
      message: 'There is no such project connected to this installation.',
    });
    expect((await save('ada', A.project)).status).toBe(200);
    expect((await GET(`${RUNS}/me()`, as('ada'))).data.project).toBe(A.project);
    // Refused later, the choice counts as none.
    await decide(A.project, 'refuseAccess', 'ada@example.com');
    expect((await GET(`${RUNS}/me()`, as('ada'))).data.project).toBeNull();
    await decide(A.project, 'leaveAccessToTeam', 'ada@example.com');
    expect((await GET(`${RUNS}/me()`, as('ada'))).data.project).toBe(A.project);
  });

  it('notifies a person only of runs they reach', async () => {
    // Both runs failed and ask a developer; ada, ben and cleo are developers.
    const runsOf = async (user: string) =>
      ((await GET(`${RUNS}/notifications()`, as(user))).data.value as { run: string }[]).map(
        (entry) => entry.run,
      );
    expect(await runsOf('ada')).toEqual([A.run]);
    expect(await runsOf('ben')).toEqual([B.run]);
    // A developer too, and in no team: told of nothing.
    expect(await runsOf('cleo')).toEqual([]);
  });
});

describe('who reaches a project', () => {
  it('is who the team of Cloud ALM names, by email address without regard to case', async () => {
    expect(await access(A.project)).toEqual([
      expect.objectContaining({
        person: 'ada@example.com',
        team: true,
        decided: null,
        reaches: true,
      }),
      expect.objectContaining({ person: 'lead@example.com', team: true, reaches: true }),
    ]);
    expect((await access(B.project)).map((entry) => entry.person)).toEqual(['ben@example.com']);
  });

  it('is decided by a system admin in both directions, and each decision is on record', async () => {
    const reachesA = async (user: string) => (await rowsOf('Projects', user)).length > 0;
    // Granted to a person no team names, by the address or by the name of the sign-in.
    expect(await reachesA('cleo')).toBe(false);
    await decide(A.project, 'grantAccess', ' Cleo@Example.com ');
    expect(await reachesA('cleo')).toBe(true);
    expect((await rowsOf('Runs', 'cleo')).map((run) => run.ID)).toEqual([A.run]);
    await decide(B.project, 'grantAccess', 'dora');
    expect((await rowsOf('Runs', 'dora')).map((run) => run.ID)).toEqual([B.run]);
    // Refused to a person the team names.
    await decide(A.project, 'refuseAccess', 'ada@example.com');
    expect(await rowsOf('Runs', 'ada')).toEqual([]);
    expect(await access(A.project)).toEqual([
      expect.objectContaining({
        person: 'ada@example.com',
        team: true,
        decided: 'refused',
        reaches: false,
      }),
      expect.objectContaining({
        person: 'cleo@example.com',
        team: false,
        decided: 'granted',
        reaches: true,
      }),
      expect.objectContaining({
        person: 'lead@example.com',
        team: true,
        decided: null,
        reaches: true,
      }),
    ]);
    // Taken back: the team decides again.
    await decide(A.project, 'leaveAccessToTeam', 'ada@example.com');
    await decide(A.project, 'leaveAccessToTeam', 'cleo@example.com');
    await decide(B.project, 'leaveAccessToTeam', 'dora');
    expect((await rowsOf('Runs', 'ada')).map((run) => run.ID)).toEqual([A.run]);
    expect(await reachesA('cleo')).toBe(false);
    expect(await rowsOf('Runs', 'dora')).toEqual([]);

    const recorded = await sql(
      `SELECT action, details FROM ecf_AuditEvents WHERE action LIKE 'project.access-%' ORDER BY sequence`,
    );
    expect(recorded.rows.map((event) => event.action)).toEqual(
      expect.arrayContaining([
        'project.access-granted',
        'project.access-refused',
        'project.access-left-to-team',
      ]),
    );
    expect(JSON.stringify(recorded.rows)).toContain('cleo@example.com');
  });

  it('is not decided by anyone but a system admin, and not for something that is no person or no project', async () => {
    for (const user of ['ada', 'cleo', 'process-admin', 'auditor']) {
      const asked = await refused(
        POST(`${ADMIN}/Projects('${A.project}')/grantAccess`, { person: user }, as(user)),
      );
      expect(asked.status, user).toBe(403);
      expect(
        (await refused(GET(`${ADMIN}/Projects('${A.project}')/access()`, as(user)))).status,
      ).toBe(403);
    }
    expect((await refused(decide(A.project, 'grantAccess', '  '))).status).toBe(400);
    expect((await refused(decide(A.project, 'grantAccess', 'two words'))).status).toBe(400);
    expect(
      (await refused(decide('00000000-0000-0000-0000-00000000dead', 'grantAccess', 'ada'))).status,
    ).toBe(404);
  });

  it('follows the team when Cloud ALM changes it, and the change is on record', async () => {
    port.teams.set(A.project, ['lead@example.com', 'cleo@example.com']);
    expect(await readTeams(port)).toEqual({ read: 2, failed: 0 });
    expect(await rowsOf('Runs', 'ada')).toEqual([]);
    expect((await rowsOf('Runs', 'cleo')).map((run) => run.ID)).toEqual([A.run]);
    const recorded = await sql(
      `SELECT details FROM ecf_AuditEvents WHERE action = 'project.team-changed' ORDER BY sequence DESC LIMIT 1`,
    );
    expect(JSON.parse(recorded.rows[0].details)).toMatchObject({
      people: 2,
      added: ['cleo@example.com'],
      removed: ['ada@example.com'],
    });
    // A reading that changes nothing writes nothing.
    const before = await sql(`SELECT count(*)::int AS n FROM ecf_AuditEvents`);
    await readTeams(port);
    expect((await sql(`SELECT count(*)::int AS n FROM ecf_AuditEvents`)).rows[0].n).toBe(
      before.rows[0].n,
    );
    port.teams.set(A.project, ['ada@example.com', 'lead@example.com']);
    await POST(`${ADMIN}/Projects('${A.project}')/readTeam`, {}, as('system-admin'));
    expect((await rowsOf('Runs', 'ada')).map((run) => run.ID)).toEqual([A.run]);
  });

  it('stays as it was read last when Cloud ALM does not give the team, and says so', async () => {
    port.teamFailure = new Error('HTTP error 503:\n the service is down');
    try {
      expect(await readTeam(port, A.project)).toEqual({
        problem: 'HTTP error 503: the service is down',
      });
      expect(await readTeams(port)).toEqual({ read: 0, failed: 2 });
      expect((await rowsOf('Runs', 'ada')).map((run) => run.ID)).toEqual([A.run]);
      const project = (await GET(`${ADMIN}/Projects('${A.project}')`, as('system-admin'))).data;
      expect(project.teamProblem).toBe('HTTP error 503: the service is down');
      expect(
        (await refused(POST(`${ADMIN}/Projects('${A.project}')/readTeam`, {}, as('system-admin'))))
          .status,
      ).toBe(502);
    } finally {
      port.teamFailure = undefined;
    }
    await readTeams(port);
    const project = (await GET(`${ADMIN}/Projects('${A.project}')`, as('system-admin'))).data;
    expect(project.teamProblem).toBeNull();
    expect(typeof project.teamReadAt).toBe('string');
  });
});
