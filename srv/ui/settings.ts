/**
 * What a person chose for the UI, and the project a request is scoped to (requirements D58,
 * UI-02, UI-03; architecture, section 7.17).
 */
import cds from '@sap/cds';

const SETTINGS = 'ecf.UserSettings';
const PROJECTS = 'ecf.Projects';

/** The themes a person can choose: `device` follows what the browser says. */
export const THEMES = ['device', 'light', 'dark', 'contrast-black', 'contrast-white'] as const;
export type Theme = (typeof THEMES)[number];

export interface UserSettings {
  theme: Theme;
  /** The project the views are scoped to, or null for all projects. */
  project: string | null;
  /** Which notifications the person wants. All of them without a choice. */
  notify: { waiting: boolean; failed: boolean; due: boolean };
}

/** The header with which the UI names the project its requests are scoped to. */
export const PROJECT_HEADER = 'ecf-project';

const isTheme = (value: unknown): value is Theme => (THEMES as readonly unknown[]).includes(value);

const projectExists = async (id: string): Promise<boolean> =>
  (await cds.tx(() => cds.ql.SELECT.one.from(PROJECTS).columns('ID').where({ ID: id }))) !==
  undefined;

/** What the person chose, or what holds without a choice. A project that is gone counts as none. */
export async function settingsOf(user: string): Promise<UserSettings> {
  const row = (await cds.tx(() => cds.ql.SELECT.one.from(SETTINGS).where({ user }))) as
    | {
        theme: string;
        project: string | null;
        notifyWaiting: boolean | null;
        notifyFailed: boolean | null;
        notifyDue: boolean | null;
      }
    | undefined;
  const project = row?.project && (await projectExists(row.project)) ? row.project : null;
  return {
    theme: isTheme(row?.theme) ? row.theme : 'device',
    project,
    notify: {
      waiting: row?.notifyWaiting !== false,
      failed: row?.notifyFailed !== false,
      due: row?.notifyDue !== false,
    },
  };
}

/**
 * Keeps the choice of a person.
 *
 * @returns The settings as kept, or what is wrong with the choice.
 */
export async function saveSettings(
  user: string,
  wanted: {
    theme: unknown;
    project: unknown;
    notifyWaiting?: unknown;
    notifyFailed?: unknown;
    notifyDue?: unknown;
  },
): Promise<UserSettings | { problem: string }> {
  if (!isTheme(wanted.theme)) {
    return { problem: `There is no such theme. Possible: ${THEMES.join(', ')}.` };
  }
  const project = wanted.project === undefined || wanted.project === '' ? null : wanted.project;
  if (project !== null && (typeof project !== 'string' || !(await projectExists(project)))) {
    return { problem: 'There is no such project connected to this installation.' };
  }
  // A switch that is not named stays as it is.
  const before = await settingsOf(user);
  const chosen = (value: unknown, kept: boolean) => (typeof value === 'boolean' ? value : kept);
  const settings: UserSettings = {
    theme: wanted.theme,
    project,
    notify: {
      waiting: chosen(wanted.notifyWaiting, before.notify.waiting),
      failed: chosen(wanted.notifyFailed, before.notify.failed),
      due: chosen(wanted.notifyDue, before.notify.due),
    },
  };
  await cds.tx(() =>
    cds.ql.UPSERT.into(SETTINGS).entries({
      user,
      theme: settings.theme,
      project: settings.project,
      notifyWaiting: settings.notify.waiting,
      notifyFailed: settings.notify.failed,
      notifyDue: settings.notify.due,
      changedAt: new Date().toISOString(),
    }),
  );
  return settings;
}

/** A piece of a condition as CAP writes queries. */
export type Token =
  | string
  | { ref?: string[]; val?: unknown; xpr?: Token[]; [name: string]: unknown };

/** The condition "belongs to this project", joined to what was asked. */
export const inProject = (where: Token[] | undefined, project: string): Token[] => {
  const scope: Token[] = [{ ref: ['project_ID'] }, '=', { val: project }];
  return where && where.length > 0 ? [{ xpr: where }, 'and', ...scope] : scope;
};

/**
 * The condition "belongs to one of these projects", joined to what was asked. No project: no
 * row. `null` stands for every project there is and adds nothing.
 */
export const inProjects = (
  where: Token[] | undefined,
  projects: readonly string[] | null,
): Token[] => {
  if (projects === null) return where ?? [];
  const scope: Token[] =
    projects.length === 0
      ? [{ val: 1 }, '=', { val: 2 }]
      : [{ ref: ['project_ID'] }, 'in', { list: projects.map((val) => ({ val })) }];
  return where && where.length > 0 ? [{ xpr: where }, 'and', ...scope] : scope;
};

/**
 * Scopes the lists of entities to the project the UI names. One entry read by its key is shown
 * whatever the selector says, so that a link never leads nowhere.
 */
export function scopeListsToProject(service: cds.ApplicationService, entities: string[]): void {
  for (const entity of entities) {
    service.before('READ', entity, (req) => {
      type Select = { SELECT?: { where?: Token[] } };
      const project = (req.params ?? []).length === 0 ? projectScope(req) : null;
      if (!project || !(req.query as Select).SELECT) return;
      // The query is changed in a copy: what CAP parsed from an address may serve the next
      // request with the same address, of another person.
      const copy = (cds.ql as unknown as { clone(query: unknown): unknown }).clone;
      const query = copy(req.query) as Select;
      const select = query.SELECT as NonNullable<Select['SELECT']>;
      select.where = inProject(select.where, project);
      req.query = query as never;
    });
  }
}

/**
 * How many rows of a view of the run service match, in the projects named. The caller names
 * the projects the person reaches: this count is read past the checks of the service.
 *
 * @param projects The projects, or `null` for every project there is.
 */
export async function countOf(
  view: string,
  where: Token[],
  projects: readonly string[] | null,
): Promise<number> {
  const query = cds.ql.SELECT.one.from(view).columns('count(*) as n');
  const scoped = inProjects(where, projects);
  if (scoped.length > 0) (query as unknown as { SELECT: { where: Token[] } }).SELECT.where = scoped;
  const row = (await cds.tx(() => query)) as { n?: number | string } | undefined;
  return Number(row?.n ?? 0);
}

/**
 * The project a request is scoped to: the UI names it in a header, from the selector of its
 * frame. A request without the header is not scoped, so other clients see what they saw. The
 * scope only ever narrows what a person may read anyway.
 */
export function projectScope(req: cds.Request): string | null {
  const headers = (req.headers ?? {}) as Record<string, string | string[] | undefined>;
  const named = headers[PROJECT_HEADER];
  const value = Array.isArray(named) ? named[0] : named;
  return typeof value === 'string' && /^[0-9a-zA-Z-]{1,36}$/.test(value) ? value : null;
}
