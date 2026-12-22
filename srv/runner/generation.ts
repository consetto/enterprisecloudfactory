/**
 * An agent that generates code, in a job of the git provider's pipeline (requirements COD-01,
 * COD-02, COD-03, GOV-04, GOV-09; architecture, section 7.4).
 *
 * ECF does not run this agent itself. It starts a pipeline on the default branch of the
 * repository, which calls the agent pipeline pinned by commit, and hands it a task: the role,
 * the request with its material, the form of the answer, the limits. The job works on a copy of
 * a commit and stores a result. ECF reads the run of the pipeline at intervals, and when it has
 * ended, takes the result once:
 *
 *   - it accepts a result only from the run it started itself, and only when that run called the
 *     agent pipeline at a commit the caller pinned;
 *   - it checks the result against its form, and the change against the rules for changes;
 *   - it commits the change to the branch of the work item, as itself, with the branch still at
 *     the commit the agent worked on;
 *   - it opens the pull request of the run when there is none.
 *
 * The agent and the job never write to the repository, and a change is committed whole or not at
 * all. A run of the agent that hit a limit returns no change: what it left behind is kept with
 * the step, as evidence, and never committed.
 */
import { createHash, randomBytes } from 'node:crypto';
import {
  type AgentStep,
  CODE_CHANGE_SCHEMA,
  type CodeChange,
  type CodeReview,
  canonicalJson,
  commitMessage,
  type GitProviderPort,
  type JsonValue,
  judgeChange,
  type PipelineRun,
  pullRequestBody,
  pullRequestTitle,
  type RequirementReview,
  type ReviewOutcome,
  readCodeChange,
  renderSections,
  type Stage,
  type Step,
  type StepExecutor,
  type StepRequest,
  type StepResult,
  standingRules,
  stepTimeLimitMs,
  type TaskSection,
  workBranch,
} from '@ecf/core';
import {
  type AgentTask,
  encodeTask,
  RESULT_ARTIFACT,
  RESULT_FILE,
  readStepRunResult,
  type StepRunResult,
  TASK_SCHEMA,
} from '@ecf/step-runner';
import cds from '@sap/cds';
import { pathOf, reviewText } from '../agents/code-review.ts';
import { type DocumentRead, knowledgeDocuments } from '../agents/knowledge.ts';
import { recordAuditEvent } from '../audit/audit-store.ts';
import {
  OFFLINE_CHECK,
  type OfflineCheckRecord,
  offlineCheckText,
  takeUnitTests,
} from '../checks/offline-check.ts';
import { mappedFolders } from '../git/folders.ts';
import { commitOnBranch, ownBranch, pullRequestOfRun } from '../git/own-changes.ts';
import { gitProvider, workItemPort } from '../ports.ts';
import { reportStepResult, stepWaits } from '../runs/steps.ts';
import { renderSystemCheck, type SystemCheckRecord } from '../systems/system-check.ts';
import { linkToFeatureOfRun } from '../workitems/feature.ts';

export const CODE_CHANGE = 'code-change';
/** What a run of the agent that did not complete left behind, kept as evidence. */
export const PARTIAL_CHANGE = 'code-change-partial';

const JOBS = 'ecf.RunnerJobs';
const STEPS = 'ecf.StepExecutions';
const PROJECTS = 'ecf.Projects';
const LINKS = 'ecf.RunPullRequests';
const ARTIFACTS = 'ecf.Artifacts';
const INVOCATIONS = 'ecf.AgentInvocations';

/** The agent product of the step program talks to this address, and is given no other. */
const ENDPOINT = 'https://api.anthropic.com';
/** How many turns an agent in the runner gets when the template does not say. */
const DEFAULT_TURNS = 60;
/** Of the time of the step, this much is kept for waiting for a runner and for setting it up. */
const JOB_OVERHEAD_SECONDS = 240;
/** The most bytes ECF unpacks of what a job stored. */
const MAX_RESULT_BYTES = 32 * 1024 * 1024;
/** The patch kept with the step is cut at this length. */
const MAX_KEPT_PATCH = 200_000;
/** How much of what the agent said about a refused change goes into the reason of the step. */
const MAX_SAID = 600;
/** An instance that began taking a result and gave no sign for this long is taken to be gone. */
function takingGraceMs(): number {
  const seconds = (cds.env as { ecf?: { runner?: { takingGraceSeconds?: unknown } } }).ecf?.runner
    ?.takingGraceSeconds;
  return typeof seconds === 'number' && seconds > 0 ? seconds * 1000 : 5 * 60_000;
}

const LOG = cds.log('runner');

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

import { type RunnerSettings, runnerSettings } from './settings.ts';

export { type RunnerSettings, runnerSettings };

export interface JobRow {
  stepKey: string;
  /** `agent`: an agent generates. `unit-tests`: the tests of a revision run without a system. */
  kind: 'agent' | 'unit-tests';
  run_ID: string;
  stage: string;
  round: number;
  step: string;
  attempt: number;
  repository: string;
  branch: string;
  target: string;
  governing: string;
  headCommit: string;
  pipeline: string;
  pipelineRun: string | null;
  url: string | null;
  state: 'starting' | 'started' | 'taking' | 'taken' | 'failed' | 'abandoned';
  startedAt: string;
  readAt: string | null;
  commit: string | null;
  task: string;
  model: string;
  costLimit: number;
}

/** A generated change as ECF keeps it: what the agent said, and what ECF did with it. */
export interface CodeChangeRecord {
  readonly change: CodeChange;
  readonly repository: string;
  readonly branch: string;
  readonly pullRequest: number;
  /** The commit the agent worked on, and the commit ECF wrote. */
  readonly base: string;
  readonly commit: string;
  readonly files: readonly { readonly path: string; readonly change: 'written' | 'removed' }[];
  readonly agent: StepRunResult['agent'];
  readonly usage: StepRunResult['usage'];
  /** The run of the pipeline, and the commit of the agent pipeline it called. */
  readonly pipeline: { readonly run: string; readonly url: string; readonly commit: string };
  /** Actions of the agent that were refused for lack of a permission. */
  readonly denials: number;
  readonly notes: readonly string[];
  readonly patch: string;
  /** The Cloud ALM documents given as project knowledge, each in the version read (AI-07). */
  readonly documents: readonly DocumentRead[];
  /** The person who answers for the change (GOV-04). */
  readonly accountable: string | null;
}

const failed = (reason: string): StepResult => ({ outcome: 'failed', reason });

/** What a review of the code found, as material for the agent that repairs it. */
function codeReviewText(review: CodeReview): string {
  const place = (path: string | null, line: number | null) =>
    path === null ? 'the change as a whole' : line === null ? path : `${path}, line ${line}`;
  return [
    review.summary,
    '',
    ...review.criteria
      .filter((entry) => entry.state !== 'met')
      .map(
        (entry) =>
          `Acceptance criterion ${entry.state === 'not-met' ? 'not met' : 'not shown to be met'}: ${entry.criterion}. ${entry.evidence}`,
      ),
    '',
    ...review.findings.map((finding) =>
      [
        `[${finding.severity}] ${place(finding.path, finding.line)}: ${finding.title}`,
        finding.detail,
        ...(finding.suggestion === null ? [] : [`Suggested: ${finding.suggestion}`]),
      ].join('\n'),
    ),
  ]
    .join('\n')
    .trim();
}

/** Carries out agent steps that run in the runner: the generation of code. */
export class GenerationExecutor implements StepExecutor {
  private readonly settings: RunnerSettings;

  constructor(settings: RunnerSettings = runnerSettings()) {
    this.settings = settings;
  }

  problems(step: Step, _stage: Stage): readonly string[] {
    if (step.type !== 'agent') return [];
    const problems: string[] = [];
    if (step.mode !== 'generate' || step.result !== CODE_CHANGE) {
      problems.push(
        `Step "${step.id}" runs in the runner. There ECF carries out agents that generate code: mode generate with the result ${CODE_CHANGE}.`,
      );
    }
    if (step.sapSystem !== undefined) {
      problems.push(
        `Step "${step.id}" runs in the runner, where an agent reaches no SAP system. The system's answer comes from the checks after it.`,
      );
    }
    if (step.publish !== undefined) {
      problems.push(
        `Step "${step.id}" generates a change. It is shown as the pull request of the run and needs no publish.`,
      );
    }
    if (!gitProvider()) {
      problems.push(
        `Step "${step.id}" runs in the pipeline of a git provider, but none is configured for this installation.`,
      );
    }
    return problems;
  }

  /** What the agent reads: its role, the requirement, and what earlier checks of this run found. */
  private async gather(
    request: StepRequest,
    step: AgentStep,
    head: string,
    existing: boolean,
    design: string | undefined,
  ): Promise<{ role: string; prompt: string; title: string; documents: DocumentRead[] } | string> {
    const { SELECT } = cds.ql;
    const file = async (path: string) => {
      const content = await request.file(path);
      if (content === undefined) throw new Error(`The file "${path}" of the template is missing.`);
      return content;
    };
    const sections: TaskSection[] = [];
    for (const path of step.knowledge ?? []) {
      sections.push({
        title: `Project knowledge: ${path}`,
        text: await file(path),
        untrusted: false,
      });
    }
    const port = workItemPort();
    const knowledge = await knowledgeDocuments(port, step.documents ?? []);
    if (typeof knowledge === 'string') return knowledge;
    sections.push(...knowledge.sections);

    const detail = await port?.readDetail(request.run.workItem);
    if (!detail) return 'Cloud ALM no longer has this work item, or does not show it to ECF.';
    sections.push({
      title: `The requirement to implement (${request.run.workItem.displayId})`,
      text: `Title: ${detail.title}\n\nDescription:\n${detail.description || '(no description)'}`,
      untrusted: true,
    });

    const latest = async (kind: string) =>
      (await cds.tx(() =>
        SELECT.one
          .from(ARTIFACTS)
          .columns('content', 'createdAt')
          .where({ run_ID: request.run.id, kind })
          .orderBy('createdAt desc'),
      )) as { content: string; createdAt: string } | undefined;
    const reviewed = await latest('requirement-review');
    if (reviewed) {
      sections.push({
        title: 'What the AI review of the requirement found in this run',
        text: reviewText(JSON.parse(reviewed.content) as RequirementReview),
        untrusted: true,
      });
    }

    // The outer loop (COD-02): what the review and the system said about the change so far.
    // Only what was found after the last generation counts: older findings were answered by it.
    const generated = await latest(CODE_CHANGE);
    const since = generated === undefined ? 0 : new Date(generated.createdAt).getTime();
    const about = (commit: string) =>
      commit === head
        ? `the commit ${commit.slice(0, 10)}, which is what you find in the working copy`
        : `the commit ${commit.slice(0, 10)}; the working copy holds the later commit ${head.slice(0, 10)}`;
    let feedback = 0;
    const review = await latest('code-review');
    if (review && new Date(review.createdAt).getTime() >= since) {
      const record = JSON.parse(review.content) as {
        review: CodeReview;
        commit: string;
        outcome: ReviewOutcome;
      };
      if (record.outcome !== 'passed') {
        feedback += 1;
        sections.push({
          title: `To repair: what the AI code review found about ${about(record.commit)}`,
          text: codeReviewText(record.review),
          untrusted: true,
        });
      }
    }
    const offline = await latest(OFFLINE_CHECK);
    if (offline && new Date(offline.createdAt).getTime() >= since) {
      const record = JSON.parse(offline.content) as OfflineCheckRecord;
      if (record.outcome !== 'passed') {
        feedback += 1;
        sections.push({
          title: `To repair: what the checks without a system found about ${about(record.commit)}`,
          text: offlineCheckText(record),
          untrusted: true,
        });
      }
    }
    const checked = await latest('system-check');
    if (checked && new Date(checked.createdAt).getTime() >= since) {
      const record = JSON.parse(checked.content) as SystemCheckRecord;
      if (record.outcome !== 'passed') {
        feedback += 1;
        sections.push({
          title: `To repair: what the SAP system ${record.system} said about ${about(record.commit)}`,
          text: renderSystemCheck(record),
          untrusted: true,
        });
      }
    }

    const mark = randomBytes(9).toString('base64url');
    const task = [
      `Implement the requirement ${request.run.workItem.displayId} in the working copy, as your role describes.`,
      existing
        ? 'The working copy is the branch of this work item: it already holds a change for it.'
        : 'The working copy is the branch the change will go to; nothing was changed for this work item yet.',
      design === undefined
        ? ''
        : `The approved design is the file ${design} in the working copy. Implement what it says. Where it and the requirement differ, follow the design and say so among your assumptions. Do not change that file.`,
      feedback > 0
        ? 'Sections titled "To repair" say what checks after the last change found. Repair what they found, keep what was right, and do not start over.'
        : '',
      'When you are done, run the offline check with the command ecf-check, repair what it reports about your change, and answer in the form you are given.',
    ]
      .filter((line) => line !== '')
      .join(' ');
    return {
      role: `${await file(step.role)}\n\n${standingRules(mark, true)}`,
      prompt: `${task}\n\n${renderSections(sections, mark)}`,
      title: detail.title,
      documents: knowledge.documents,
    };
  }

  async execute(request: StepRequest): Promise<StepResult | 'accepted'> {
    const { SELECT, INSERT, UPDATE } = cds.ql;
    const provider = gitProvider();
    const step = request.step;
    if (step.type !== 'agent' || !provider) {
      return failed('Nothing is configured that carries out this step in a runner.');
    }
    const cost = step.limits?.cost;
    if (cost === undefined) return failed(`Step "${step.id}" has no cost limit.`);

    // The same attempt delivered again: the job was started, and its result is on its way.
    const known = (await cds.tx(() =>
      SELECT.one.from(JOBS).columns('state').where({ stepKey: request.key }),
    )) as { state: JobRow['state'] } | undefined;
    if (known && known.state !== 'starting') return 'accepted';

    const project = (await cds.tx(() =>
      SELECT.one.from(PROJECTS).columns('repository', 'branch').where({ ID: request.run.project }),
    )) as { repository: string | null; branch: string | null } | undefined;
    if (!project?.repository) return failed('The project of the run has no repository connected.');
    const repository = provider.repository(project.repository);
    const info = await repository.info();
    const target = project.branch ?? info.defaultBranch;
    const governing = await repository.branchHead(target);
    if (governing === null) return failed(`${project.repository} has no branch ${target}.`);

    // Where the change goes: the branch of the run's pull request, or the branch of the work item.
    const link = (await cds.tx(() =>
      SELECT.one.from(LINKS).columns('branch').where({ run_ID: request.run.id }),
    )) as { branch: string } | undefined;
    const detail = await workItemPort()?.readDetail(request.run.workItem);
    if (!detail)
      return failed('Cloud ALM no longer has this work item, or does not show it to ECF.');
    const natural = workBranch(request.run.workItem.displayId, detail.title);
    const own = link
      ? { branch: link.branch, head: await repository.branchHead(link.branch) }
      : await ownBranch(repository, natural);
    if (!own) {
      return failed(`${project.repository} holds too many branches named like ${natural}.`);
    }
    const { branch, head: existing } = own;
    if (branch === target) {
      return failed(
        `The change would go to ${target} itself. ECF writes to branches of its own only.`,
      );
    }
    if (link && existing === null) {
      return failed(`The branch ${branch} of the run's pull request no longer exists.`);
    }
    const head = existing ?? governing;

    // The approved design, where the template names one: a file of the commit the agent works on.
    const design = step.design === undefined ? undefined : pathOf(step.design, request);
    if (design !== undefined && (await repository.file(head, design)) === null) {
      return failed(
        `The template names the approved design ${design}, and the commit ${head.slice(0, 10)} the agent would work on has no such file.`,
      );
    }
    const gathered = await this.gather(
      request,
      step,
      head,
      existing !== null && existing !== governing,
      design,
    );
    if (typeof gathered === 'string') return failed(gathered);
    const seconds = Math.max(60, Math.floor(stepTimeLimitMs(step) / 1000) - JOB_OVERHEAD_SECONDS);
    const task: AgentTask = {
      schema: TASK_SCHEMA,
      key: request.key,
      model: this.settings.model,
      role: gathered.role,
      prompt: gathered.prompt,
      form: CODE_CHANGE_SCHEMA,
      commands: step.commands ?? null,
      limits: { turns: step.limits?.turns ?? DEFAULT_TURNS, cost, seconds },
    };
    let encoded: string;
    try {
      encoded = encodeTask(task);
    } catch (error) {
      return failed(
        `${(error as Error).message} Shorten the role, the project knowledge or the requirement.`,
      );
    }

    const row = {
      stepKey: request.key,
      kind: 'agent',
      run_ID: request.run.id,
      stage: request.stage,
      round: request.round,
      step: step.id,
      attempt: request.attempt,
      repository: project.repository,
      branch,
      target,
      governing,
      headCommit: head,
      pipeline: this.settings.pipeline,
      state: 'starting',
      startedAt: new Date().toISOString(),
      task: JSON.stringify({
        task,
        documents: gathered.documents,
        accountable: request.accountable,
      }),
      model: task.model,
      costLimit: cost,
    };
    await cds.tx(async () => {
      if (known) await UPDATE.entity(JOBS).set(row).where({ stepKey: request.key });
      else await INSERT.into(JOBS).entries(row);
    });

    // The pipeline of the default branch runs: a branch cannot bring its own.
    const started = await repository.startPipeline({
      pipeline: this.settings.pipeline,
      branch: info.defaultBranch,
      inputs: { task: encoded, head_sha: head, governing_sha: governing, key: request.key },
    });
    if (!started.ok) {
      const reason = `The pipeline ${this.settings.pipeline} of ${project.repository} could not be started: ${started.message}`;
      await cds.tx(() =>
        UPDATE.entity(JOBS)
          .set({ state: 'failed', endedAt: new Date().toISOString(), note: reason.slice(0, 1000) })
          .where({ stepKey: request.key }),
      );
      return failed(reason);
    }
    // The job runs, and the step waits for it: noted together.
    await cds.tx(async () => {
      await UPDATE.entity(JOBS)
        .set({ state: 'started', pipelineRun: started.id, url: started.url })
        .where({ stepKey: request.key });
      await stepWaits(request);
    });
    LOG.info('started an agent job', { run: request.run.id, step: step.id, job: started.id });
    return 'accepted';
  }
}

export interface RunnerJobsRead {
  /** Jobs whose run of the pipeline was read. */
  read: number;
  /** Results taken: changes committed. */
  taken: number;
  /** Steps that failed with what their job returned, or with what it did not. */
  failed: number;
  /** Jobs the run no longer waited for. */
  abandoned: number;
}

/** The pipelines of one kind of job: the caller ECF starts, and what it has to have called. */
interface ExpectedPipelines {
  readonly pipeline: string;
  readonly agentPipeline: string;
  /** The repository that holds the called pipeline. */
  readonly repository: string;
  readonly commit?: string;
}

/**
 * What the run called of the pipeline ECF expects: the file of that name in that repository. A
 * file of the same name in another repository is another pipeline.
 */
function calledPipeline(
  run: PipelineRun,
  expected: ExpectedPipelines,
): PipelineRun['called'][number] | undefined {
  const from = `${expected.repository.toLowerCase()}/`;
  return run.called.find(
    (entry) =>
      entry.pipeline.toLowerCase().startsWith(from) &&
      entry.pipeline.endsWith(`/${expected.agentPipeline}`),
  );
}

/** Why ECF takes no result from this run of a pipeline, or nothing. */
function distrust(
  run: PipelineRun,
  settings: ExpectedPipelines,
  defaultBranch: string,
): string | undefined {
  if (run.event !== 'workflow_dispatch') {
    return `it was started by "${run.event}", not by ECF`;
  }
  if (!run.pipeline.endsWith(`/${settings.pipeline}`)) {
    return `it ran ${run.pipeline}, not ${settings.pipeline}`;
  }
  if (run.branch !== defaultBranch) {
    return `it ran the pipeline of the branch ${run.branch}, not of ${defaultBranch}`;
  }
  const called = calledPipeline(run, settings);
  if (!called) {
    const elsewhere = run.called.find((entry) =>
      entry.pipeline.endsWith(`/${settings.agentPipeline}`),
    );
    return elsewhere
      ? `it called ${elsewhere.pipeline}, and ECF takes ${settings.agentPipeline} from ${settings.repository} only`
      : `it did not call ${settings.agentPipeline}`;
  }
  if (!called.pinned) {
    return `it called ${settings.agentPipeline} by a name that can move, not by its commit`;
  }
  if (settings.commit !== undefined && called.commit !== settings.commit) {
    return `it called ${settings.agentPipeline} at ${called.commit.slice(0, 10)}, and this installation expects ${settings.commit.slice(0, 10)}`;
  }
  return undefined;
}

/**
 * Reads the jobs agents work in, and takes the result of each that has ended.
 *
 * Everything here may run twice or on two instances: a job is claimed before its result is
 * taken, and the commit ECF wrote is noted with the job, so that a repetition goes on from there.
 */
export async function readRunnerJobs(
  provider: GitProviderPort,
  settings: RunnerSettings = runnerSettings(),
): Promise<RunnerJobsRead> {
  const { SELECT, UPDATE } = cds.ql;
  const result: RunnerJobsRead = { read: 0, taken: 0, failed: 0, abandoned: 0 };
  const open = (await cds.tx(() =>
    SELECT.from(JOBS)
      .columns('stepKey')
      .where({ state: { in: ['started', 'taking'] } }),
  )) as { stepKey: string }[];

  for (const { stepKey } of open) {
    try {
      // Claim it, so that two instances do not take the same result.
      const job = await cds.tx(async () => {
        const row = (await SELECT.one.from(JOBS).where({ stepKey }).forUpdate()) as
          | JobRow
          | undefined;
        if (!row) return undefined;
        const stale =
          row.readAt === null || Date.now() - new Date(row.readAt).getTime() > takingGraceMs();
        if (row.state !== 'started' && !(row.state === 'taking' && stale)) return undefined;
        await UPDATE.entity(JOBS)
          .set({ state: 'taking', readAt: new Date().toISOString() })
          .where({ stepKey });
        return row;
      });
      if (!job) continue;
      const outcome = await takeJob(provider, settings, job);
      if (outcome === 'waiting') {
        await cds.tx(() => UPDATE.entity(JOBS).set({ state: 'started' }).where({ stepKey }));
      } else {
        result[outcome] += 1;
      }
      result.read += 1;
    } catch (error) {
      // The next reading tries again: the job goes back to where it was.
      await cds
        .tx(() => UPDATE.entity(JOBS).set({ state: 'started' }).where({ stepKey, state: 'taking' }))
        .catch(() => undefined);
      LOG.error('reading an agent job failed', { stepKey, error: (error as Error).message });
    }
  }
  return result;
}

async function takeJob(
  provider: GitProviderPort,
  settings: RunnerSettings,
  job: JobRow,
): Promise<'waiting' | 'taken' | 'failed' | 'abandoned'> {
  const { SELECT, INSERT, UPDATE } = cds.ql;
  const at = { run_ID: job.run_ID, stage: job.stage, round: job.round, step: job.step };
  /** Notes how the job ended, in the transaction it is called in. */
  const ended = (state: JobRow['state'], note: string | null) =>
    UPDATE.entity(JOBS)
      .set({ state, endedAt: new Date().toISOString(), note: note?.slice(0, 1000) ?? null })
      .where({ stepKey: job.stepKey });
  const end = (state: JobRow['state'], note: string | null) => cds.tx(() => ended(state, note));

  const execution = (await cds.tx(() =>
    SELECT.one
      .from(STEPS)
      .columns('ID', 'state')
      .where({ ...at, attempt: job.attempt }),
  )) as { ID: string; state: string } | undefined;
  if (!execution || !['running', 'waiting'].includes(execution.state)) {
    await end('abandoned', `The step is ${execution?.state ?? 'gone'}; its job is no longer read.`);
    return 'abandoned';
  }
  /**
   * Gives the step its result. The end of the job, and what is kept of its work, are written
   * with the result or not at all: an instance that dies in between leaves the job to be taken
   * again, and never a job that is done with a step that waits for it for ever.
   */
  const report = async (
    state: 'taken' | 'failed',
    result: StepResult,
    keep?: () => Promise<void>,
  ): Promise<'taken' | 'failed' | 'abandoned'> => {
    const reported = await reportStepResult(execution.ID, result, undefined, async () => {
      await keep?.();
      await ended(state, result.outcome === 'failed' ? result.reason : null);
    });
    if (reported.taken) return state;
    await end('abandoned', 'The step no longer took a result; its job is no longer read.');
    return 'abandoned';
  };
  const fail = (reason: string, keep?: () => Promise<void>) =>
    report('failed', failed(reason), keep);
  if (job.pipelineRun === null) return fail('The job was never started.');

  const repository = provider.repository(job.repository);
  const run = await repository.pipelineRun(job.pipelineRun);
  if (!run)
    return fail(`${job.repository} no longer has the run ${job.pipelineRun} of the pipeline.`);
  if (run.state !== 'ended') return 'waiting';

  const where = run.url === '' ? '' : ` See ${run.url}`;
  // Each kind of job has its pipeline, and the pipeline it calls pinned by commit.
  const from = { repository: settings.repository ?? job.repository };
  const pipelines: ExpectedPipelines =
    job.kind === 'unit-tests'
      ? {
          pipeline: settings.checkPipeline,
          agentPipeline: settings.checkJobPipeline,
          ...from,
          ...(settings.checkCommit ? { commit: settings.checkCommit } : {}),
        }
      : {
          pipeline: settings.pipeline,
          agentPipeline: settings.agentPipeline,
          ...from,
          ...(settings.commit ? { commit: settings.commit } : {}),
        };
  const doubt = distrust(run, pipelines, (await repository.info()).defaultBranch);
  if (doubt !== undefined) {
    return fail(`ECF takes no result from the run ${run.id} of the pipeline: ${doubt}.${where}`);
  }
  const called = calledPipeline(run, pipelines);

  let files: ReadonlyMap<string, Uint8Array> | null;
  try {
    files = await repository.pipelineFiles(run.id, RESULT_ARTIFACT, MAX_RESULT_BYTES);
  } catch (error) {
    return fail(`The result of the job cannot be used: ${(error as Error).message}${where}`);
  }
  const bytes = files?.get(RESULT_FILE);
  if (!bytes) {
    return fail(
      `The job ended as ${run.conclusion ?? 'unknown'} without a result: ${job.kind === 'unit-tests' ? 'the tests were not started' : 'the agent was not started'}, or the job broke off.${where}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return fail(`The result of the job is not JSON.${where}`);
  }
  // The unit tests of a revision: the step that started the job finishes with what it returned.
  if (job.kind === 'unit-tests') {
    const taken = await takeUnitTests(provider, job, parsed);
    if ('failed' in taken) return fail(`${taken.failed}${where}`);
    return report('taken', taken.result);
  }
  const read = readStepRunResult(parsed);
  if ('fault' in read) return fail(`The result of the job is not a result: ${read.fault}${where}`);
  const returned = read.result;
  if (returned.key !== job.stepKey || returned.head !== job.headCommit) {
    return fail(
      `The result of the job is for another step or another commit than ECF asked for.${where}`,
    );
  }

  const sent = JSON.parse(job.task) as {
    task: AgentTask;
    documents: DocumentRead[];
    accountable: string | null;
  };
  const invocationId = cds.utils.uuid();
  const invocation = (outcome: string, reason: string | null) => ({
    ID: invocationId,
    ...at,
    attempt: job.attempt,
    product: `${returned.agent.product} ${returned.agent.version}`.trim().slice(0, 60),
    model: sent.task.model,
    answeredBy: returned.agent.model,
    endpoint: ENDPOINT,
    instructionsHash: sha256(sent.task.role),
    inputsHash: sha256(sent.task.prompt),
    inputs: sent.task.prompt,
    outcome,
    reason: reason?.slice(0, 1000) ?? null,
    inputTokens: returned.usage.inputTokens,
    outputTokens: returned.usage.outputTokens,
    cost: returned.usage.cost,
    costLimit: job.costLimit,
    requestId: null,
    requests: returned.usage.turns,
    sapSystem: null,
    lookups: null,
    startedAt: job.startedAt,
    endedAt: new Date().toISOString(),
  });
  /**
   * Keeps what a run left behind that is not committed, as evidence (point 62): the patch, and
   * the account of the agent where it gave one, so that what it said about a change ECF refused
   * is not only in the log of the pipeline (point 100).
   */
  const failKeeping = (outcome: string, reason: string, tail: string, account?: CodeChange) => {
    const kept =
      returned.patch !== ''
        ? ' What it left behind is kept with the step and was not committed.'
        : account
          ? ' Its answer is kept with the step.'
          : '';
    return fail(`${reason}${kept}${tail}`, async () => {
      await INSERT.into(INVOCATIONS).entries(invocation(outcome, reason));
      if (returned.patch === '' && !account) return;
      const content = canonicalJson({
        state: returned.state,
        reason,
        base: returned.head,
        patch: returned.patch.slice(0, MAX_KEPT_PATCH),
        ...(account ? { answer: account } : {}),
        pipeline: { run: run.id, url: run.url },
      } as unknown as JsonValue);
      await INSERT.into(ARTIFACTS).entries({
        ID: cds.utils.uuid(),
        ...at,
        kind: PARTIAL_CHANGE,
        content,
        hash: sha256(content),
        aiGenerated: true,
        invocation_ID: invocationId,
        createdAt: new Date().toISOString(),
      });
    });
  };

  if (returned.state !== 'completed') {
    const reason = returned.reason ?? `The run of the agent ended as ${returned.state}.`;
    return failKeeping(returned.state, reason, where);
  }
  const answer = readCodeChange(returned.form);
  if ('fault' in answer) {
    const reason = `The answer of the agent is not an account of a change: ${answer.fault}`;
    return failKeeping('invalid', reason, where);
  }
  const refused = judgeChange({
    changes: returned.changes,
    binary: returned.binary,
    folders: await mappedFolders(repository, job.governing),
  });
  if (refused.length > 0) {
    // What the agent said goes with the reason: an agent that changes nothing may say why, and
    // a person decides on that. The step fails all the same.
    const said = answer.change.summary.replace(/\s+/g, ' ').trim().slice(0, MAX_SAID);
    const reason = `The change of the agent was refused as a whole. ${refused.join(' ')}${
      said === '' ? '' : ` The agent said: "${said}"`
    }`;
    return failKeeping('refused', reason, where, answer.change);
  }

  // Commit, with the branch still where the agent started. A repetition finds the commit noted.
  const words = await runWords(job.run_ID);
  let commit = job.commit;
  if (commit === null) {
    const written = await commitOnBranch(repository, {
      branch: job.branch,
      head: job.headCommit,
      message: commitMessage({
        displayId: words.displayId,
        summary: answer.change.summary,
        run: job.run_ID,
        stage: job.stage,
        round: job.round,
        model: returned.agent.model,
        product: `${returned.agent.product} ${returned.agent.version}`.trim(),
        accountable: sent.accountable,
      }),
      changes: returned.changes,
    });
    if ('refused' in written) {
      return failKeeping('refused', written.refused, '');
    }
    commit = written.commit;
    await cds.tx(() => UPDATE.entity(JOBS).set({ commit }).where({ stepKey: job.stepKey }));
  }

  const detail = await workItemPort()?.readDetail(words.workItem);
  const pullRequest = await pullRequestOfRun(repository, {
    run: job.run_ID,
    stage: job.stage,
    branch: job.branch,
    target: job.target,
    commit,
    title: pullRequestTitle({ displayId: words.displayId, title: detail?.title ?? '' }),
    body: pullRequestBody({
      displayId: words.displayId,
      title: detail?.title ?? '',
      summary: answer.change.summary,
      notDone: answer.change.notDone,
      assumptions: answer.change.assumptions,
      accountable: sent.accountable,
    }),
  });

  // The feature of the run, where it has one, gets the pull request of the code as a link.
  const shown = await repository.pullRequest(pullRequest);
  if (shown) {
    await linkToFeatureOfRun(job.run_ID, {
      name: `Code, pull request ${pullRequest}`,
      url: shown.url,
    });
  }

  const record: CodeChangeRecord = {
    change: answer.change,
    repository: job.repository,
    branch: job.branch,
    pullRequest,
    base: job.headCommit,
    commit,
    files: returned.changes.map((change) => ({
      path: change.path,
      change: change.content === null ? 'removed' : 'written',
    })),
    agent: returned.agent,
    usage: returned.usage,
    pipeline: { run: run.id, url: run.url, commit: called?.commit ?? '' },
    denials: returned.denials,
    notes: returned.notes,
    patch: returned.patch.slice(0, MAX_KEPT_PATCH),
    documents: sent.documents,
    accountable: sent.accountable,
  };
  const content = canonicalJson(record as unknown as JsonValue);
  const result: StepResult = {
    outcome: 'succeeded',
    outputs: { commit, files: returned.changes.length },
    summary: answer.change.summary,
  };
  return report('taken', result, async () => {
    await INSERT.into(INVOCATIONS).entries(invocation('answered', null));
    await INSERT.into(ARTIFACTS).entries({
      ID: cds.utils.uuid(),
      ...at,
      kind: CODE_CHANGE,
      content,
      hash: sha256(content),
      aiGenerated: true,
      invocation_ID: invocationId,
      createdAt: new Date().toISOString(),
    });
    await recordAuditEvent({
      actor: { kind: 'system', id: 'run-engine' },
      action: 'run.change-committed',
      subject: { type: 'run', id: job.run_ID },
      details: {
        stage: job.stage,
        round: job.round,
        repository: job.repository,
        branch: job.branch,
        commit,
        base: job.headCommit,
        files: returned.changes.length,
        model: returned.agent.model,
        accountable: sent.accountable,
      },
    });
  });
}

async function runWords(runId: string): Promise<{
  displayId: string;
  workItem: { kind: 'task' | 'feature'; id: string; displayId: string };
}> {
  const { SELECT } = cds.ql;
  const run = (await cds.tx(() =>
    SELECT.one.from('ecf.Runs').columns('kind', 'workItem', 'displayId').where({ ID: runId }),
  )) as { kind: 'task' | 'feature'; workItem: string; displayId: string };
  return {
    displayId: run.displayId,
    workItem: { kind: run.kind, id: run.workItem, displayId: run.displayId },
  };
}

/**
 * Asks the git provider to end the jobs in which agents are at work now: for the switch that
 * stops all agents (AI-11). A job that works on would spend up to its limit while the switch
 * says that nothing runs. The reading of the jobs finds each one ended and fails its step,
 * which whoever steers the run retries when agents are allowed again. Jobs of the unit tests
 * hold no agent and run on.
 *
 * @returns How many jobs the provider was asked to end, and for how many that failed.
 */
export async function cancelAgentJobs(
  provider: GitProviderPort,
): Promise<{ asked: number; failed: number }> {
  const open = (await cds.tx(() =>
    cds.ql.SELECT.from(JOBS)
      .columns('stepKey', 'repository', 'pipelineRun')
      .where({ kind: 'agent', state: { in: ['started', 'taking'] } }),
  )) as { stepKey: string; repository: string; pipelineRun: string | null }[];
  let asked = 0;
  let failed = 0;
  for (const job of open) {
    if (job.pipelineRun === null) continue;
    try {
      if (await provider.repository(job.repository).cancelPipelineRun(job.pipelineRun)) asked += 1;
    } catch (error) {
      failed += 1;
      LOG.warn('a job of an agent could not be ended at the git provider', {
        job: job.stepKey,
        reason: (error as Error).message,
      });
    }
  }
  return { asked, failed };
}
