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
    | { theme: string; project: string | null }
    | undefined;
  const project = row?.project && (await projectExists(row.project)) ? row.project : null;
  return { theme: isTheme(row?.theme) ? row.theme : 'device', project };
}

/**
 * Keeps the choice of a person.
 *
 * @returns The settings as kept, or what is wrong with the choice.
 */
export async function saveSettings(
  user: string,
  wanted: { theme: unknown; project: unknown },
): Promise<UserSettings | { problem: string }> {
  if (!isTheme(wanted.theme)) {
    return { problem: `There is no such theme. Possible: ${THEMES.join(', ')}.` };
  }
  const project = wanted.project === undefined || wanted.project === '' ? null : wanted.project;
  if (project !== null && (typeof project !== 'string' || !(await projectExists(project)))) {
    return { problem: 'There is no such project connected to this installation.' };
  }
  const settings: UserSettings = { theme: wanted.theme, project };
  await cds.tx(() =>
    cds.ql.UPSERT.into(SETTINGS).entries({
      user,
      ...settings,
      changedAt: new Date().toISOString(),
    }),
  );
  return settings;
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
