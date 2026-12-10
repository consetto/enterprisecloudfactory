/**
 * What the views of the UI need of a run beyond what the database holds (requirements UI-05,
 * UI-07, UI-08; architecture, section 7.16): the title of its work item, the address of the work
 * item in Cloud ALM, what exactly it waits for, what the person who asks may do with it, and
 * whether it waits for that person.
 */
import cds from '@sap/cds';
import { projectScope } from './settings.ts';

const STATES = 'ecf.WorkItemStates';
const STEPS = 'ecf.StepExecutions';
const STAGES = 'ecf.StageInstances';
const LINKS = 'ecf.RunPullRequests';
const PAST = 'ecf.RunPullRequestsPast';

/** What a read must return so that the rest can be filled, whatever the caller selected. */
const NEEDED = ['ID', 'kind', 'workItem', 'status', 'stage', 'round', 'askedOf', 'accountable'];
const ENDED = ['completed', 'stopped'];
/** The roles a waiting run can ask for, as the view names them. */
const ASKED_ROLES = ['Contributor', 'Approver'];

interface Row {
  ID?: string;
  kind?: string;
  workItem?: string;
  status?: string;
  stage?: string;
  round?: number;
  askedOf?: string | null;
  accountable?: string | null;
  [name: string]: unknown;
}

interface LinkSettings {
  requires?: { cloudAlm?: { credentials?: { tenant?: string; region?: string } } };
  ecf?: { cloudAlm?: { links?: { task?: string; feature?: string } } };
}

/**
 * The address of a work item in Cloud ALM, or nothing when the installation knows no tenant.
 * `ecf.cloudAlm.links.task` and `.feature` replace the pattern, with `{id}` for the key.
 */
export function workItemUrl(kind: string, id: string): string | null {
  const settings = cds.env as unknown as LinkSettings;
  const configured = settings.ecf?.cloudAlm?.links?.[kind === 'feature' ? 'feature' : 'task'];
  if (configured) return configured.replaceAll('{id}', encodeURIComponent(id));
  const tenant = settings.requires?.cloudAlm?.credentials?.tenant ?? process.env.CALM_TENANT;
  const region = settings.requires?.cloudAlm?.credentials?.region ?? process.env.CALM_REGION;
  if (!tenant || !region) return null;
  const page =
    kind === 'feature'
      ? `feature-display&/details/${encodeURIComponent(id)}`
      : `task-management&/taskDetail/${encodeURIComponent(id)}`;
  return `https://${tenant}.${region}.alm.cloud.sap/launchpad#${page}`;
}

type Token = string | { ref?: string[]; val?: unknown; xpr?: Token[]; [name: string]: unknown };

/**
 * The condition "waits for this person", in the names of the view. A run without an accountable
 * person, or one that waits for nobody, counts as not waiting for the person: without that, the
 * opposite of the condition would be unknown to the database instead of true.
 */
function forPerson(user: cds.User): Token {
  const filled = (name: string): Token => ({
    func: 'coalesce',
    args: [{ ref: [name] }, { val: '' }],
  });
  const roles = ASKED_ROLES.filter((role) => user.is(role));
  const mine: Token[] = [filled('accountable'), '=', { val: user.id }];
  if (roles.length === 0) return { xpr: mine };
  return {
    xpr: [filled('askedOf'), 'in', { list: roles.map((role) => ({ val: role })) }, 'or', ...mine],
  };
}

/** Replaces a filter on `forMe` by the condition for the person who asks. */
function answerForMe(where: Token[], user: cds.User): Token[] {
  const out: Token[] = [];
  for (let index = 0; index < where.length; index += 1) {
    const token = where[index] as Token;
    if (typeof token !== 'string' && token.xpr) {
      out.push({ ...token, xpr: answerForMe(token.xpr, user) });
      continue;
    }
    const operator = where[index + 1];
    const value = where[index + 2];
    const isForMe = typeof token !== 'string' && token.ref?.at(-1) === 'forMe';
    if (
      isForMe &&
      (operator === '=' || operator === '!=') &&
      typeof value === 'object' &&
      typeof value.val === 'boolean'
    ) {
      const wanted = (operator === '=') === value.val;
      if (wanted) out.push(forPerson(user));
      else out.push('not', forPerson(user));
      index += 2;
      continue;
    }
    out.push(token);
  }
  return out;
}

const first = <T>(rows: readonly T[], key: (row: T) => string): Map<string, T> => {
  const map = new Map<string, T>();
  for (const row of rows) if (!map.has(key(row))) map.set(key(row), row);
  return map;
};

/** The condition "belongs to this project", joined to what was asked. */
const inProject = (where: Token[] | undefined, project: string): Token[] => {
  const scope: Token[] = [{ ref: ['project_ID'] }, '=', { val: project }];
  return where && where.length > 0 ? [{ xpr: where }, 'and', ...scope] : scope;
};

/**
 * The numbers of the home page for a person (requirements D58): counted over the runs as the
 * views show them, so that a tile and the list behind it agree.
 */
export async function overviewFor(
  user: cds.User,
  project: string | null,
): Promise<{ forMe: number; waiting: number; active: number; failed: number }> {
  const count = async (where: Token[]): Promise<number> => {
    const query = cds.ql.SELECT.one.from('RunService.Runs').columns('count(*) as n');
    (query as unknown as { SELECT: { where: Token[] } }).SELECT.where = project
      ? inProject(where, project)
      : where;
    const row = (await cds.tx(() => query)) as { n?: number | string } | undefined;
    return Number(row?.n ?? 0);
  };
  const waiting: Token[] = [{ ref: ['waiting'] }, '=', { val: true }];
  const [forMe, all, active, failed] = await Promise.all([
    count([...waiting, 'and', forPerson(user)]),
    count(waiting),
    count([{ ref: ['status'] }, 'not', 'in', { list: ENDED.map((val) => ({ val })) }]),
    count([{ ref: ['status'] }, '=', { val: 'failed' }]),
  ]);
  return { forMe, waiting: all, active, failed };
}

/** Registers the reading of runs for the views on the run service. */
export function registerRunViews(service: cds.ApplicationService): void {
  service.before('READ', 'Runs', (req) => {
    type Select = { SELECT?: { where?: Token[]; columns?: Token[] } };
    const asked = (req.query as Select).SELECT;
    if (!asked) return;
    const named = new Set(
      (asked.columns ?? []).map((column) =>
        typeof column === 'string' ? column : column.ref?.[0],
      ),
    );
    // A query that counts or sums returns no runs to fill: its columns stay as they are.
    const plain = (asked.columns ?? []).every(
      (column) => typeof column === 'string' || (column.ref !== undefined && !column.func),
    );
    const missing =
      !asked.columns || named.has('*') || !plain ? [] : NEEDED.filter((name) => !named.has(name));
    const filtered = JSON.stringify(asked.where ?? []).includes('"forMe"');
    // A list is scoped to the project the UI names. One run, read by its key, is shown
    // whatever the selector says: a link to it must not lead nowhere.
    const project = (req.params ?? []).length === 0 ? projectScope(req) : null;
    if (missing.length === 0 && !filtered && !project) return;
    // The query is changed in a copy: what CAP parsed from an address is not ECF's to change,
    // and may serve the next request with the same address, of another person.
    const copy = (cds.ql as unknown as { clone(query: unknown): unknown }).clone;
    const query = copy(req.query) as Select;
    const select = query.SELECT as NonNullable<Select['SELECT']>;
    if (asked.where && filtered) select.where = answerForMe(asked.where, req.user);
    if (project) select.where = inProject(select.where, project);
    if (asked.columns && missing.length > 0) {
      select.columns = [...asked.columns, ...missing.map((name) => ({ ref: [name] }))];
    }
    req.query = query as never;
  });

  service.after('READ', 'Runs', async (result, req) => {
    const rows = ((Array.isArray(result) ? result : [result]) as (Row | null)[]).filter(
      (row): row is Row => typeof row?.ID === 'string',
    );
    if (rows.length === 0) return;
    const { SELECT } = cds.ql;
    const ids = rows.map((row) => row.ID as string);
    const [states, failed, stages, links, past] = (await Promise.all([
      SELECT.from(STATES)
        .columns('kind', 'ID', 'fields')
        .where({ ID: { in: rows.map((row) => row.workItem ?? '') } }),
      SELECT.from(STEPS)
        .columns('run_ID', 'step', 'reason')
        .where({ run_ID: { in: ids }, state: 'failed' })
        .orderBy('dispatchedAt desc'),
      SELECT.from(STAGES)
        .columns('run_ID', 'stage', 'round', 'gateDueAt')
        .where({ run_ID: { in: ids } }),
      SELECT.from(LINKS)
        .columns('run_ID', 'number', 'note')
        .where({ run_ID: { in: ids } }),
      SELECT.from(PAST)
        .columns('run_ID')
        .where({ run_ID: { in: ids } }),
    ])) as [
      { kind: string; ID: string; fields: string }[],
      { run_ID: string; step: string; reason: string | null }[],
      { run_ID: string; stage: string; round: number; gateDueAt: string | null }[],
      { run_ID: string; number: number; note: string | null }[],
      { run_ID: string }[],
    ];
    const titles = first(states, (state) => `${state.kind}:${state.ID}`);
    const reasons = first(failed, (step) => step.run_ID);
    const linked = first(links, (link) => link.run_ID);
    const earlier = new Set(past.map((link) => link.run_ID));
    const contributor = req.user.is('Contributor');
    const roles = ASKED_ROLES.filter((role) => req.user.is(role));

    for (const row of rows) {
      const status = row.status ?? '';
      const ended = ENDED.includes(status);
      const state = titles.get(`${row.kind}:${row.workItem}`);
      let title: string | null = null;
      try {
        const fields = state ? (JSON.parse(state.fields) as { title?: unknown }) : {};
        title = typeof fields.title === 'string' ? fields.title : null;
      } catch {
        title = null;
      }
      const link = linked.get(row.ID as string);
      const reason = reasons.get(row.ID as string);
      row.title = title;
      row.workItemUrl = row.workItem ? workItemUrl(row.kind ?? 'task', row.workItem) : null;
      row.detail =
        status === 'failed'
          ? (reason?.reason ?? null)
          : status === 'awaiting-start'
            ? `Stage "${row.stage}" waits to be started.`
            : status === 'awaiting-decision' || status === 'awaiting-change'
              ? (link?.note ?? (link ? `Pull request ${link.number}` : null))
              : null;
      row.dueAt =
        stages.find(
          (stage) =>
            stage.run_ID === row.ID && stage.stage === row.stage && stage.round === row.round,
        )?.gateDueAt ?? null;
      row.forMe =
        row.askedOf != null &&
        (roles.includes(row.askedOf) ||
          (row.accountable != null && row.accountable === req.user.id));
      row.canPause = contributor && !ended && status !== 'paused';
      row.canResume = contributor && status === 'paused';
      row.canCancel = contributor && !ended;
      row.canRetry = contributor && status === 'failed';
      row.canStartStage = contributor && status === 'awaiting-start';
      row.canAttach = contributor && !ended;
      row.canName = contributor && !ended;
      row.hasChange = link !== undefined || earlier.has(row.ID as string);
    }
  });
}
