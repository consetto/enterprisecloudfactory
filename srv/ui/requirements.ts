/**
 * Requirements as the UI shows them (requirements D58, UI-04, UI-05; architecture, section
 * 7.17): the list of all requirements ECF has read, each with what ECF did for it last, and
 * the page of one requirement for people who are not technical: what Cloud ALM says, where the
 * requirement stands, and what the review found.
 */
import type { Template, WorkItemDetail, WorkItemPort } from '@ecf/core';
import cds from '@sap/cds';
import { templateOfRevision } from '../templates/templates.ts';
import { workItemUrl } from './run-views.ts';
import { projectScope } from './settings.ts';

const STATES = 'ecf.WorkItemStates';
const RUNS = 'ecf.Runs';
const STAGES = 'ecf.StageInstances';
const ARTIFACTS = 'ecf.Artifacts';
const FEATURES = 'ecf.RunFeatures';
const ENDED = ['completed', 'stopped'];

type Token = string | { ref?: string[]; val?: unknown; xpr?: Token[]; [name: string]: unknown };

interface RunRow {
  ID: string;
  revision_ID: string;
  template: string;
  status: string;
  stage: string;
  startedAt: string;
  endedAt: string | null;
  endReason: string | null;
}

/** Where a stage of the process stands, in the words of the progress line. */
export type StepState = 'done' | 'current' | 'waiting' | 'failed' | 'todo' | 'skipped' | 'stopped';

export interface RequirementPage {
  /** What Cloud ALM says. The fields are as ECF last read them; the description is read now. */
  requirement: {
    id: string;
    displayId: string;
    title: string;
    project: string;
    status: string | null;
    subStatus: string | null;
    approvalState: string | null;
    priority: number | null;
    /** The same in words, as the list shows them. */
    statusText: string | null;
    approvalText: string | null;
    priorityText: string | null;
    assignee: string | null;
    tags: string[];
    url: string | null;
    /** When ECF last read the requirement from Cloud ALM. */
    asOf: string;
    /** The description, or null when Cloud ALM could not be asked now. */
    description: string | null;
    images: number;
    documents: { displayId: string; title: string }[];
    links: { name: string; url: string }[];
    /** What could not be read, in words for people. */
    notRead: string[];
  };
  /** Where the requirement stands in ECF, or null when ECF has not worked on it. */
  progress: {
    run: string;
    template: string;
    steps: { id: string; name: string; state: StepState }[];
    /** The run as the lists show it: what it waits for and of whom. */
    statusText: string;
    asked: string | null;
    askedOf: string | null;
    detail: string | null;
    since: string | null;
    forMe: boolean;
    ended: boolean;
  } | null;
  /** The latest review of the requirement by an AI agent, as the agent wrote it. */
  review: { at: string; run: string; result: unknown } | null;
  features: {
    id: string;
    displayId: string;
    title: string;
    status: string | null;
    url: string | null;
  }[];
  runs: { id: string; template: string; statusText: string; startedAt: string }[];
  /** Whether the person who asks may start a run for the requirement now. */
  canStart: boolean;
}

/** Where each stage of the template stands for a run, in the order of the template. */
export function progressSteps(
  template: Template,
  run: Pick<RunRow, 'status' | 'stage' | 'endReason'>,
  instances: readonly { stage: string; state: string; enteredAt: string }[],
): { id: string; name: string; state: StepState }[] {
  const latest = new Map<string, string>();
  for (const instance of [...instances].sort((a, b) => a.enteredAt.localeCompare(b.enteredAt))) {
    latest.set(instance.stage, instance.state);
  }
  const ended = ENDED.includes(run.status);
  return template.stages.map((stage) => {
    const state = latest.get(stage.id);
    let step: StepState;
    if (!ended && stage.id === run.stage) {
      step =
        run.status === 'failed'
          ? 'failed'
          : run.status === 'awaiting-step' || run.status === 'running'
            ? 'current'
            : 'waiting';
    } else if (state === 'passed') step = 'done';
    else if (state === 'ended') step = run.endReason === 'completed' ? 'done' : 'stopped';
    else if (state === undefined) step = ended ? 'skipped' : 'todo';
    // Entered and left without passing: the stage is to be done again, or the run ended.
    else step = ended ? 'stopped' : 'todo';
    return { id: stage.id, name: stage.name ?? stage.id, state: step };
  });
}

/**
 * Everything the page of a requirement shows.
 *
 * @param service The run service: the run is read as its views show it.
 * @returns Nothing when ECF has read no such requirement.
 */
export async function requirementPage(
  service: cds.ApplicationService,
  port: WorkItemPort | undefined,
  id: string,
  user: cds.User,
): Promise<RequirementPage | undefined> {
  const { SELECT } = cds.ql;
  const state = (await cds.tx(() =>
    SELECT.one
      .from(STATES)
      .columns('ID', 'displayId', 'fields', 'lastSeenAt', 'project_ID', 'project.name as project')
      .where({ kind: 'task', ID: id }),
  )) as
    | { ID: string; displayId: string; fields: string; lastSeenAt: string; project: string }
    | undefined;
  if (!state) return undefined;
  const fields = JSON.parse(state.fields) as Record<string, unknown>;
  const text = (name: string) =>
    typeof fields[name] === 'string' ? (fields[name] as string) : null;
  const ref = { kind: 'task', id } as const;

  // What only Cloud ALM holds is read now. Without it the page shows what ECF has.
  let detail: WorkItemDetail | undefined;
  const notRead: string[] = [];
  if (!port) notRead.push('ECF is not connected to Cloud ALM, so the description is not shown.');
  else {
    try {
      detail = await port.readDetail(ref);
      if (!detail) notRead.push('Cloud ALM has no such requirement any more.');
    } catch {
      notRead.push('Cloud ALM could not be reached now, so the description is not shown.');
    }
  }

  const runs = (await cds.tx(() =>
    SELECT.from(RUNS)
      .columns(
        'ID',
        'revision_ID',
        'template',
        'status',
        'stage',
        'startedAt',
        'endedAt',
        'endReason',
      )
      .where({ kind: 'task', workItem: id })
      .orderBy('startedAt desc'),
  )) as RunRow[];
  const shown = new Map<string, Record<string, unknown>>();
  if (runs.length > 0) {
    const rows = (await service.run(
      SELECT.from('RunService.Runs').where({ ID: { in: runs.map((run) => run.ID) } }),
    )) as Record<string, unknown>[];
    for (const row of rows) shown.set(row.ID as string, row);
  }

  let progress: RequirementPage['progress'] = null;
  const [latest] = runs;
  if (latest) {
    const template = await templateOfRevision(latest.revision_ID);
    const instances = (await cds.tx(() =>
      SELECT.from(STAGES).columns('stage', 'state', 'enteredAt').where({ run_ID: latest.ID }),
    )) as { stage: string; state: string; enteredAt: string }[];
    const row = shown.get(latest.ID) ?? {};
    const optional = (name: string) =>
      typeof row[name] === 'string' ? (row[name] as string) : null;
    progress = {
      run: latest.ID,
      template: template.name ?? latest.template,
      steps: progressSteps(template, latest, instances),
      statusText: optional('statusText') ?? latest.status,
      asked: optional('asked'),
      askedOf: optional('askedOf'),
      detail: optional('detail'),
      since: optional('since'),
      forMe: row.forMe === true,
      ended: ENDED.includes(latest.status),
    };
  }

  let review: RequirementPage['review'] = null;
  if (runs.length > 0) {
    const artifact = (await cds.tx(() =>
      SELECT.one
        .from(ARTIFACTS)
        .columns('run_ID', 'content', 'createdAt')
        .where({ kind: 'requirement-review', run_ID: { in: runs.map((run) => run.ID) } })
        .orderBy('createdAt desc'),
    )) as { run_ID: string; content: string; createdAt: string } | undefined;
    if (artifact) {
      review = {
        at: artifact.createdAt,
        run: artifact.run_ID,
        result: JSON.parse(artifact.content),
      };
    }
  }

  // The features: as Cloud ALM links them now, or as the runs noted them.
  const features = new Map<string, RequirementPage['features'][number]>();
  if (runs.length > 0) {
    const noted = (await cds.tx(() =>
      SELECT.from(FEATURES)
        .columns('feature', 'displayId', 'title')
        .where({ run_ID: { in: runs.map((run) => run.ID) } }),
    )) as { feature: string; displayId: string; title: string }[];
    for (const row of noted) {
      features.set(row.feature, {
        id: row.feature,
        displayId: row.displayId,
        title: row.title,
        status: null,
        url: workItemUrl('feature', row.feature),
      });
    }
  }
  if (port && detail) {
    try {
      for (const feature of await port.featuresOf(ref)) {
        features.set(feature.id, {
          id: feature.id,
          displayId: feature.displayId,
          title: feature.title,
          status: feature.status,
          url: workItemUrl('feature', feature.id),
        });
      }
    } catch {
      notRead.push('The features linked in Cloud ALM could not be read now.');
    }
  }

  const tags = Array.isArray(fields.tags) ? (fields.tags as unknown[]).map(String) : [];
  // The names of Cloud ALM's codes are kept in one place: the list.
  const row = ((await service.run(
    SELECT.one
      .from('RunService.Requirements')
      .columns('ID', 'statusText', 'approvalText', 'priorityText')
      .where({ ID: id }),
  )) ?? {}) as Record<string, unknown>;
  const listed = (name: string) => (typeof row[name] === 'string' ? (row[name] as string) : null);
  return {
    requirement: {
      id,
      displayId: state.displayId,
      title: detail?.title ?? text('title') ?? state.displayId,
      project: state.project,
      status: text('status'),
      subStatus: text('subStatus'),
      approvalState: text('approvalState'),
      priority: typeof fields.priority === 'number' ? fields.priority : null,
      statusText: listed('statusText'),
      approvalText: listed('approvalText'),
      priorityText: listed('priorityText'),
      assignee: text('assignee'),
      tags,
      url: workItemUrl('task', id),
      asOf: state.lastSeenAt,
      description: detail ? detail.description : null,
      images: detail?.images ?? 0,
      documents: (detail?.documents ?? []).map((document) => ({
        displayId: document.displayId,
        title: document.title,
      })),
      links: (detail?.links ?? []).map((link) => ({ name: link.name, url: link.url })),
      notRead: [...notRead, ...(detail?.notRead ?? [])],
    },
    progress,
    review,
    features: [...features.values()],
    runs: runs.map((run) => ({
      id: run.ID,
      template: run.template,
      statusText: (shown.get(run.ID)?.statusText as string | undefined) ?? run.status,
      startedAt: run.startedAt,
    })),
    canStart: user.is('Contributor') && (!latest || ENDED.includes(latest.status)),
  };
}

/** The condition "belongs to this project", joined to what was asked. */
const inProject = (where: Token[] | undefined, project: string): Token[] => {
  const scope: Token[] = [{ ref: ['project_ID'] }, '=', { val: project }];
  return where && where.length > 0 ? [{ xpr: where }, 'and', ...scope] : scope;
};

/** How many requirements ECF has read, and for how many a run is not ended. */
export async function requirementNumbers(
  project: string | null,
): Promise<{ requirements: number; requirementsInWork: number }> {
  const count = async (where: Token[]): Promise<number> => {
    const query = cds.ql.SELECT.one.from('RunService.Requirements').columns('count(*) as n');
    const scoped = project ? inProject(where, project) : where;
    if (scoped.length > 0)
      (query as unknown as { SELECT: { where: Token[] } }).SELECT.where = scoped;
    const row = (await cds.tx(() => query)) as { n?: number | string } | undefined;
    return Number(row?.n ?? 0);
  };
  const [requirements, requirementsInWork] = await Promise.all([
    count([]),
    count([{ ref: ['ecfOpen'] }, '=', { val: true }]),
  ]);
  return { requirements, requirementsInWork };
}

/** Registers the reading of requirements for the views on the run service. */
export function registerRequirementViews(service: cds.ApplicationService): void {
  service.before('READ', 'Requirements', (req) => {
    type Select = { SELECT?: { where?: Token[] } };
    // A list is scoped to the project the UI names; one requirement is read by its key.
    const project = (req.params ?? []).length === 0 ? projectScope(req) : null;
    if (!project || !(req.query as Select).SELECT) return;
    const copy = (cds.ql as unknown as { clone(query: unknown): unknown }).clone;
    const query = copy(req.query) as Select;
    const select = query.SELECT as NonNullable<Select['SELECT']>;
    select.where = inProject(select.where, project);
    req.query = query as never;
  });

  service.after('READ', 'Requirements', (result) => {
    const rows = (Array.isArray(result) ? result : [result]) as (Record<string, unknown> | null)[];
    for (const row of rows) {
      if (typeof row?.ID === 'string') row.url = workItemUrl('task', row.ID);
    }
  });
}
