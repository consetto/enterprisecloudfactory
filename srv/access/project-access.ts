/**
 * Which projects a person reaches (requirements NFR-01, D30, D63; architecture, section 8.2).
 *
 * ECF reads Cloud ALM and the repositories with technical users, so it must not show a person
 * what belongs to a project that person is not part of. A role of ECF says what a person may
 * do; this says where. A person reaches a project when Cloud ALM names them in a team of the
 * project, matched by email address without regard to case, or when a system admin granted it
 * by hand, and not when a system admin refused it. A system admin reaches every project: they
 * connect the projects and decide who reaches them.
 *
 * The run service asks here before every read and every operation (`guardProjects`). An entity
 * or an operation that this file does not know is refused, so that something added later is
 * closed until someone says which project it belongs to.
 */
import type { WorkItemPort } from '@ecf/core';
import cds from '@sap/cds';
import { recordAuditEvent } from '../audit/audit-store.ts';
import { isDevelopmentSignIn } from '../start-up-checks.ts';

const LOG = cds.log('access');

const PROJECTS = 'ecf.Projects';
const TEAM = 'ecf.ProjectTeamMembers';
const OVERRIDES = 'ecf.ProjectAccessOverrides';
const RUNS = 'ecf.Runs';
const WORK_ITEMS = 'ecf.WorkItemStates';
const INVOCATIONS = 'ecf.AgentInvocations';

/**
 * Carries work out in the transaction of the request it is part of, or in one of its own. What
 * a request wrote before, such as the project it just connected, is then there to read.
 */
async function inTransaction<T>(work: () => Promise<T>): Promise<T> {
  const context = cds.context as { tx?: unknown } | undefined;
  return context?.tx ? work() : cds.tx(work);
}

/** The projects a person reaches: all of them, or the ones named. */
export type Reach = 'all' | readonly string[];

/** A piece of a condition as CAP writes queries. */
type Token =
  | string
  | { ref?: string[]; val?: unknown; xpr?: Token[]; list?: Token[]; [name: string]: unknown };

export interface AccessSettings {
  requires?: { auth?: { kind?: string } };
  ecf?: { access?: { testUsers?: string } };
}

/**
 * Whether the test users of the configuration file reach every project. They do, because no
 * team of Cloud ALM names them: a developer's machine would show nothing. A backend with an
 * identity service never takes this way, and the development sign-in does not start on a
 * platform. `ecf.access.testUsers: checked` has the test users checked like everybody.
 */
export function testUsersReachAll(
  env: AccessSettings = cds.env as unknown as AccessSettings,
): boolean {
  return isDevelopmentSignIn(env.requires?.auth?.kind) && env.ecf?.access?.testUsers !== 'checked';
}

/** Writes the name of a person as it is compared: trimmed, in lower case. */
export const personName = (name: string): string => name.trim().toLowerCase();

/**
 * The names a signed-in person is looked for under: the email address of the sign-in, and the
 * name of the sign-in itself, which a system admin may have granted by hand.
 */
export function namesOf(user: cds.User): string[] {
  const email = (user.attr as { email?: unknown } | undefined)?.email;
  const names = [user.id, email]
    .filter((name): name is string => typeof name === 'string' && name.trim() !== '')
    .map(personName);
  return [...new Set(names)];
}

/**
 * Reads in a transaction of its own, which ends with the reading. A read in the transaction of
 * the request would keep a connection of the database for as long as the request lasts, also
 * while it waits for Cloud ALM or the git provider, and the request would need a second one for
 * everything it reads apart: some such requests at once, and none of them gets its second.
 */
const apart = (read: () => PromiseLike<unknown>): Promise<unknown> =>
  cds.tx(read) as Promise<unknown>;

/**
 * The reach read for a request of the browser, kept for as long as that request lasts: the
 * parts of a batch are of one person and are answered from one reading.
 */
const reachOfRequest = new WeakMap<object, Promise<Reach>>();

/** The projects a person reaches. */
export async function reachOf(user: cds.User): Promise<Reach> {
  if (user.is('SystemAdmin') || testUsersReachAll()) return 'all';
  const request = (cds.context as { http?: { req?: object } } | undefined)?.http?.req;
  if (request === undefined) return readReach(user);
  let reach = reachOfRequest.get(request);
  if (reach === undefined) {
    reach = readReach(user);
    reachOfRequest.set(request, reach);
    // A reading that failed is not kept: the next one asks again.
    reach.catch(() => reachOfRequest.delete(request));
  }
  return reach;
}

async function readReach(user: cds.User): Promise<Reach> {
  const names = namesOf(user);
  if (names.length === 0) return [];
  const { SELECT } = cds.ql;
  const [team, overrides] = (await apart(async () => [
    await SELECT.from(TEAM)
      .columns('project_ID')
      .where({ person: { in: names } }),
    await SELECT.from(OVERRIDES)
      .columns('project_ID', 'access')
      .where({ person: { in: names } }),
  ])) as [{ project_ID: string }[], { project_ID: string; access: string }[]];
  // A refusal under any name of the person holds against the team and against a grant.
  const refused = new Set(
    overrides.filter((row) => row.access === 'refused').map((row) => row.project_ID),
  );
  const reached = new Set([
    ...team.map((row) => row.project_ID),
    ...overrides.filter((row) => row.access === 'granted').map((row) => row.project_ID),
  ]);
  return [...reached].filter((project) => !refused.has(project)).sort();
}

/** Whether a project is among those a person reaches. */
export const reaches = (reach: Reach, project: string | null | undefined): boolean =>
  reach === 'all' || (typeof project === 'string' && reach.includes(project));

/**
 * The projects a request is about: those the person reaches, narrowed to the one the UI names
 * in its selector.
 *
 * @param named The project of the selector, or nothing.
 * @returns The projects, or `null` for every project there is.
 */
export function projectsOf(reach: Reach, named: string | null): readonly string[] | null {
  if (reach === 'all') return named ? [named] : null;
  return named ? reach.filter((project) => project === named) : reach;
}

/** How a row of an entity of the run service leads to its project. */
export type Rule =
  /** The row names its project in this column. */
  | { by: 'project'; column: string }
  /** The row names its run. */
  | { by: 'run'; column: string }
  /** The row names its work item. */
  | { by: 'work-item'; column: string }
  /** The row names the call of an agent it belongs to. */
  | { by: 'invocation'; column: string };

const ofProject = (column = 'project_ID'): Rule => ({ by: 'project', column });
const ofRun: Rule = { by: 'run', column: 'run_ID' };

/**
 * The entities of the run service that belong to no project: fixed lists of codes and their
 * names, in no table and the same for everyone. Whoever may call the service reads them.
 */
export const FIXED_LISTS: ReadonlySet<string> = new Set([
  'WorkItemKinds',
  'SystemRoles',
  'RunStates',
]);

/** Every other entity of the run service, with the way from a row to its project. */
export const READ_RULES: Readonly<Record<string, Rule>> = {
  Runs: ofProject(),
  Projects: ofProject('ID'),
  Requirements: ofProject(),
  Features: ofProject(),
  PullRequestList: ofProject(),
  Transitions: ofProject(),
  OpenPullRequests: ofProject('project'),
  WorkItems: ofProject('projectId'),
  Stages: ofRun,
  Steps: ofRun,
  History: ofRun,
  Decisions: ofRun,
  PullRequests: ofRun,
  PastPullRequests: ofRun,
  RunFeatures: ofRun,
  RunnerJobs: ofRun,
  AgentCalls: ofRun,
  Artifacts: ofRun,
  Deployments: ofRun,
  DeployedObjects: ofRun,
  Publications: ofRun,
  Transports: { by: 'work-item', column: 'workItem' },
  AgentToolCalls: { by: 'invocation', column: 'invocation_ID' },
};

/**
 * The operations of the run service that belong to no row. `own`: the operation asks for the
 * reach of the person itself. `work-item`: it names a work item, whose project is checked here.
 */
export const UNBOUND: Readonly<Record<string, 'own' | 'work-item'>> = {
  me: 'own',
  saveSettings: 'own',
  notifications: 'own',
  notificationsSeen: 'own',
  overview: 'own',
  start: 'work-item',
};

const values = (projects: readonly string[]): Token => ({
  list: projects.map((val) => ({ val })),
});

/** A condition no row meets. */
const NOTHING: Token[] = [{ val: 1 }, '=', { val: 2 }];

/** The condition "belongs to one of these projects" for the rows of an entity. */
export function withinProjects(rule: Rule, projects: readonly string[]): Token[] {
  if (projects.length === 0) return NOTHING;
  const { SELECT } = cds.ql;
  const runs = () =>
    SELECT.from(RUNS)
      .columns('ID')
      .where({ project_ID: { in: [...projects] } });
  const column: Token = { ref: [rule.column] };
  switch (rule.by) {
    case 'project':
      return [column, 'in', values(projects)];
    case 'run':
      return [column, 'in', runs() as unknown as Token];
    case 'work-item':
      return [
        column,
        'in',
        SELECT.from(WORK_ITEMS)
          .columns('ID')
          .where({ project_ID: { in: [...projects] } }) as unknown as Token,
      ];
    case 'invocation':
      return [
        column,
        'in',
        SELECT.from(INVOCATIONS)
          .columns('ID')
          .where({ run_ID: { in: runs() } }) as unknown as Token,
      ];
  }
}

/** A condition joined to what a query asked for already. */
export const narrowed = (where: Token[] | undefined, condition: Token[]): Token[] =>
  where && where.length > 0 ? [{ xpr: where }, 'and', { xpr: condition }] : condition;

const NOT_THERE = 'ECF has nothing of that name, or you do not reach the project it belongs to.';

/**
 * Puts the reach of the person before every read and every operation of the run service.
 *
 * A read returns only rows of projects the person reaches: a row of another project is not
 * there, also when it is asked for by its key. An operation on a row of another project is
 * answered as one on a row that does not exist.
 */
export function guardProjects(service: cds.ApplicationService): void {
  const short = (name: string) => name.slice(service.name.length + 1);

  service.before('*', async (req) => {
    const reach = await reachOf(req.user);
    if (reach === 'all') return;
    const target = req.target?.name?.startsWith(`${service.name}.`)
      ? short(req.target.name)
      : undefined;

    if (req.event === 'READ') {
      if (target !== undefined && FIXED_LISTS.has(target)) return;
      const rule = target === undefined ? undefined : READ_RULES[target];
      type Select = { SELECT?: { where?: Token[] } };
      if (rule === undefined || !(req.query as Select).SELECT) {
        return req.reject(403, 'ECF does not know which project this belongs to.');
      }
      // The query is changed in a copy: what CAP parsed from an address may serve the next
      // request with the same address, of another person.
      const copy = (cds.ql as unknown as { clone(query: unknown): unknown }).clone;
      const query = copy(req.query) as Select;
      const select = query.SELECT as NonNullable<Select['SELECT']>;
      select.where = narrowed(select.where, withinProjects(rule, reach));
      req.query = query as never;
      return;
    }

    if (target !== undefined && (req.params ?? []).length > 0) {
      // An operation on a row: the row has to be one of a project the person reaches.
      const rule = READ_RULES[target];
      if (rule?.by !== 'project') {
        return req.reject(403, 'ECF does not know which project this belongs to.');
      }
      const key = (req.params as unknown[])[0];
      const name = req.target.name;
      const row = (await apart(() =>
        cds.ql.SELECT.one
          .from(name)
          .columns(rule.column)
          .where(key !== null && typeof key === 'object' ? (key as object) : { ID: key }),
      )) as Record<string, string | null> | undefined;
      if (!reaches(reach, row?.[rule.column])) return req.reject(404, NOT_THERE);
      return;
    }

    const how = UNBOUND[req.event];
    if (how === 'own') return;
    if (how === 'work-item') {
      const { kind, workItem } = (req.data ?? {}) as { kind?: unknown; workItem?: unknown };
      const row = (await apart(() =>
        cds.ql.SELECT.one
          .from(WORK_ITEMS)
          .columns('project_ID')
          .where({ kind: String(kind ?? ''), ID: String(workItem ?? '') }),
      )) as { project_ID: string | null } | undefined;
      if (!reaches(reach, row?.project_ID)) return req.reject(404, NOT_THERE);
      return;
    }
    return req.reject(403, 'ECF does not know which project this belongs to.');
  });
}

/** A reason in one line, short enough to keep. */
const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim().slice(0, 480);

/** The most names an audit event lists; the event says how many there were. */
const LISTED = 50;

/**
 * Reads the team of one project from Cloud ALM and keeps it in place of the one read before.
 * A reading that fails changes nothing but the note on the project: the team read before stays,
 * so that an hour without Cloud ALM locks nobody out and lets nobody in.
 *
 * @returns How many people the team has, or why it could not be read.
 */
export async function readTeam(
  port: WorkItemPort,
  projectId: string,
  now = new Date(),
): Promise<{ people: number } | { problem: string }> {
  const { SELECT, INSERT, UPDATE, DELETE } = cds.ql;
  let team: readonly string[];
  try {
    // Asked before any transaction is open: the answer can take seconds.
    team = [...new Set((await port.teamOf(projectId)).map(personName))].filter(
      (person) => person !== '' && person.length <= 255,
    );
  } catch (error) {
    const problem = oneLine((error as Error).message) || 'Cloud ALM gave no reason.';
    await inTransaction(async () => {
      await UPDATE.entity(PROJECTS).set({ teamProblem: problem }).where({ ID: projectId });
    });
    return { problem };
  }
  const at = now.toISOString();
  await inTransaction(async () => {
    const project = await SELECT.one
      .from(PROJECTS)
      .columns('ID')
      .where({ ID: projectId })
      .forUpdate();
    if (!project) return;
    const before = new Set(
      (
        (await SELECT.from(TEAM).columns('person').where({ project_ID: projectId })) as {
          person: string;
        }[]
      ).map((row) => row.person),
    );
    const added = team.filter((person) => !before.has(person));
    const removed = [...before].filter((person) => !team.includes(person));
    await DELETE.from(TEAM).where({ project_ID: projectId });
    if (team.length > 0) {
      await INSERT.into(TEAM).entries(
        team.map((person) => ({ project_ID: projectId, person, readAt: at })),
      );
    }
    await UPDATE.entity(PROJECTS)
      .set({ teamReadAt: at, teamProblem: null })
      .where({ ID: projectId });
    if (added.length > 0 || removed.length > 0) {
      await recordAuditEvent({
        actor: { kind: 'system', id: 'team-reading' },
        action: 'project.team-changed',
        subject: { type: 'project', id: projectId },
        details: {
          people: team.length,
          added: added.slice(0, LISTED),
          removed: removed.slice(0, LISTED),
          addedCount: added.length,
          removedCount: removed.length,
        },
      });
    }
  });
  return { people: team.length };
}

/** Reads the teams of all connected projects. */
export async function readTeams(port: WorkItemPort): Promise<{ read: number; failed: number }> {
  const projects = await inTransaction(
    async () =>
      (await cds.ql.SELECT.from(PROJECTS).columns('ID').where({ active: true })) as {
        ID: string;
      }[],
  );
  let failed = 0;
  for (const project of projects) {
    const result = await readTeam(port, project.ID);
    if ('problem' in result) {
      failed += 1;
      LOG.warn('the team of a project could not be read', {
        project: project.ID,
        reason: result.problem,
      });
    }
  }
  return { read: projects.length - failed, failed };
}

export const ACCESS = ['granted', 'refused'] as const;
export type Access = (typeof ACCESS)[number];

/** A request that cannot be carried out as asked; `status` is the HTTP status it deserves. */
export class AccessError extends Error {
  override readonly name = 'AccessError';
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * Keeps what a system admin decides about one person and one project: `granted`, `refused`, or
 * nothing, which leaves it to the team of Cloud ALM again.
 */
export async function setAccess(
  projectId: string,
  person: string,
  access: Access | null,
  by: string,
): Promise<void> {
  const name = personName(person);
  if (name === '' || name.length > 255 || /\s/.test(name)) {
    throw new AccessError(
      400,
      'A person is named by an email address or by the name of the sign-in.',
    );
  }
  const { SELECT, UPSERT, DELETE } = cds.ql;
  await inTransaction(async () => {
    const project = await SELECT.one.from(PROJECTS).columns('ID').where({ ID: projectId });
    if (!project) throw new AccessError(404, 'This project is not connected.');
    const before = (await SELECT.one
      .from(OVERRIDES)
      .where({ project_ID: projectId, person: name })
      .forUpdate()) as { access: string } | undefined;
    if ((before?.access ?? null) === access) return;
    if (access === null) {
      await DELETE.from(OVERRIDES).where({ project_ID: projectId, person: name });
    } else {
      await UPSERT.into(OVERRIDES).entries({
        project_ID: projectId,
        person: name,
        access,
        setAt: new Date().toISOString(),
        setBy: by,
      });
    }
    await recordAuditEvent({
      actor: { kind: 'person', id: by },
      action: access === null ? 'project.access-left-to-team' : `project.access-${access}`,
      subject: { type: 'project', id: projectId },
      details: { person: name, before: before?.access ?? null },
    });
  });
}

/** One person and one project: where the reach comes from and whether it holds. */
export interface AccessRow {
  person: string;
  /** Whether Cloud ALM names the person in a team of the project. */
  team: boolean;
  /** What a system admin decided, or nothing. */
  decided: Access | null;
  decidedBy: string | null;
  decidedAt: string | null;
  /** Whether the person reaches the project. */
  reaches: boolean;
}

/** Everybody ECF knows of for a project: the team, and whom a system admin decided about. */
export async function accessOf(projectId: string): Promise<AccessRow[]> {
  const { SELECT } = cds.ql;
  // One after the other: a connection takes one query at a time (point 152).
  const { team, overrides } = await inTransaction(async () => ({
    team: (await SELECT.from(TEAM).columns('person').where({ project_ID: projectId })) as {
      person: string;
    }[],
    overrides: (await SELECT.from(OVERRIDES).where({ project_ID: projectId })) as {
      person: string;
      access: Access;
      setBy: string;
      setAt: string;
    }[],
  }));
  const inTeam = new Set(team.map((row) => row.person));
  const decided = new Map(overrides.map((row) => [row.person, row]));
  return [...new Set([...inTeam, ...decided.keys()])].sort().map((person) => {
    const decision = decided.get(person);
    return {
      person,
      team: inTeam.has(person),
      decided: decision?.access ?? null,
      decidedBy: decision?.setBy ?? null,
      decidedAt: decision?.setAt ?? null,
      reaches: decision ? decision.access === 'granted' : inTeam.has(person),
    };
  });
}
