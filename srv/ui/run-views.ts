/**
 * What the views of the UI need of a run beyond what the database holds (requirements UI-05,
 * UI-07, UI-08; architecture, section 7.16): the address of the work item in Cloud ALM, what
 * exactly it waits for, what the person who asks may do with it, and whether it waits for that
 * person. The title of the work item is a column of the view: lists search and sort by it.
 */
import { ROLE_NAMES, type RunState } from '@ecf/core';
import cds from '@sap/cds';
import { costLimitOf, costOfRuns, costText } from '../runs/cost.ts';
import { reviewToContinue } from '../runs/without-review.ts';
import { templateOfRevision } from '../templates/templates.ts';
import { inProject, inProjects, projectScope, refuseFiltersBy, type Token } from './settings.ts';

const STEPS = 'ecf.StepExecutions';
const STAGES = 'ecf.StageInstances';
const LINKS = 'ecf.RunPullRequests';
const PAST = 'ecf.RunPullRequestsPast';

/** What is filled for each read and is in no table: no list is filtered by it. */
const FILLED = [
  'detail',
  'dueAt',
  'workItemUrl',
  'canPause',
  'canResume',
  'canCancel',
  'canRetry',
  'canStartStage',
  'canAttach',
  'canName',
  'hasChange',
  'costSpent',
  'costText',
  'costLimitNow',
  'canRaiseCost',
  'canContinueWithoutReview',
];

/** What a read must return so that the rest can be filled, whatever the caller selected. */
const NEEDED = [
  'ID',
  'kind',
  'workItem',
  'status',
  'stage',
  'round',
  'askedOf',
  'steeredBy',
  'accountable',
  'revision_ID',
  'costLimit',
];
const ENDED = ['completed', 'stopped'];

interface Row {
  ID?: string;
  kind?: string;
  workItem?: string;
  status?: string;
  stage?: string;
  round?: number;
  askedOf?: string | null;
  steeredBy?: string | null;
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

/**
 * The condition "waits for this person", in the names of the view. A run without an accountable
 * person, or one that waits for nobody, counts as not waiting for the person: without that, the
 * opposite of the condition would be unknown to the database instead of true.
 */
export function forPerson(user: cds.User): Token {
  const filled = (name: string): Token => ({
    func: 'coalesce',
    args: [{ ref: [name] }, { val: '' }],
  });
  const roles = ROLE_NAMES.filter((role) => user.is(role));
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

/**
 * The numbers of the home page for a person (requirements D58): counted over the runs as the
 * views show them, so that a tile and the list behind it agree.
 *
 * @param projects The projects the person reaches and the request is about, or `null` for
 *   every project there is. The count is read past the checks of the service.
 */
export async function overviewFor(
  user: cds.User,
  projects: readonly string[] | null,
): Promise<{ forMe: number; waiting: number; active: number; failed: number }> {
  const count = async (where: Token[]): Promise<number> => {
    const query = cds.ql.SELECT.one.from('RunService.Runs').columns('count(*) as n');
    (query as unknown as { SELECT: { where: Token[] } }).SELECT.where = inProjects(where, projects);
    // In the transaction of the request, as all numbers of the home page are: one connection
    // of the database serves them, one after the other, not one each.
    const row = (await query) as { n?: number | string } | undefined;
    return Number(row?.n ?? 0);
  };
  const waiting: Token[] = [{ ref: ['waiting'] }, '=', { val: true }];
  const forMe = await count([...waiting, 'and', forPerson(user)]);
  const all = await count(waiting);
  const active = await count([
    { ref: ['status'] },
    'not',
    'in',
    { list: ENDED.map((val) => ({ val })) },
  ]);
  const failed = await count([{ ref: ['status'] }, '=', { val: 'failed' }]);
  return { forMe, waiting: all, active, failed };
}

/**
 * The fixed lists the dialogs and filters of the UI offer in place of a code to type. They are
 * in no table. The states of a run are the words of the views `Runs`, `Requirements` and
 * `Features` (`statusText`, `ecfState`): a filter compares with exactly these.
 */
const FIXED: Record<string, Record<string, string>[]> = {
  WorkItemKinds: [
    { code: 'task', name: 'Requirement' },
    { code: 'feature', name: 'Feature' },
  ],
  SystemRoles: [
    { code: 'development', name: 'Development system' },
    { code: 'sandbox', name: 'Sandbox' },
  ],
  RunStates: [
    'Waits to be started',
    'In work',
    'Waits for approval',
    'Waits for a change',
    'Needs attention',
    'Paused',
    'Done',
    'Stopped',
    // Of a feature only: a later deployment wrote into a request of its check (COD-18).
    'Check outdated',
  ].map((name) => ({ name })),
};

/** A part of a condition that is not a word like `and`: a column, a value, a function. */
type Part = { ref?: string[]; val?: unknown; xpr?: Token[]; func?: string; args?: Token[] };

/** What one side of a comparison stands for in a row of a fixed list. */
function valueIn(row: Record<string, string>, side: Token | undefined): unknown {
  if (side === undefined || typeof side === 'string') return undefined;
  const token = side as Part;
  if (token.ref) return row[String(token.ref.at(-1))];
  if (token.func === 'tolower' || token.func === 'toupper') {
    const inner = valueIn(row, token.args?.[0]);
    if (typeof inner !== 'string') return inner;
    return token.func === 'tolower' ? inner.toLowerCase() : inner.toUpperCase();
  }
  return token.val;
}

/**
 * Whether a row of a fixed list matches a condition, as far as the value helps of the UI ask:
 * comparisons and `contains`, `startswith`, `endswith`, joined by `and` and `or`. A condition
 * of another kind counts as met, so that a list rather shows too much than nothing.
 */
function matches(row: Record<string, string>, where: readonly Token[]): boolean {
  const alternatives: boolean[] = [];
  let all = true;
  for (let index = 0; index < where.length; index += 1) {
    const word = where[index] as Token;
    if (word === 'or') {
      alternatives.push(all);
      all = true;
      continue;
    }
    if (typeof word === 'string') continue;
    const token = word as Part;
    let met = true;
    if (token.xpr) met = matches(row, token.xpr);
    else if (token.func && token.args) {
      const [text, part] = token.args.map((argument) => valueIn(row, argument));
      if (typeof text === 'string' && typeof part === 'string') {
        if (token.func === 'contains') met = text.includes(part);
        else if (token.func === 'startswith') met = text.startsWith(part);
        else if (token.func === 'endswith') met = text.endsWith(part);
      }
    } else if (where[index + 1] === '=' || where[index + 1] === '!=') {
      const equal = valueIn(row, word) === valueIn(row, where[index + 2] as Token);
      met = (where[index + 1] === '=') === equal;
      index += 2;
    }
    all = all && met;
  }
  return [...alternatives, all].some((alternative) => alternative);
}

/** Registers the reading of runs for the views on the run service. */
export function registerRunViews(service: cds.ApplicationService): void {
  for (const [entity, list] of Object.entries(FIXED)) {
    service.on('READ', entity, (req) => {
      type Select = {
        SELECT?: {
          from?: { ref?: (string | { where?: Token[] })[] };
          where?: Token[];
          search?: { val?: string }[];
          one?: boolean;
          count?: boolean;
          limit?: { rows?: { val?: number }; offset?: { val?: number } };
        };
      };
      const asked = (req.query as Select).SELECT ?? {};
      const word = (asked.search ?? [])
        .map((part) => part.val ?? '')
        .join(' ')
        .trim()
        .toLowerCase();
      // A row asked for by its key is named in the address, not in the condition.
      const [named] = asked.from?.ref ?? [];
      const key = typeof named === 'object' ? (named.where ?? []) : [];
      const found = list.filter(
        (row) =>
          matches(row, key) &&
          matches(row, asked.where ?? []) &&
          (word === '' || Object.values(row).some((value) => value.toLowerCase().includes(word))),
      );
      if (asked.one) return found[0] ?? null;
      const from = asked.limit?.offset?.val ?? 0;
      const rows = found.slice(from, from + (asked.limit?.rows?.val ?? found.length));
      // What a list counts is all that matches, not the part that is returned.
      if (asked.count) Object.assign(rows, { $count: found.length });
      return rows;
    });
  }

  refuseFiltersBy(service, 'Runs', FILLED);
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
    // One after the other: they share the connection of the transaction, which takes one query at
    // a time (point 152).
    const failed = (await SELECT.from(STEPS)
      .columns('run_ID', 'step', 'reason')
      .where({ run_ID: { in: ids }, state: 'failed' })
      .orderBy('dispatchedAt desc')) as { run_ID: string; step: string; reason: string | null }[];
    const stages = (await SELECT.from(STAGES)
      .columns('run_ID', 'stage', 'round', 'gateDueAt')
      .where({ run_ID: { in: ids } })) as {
      run_ID: string;
      stage: string;
      round: number;
      gateDueAt: string | null;
    }[];
    const links = (await SELECT.from(LINKS)
      .columns('run_ID', 'number', 'note')
      .where({ run_ID: { in: ids } })) as { run_ID: string; number: number; note: string | null }[];
    const past = (await SELECT.from(PAST)
      .columns('run_ID')
      .where({ run_ID: { in: ids } })) as { run_ID: string }[];
    const openIds = rows
      .filter((row) => !ENDED.includes(row.status ?? ''))
      .map((row) => row.ID as string);
    const stateRows = (
      openIds.length === 0
        ? []
        : await SELECT.from('ecf.Runs')
            .columns('ID', 'state')
            .where({ ID: { in: openIds } })
    ) as { ID: string; state: string }[];
    const states = new Map(stateRows.map((row) => [row.ID, JSON.parse(row.state) as RunState]));
    const reasons = first(failed, (step) => step.run_ID);
    const linked = first(links, (link) => link.run_ID);
    const earlier = new Set(past.map((link) => link.run_ID));
    const developer = req.user.is('Developer');
    const roles: string[] = ROLE_NAMES.filter((role) => req.user.is(role));

    for (const row of rows) {
      const status = row.status ?? '';
      const ended = ENDED.includes(status);
      const link = linked.get(row.ID as string);
      const reason = reasons.get(row.ID as string);
      const state = states.get(row.ID as string);
      row.workItemUrl = row.workItem ? workItemUrl(row.kind ?? 'task', row.workItem) : null;
      row.detail =
        status === 'failed'
          ? (reason?.reason ?? null)
          : status === 'paused'
            ? // A run that is held for a key says why; one a person paused needs no reason.
              state?.failure?.heldBy === undefined
              ? null
              : state.failure.reason
            : status === 'awaiting-start'
              ? `Stage "${row.stage}" waits to be started.`
              : status === 'awaiting-decision' || status === 'awaiting-change'
                ? (link?.note ?? (link ? `Pull request ${link.number}` : null))
                : null;
      // What the run worked from changed, and the template lets it go on (RUN-05).
      if (state?.outdated) {
        const { stage, fields } = state.outdated;
        row.detail = `The work item changed after the stage "${stage}" had worked from it: ${fields}.${row.detail ? ` ${row.detail}` : ''}`;
      }
      row.dueAt =
        stages.find(
          (stage) =>
            stage.run_ID === row.ID && stage.stage === row.stage && stage.round === row.round,
        )?.gateDueAt ?? null;
      row.forMe =
        row.askedOf != null &&
        (roles.includes(row.askedOf) ||
          (row.accountable != null && row.accountable === req.user.id));
      // Whose turn it is where the run is (D61); the service checks the same when asked.
      const steers = row.steeredBy != null && roles.includes(row.steeredBy);
      row.canPause = steers && !ended && status !== 'paused';
      row.canResume = steers && status === 'paused';
      row.canCancel = steers && !ended;
      row.canRetry = steers && status === 'failed';
      row.canStartStage =
        status === 'awaiting-start' && row.askedOf != null && roles.includes(row.askedOf);
      row.canAttach = developer && !ended;
      row.canName = developer && !ended;
      row.hasChange = link !== undefined || earlier.has(row.ID as string);
    }

    // What a run has cost and may cost is shown with the run itself, not in a list of runs.
    const [one] = rows;
    if (rows.length === 1 && one) {
      let limit: number | undefined;
      try {
        limit =
          typeof one.revision_ID === 'string'
            ? costLimitOf(
                one.costLimit as number | string | null | undefined,
                await templateOfRevision(one.revision_ID),
              )
            : undefined;
      } catch {
        // A run whose template version cannot be read is shown without a limit.
        limit = undefined;
      }
      const spent = (await costOfRuns([one.ID as string])).get(one.ID as string);
      one.costSpent = spent?.cost ?? 0;
      one.costText = costText(spent ?? { cost: 0, assumed: 0 });
      one.costLimitNow = limit ?? null;
      one.canRaiseCost =
        req.user.is('ProcessAdmin') && limit !== undefined && !ENDED.includes(one.status ?? '');
      // Whether a person can take the place of a review every model declined: the service
      // checks the same when asked. Read for a failed run only: nothing else has such a review.
      one.canContinueWithoutReview = false;
      if (one.status === 'failed') {
        try {
          const found = await reviewToContinue(one.ID as string);
          one.canContinueWithoutReview =
            found !== undefined && 'review' in found && roles.includes(found.role);
        } catch {
          // A run whose template version cannot be read offers nothing.
        }
      }
    }
  });
}
