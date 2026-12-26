/**
 * Checks of a change that need no SAP system (requirements COD-05, COD-08, TEC-01; architecture,
 * section 7.15): abaplint, and the ABAP Unit tests as far as they run without a system.
 *
 * They are the checks that are there for every project, also for one without a sandbox, and
 * they come before anything is paid for or anyone is asked: before the AI review, and before
 * people approve.
 *
 * - abaplint runs in the backend, on a thread of its own. It reads the commit of the pull
 *   request and executes nothing of it. The configuration is the one of the protected branch.
 *   It checks the whole revision, because it needs it to understand the code, and only findings
 *   in files the change touches count.
 * - The unit tests run code of the change, so they never run in the backend: ECF starts a job
 *   in the pipeline of the git provider, as for an agent, and takes its result.
 *
 * A check that did not run is never read as passed. A unit test that needs a system is shown as
 * not run; whether that stops the stage, the template says.
 */
import { createHash } from 'node:crypto';
import type { LintResult } from '@ecf/abap-checks';
import { parseFileName } from '@ecf/abapgit';
import {
  type CheckFinding,
  type CheckOutcome,
  type CheckStep,
  canonicalJson,
  type Finding,
  type GitProviderPort,
  type GitRepository,
  type JsonValue,
  OFFLINE_CHECKS,
  outcomeOfFindings,
  plainMarkdown,
  type Severity,
  type Stage,
  type Step,
  type StepExecutor,
  type StepRequest,
  type StepResult,
  stepTimeLimitMs,
} from '@ecf/core';
import {
  CHECK_TASK_SCHEMA,
  type CheckRunResult,
  encodeCheckTask,
  readCheckRunResult,
} from '@ecf/step-runner';
import cds from '@sap/cds';
import { mappedFolders } from '../git/folders.ts';
import { namedPullRequest } from '../git/pull-requests.ts';
import { gitProvider } from '../ports.ts';
import { type RunnerSettings, runnerSettings } from '../runner/settings.ts';
import { stepWaits } from '../runs/steps.ts';
import { NO_PULL_REQUEST } from '../systems/system-check.ts';
import { placeOfFinding } from '../ui/links.ts';
import { lintInThread } from './lint.ts';

export const OFFLINE_CHECK = 'offline-check';
/** The name under which the result appears as a check in the pull request. */
export const OFFLINE_CHECK_NAME = 'ECF offline check';

const JOBS = 'ecf.RunnerJobs';
const LINKS = 'ecf.RunPullRequests';
const PROJECTS = 'ecf.Projects';
const ARTIFACTS = 'ecf.Artifacts';

/** A record keeps this many findings; the rest is counted. */
const MAX_FINDINGS = 300;
/** Of the time of the step, this much is kept for waiting for a runner and for setting it up. */
const JOB_OVERHEAD_SECONDS = 180;

const LOG = cds.log('checks');

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/** The result of the checks of one commit without a system, as ECF keeps it. */
export interface OfflineCheckRecord {
  readonly repository: string;
  readonly pullRequest: number;
  readonly commit: string;
  readonly outcome: CheckOutcome;
  readonly blocking: readonly Severity[];
  /** Each check the step names, and how it went: `passed`, `blocked` or `not-run`. */
  /**
   * The status of a check: `passed`, `blocked`, `not-run`, and for the unit tests `no-tests`
   * where the code has none.
   */
  readonly checks: readonly { check: string; status: string; detail: string }[];
  /** What counts: findings in files the change touches, and tests that failed. */
  readonly findings: readonly Finding[];
  /** Findings that were found beyond those kept here. */
  readonly more: number;
  /** Findings of abaplint in files the change does not touch. They do not count. */
  readonly elsewhere: number;
  /** What could not be checked without a system, each with the reason. */
  readonly notRun: readonly string[];
  /** Whether something that could not be checked stops the stage. */
  readonly notRunBlocks: boolean;
}

/** What abaplint found about a commit, before the unit tests are in. */
interface LintPart {
  readonly status: 'passed' | 'blocked' | 'not-run';
  readonly detail: string;
  readonly findings: Finding[];
  readonly more: number;
  readonly elsewhere: number;
  readonly notRun: string[];
}

/** What a step needs to finish, once all its checks are in. Kept with a job while it runs. */
interface Pending {
  readonly run: string;
  readonly stage: string;
  readonly round: number;
  readonly step: string;
  readonly repository: string;
  readonly pullRequest: number;
  readonly commit: string;
  readonly blocking: readonly Severity[];
  readonly notRunBlocks: boolean;
  readonly publish: boolean;
  readonly judgesFirst: boolean;
  readonly lint: LintPart | null;
  readonly runUrl: string | null;
}

export interface OfflineSettings {
  /** The address under which people reach this installation. */
  publicUrl?: string;
}

const failed = (reason: string): StepResult => ({ outcome: 'failed', reason });

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

/** The object a file belongs to, as `TYPE NAME`, or nothing. */
function objectOf(path: string): string | null {
  const file = parseFileName(path.slice(path.lastIndexOf('/') + 1));
  return file ? `${file.type} ${file.name.toUpperCase()}` : null;
}

const OUTCOME_TEXT: Readonly<Record<CheckOutcome, string>> = {
  passed: 'Passed',
  blocked: 'Blocked',
  incomplete: 'Incomplete',
};

export function offlineCheckTitle(record: OfflineCheckRecord): string {
  const count = (severity: Severity) =>
    record.findings.filter((finding) => finding.severity === severity).length;
  return `${OUTCOME_TEXT[record.outcome]}: ${plural(count('error'), 'error')}, ${plural(count('warning'), 'warning')}${
    record.notRun.length > 0 ? `, ${record.notRun.length} not run` : ''
  }`;
}

/** The result as Markdown, for the check in the pull request. What a check said stays text. */
export function renderOfflineCheck(record: OfflineCheckRecord, runUrl?: string | null): string {
  const out: string[] = [
    `**Offline checks of commit \`${record.commit.slice(0, 10)}\`: ${OUTCOME_TEXT[record.outcome]}**`,
    '',
    'Checks that need no SAP system. No AI agent took part.',
    '',
    '| Check | Result |',
    '| --- | --- |',
    ...record.checks.map(
      (check) => `| ${plainMarkdown(check.check)} | ${plainMarkdown(check.detail)} |`,
    ),
  ];
  if (record.findings.length > 0) {
    out.push('', '**Findings**', '');
    for (const finding of record.findings.slice(0, 100)) {
      const place =
        finding.path === null ? '' : ` ${placeOfFinding(runUrl, finding.path, finding.line)}`;
      out.push(
        `- ${finding.severity}, ${plainMarkdown(finding.check)}${finding.rule ? ` (${plainMarkdown(finding.rule)})` : ''}${place}: ${plainMarkdown(finding.message)}`,
      );
    }
    const left = record.findings.length - 100 + record.more;
    if (left > 0) out.push(`- and ${left} more`);
  }
  if (record.notRun.length > 0) {
    out.push(
      '',
      `**Not checked without a system**${record.notRunBlocks ? ' (the template lets this stop the stage)' : ' (shown, and not counted as passed)'}`,
      '',
      ...record.notRun.slice(0, 50).map((entry) => `- ${plainMarkdown(entry)}`),
    );
  }
  if (record.elsewhere > 0) {
    out.push(
      '',
      `abaplint also reports ${plural(record.elsewhere, 'finding')} in files this change does not touch. They do not count here.`,
    );
  }
  if (runUrl) out.push('', `[The run in Enterprise Cloud Factory](${runUrl})`);
  return out.join('\n');
}

/** The result as plain text, for an agent that repairs the change. */
export function offlineCheckText(record: OfflineCheckRecord): string {
  return [
    ...record.checks.map((check) => `${check.check}: ${check.detail}`),
    '',
    ...record.findings.map(
      (finding) =>
        `[${finding.severity}] ${finding.check}${finding.rule ? ` (${finding.rule})` : ''} ${finding.path ?? ''}${finding.line === null ? '' : `, line ${finding.line}`}: ${finding.message}`,
    ),
    ...(record.notRun.length > 0
      ? ['', 'Not checked without a system:', ...record.notRun.map((entry) => `- ${entry}`)]
      : []),
  ]
    .join('\n')
    .trim();
}

/** What abaplint says about the commit, counted for the files the change touches. */
function lintPart(
  result: LintResult,
  changed: ReadonlySet<string>,
  blocking: readonly Severity[],
): LintPart {
  if (!result.ran) {
    const reason = result.reason ?? 'abaplint did not run.';
    return {
      status: 'not-run',
      detail: `Did not run: ${reason}`,
      findings: [],
      more: 0,
      elsewhere: 0,
      notRun: [`abaplint: ${reason}`],
    };
  }
  const counted = result.findings.filter((finding) => changed.has(finding.path));
  const findings = counted.slice(0, MAX_FINDINGS).map(
    (finding): Finding => ({
      severity: finding.severity,
      check: 'abaplint',
      rule: finding.rule,
      object: objectOf(finding.path),
      path: finding.path,
      line: finding.line,
      message: finding.message,
    }),
  );
  const blocked = counted.some((finding) => blocking.includes(finding.severity));
  return {
    status: blocked ? 'blocked' : 'passed',
    detail: `${plural(counted.length, 'finding')} in the files of the change, ${result.files} files read, abaplint ${result.version}, ${
      result.configuration === 'repository'
        ? 'with the configuration of the repository'
        : 'with the configuration delivered with ECF: the repository has no abaplint.json'
    }`,
    findings,
    more: counted.length - findings.length,
    elsewhere: result.findings.length - counted.length,
    notRun: [],
  };
}

/** The line of a test method in its file, or nothing. */
function lineOf(text: string | null, method: string): number | null {
  if (text === null) return null;
  const pattern = new RegExp(`^\\s*METHOD\\s+${method.replace(/[^\w]/g, '')}\\s*\\.`, 'i');
  const index = text.split('\n').findIndex((line) => pattern.test(line));
  return index < 0 ? null : index + 1;
}

/**
 * Puts the parts together, keeps the record, shows it in the pull request, and says what it
 * means for the stage.
 */
async function settle(
  repository: GitRepository,
  pending: Pending,
  tests: CheckRunResult | null,
  withTests: boolean,
): Promise<StepResult> {
  const { INSERT, UPDATE } = cds.ql;
  const findings: Finding[] = [...(pending.lint?.findings ?? [])];
  const notRun: string[] = [...(pending.lint?.notRun ?? [])];
  const checks: { check: string; status: string; detail: string }[] = [];
  // A check that could not run at all is never read as passed, whatever the template says of
  // single tests (COD-08).
  let complete = pending.lint?.status !== 'not-run';
  if (pending.lint) {
    checks.push({ check: 'abaplint', status: pending.lint.status, detail: pending.lint.detail });
  }

  if (withTests && tests === null) {
    checks.push({
      check: 'unit-tests',
      status: 'not-run',
      detail: 'Not started: abaplint found what stops the stage, and the tests wait for that.',
    });
  } else if (tests !== null) {
    const of = (state: string) => tests.tests.filter((test) => test.state === state);
    const texts = new Map<string, string | null>();
    for (const test of of('failed')) {
      if (!texts.has(test.file))
        texts.set(test.file, await repository.file(pending.commit, test.file));
      findings.push({
        severity: 'error',
        check: 'unit-tests',
        object: `CLAS ${test.object}`,
        path: test.file,
        line: lineOf(texts.get(test.file) ?? null, test.method),
        message: `${test.testClass}->${test.method}: ${test.message ?? 'The test failed.'}`,
      });
    }
    for (const test of of('not-run')) {
      notRun.push(
        `unit test ${test.object} ${test.testClass}->${test.method}: ${test.message ?? 'It needs an SAP system.'}`,
      );
    }
    notRun.push(...tests.notRun.map((reason) => `unit tests: ${reason}`));
    const failedTests = of('failed').length;
    const passedTests = of('passed').length;
    checks.push({
      check: 'unit-tests',
      // Only a test that ran and passed makes the check passed. Where none could run it did
      // not run, and where the code has none it has no tests: neither is shown as a pass.
      status:
        failedTests > 0
          ? 'blocked'
          : passedTests > 0
            ? 'passed'
            : of('not-run').length > 0 || tests.notRun.length > 0
              ? 'not-run'
              : 'no-tests',
      detail: `${passedTests} passed, ${failedTests} failed, ${of('not-run').length} not run without a system, ${tests.tool}`,
    });
    // Tests that need a system stop the stage only where the template says so.
    if (pending.notRunBlocks && (of('not-run').length > 0 || tests.notRun.length > 0)) {
      complete = false;
    }
  }

  const kept = findings.slice(0, MAX_FINDINGS);
  const record: OfflineCheckRecord = {
    repository: pending.repository,
    pullRequest: pending.pullRequest,
    commit: pending.commit,
    outcome: outcomeOfFindings(findings, pending.blocking, complete),
    blocking: pending.blocking,
    checks,
    findings: kept,
    more: (pending.lint?.more ?? 0) + findings.length - kept.length,
    elsewhere: pending.lint?.elsewhere ?? 0,
    notRun: notRun.slice(0, 200),
    notRunBlocks: pending.notRunBlocks,
  };
  const content = canonicalJson(record as unknown as JsonValue);
  await cds.tx(async () => {
    await INSERT.into(ARTIFACTS).entries({
      ID: cds.utils.uuid(),
      run_ID: pending.run,
      stage: pending.stage,
      round: pending.round,
      step: pending.step,
      kind: OFFLINE_CHECK,
      content,
      hash: sha256(content),
      aiGenerated: false,
      createdAt: new Date().toISOString(),
    });
    if (pending.judgesFirst) {
      // A commit after this one sends the run back here.
      await UPDATE.entity(LINKS)
        .set({
          reviewedCommit: pending.commit,
          reviewStage: pending.stage,
          reviewOutcome: record.outcome,
        })
        .where({ run_ID: pending.run });
    }
  });

  if (pending.publish) {
    const placed: CheckFinding[] = record.findings
      .filter(
        (finding): finding is Finding & { path: string; line: number } =>
          finding.path !== null && finding.line !== null,
      )
      .map((finding) => ({
        path: finding.path,
        line: finding.line,
        severity: finding.severity,
        title: `${finding.check}${finding.rule ? `: ${finding.rule}` : ''}`.slice(0, 250),
        message: finding.message.slice(0, 8000),
      }));
    await repository.reportCheck({
      commit: pending.commit,
      name: OFFLINE_CHECK_NAME,
      state:
        record.outcome === 'blocked'
          ? 'failed'
          : record.outcome === 'incomplete'
            ? 'neutral'
            : 'passed',
      title: offlineCheckTitle(record),
      summary: renderOfflineCheck(record, pending.runUrl),
      findings: placed,
      ...(pending.runUrl ? { url: pending.runUrl } : {}),
    });
  }
  LOG.info('offline check made', {
    run: pending.run,
    commit: pending.commit,
    outcome: record.outcome,
  });
  return {
    outcome: 'succeeded',
    checks: record.outcome,
    summary: `${offlineCheckTitle(record)} at commit ${pending.commit.slice(0, 10)}.`,
  };
}

/** Carries out check steps with the target `offline`. */
export class OfflineCheckExecutor implements StepExecutor {
  private readonly settings: OfflineSettings;
  private readonly runner: RunnerSettings;

  constructor(settings: OfflineSettings = {}, runner: RunnerSettings = runnerSettings()) {
    this.settings = settings;
    this.runner = runner;
  }

  problems(step: Step, _stage: Stage): readonly string[] {
    if (step.type !== 'check') return [`Step "${step.id}" is no check step.`];
    const problems: string[] = [];
    const unknown = step.checks.filter(
      (check) => !(OFFLINE_CHECKS as readonly string[]).includes(check),
    );
    if (unknown.length > 0) {
      problems.push(
        `Step "${step.id}" names checks ECF does not run without a system: ${unknown.join(', ')}. Possible: ${OFFLINE_CHECKS.join(', ')}.`,
      );
    }
    if (!gitProvider()) {
      problems.push(
        `Step "${step.id}" checks the commit of a pull request, but no git provider is configured for this installation.`,
      );
    }
    return problems;
  }

  async execute(request: StepRequest): Promise<StepResult | 'accepted'> {
    const provider = gitProvider();
    const step = request.step as CheckStep;
    if (step.type !== 'check' || step.target !== 'offline' || !provider) {
      return failed('The step is no check without a system, or no git provider is configured.');
    }
    const { SELECT, INSERT, UPDATE } = cds.ql;

    // The same attempt delivered again: its job is on its way.
    const known = (await cds.tx(() =>
      SELECT.one.from(JOBS).columns('state').where({ stepKey: request.key }),
    )) as { state: string } | undefined;
    if (known && known.state !== 'starting') return 'accepted';

    const linkOfRun = async () =>
      (await cds.tx(() =>
        SELECT.one
          .from(LINKS)
          .columns('repository', 'number', 'reviewedCommit', 'reviewStage')
          .where({ run_ID: request.run.id }),
      )) as
        | {
            repository: string;
            number: number;
            reviewedCommit: string | null;
            reviewStage: string | null;
          }
        | undefined;
    // A run without a pull request takes the open one that names its work item (point 126).
    const link =
      (await linkOfRun()) ??
      ((await namedPullRequest(provider, request.run.id)) ? await linkOfRun() : undefined);
    if (!link) return failed(NO_PULL_REQUEST);
    const project = (await cds.tx(() =>
      SELECT.one.from(PROJECTS).columns('branch').where({ ID: request.run.project }),
    )) as { branch: string | null } | undefined;
    const repository = provider.repository(link.repository);
    const pull = await repository.pullRequest(link.number);
    if (!pull) return failed(`${link.repository} no longer has the pull request ${link.number}.`);
    if (pull.state !== 'open') return failed(`The pull request ${link.number} is not open.`);
    const commit = pull.head.commit;

    // The rules come from the protected branch: a change cannot weaken its own checks.
    const governing = project?.branch ?? pull.base.branch;
    const governingHead = await repository.branchHead(governing);
    if (governingHead === null) return failed(`${link.repository} has no branch ${governing}.`);
    const folders = await mappedFolders(repository, governingHead);
    const within = (path: string) =>
      folders.length === 0 || folders.some((folder) => path.startsWith(folder));

    const blocking: readonly Severity[] = step.blocking ?? ['error'];
    const pending: Pending = {
      run: request.run.id,
      stage: request.stage,
      round: request.round,
      step: step.id,
      repository: link.repository,
      pullRequest: link.number,
      commit,
      blocking,
      notRunBlocks: step.notRun === 'block',
      publish: step.publish?.store === 'pull-request',
      // In a run without a review before it, this step is what judges a commit first.
      judgesFirst: link.reviewedCommit === null || link.reviewStage === request.stage,
      lint: null,
      runUrl: this.settings.publicUrl
        ? `${this.settings.publicUrl.replace(/\/+$/, '')}/runs/${request.run.id}`
        : null,
    };

    let lint: LintPart | null = null;
    if (step.checks.includes('abaplint')) {
      const comparison = await repository.compare(pull.base.branch, commit);
      const changed = new Set(
        comparison.files.filter((file) => file.change !== 'removed').map((file) => file.path),
      );
      const revision = await repository.files(commit);
      const files = new Map([...revision.files].filter(([path]) => within(path)));
      const config = await repository.file(governingHead, 'abaplint.json');
      lint = lintPart(await lintInThread(files, config), changed, blocking);
      if (!comparison.complete) {
        lint.notRun.push(
          'abaplint: the git provider did not list all files of the change, so findings in some of them may be missing.',
        );
      }
    }
    const withTests = step.checks.includes('unit-tests');
    // The tests wait for what abaplint found: code that does not parse is not worth a job.
    if (!withTests || lint?.status === 'blocked') {
      return settle(repository, { ...pending, lint }, null, withTests);
    }

    const folder = (folders[0] ?? 'src/').replace(/\/+$/, '');
    const seconds = Math.max(60, Math.floor(stepTimeLimitMs(step) / 1000) - JOB_OVERHEAD_SECONDS);
    const row = {
      stepKey: request.key,
      kind: 'unit-tests',
      run_ID: request.run.id,
      stage: request.stage,
      round: request.round,
      step: step.id,
      attempt: request.attempt,
      repository: link.repository,
      branch: pull.head.branch,
      target: governing,
      governing: governingHead,
      headCommit: commit,
      pipeline: this.runner.checkPipeline,
      state: 'starting',
      startedAt: new Date().toISOString(),
      task: JSON.stringify({ ...pending, lint }),
      model: '',
      costLimit: 0,
    };
    await cds.tx(async () => {
      if (known) await UPDATE.entity(JOBS).set(row).where({ stepKey: request.key });
      else await INSERT.into(JOBS).entries(row);
    });
    const started = await repository.startPipeline({
      pipeline: this.runner.checkPipeline,
      branch: (await repository.info()).defaultBranch,
      inputs: {
        task: encodeCheckTask({ schema: CHECK_TASK_SCHEMA, key: request.key, folder, seconds }),
        head_sha: commit,
        key: request.key,
      },
    });
    if (!started.ok) {
      const reason = `The pipeline ${this.runner.checkPipeline} of ${link.repository} could not be started: ${started.message}`;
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
    return 'accepted';
  }
}

/**
 * Takes the result of a job that ran the unit tests, and finishes the step with it.
 *
 * @param parsed What the job stored, as parsed JSON. The job ran code of the change.
 * @returns The result of the step, or why the result of the job cannot be used.
 */
export async function takeUnitTests(
  provider: GitProviderPort,
  job: { stepKey: string; headCommit: string; repository: string; task: string },
  parsed: unknown,
): Promise<{ result: StepResult } | { failed: string }> {
  const read = readCheckRunResult(parsed);
  if ('fault' in read) return { failed: `The result of the job is not a result: ${read.fault}` };
  if (read.result.key !== job.stepKey || read.result.head !== job.headCommit) {
    return {
      failed: 'The result of the job is for another step or another commit than ECF asked for.',
    };
  }
  const pending = JSON.parse(job.task) as Pending;
  return {
    result: await settle(provider.repository(job.repository), pending, read.result, true),
  };
}
