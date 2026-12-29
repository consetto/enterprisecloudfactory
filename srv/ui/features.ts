/**
 * Features and pull requests as the UI shows them (requirements D58; architecture, section
 * 7.17): the list of the features ECF has read, the page of one feature with the files changed
 * for it, their source as the main branch holds it and their versions, and the list of the pull
 * requests of ECF's runs.
 *
 * The code comes from the git provider at the moment of asking; ECF keeps no copy of it. ECF
 * knows the files of a feature from the pull requests of its runs: code that did not go through
 * ECF is not shown.
 */
import type {
  FileVersion,
  GitProviderPort,
  GitRepository,
  WorkItemDetail,
  WorkItemPort,
} from '@ecf/core';
import cds from '@sap/cds';
import { type ReviewByPersonRecord, reviewByPersonOf } from '../agents/review-by-person.ts';
import { TRANSPORT_REVIEW, type TransportReviewRecord } from '../agents/transport-review.ts';
import { type OutdatedCheck, outdatedOf } from '../systems/outdated-checks.ts';
import {
  TRANSPORT_CHECK,
  type TransportCheckRecord,
  transportCheckTitle,
} from '../systems/transport-check.ts';
import {
  TRANSPORT_GIT,
  type TransportGitRecord,
  transportGitTitle,
} from '../systems/transport-git.ts';
import {
  type CheckStepName,
  resultOfCheck,
  TRANSPORT_MARK,
  type TransportMarkRecord,
} from '../workitems/check-mark.ts';
import { webLinks } from './links.ts';
import { workItemUrl } from './run-views.ts';
import { countOf, readApart, refuseFiltersBy, scopeListsToProject } from './settings.ts';
import { runAddress } from './static.ts';

const STATES = 'ecf.WorkItemStates';
const PROJECTS = 'ecf.Projects';
const RUNS = 'ecf.Runs';
const FEATURE_RUNS = 'ecf.FeatureRuns';
const PULLS = 'ecf.AllRunPullRequests';
const LINKS = 'ecf.RunPullRequests';
const PAST = 'ecf.RunPullRequestsPast';
const DEPLOYMENTS = 'ecf.Deployments';
const ENDED = ['completed', 'stopped'];

/** How many versions of a file are listed. */
const MAX_VERSIONS = 30;
/** A file larger than this is not shown. */
const MAX_FILE_CHARS = 400_000;
/** For how long the files of a feature are remembered, so that opening a file asks git once. */
const REMEMBER_MS = 60_000;

export interface FeatureFile {
  path: string;
  change: 'added' | 'modified' | 'removed' | 'renamed';
  /** The pull requests that changed it, and whether one of them is not merged yet. */
  pullRequests: number[];
  pending: boolean;
}

export interface FeaturePage {
  feature: {
    id: string;
    displayId: string;
    title: string;
    project: string;
    status: string | null;
    statusText: string | null;
    priorityText: string | null;
    url: string | null;
    asOf: string;
    description: string | null;
    links: { name: string; url: string }[];
    notRead: string[];
  };
  requirements: { id: string; displayId: string; title: string; statusText: string | null }[];
  /** The latest run that works for the feature, as the lists show it. */
  standing: {
    run: string;
    statusText: string;
    asked: string | null;
    askedOf: string | null;
    detail: string | null;
    since: string | null;
    forMe: boolean;
    ended: boolean;
  } | null;
  code: {
    repository: string | null;
    branch: string | null;
    files: FeatureFile[];
    /** What the reader should know: what could not be read, and why there is nothing. */
    notes: string[];
  };
  pullRequests: {
    number: number;
    url: string;
    state: string;
    branch: string;
    run: string;
  }[];
  deployments: {
    system: string;
    role: string;
    commit: string;
    transport: string | null;
    at: string;
    checks: string;
    /** `deployed`: the system holds it. `restored`: a sandbox that was brought back. */
    state: 'deployed' | 'restored';
  }[];
  runs: { id: string; displayId: string; statusText: string; startedAt: string }[];
  /**
   * The latest check of what the transport requests of the feature hold (COD-18), or nothing
   * when the feature was never checked.
   */
  check: {
    run: string;
    at: string;
    /**
     * How the check went as a whole, as the link in Cloud ALM says it: the heading of the page.
     * `running` while the run goes on, `stuck` when a step failed and waits for a retry,
     * `cancelled` when a person ended the run. `by` is the step that decided a result that is
     * no pass.
     */
    overall: {
      result: 'passed' | 'failed' | 'incomplete' | 'running' | 'stuck' | 'cancelled';
      by: CheckStepName | null;
    };
    /** How the checks of the system went: the first step. */
    outcome: 'passed' | 'blocked' | 'incomplete';
    title: string;
    system: string;
    transports: {
      id: string;
      origin: string;
      found: boolean;
      owner: string | null;
      released: boolean | null;
    }[];
    findings: { severity: string; check: string; object: string | null; message: string }[];
    notChecked: string[];
    notes: string[];
    /** The AI review of the code against the specification, when the run made one. */
    review: {
      outcome: 'passed' | 'blocked' | 'incomplete';
      /** Nothing for a review that was not made: nothing to review, or nothing to review against. */
      verdict: string | null;
      summary: string | null;
      requirements: { displayId: string; title: string }[];
      criteria: { criterion: string; state: string; evidence: string }[];
      /** What ECF could not read for the review. */
      notRead: string[];
      /**
       * What of the specification the review was not given, and why: a picture in a
       * requirement, a design that is missing. The reviewer was told, and the review is whole.
       */
      notGiven: string[];
      /** What the reviewer says it could not review: a review with an entry here is incomplete. */
      notReviewed: string[];
    } | null;
    /**
     * Set when every model declined the AI review and a person continued the check without
     * it: no AI reviewed the code, and `review` is nothing. Who, when, and what they wrote.
     */
    reviewedBy: { by: string; note: string; at: string } | null;
    /**
     * Set when a deployment of ECF wrote into a transport request of the check since it was
     * made: the request carries code the check did not see, and the result no longer holds.
     */
    outdated: {
      at: string;
      /** The run whose deployment wrote, and the display id of its work item. */
      run: string;
      runDisplayId: string;
      request: string;
      /** How many objects it wrote. */
      objects: number;
    } | null;
    /** The comparison with git, when the run made one. */
    git: {
      outcome: 'passed' | 'blocked' | 'incomplete';
      title: string;
      /** The pull request of ECF with the version of the system. */
      pullRequest: { number: number; url: string } | null;
    } | null;
  } | null;
  /** Whether a run for the feature itself, as its check is, has not ended. */
  checking: boolean;
  /**
   * Whether the person who asks may have the feature checked now: they hold a role that starts
   * runs, and no check of it is under way.
   */
  canCheck: boolean;
}

/** The latest check of the transport requests of a feature, as its page shows it. */
async function checkOf(feature: string): Promise<FeaturePage['check']> {
  const { SELECT } = cds.ql;
  const row = (await cds.tx(async () => {
    const runs = (await SELECT.from(RUNS)
      .columns('ID')
      .where({ kind: 'feature', workItem: feature })) as { ID: string }[];
    if (runs.length === 0) return undefined;
    return SELECT.one
      .from('ecf.Artifacts')
      .columns('ID', 'run_ID', 'content', 'createdAt')
      .where({ kind: TRANSPORT_CHECK, run_ID: { in: runs.map((run) => run.ID) } })
      .orderBy('createdAt desc');
  })) as { ID: string; run_ID: string; content: string; createdAt: string } | undefined;
  if (!row) return null;
  let record: TransportCheckRecord;
  let reviewed: TransportReviewRecord | undefined;
  let byPerson: ReviewByPersonRecord | undefined;
  let compared: TransportGitRecord | undefined;
  let marked: TransportMarkRecord | undefined;
  let run: { status: string; endReason: string | null } | undefined;
  let outdated: OutdatedCheck | null;
  try {
    outdated = await outdatedOf(row.ID);
    record = JSON.parse(row.content) as TransportCheckRecord;
    // The review of the same run, where the run got that far.
    const kept = (await cds.tx(() =>
      SELECT.one
        .from('ecf.Artifacts')
        .columns('content')
        .where({ kind: TRANSPORT_REVIEW, run_ID: row.run_ID })
        .orderBy('createdAt desc'),
    )) as { content: string } | undefined;
    reviewed = kept ? (JSON.parse(kept.content) as TransportReviewRecord) : undefined;
    // A person in place of the AI review: then the run has no review of an agent to show.
    byPerson = await cds.tx(() => reviewByPersonOf(row.run_ID, [TRANSPORT_REVIEW]));
    if (byPerson) reviewed = undefined;
    const withGit = (await cds.tx(() =>
      SELECT.one
        .from('ecf.Artifacts')
        .columns('content')
        .where({ kind: TRANSPORT_GIT, run_ID: row.run_ID })
        .orderBy('createdAt desc'),
    )) as { content: string } | undefined;
    compared = withGit ? (JSON.parse(withGit.content) as TransportGitRecord) : undefined;
    const withMark = (await cds.tx(() =>
      SELECT.one
        .from('ecf.Artifacts')
        .columns('content')
        .where({ kind: TRANSPORT_MARK, run_ID: row.run_ID }),
    )) as { content: string } | undefined;
    marked = withMark ? (JSON.parse(withMark.content) as TransportMarkRecord) : undefined;
    run = (await cds.tx(() =>
      SELECT.one.from('ecf.Runs').columns('status', 'endReason').where({ ID: row.run_ID }),
    )) as { status: string; endReason: string | null } | undefined;
  } catch {
    return null;
  }
  const place = (path: string | null, line: number | null) =>
    path === null ? null : line === null ? path : `${path}, line ${line}`;
  const overall: NonNullable<FeaturePage['check']>['overall'] =
    run?.endReason === 'cancelled'
      ? { result: 'cancelled', by: null }
      : run?.endReason
        ? resultOfCheck(run.endReason === 'completed', [
            record.outcome,
            reviewed?.outcome,
            compared?.outcome,
          ])
        : { result: run?.status === 'failed' ? 'stuck' : 'running', by: null };
  return {
    run: row.run_ID,
    at: row.createdAt,
    overall,
    outcome: record.outcome,
    title: transportCheckTitle(record),
    system: record.system,
    reviewedBy: byPerson ? { by: byPerson.by, note: byPerson.note, at: byPerson.at } : null,
    outdated: outdated && {
      at: outdated.at,
      run: outdated.run,
      runDisplayId: outdated.runDisplayId,
      request: outdated.request,
      objects: outdated.objects.length,
    },
    transports: record.transports.map((transport) => ({
      id: transport.id,
      origin: transport.origin,
      found: transport.found,
      owner: transport.owner,
      released: transport.released,
    })),
    findings: [
      ...record.findings.map((finding) => ({
        severity: finding.severity,
        check: finding.check,
        object: finding.object,
        message: finding.message,
      })),
      // What the review found, at its file and line, after what the system found.
      ...(reviewed?.review?.findings ?? []).map((finding) => ({
        severity: finding.severity,
        check: 'AI review',
        object: place(finding.path, finding.line),
        message: [
          finding.title,
          finding.detail,
          finding.suggestion && `Suggested: ${finding.suggestion}`,
        ]
          .filter(Boolean)
          .join('\n'),
      })),
      // And how the objects stand to git.
      ...(compared?.findings ?? []).map((finding) => ({
        severity: finding.severity,
        check: finding.check,
        object: finding.object,
        message: finding.message,
      })),
    ],
    notChecked: [...record.notChecked],
    notes: [
      ...record.notes,
      ...(compared?.notes ?? []),
      // What people see in Cloud ALM of this check.
      ...(marked ? [`The feature in Cloud ALM has the link "${marked.name}".`] : []),
    ],
    git: compared
      ? {
          outcome: compared.outcome,
          title: transportGitTitle(compared),
          pullRequest: compared.pullRequest
            ? { number: compared.pullRequest.number, url: compared.pullRequest.url }
            : null,
        }
      : null,
    review: reviewed
      ? {
          outcome: reviewed.outcome,
          verdict: reviewed.review?.verdict ?? null,
          summary: reviewed.review?.summary ?? null,
          requirements: reviewed.requirements.map((requirement) => ({
            displayId: requirement.displayId,
            title: requirement.title,
          })),
          criteria: (reviewed.review?.criteria ?? []).map((entry) => ({ ...entry })),
          notRead: [...reviewed.notRead],
          // A record kept before the review said so has none.
          notGiven: [...(reviewed.notGiven ?? [])],
          notReviewed: [...(reviewed.review?.notReviewed ?? [])],
        }
      : null,
  };
}

export interface FeatureFileView {
  path: string;
  branch: string;
  /** The commit of the branch the source was read at. */
  head: string | null;
  /** The source as the branch holds it, or null when it holds no such file. */
  content: string | null;
  note: string | null;
  /** The commits that changed the file, newest first; a pull request that is open comes first. */
  versions: (FileVersion & { pullRequest: number | null })[];
}

interface PullRow {
  run: string;
  number: number;
  repository: string;
  branch: string;
  url: string;
  state: string;
  commit: string;
  past: boolean;
}

interface Place {
  repository: GitRepository;
  name: string;
  branch: string;
}

/** The repository and the main branch of the project a feature belongs to. */
async function placeOf(
  provider: GitProviderPort | undefined,
  projectId: string,
): Promise<Place | string> {
  if (!provider) return 'ECF is not connected to a git provider, so no code is shown.';
  const project = (await cds.tx(() =>
    cds.ql.SELECT.one.from(PROJECTS).columns('repository', 'branch').where({ ID: projectId }),
  )) as { repository: string | null; branch: string | null } | undefined;
  if (!project?.repository) return 'The project has no repository connected, so no code is shown.';
  const repository = provider.repository(project.repository);
  const branch = project.branch ?? (await repository.info()).defaultBranch;
  return { repository, name: project.repository, branch };
}

/**
 * The runs that work for a feature, newest first: those that noted it, and the other runs for
 * the same work item, as the list of features counts them.
 */
async function runsOf(
  feature: string,
): Promise<{ ID: string; displayId: string; status: string; startedAt: string }[]> {
  const { SELECT } = cds.ql;
  const noted = (await cds.tx(() =>
    SELECT.from(FEATURE_RUNS).columns('run').where({ feature }),
  )) as { run: string }[];
  if (noted.length === 0) return [];
  return (await cds.tx(() =>
    SELECT.from(RUNS)
      .columns('ID', 'displayId', 'status', 'startedAt')
      .where({ ID: { in: noted.map((row) => row.run) } })
      .orderBy('startedAt desc'),
  )) as { ID: string; displayId: string; status: string; startedAt: string }[];
}

const remembered = new Map<string, { at: number; files: FeatureFile[]; notes: string[] }>();

/** Forgets what was remembered of the files of features. For tests. */
export function forgetFeatureFiles(): void {
  remembered.clear();
}

/**
 * The files changed for a feature: those of the pull requests of its runs, each compared with
 * where its branch left the target.
 */
async function filesOf(
  feature: string,
  place: Place,
  pulls: readonly PullRow[],
): Promise<{ files: FeatureFile[]; notes: string[] }> {
  const known = remembered.get(feature);
  if (known && Date.now() - known.at < REMEMBER_MS) return known;
  const { SELECT } = cds.ql;
  const runs = [...new Set(pulls.map((pull) => pull.run))];
  const bases = new Map<string, string | null>();
  if (runs.length > 0) {
    const [current, past] = (await Promise.all([
      cds.tx(() =>
        SELECT.from(LINKS)
          .columns('run_ID', 'number', 'baseCommit')
          .where({ run_ID: { in: runs } }),
      ),
      cds.tx(() =>
        SELECT.from(PAST)
          .columns('run_ID', 'number', 'baseCommit')
          .where({ run_ID: { in: runs } }),
      ),
    ])) as { run_ID: string; number: number; baseCommit: string | null }[][];
    for (const row of [...(current ?? []), ...(past ?? [])]) {
      bases.set(`${row.run_ID}:${row.number}`, row.baseCommit);
    }
  }
  const files = new Map<string, FeatureFile>();
  const notes: string[] = [];
  // Oldest first, so that the latest change of a file is the one kept.
  for (const pull of [...pulls].reverse()) {
    if (pull.repository !== place.name || pull.state === 'closed') continue;
    const base = bases.get(`${pull.run}:${pull.number}`);
    if (!base) {
      notes.push(
        `The files of pull request ${pull.number} are not known: ECF has not read where its branch started.`,
      );
      continue;
    }
    try {
      const comparison = await place.repository.compare(base, pull.commit);
      if (!comparison.complete) {
        notes.push(
          `Pull request ${pull.number} changed more files than the provider lists; some are missing here.`,
        );
      }
      for (const file of comparison.files) {
        const before = files.get(file.path);
        files.set(file.path, {
          path: file.path,
          change:
            before && file.change !== 'removed'
              ? before.change === 'added'
                ? 'added'
                : file.change
              : file.change,
          pullRequests: [...new Set([...(before?.pullRequests ?? []), pull.number])],
          pending: pull.state === 'open' || (before?.pending ?? false),
        });
      }
    } catch {
      notes.push(
        `The files of pull request ${pull.number} could not be read from the repository now.`,
      );
    }
  }
  const result = {
    at: Date.now(),
    files: [...files.values()].sort((a, b) => a.path.localeCompare(b.path)),
    notes,
  };
  remembered.set(feature, result);
  // What is no longer fresh is forgotten: the map does not grow with every feature looked at.
  for (const [key, kept] of remembered) {
    if (result.at - kept.at >= REMEMBER_MS) remembered.delete(key);
  }
  return result;
}

const pullsOf = async (runs: readonly string[]): Promise<PullRow[]> =>
  runs.length === 0
    ? []
    : ((await cds.tx(() =>
        cds.ql.SELECT.from(PULLS)
          .columns(
            'run',
            'number',
            'repository',
            'branch',
            'url',
            'state',
            'commit',
            'past',
            'attachedAt',
          )
          .where({ run: { in: [...runs] } })
          .orderBy('attachedAt desc'),
      )) as PullRow[]);

interface FeatureState {
  ID: string;
  displayId: string;
  fields: string;
  lastSeenAt: string;
  project_ID: string;
  project: string;
}

const stateOf = async (id: string): Promise<FeatureState | undefined> =>
  (await cds.tx(() =>
    cds.ql.SELECT.one
      .from(STATES)
      .columns('ID', 'displayId', 'fields', 'lastSeenAt', 'project_ID', 'project.name as project')
      .where({ kind: 'feature', ID: id }),
  )) as FeatureState | undefined;

/**
 * Everything the page of a feature shows.
 *
 * @returns Nothing when ECF has read no such feature.
 */
export async function featurePage(
  service: cds.ApplicationService,
  port: WorkItemPort | undefined,
  provider: GitProviderPort | undefined,
  id: string,
  user?: Pick<cds.User, 'is'>,
): Promise<FeaturePage | undefined> {
  const { SELECT } = cds.ql;
  const state = await stateOf(id);
  if (!state) return undefined;
  const fields = JSON.parse(state.fields) as Record<string, unknown>;

  let detail: WorkItemDetail | undefined;
  const notRead: string[] = [];
  if (!port) notRead.push('ECF is not connected to Cloud ALM, so the description is not shown.');
  else {
    try {
      detail = await port.readDetail({ kind: 'feature', id });
      if (!detail) notRead.push('Cloud ALM has no such feature any more.');
    } catch {
      notRead.push('Cloud ALM could not be reached now, so the description is not shown.');
    }
  }
  const listed =
    (await readApart<Record<string, unknown> | undefined>(
      service,
      SELECT.one
        .from('RunService.Features')
        .columns('ID', 'statusText', 'priorityText', 'run', 'runStatus', 'ecfState')
        .where({ ID: id }),
    )) ?? {};
  const word = (name: string) =>
    typeof listed[name] === 'string' ? (listed[name] as string) : null;

  const runs = await runsOf(id);
  // The latest thing ECF did for the feature, by the view the list reads: a run that works for
  // it, or its check. The page says of it what the list says.
  const latest = word('run');
  const shown = new Map<string, Record<string, unknown>>();
  let requirements: FeaturePage['requirements'] = [];
  if (latest !== null || runs.length > 0) {
    const rows = await readApart<Record<string, unknown>[]>(
      service,
      SELECT.from('RunService.Runs').where({
        ID: { in: [...runs.map((run) => run.ID), ...(latest === null ? [] : [latest])] },
      }),
    );
    for (const row of rows) shown.set(row.ID as string, row);
    const tasks = [
      ...new Set(rows.filter((row) => row.kind === 'task').map((row) => row.workItem as string)),
    ];
    if (tasks.length > 0) {
      requirements = (
        await readApart<
          { ID: string; displayId: string; title: string | null; statusText: string | null }[]
        >(
          service,
          SELECT.from('RunService.Requirements')
            .columns('ID', 'displayId', 'title', 'statusText')
            .where({ ID: { in: tasks } }),
        )
      ).map((row) => ({
        id: row.ID,
        displayId: row.displayId,
        title: row.title ?? row.displayId,
        statusText: row.statusText,
      }));
    }
  }

  const row = (latest === null ? undefined : shown.get(latest)) ?? {};
  const optional = (name: string) => (typeof row[name] === 'string' ? (row[name] as string) : null);
  const runStatus = word('runStatus') ?? '';
  const standing: FeaturePage['standing'] =
    latest === null
      ? null
      : {
          run: latest,
          statusText: word('ecfState') ?? runStatus,
          asked: optional('asked'),
          askedOf: optional('askedOf'),
          detail: optional('detail'),
          since: optional('since'),
          forMe: row.forMe === true,
          ended: ENDED.includes(runStatus),
        };

  // The runs for the feature itself are not among those that work for it: its check is one.
  const checking =
    (await cds.tx(() =>
      SELECT.one
        .from(RUNS)
        .columns('ID')
        .where({ kind: 'feature', workItem: id, status: { 'not in': ENDED } }),
    )) !== undefined;

  const pulls = await pullsOf(runs.map((run) => run.ID));
  const code: FeaturePage['code'] = { repository: null, branch: null, files: [], notes: [] };
  if (runs.length === 0) {
    code.notes.push('ECF has not worked on this feature, so it knows no code of it.');
  } else {
    try {
      const place = await placeOf(provider, state.project_ID);
      if (typeof place === 'string') code.notes.push(place);
      else {
        code.repository = place.name;
        code.branch = place.branch;
        const found = await filesOf(id, place, pulls);
        code.files = found.files;
        code.notes.push(...found.notes);
        if (pulls.length === 0)
          code.notes.push('The runs for this feature have no pull request yet.');
      }
    } catch {
      code.notes.push('The repository could not be reached now, so no code is shown.');
    }
  }

  let deployments: FeaturePage['deployments'] = [];
  if (runs.length > 0) {
    const rows = (await cds.tx(() =>
      SELECT.from(DEPLOYMENTS)
        .columns(
          'system',
          'role',
          'commit',
          'transport',
          'endedAt',
          'checks',
          'outcome',
          'restores',
        )
        .where({ run_ID: { in: runs.map((run) => run.ID) } })
        .orderBy('endedAt asc'),
    )) as {
      system: string;
      role: string;
      commit: string;
      transport: string | null;
      endedAt: string;
      checks: string;
      outcome: string;
      restores: boolean;
    }[];
    // Per system: the last deployment that wrote, and whether the system was brought back since.
    const last = new Map<string, FeaturePage['deployments'][number]>();
    for (const entry of rows) {
      if (entry.restores) {
        const before = last.get(entry.system);
        if (before && entry.outcome !== 'failed') before.state = 'restored';
        continue;
      }
      if (entry.outcome !== 'deployed' && entry.outcome !== 'unchanged') continue;
      last.set(entry.system, {
        system: entry.system,
        role: entry.role,
        commit: entry.commit,
        transport: entry.transport,
        at: entry.endedAt,
        checks: entry.checks,
        state: 'deployed',
      });
    }
    deployments = [...last.values()];
  }

  return {
    feature: {
      id,
      displayId: state.displayId,
      title: detail?.title || (typeof fields.title === 'string' ? fields.title : state.displayId),
      project: state.project,
      status: typeof fields.status === 'string' ? fields.status : null,
      statusText: word('statusText'),
      priorityText: word('priorityText'),
      url: workItemUrl('feature', id),
      asOf: state.lastSeenAt,
      description: detail ? detail.description : null,
      links: webLinks(detail?.links),
      notRead: [...notRead, ...(detail?.notRead ?? [])],
    },
    requirements,
    standing,
    code,
    // Once each, for the run it was last attached to.
    pullRequests: pulls
      .filter(
        (pull, index) =>
          pulls.findIndex(
            (other) => other.repository === pull.repository && other.number === pull.number,
          ) === index,
      )
      .map((pull) => ({
        number: pull.number,
        url: pull.url,
        state: pull.state,
        branch: pull.branch,
        run: pull.run,
      })),
    deployments,
    runs: runs.map((run) => ({
      id: run.ID,
      displayId: run.displayId,
      statusText: (shown.get(run.ID)?.statusText as string | undefined) ?? run.status,
      startedAt: run.startedAt,
    })),
    check: await checkOf(id),
    checking,
    canCheck:
      user !== undefined && (user.is('RequirementEngineer') || user.is('Developer')) && !checking,
  };
}

/** What a file view needs of a feature: where its code is, and that the file is one of its files. */
async function fileOfFeature(
  provider: GitProviderPort | undefined,
  id: string,
  path: string,
): Promise<
  { place: Place; file: FeatureFile; pulls: PullRow[] } | { problem: string; status: number }
> {
  const state = await stateOf(id);
  if (!state) return { problem: 'ECF has read no such feature.', status: 404 };
  const place = await placeOf(provider, state.project_ID);
  if (typeof place === 'string') return { problem: place, status: 409 };
  const pulls = await pullsOf((await runsOf(id)).map((run) => run.ID));
  const { files } = await filesOf(id, place, pulls);
  const file = files.find((candidate) => candidate.path === path);
  // Only files of the feature are shown here: this is no browser of the repository.
  if (!file)
    return { problem: 'This file is not among the files changed for the feature.', status: 404 };
  return { place, file, pulls };
}

/** One file of a feature: its source as the main branch holds it, and its versions. */
export async function featureFile(
  provider: GitProviderPort | undefined,
  id: string,
  path: string,
): Promise<FeatureFileView | { problem: string; status: number }> {
  const found = await fileOfFeature(provider, id, path);
  if ('problem' in found) return found;
  const { place, file, pulls } = found;
  const head = await place.repository.branchHead(place.branch);
  let content: string | null = null;
  let note: string | null = null;
  if (head) {
    try {
      content = await place.repository.file(head, path);
      if (content !== null && content.length > MAX_FILE_CHARS) {
        content = null;
        note = 'The file is too large to be shown here.';
      }
    } catch {
      note = 'The file is no text and is not shown.';
    }
  }
  if (content === null && note === null) {
    note = file.pending
      ? `The branch ${place.branch} does not hold this file yet: its pull request is not merged.`
      : `The branch ${place.branch} holds no such file: it was removed, or renamed.`;
  }
  const history = await place.repository.history(place.branch, path, MAX_VERSIONS);
  // A pull request that is open holds a version the branch does not have yet.
  const open = pulls.filter(
    (pull) => pull.state === 'open' && file.pullRequests.includes(pull.number),
  );
  return {
    path,
    branch: place.branch,
    head,
    content,
    note,
    versions: [
      ...open.map((pull) => ({
        commit: pull.commit,
        message: `Pull request ${pull.number}, not merged yet`,
        author: '',
        at: '',
        pullRequest: pull.number,
      })),
      ...history.map((version) => ({ ...version, pullRequest: null })),
    ],
  };
}

/** The source of a file of a feature at one commit. */
export async function featureVersion(
  provider: GitProviderPort | undefined,
  id: string,
  path: string,
  commit: string,
): Promise<
  | { path: string; commit: string; content: string | null; note: string | null }
  | { problem: string; status: number }
> {
  if (!/^[0-9a-f]{7,64}$/i.test(commit)) return { problem: 'This is no commit.', status: 400 };
  const found = await fileOfFeature(provider, id, path);
  if ('problem' in found) return found;
  try {
    const content = await found.place.repository.file(commit, path);
    if (content !== null && content.length > MAX_FILE_CHARS) {
      return { path, commit, content: null, note: 'The file is too large to be shown here.' };
    }
    return {
      path,
      commit,
      content,
      note: content === null ? 'This commit holds no such file.' : null,
    };
  } catch {
    return { path, commit, content: null, note: 'The file could not be read at this commit.' };
  }
}

/** The numbers of the home page for features and pull requests. */
export async function featureNumbers(projects: readonly string[] | null): Promise<{
  features: number;
  featuresInWork: number;
  pullRequests: number;
  pullRequestsOpen: number;
}> {
  const features = await countOf('RunService.Features', [], projects);
  const featuresInWork = await countOf(
    'RunService.Features',
    [{ ref: ['ecfOpen'] }, '=', { val: true }],
    projects,
  );
  const pullRequests = await countOf('RunService.PullRequestList', [], projects);
  const pullRequestsOpen = await countOf(
    'RunService.PullRequestList',
    [{ ref: ['state'] }, '=', { val: 'open' }],
    projects,
  );
  return { features, featuresInWork, pullRequests, pullRequestsOpen };
}

/** Registers the reading of features and pull requests for the views on the run service. */
export function registerFeatureViews(service: cds.ApplicationService): void {
  scopeListsToProject(service, ['Features', 'PullRequestList']);
  refuseFiltersBy(service, 'Features', ['url']);
  refuseFiltersBy(service, 'PullRequestList', ['runUrl']);
  service.after('READ', 'Features', (result) => {
    const rows = (Array.isArray(result) ? result : [result]) as (Record<string, unknown> | null)[];
    for (const row of rows) {
      if (typeof row?.ID === 'string') row.url = workItemUrl('feature', row.ID);
    }
  });

  service.after('READ', 'PullRequestList', (result) => {
    const rows = (Array.isArray(result) ? result : [result]) as (Record<string, unknown> | null)[];
    for (const row of rows) {
      if (typeof row?.run === 'string') row.runUrl = runAddress(row.run).replace(/^.*#/, '#');
    }
  });
}
