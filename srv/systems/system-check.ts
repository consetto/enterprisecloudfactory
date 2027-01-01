/**
 * The deployment with system checks (requirements DEP-01 to DEP-08, DEP-21, D34, D45;
 * architecture, section 7.5 and 7.11): the executor of check steps whose target is a sandbox or
 * the development system.
 *
 * It brings the commit of the run's pull request into the system of the project that has the role
 * the step names, through the deployer, and reports what the system's checks found. No agent is
 * involved. What it deploys is the commit the review of the run judged; against what, is the
 * commit the run deployed there before, or else the commit the branch started from, so that only
 * the change of the run is written and what an earlier round created and the change no longer
 * has is deleted again.
 *
 * Before it writes it reads the manifest from the protected branch, checks in Cloud ALM that the
 * work item still allows the deployment, refuses when another open run has deployed another
 * version of an object, and settles the transport request for packages that record changes. A
 * reason that lies in the code blocks the stage. A reason that lies elsewhere fails the step, for
 * a developer to let it run again.
 */
import { createHash } from 'node:crypto';
import {
  type AbapSession,
  type DeploymentReport,
  type DeployOptions,
  deploy,
  type Finding,
  type Plan,
  planDeployment,
  type CheckReport as SystemCheckReport,
  UPDATE_THE_BRANCH,
} from '@ecf/abap-deploy';
import {
  changesBetween,
  filesOfObject,
  type Repository,
  type RepositoryObject,
  readRepository,
  SETTINGS_FILE,
} from '@ecf/abapgit';
import {
  type CheckFinding,
  type CheckStep,
  type Finding as CommonFinding,
  canonicalJson,
  type JsonValue,
  plainMarkdown,
  type ReviewOutcome,
  type Severity,
  type Stage,
  type Step,
  type StepExecutor,
  type StepRequest,
  type StepResult,
  SYSTEM_CHECKS,
} from '@ecf/core';
import cds from '@sap/cds';
import { recordAuditEvent } from '../audit/audit-store.ts';
import { MANIFEST_PATH, readManifest, rootPackageIn } from '../git/manifest.ts';
import { deploymentTarget, gitProvider, workItemPort } from '../ports.ts';
import { placeOfFinding } from '../ui/links.ts';
import { startImplementationOfRun } from '../workitems/feature.ts';
import { outdateChecks, outdatedNote } from './outdated-checks.ts';

const PROJECTS = 'ecf.Projects';
const LINKS = 'ecf.RunPullRequests';
const ARTIFACTS = 'ecf.Artifacts';
const DEPLOYMENTS = 'ecf.Deployments';
const DEPLOYED = 'ecf.DeployedObjects';
const TRANSPORTS = 'ecf.WorkItemTransports';
const RUNS = 'ecf.Runs';

export const SYSTEM_CHECK = 'system-check';
/** The name under which the result appears as a check in the pull request. */
export const SYSTEM_CHECK_NAME = 'ECF system check';
/** Why a step that needs the pull request of the run cannot start without one. */
export const NO_PULL_REQUEST =
  'No pull request is attached to the run. ECF attaches the open pull request that names the work item in its branch or its title, as soon as there is exactly one. A developer can attach any other.';
/** How such a reason begins. Runs keep the words of the version that wrote their reason. */
const NO_PULL_REQUEST_START = 'No pull request is attached to the run.';
/** Whether a step failed because its run had no pull request. */
export const lacksPullRequest = (reason: string | undefined): boolean =>
  reason?.startsWith(NO_PULL_REQUEST_START) === true;

const LOG = cds.log('systems');

/**
 * How long bringing a sandbox back may take. It has a limit of its own, apart from the step's:
 * a step that was cancelled or ran out of time still brings its sandbox back.
 */
const RESTORE_LIMIT_MS = 10 * 60_000;

const reasonOf = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').slice(0, 500);

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/**
 * A finding of the deployment or of a check, in the common form (COD-05). Its check is
 * `deployment`, `syntax`, `unit-tests`, `atc` or `transport`.
 */
export type SystemFinding = CommonFinding;

/** The result of the step as ECF keeps it. */
export interface SystemCheckRecord {
  readonly system: string;
  readonly role: 'sandbox' | 'development';
  readonly rootPackage: string;
  readonly commit: string;
  readonly base: string;
  /**
   * The commit of the target branch that was deployed in place of `commit`, the approved one:
   * it holds the approved change together with another that the system had already.
   */
  readonly deployedCommit?: string;
  readonly transport: string | null;
  readonly outcome: ReviewOutcome;
  readonly blocking: readonly Severity[];
  readonly deployment: DeploymentReport['outcome'];
  readonly objects: readonly { object: string; package: string; result: string }[];
  readonly checks: readonly { check: string; object: string; status: string; reason?: string }[];
  readonly findings: readonly SystemFinding[];
  readonly notes: readonly string[];
  /** For a sandbox that ECF restores after the check: how that went (DEP-10). */
  readonly restore?: SandboxRestore;
}

/** Bringing a sandbox back to what it held before the check of a run. */
export interface SandboxRestore {
  /** The commit the sandbox was brought back to. */
  readonly to: string;
  readonly outcome: 'restored' | 'failed';
  /** What was done with each object: written back, or deleted. */
  readonly objects: readonly { object: string; package: string; result: string }[];
  /** Why it failed. */
  readonly problems: readonly string[];
}

const PART_FILES: Readonly<Record<string, string>> = {
  main: 'main',
  definitions: 'locals_def',
  implementations: 'locals_imp',
  macros: 'macros',
  testclasses: 'testclasses',
};

/** The file of a part of an object, as the reviewed commit has it. */
function fileOf(object: RepositoryObject | undefined, part: string | undefined): string | null {
  if (!object) return null;
  // A part of a function group is named with its kind, and its file by its name alone.
  const wanted = PART_FILES[part ?? 'main'] ?? part?.split(' ').at(-1)?.toLowerCase() ?? 'main';
  const source =
    object.sources.find((each) => each.part === wanted) ??
    object.sources.find((each) => each.part === 'main');
  return source?.path ?? filesOfObject(object)[0] ?? null;
}

function failed(reason: string): StepResult {
  return { outcome: 'failed', reason };
}

/** The findings of a deployment and its checks, and how the step counts. */
export function judgeDeployment(
  report: DeploymentReport,
  head: Repository,
  blocking: readonly Severity[],
): { findings: SystemFinding[]; outcome: ReviewOutcome } {
  const objects = new Map(head.objects.map((object) => [`${object.type} ${object.name}`, object]));
  const findings: SystemFinding[] = [];
  let notRun = false;
  const add = (check: string, object: string | null, finding: Finding) => {
    const found = object === null ? undefined : objects.get(object);
    findings.push({
      severity: finding.severity,
      check,
      object,
      path: finding.line === undefined ? null : fileOf(found, finding.part),
      line: finding.line ?? null,
      message: finding.rule ? `${finding.message} (${finding.rule})` : finding.message,
    });
  };

  if (report.outcome === 'failed' || report.outcome === 'refused') {
    for (const problem of report.problems) {
      findings.push({
        severity: 'error',
        check: 'deployment',
        object: null,
        path: null,
        line: null,
        message: problem,
      });
    }
  }
  for (const object of report.objects) {
    const name = `${object.type} ${object.name}`;
    for (const finding of object.findings) add('deployment', name, finding);
    if (object.result === 'failed' && object.findings.length === 0) {
      findings.push({
        severity: 'error',
        check: 'deployment',
        object: name,
        path: null,
        line: null,
        message: object.messages.join(' ') || 'The system did not take the object.',
      });
    }
  }
  for (const check of report.checks as readonly SystemCheckReport[]) {
    const name = `${check.type} ${check.name}`;
    for (const finding of check.findings) add(check.check, name, finding);
    if (check.status === 'not-run') notRun = true;
    if (check.status === 'failed' && check.findings.length === 0) {
      findings.push({
        severity: 'error',
        check: check.check,
        object: name,
        path: null,
        line: null,
        message: check.reason ?? 'The check failed.',
      });
    }
    if (check.status === 'no-tests') {
      findings.push({
        severity: 'info',
        check: check.check,
        object: name,
        path: null,
        line: null,
        message: 'The object has no unit tests.',
      });
    }
  }
  for (const ref of report.notRecorded) {
    findings.push({
      severity: 'error',
      check: 'transport',
      object: `${ref.type} ${ref.name}`,
      path: null,
      line: null,
      message: `The transport request ${report.transport ?? ''} does not hold the object after the deployment: it would not travel with the request.`,
    });
  }

  let outcome: ReviewOutcome = 'passed';
  if (report.outcome === 'failed' || report.outcome === 'refused') outcome = 'blocked';
  else if (findings.some((finding) => blocking.includes(finding.severity))) outcome = 'blocked';
  else if (notRun) outcome = 'incomplete';
  return { findings, outcome };
}

const OUTCOME_TEXT: Record<ReviewOutcome, string> = {
  passed: 'Passed',
  blocked: 'Blocked',
  incomplete: 'Incomplete',
};

/** What became of the deployment, in words. */
const DEPLOYMENT_TEXT: Record<DeploymentReport['outcome'], (system: string) => string> = {
  deployed: (system) => `deployed to ${system}`,
  unchanged: (system) => `${system} held the commit already`,
  failed: (system) => `the deployment to ${system} failed`,
  refused: (system) => `the deployment to ${system} was refused`,
};

export function systemCheckTitle(record: SystemCheckRecord): string {
  const count = (severity: Severity) =>
    record.findings.filter((finding) => finding.severity === severity).length;
  const part = (severity: Severity, word: string) => {
    const found = count(severity);
    return `${found} ${word}${found === 1 ? '' : 's'}`;
  };
  return `${OUTCOME_TEXT[record.outcome]}: ${DEPLOYMENT_TEXT[record.deployment](record.system)}, ${part('error', 'error')}, ${part('warning', 'warning')}`;
}

/** The result as Markdown, for the check in the pull request. What the system said stays text. */
export function renderSystemCheck(record: SystemCheckRecord, runUrl?: string): string {
  const out: string[] = [
    `**System check of commit \`${record.commit.slice(0, 10)}\` in ${plainMarkdown(record.system)} (${record.role}): ${OUTCOME_TEXT[record.outcome]}**`,
    '',
    `Package ${plainMarkdown(record.rootPackage)}: ${DEPLOYMENT_TEXT[record.deployment](plainMarkdown(record.system))}.${
      record.transport ? ` Transport request ${plainMarkdown(record.transport)}.` : ''
    } No AI agent took part.`,
  ];
  if (record.objects.length > 0) {
    out.push('', '| Object | Package | Result |', '| --- | --- | --- |');
    for (const object of record.objects.slice(0, 60)) {
      out.push(
        `| ${plainMarkdown(object.object)} | ${plainMarkdown(object.package)} | ${object.result} |`,
      );
    }
  }
  if (record.checks.length > 0) {
    out.push('', '| Check | Object | State |', '| --- | --- | --- |');
    for (const check of record.checks.slice(0, 60)) {
      out.push(
        `| ${check.check} | ${plainMarkdown(check.object)} | ${check.status}${
          check.reason ? `: ${plainMarkdown(check.reason).replace(/\s*\n\s*/g, ' ')}` : ''
        } |`,
      );
    }
  }
  if (record.findings.length > 0) {
    out.push('', '**Findings**', '');
    for (const finding of record.findings.slice(0, 40)) {
      const where =
        finding.path === null ? '' : ` ${placeOfFinding(runUrl, finding.path, finding.line)}`;
      out.push(
        `- **${finding.severity}**, ${finding.check}${finding.object ? `, ${plainMarkdown(finding.object)}` : ''}${where}: ${plainMarkdown(finding.message).replace(/\s*\n\s*/g, ' ')}`,
      );
    }
    if (record.findings.length > 40) out.push(`- and ${record.findings.length - 40} more`);
  }
  if (record.notes.length > 0) {
    out.push('', '**Notes**', '');
    for (const note of record.notes.slice(0, 20)) out.push(`- ${plainMarkdown(note)}`);
  }
  if (record.outcome === 'incomplete') {
    out.push('', 'A check did not run, so the result does not count as passed.');
  }
  if (record.restore) {
    out.push(
      '',
      record.restore.outcome === 'restored'
        ? `The sandbox was brought back to commit \`${record.restore.to.slice(0, 10)}\` after the check: ${record.restore.objects.length} object${record.restore.objects.length === 1 ? '' : 's'}.`
        : `**The sandbox could not be brought back to commit \`${record.restore.to.slice(0, 10)}\`.** It still holds objects of this change: ${plainMarkdown(record.restore.problems.join(' '))}`,
    );
  }
  if (runUrl !== undefined) out.push('', `Run in ECF: ${runUrl}`);
  return out.join('\n');
}

/**
 * The plan for an approved change as a later commit of the target branch holds it: the objects
 * the change is about and no others. The deployer refuses it where it would bring more into the
 * system than the approved change.
 *
 * @returns Nothing when the later commit does not hold the change, or cannot be deployed.
 */
function planOnTarget(
  mine: ReturnType<typeof changesBetween>,
  base: Repository,
  approved: Repository,
  target: Repository,
): Plan | undefined {
  const keyOf = (change: { type: string; name: string }) => `${change.type} ${change.name}`;
  const all = changesBetween(base, target);
  const only = <T extends { type: string; name: string }>(from: readonly T[], of: readonly T[]) => {
    const wanted = new Set(of.map(keyOf));
    const found = from.filter((change) => wanted.has(keyOf(change)));
    return found.length === of.length ? found : undefined;
  };
  const writes = only(all.writes, mine.writes);
  const deletions = only(all.deletions, mine.deletions);
  if (!writes || !deletions) return undefined;
  const planned = planDeployment({ writes, deletions, unsupported: [] }, target, [base], approved);
  return 'plan' in planned ? planned.plan : undefined;
}

export interface SystemCheckSettings {
  /** The address under which people reach this installation. */
  publicUrl?: string;
}

interface ProjectRow {
  repository: string | null;
  branch: string | null;
  sapSystem: string | null;
  sandboxSystem: string | null;
}

export class SystemCheckExecutor implements StepExecutor {
  private readonly settings: SystemCheckSettings;

  constructor(settings: SystemCheckSettings = {}) {
    this.settings = settings;
  }

  problems(step: Step, _stage: Stage): readonly string[] {
    if (step.type !== 'check') return [`Step "${step.id}" is no check step.`];
    const problems: string[] = [];
    const unknown = step.checks.filter(
      (check) => !(SYSTEM_CHECKS as readonly string[]).includes(check),
    );
    if (unknown.length > 0) {
      problems.push(
        `Step "${step.id}" names checks ECF does not run in a system: ${unknown.join(', ')}. Possible: ${SYSTEM_CHECKS.join(', ')}.`,
      );
    }
    if (step.atcVariant !== undefined && !step.checks.includes('atc')) {
      problems.push(`Step "${step.id}" names a variant of the ATC and does not run the ATC.`);
    }
    if (step.atcExcept !== undefined && !step.checks.includes('atc')) {
      problems.push(
        `Step "${step.id}" names object types the ATC is left out for and does not run the ATC.`,
      );
    }
    if (!gitProvider()) {
      problems.push(
        `Step "${step.id}" deploys the commit of a pull request, but no git provider is configured for this installation.`,
      );
    }
    return problems;
  }

  /** The transport request of the work item in this system, settled before anything is written. */
  private async transportFor(
    request: StepRequest,
    step: CheckStep,
    system: string,
    session: AbapSession,
    rootPackage: string,
    transportLayer: string | undefined,
    title: string,
  ): Promise<{ request: string | undefined } | { reason: string }> {
    const { SELECT, UPSERT } = cds.ql;
    const exists = (await session.state({ type: 'DEVC', name: rootPackage })).exists;
    const records = exists ? await session.records(rootPackage) : transportLayer !== undefined;
    if (!records) return { request: undefined };

    const key = {
      kind: request.run.workItem.kind,
      workItem: request.run.workItem.id,
      system,
    };
    const known = (await cds.tx(() => SELECT.one.from(TRANSPORTS).where(key))) as
      | { request: string; source: string }
      | undefined;
    if (known) {
      const state = await session.request(known.request);
      if (state?.modifiable) return { request: known.request };
      if (known.source === 'named' || step.transport === 'cloud-alm') {
        return {
          reason: `The transport request ${known.request} of the work item ${state ? 'is released' : `does not exist in ${system}`}. Name the request to use for the run.`,
        };
      }
    }
    if (step.transport === 'cloud-alm') {
      return {
        reason: `The package ${rootPackage} records changes in transport requests, and the template takes the request from Cloud ALM. Create it for the feature in Cloud ALM, and name it for the run.`,
      };
    }
    const made = await session.createRequest({
      description: `${request.run.workItem.displayId} ${title}`.slice(0, 60),
      ...(exists ? { package: rootPackage } : transportLayer ? { transportLayer } : {}),
    });
    if (!made.ok) {
      return { reason: `The transport request could not be created in ${system}: ${made.message}` };
    }
    // The request exists in the system from here on. Its number is noted before anything else
    // is done with it, and once more when the database does not answer: a number that is lost
    // leaves a request behind, and the next attempt would create another.
    const note = () =>
      cds.tx(async () => {
        await UPSERT.into(TRANSPORTS).entries({
          ...key,
          request: made.request.id,
          source: 'ecf',
          setAt: new Date().toISOString(),
          setBy: 'run-engine',
        });
        await recordAuditEvent({
          actor: { kind: 'system', id: 'run-engine' },
          action: 'work-item.transport-created',
          subject: { type: 'run', id: request.run.id },
          details: { system, request: made.request.id, workItem: request.run.workItem.id },
        });
      });
    try {
      await note().catch(note);
    } catch (error) {
      LOG.error('a transport request was created and could not be noted', {
        run: request.run.id,
        system,
        request: made.request.id,
        reason: reasonOf(error),
      });
      return {
        reason: `The transport request ${made.request.id} was created in ${system}, and ECF could not note it: ${reasonOf(error)} Name it for the run, so that no second request is created.`,
      };
    }
    return { request: made.request.id };
  }

  async execute(request: StepRequest): Promise<StepResult> {
    const { step } = request;
    const provider = gitProvider();
    if (step.type !== 'check' || step.target === 'offline' || step.target === 'transports') {
      return failed('The step is no check in a system.');
    }
    if (!provider) return failed('No git provider is configured.');
    const role = step.target;
    const { SELECT, INSERT, UPSERT } = cds.ql;
    const at = {
      run_ID: request.run.id,
      stage: request.stage,
      round: request.round,
      step: step.id,
    };
    const blocking: readonly Severity[] = step.blocking ?? ['error'];

    let link = (await cds.tx(() =>
      SELECT.one
        .from(LINKS)
        .columns('repository', 'number', 'reviewedCommit', 'reviewStage', 'baseCommit')
        .where({ run_ID: request.run.id }),
    )) as
      | {
          repository: string;
          number: number;
          reviewedCommit: string | null;
          reviewStage: string | null;
          baseCommit: string | null;
        }
      | undefined;
    // After the approval the pull request of the run is merged and set aside. A step that
    // comes then deploys the commit that was approved and merged, and no other (D34).
    let approved: string | undefined;
    if (!link) {
      const merged = (await cds.tx(() =>
        SELECT.one
          .from('ecf.RunPullRequestsPast')
          .columns('repository', 'number', 'commit', 'baseCommit')
          .where({ run_ID: request.run.id })
          .orderBy('retiredAt desc'),
      )) as
        | { repository: string; number: number; commit: string; baseCommit: string | null }
        | undefined;
      if (!merged) return failed(NO_PULL_REQUEST);
      approved = merged.commit;
      link = {
        repository: merged.repository,
        number: merged.number,
        reviewedCommit: merged.commit,
        reviewStage: null,
        baseCommit: merged.baseCommit,
      };
    }
    const project = (await cds.tx(() =>
      SELECT.one.from(PROJECTS).where({ ID: request.run.project }),
    )) as ProjectRow | undefined;
    const systemName = role === 'sandbox' ? project?.sandboxSystem : project?.sapSystem;
    if (!systemName) {
      return failed(
        `The project names no ${role === 'sandbox' ? 'sandbox' : 'development system'}. A system admin names one.`,
      );
    }
    const target = deploymentTarget(systemName);
    if (!target) {
      return failed(
        `ECF may not deploy to the SAP system ${systemName}: the installation has no key for deployments to it, or does not say whether it is a sandbox or a development system. A system admin sets both (ECF_ARC1_DEPLOY_KEY_${systemName} and ECF_SYSTEM_ROLE_${systemName}, or deployKey and role of the bound service).`,
      );
    }
    if (target.role !== role) {
      // D34: a revision goes where the template sends it, never to a system of another role.
      return failed(
        `The SAP system ${systemName} has the role ${target.role}; the step deploys to a ${role === 'sandbox' ? 'sandbox' : 'development system'}.`,
      );
    }

    const repository = provider.repository(link.repository);
    const pull = await repository.pullRequest(link.number);
    if (!pull) return failed(`${link.repository} no longer has the pull request ${link.number}.`);
    if (pull.state === 'closed') return failed(`The pull request ${link.number} is closed.`);
    const commit = approved ?? pull.head.commit;
    // In a run without a review before it, this step is what judges a commit first. A commit
    // that people approved and merged is not judged first by anything: it is deployed.
    const judgesFirst =
      approved === undefined &&
      (link.reviewedCommit === null || link.reviewStage === request.stage);
    if (!judgesFirst && link.reviewedCommit !== null && link.reviewedCommit !== commit) {
      return failed(
        `The pull request points to commit ${commit.slice(0, 10)}, which ECF has not reviewed. The reviewed commit is ${link.reviewedCommit.slice(0, 10)}.`,
      );
    }

    // The work item still allows the deployment (DEP-08).
    let title = '';
    if (step.workItemStatus !== undefined) {
      const port = workItemPort();
      if (!port) {
        return failed(
          'The step asks Cloud ALM whether the work item allows the deployment, and no connection to Cloud ALM is configured.',
        );
      }
      const detail = await port.readDetail(request.run.workItem);
      if (!detail)
        return failed('Cloud ALM no longer has this work item, or does not show it to ECF.');
      title = detail.title;
      const status = String(detail.item.fields.status ?? '');
      if (!step.workItemStatus.includes(status)) {
        return failed(
          `The work item is in the status ${status || '(none)'}, which does not allow the deployment. Allowed: ${step.workItemStatus.join(', ')}.`,
        );
      }
    }

    // The manifest, from the protected branch: a change cannot redirect its own deployment.
    const governing = project?.branch ?? pull.base.branch;
    const governingHead = await repository.branchHead(governing);
    const manifestText =
      governingHead === null ? null : await repository.file(governingHead, MANIFEST_PATH);
    if (manifestText === null) {
      return failed(
        `The branch ${governing} of ${link.repository} has no ${MANIFEST_PATH}. It names the package of the repository.`,
      );
    }
    const manifestRead = readManifest(manifestText);
    if ('problems' in manifestRead) {
      return failed(`${MANIFEST_PATH} on ${governing}: ${manifestRead.problems.join(' ')}`);
    }
    const { manifest } = manifestRead;
    const rootPackage = rootPackageIn(manifest, role);
    const newPackages = manifest.newPackages[role];
    // And the settings of abapGit, which say where the objects are and which package a folder
    // stands for, from the same branch and for the same reason.
    const settings =
      governingHead === null ? null : await repository.file(governingHead, SETTINGS_FILE);
    if (settings === null) {
      return failed(
        `The branch ${governing} of ${link.repository} has no ${SETTINGS_FILE}. It says where the objects of the repository are; a change cannot bring its own.`,
      );
    }

    // Against what: what this run deployed here before, else where its branch started.
    const before = (await cds.tx(() =>
      SELECT.one
        .from(DEPLOYMENTS)
        .columns('commit', 'base', 'approvedCommit')
        .where({
          run_ID: request.run.id,
          system: systemName,
          outcome: { in: ['deployed', 'unchanged'] },
        })
        .orderBy('endedAt desc'),
    )) as { commit: string; base: string | null; approvedCommit: string | null } | undefined;
    // The same commit again: the step is repeated, after it failed or its instance died. The
    // commit is compared with what it was compared with before, so that its objects are checked
    // and judged again. Against itself it would hold nothing, and nothing would be checked.
    // So is a later commit that was deployed for it, which holds changes of others as well:
    // against that one, the approved commit would take their changes out of the system again.
    let base =
      before !== undefined && (before.approvedCommit ?? before.commit) === commit
        ? (before.base ?? undefined)
        : before?.commit;
    /** Whether the base is where the review of this very commit found the branch to start. */
    let reviewedBase = false;
    if (base === undefined) {
      const reviewed = (await cds.tx(() =>
        SELECT.one
          .from(ARTIFACTS)
          .columns('content')
          .where({ run_ID: request.run.id, kind: 'code-review' })
          .orderBy('createdAt desc'),
      )) as { content: string } | undefined;
      const record = reviewed
        ? (JSON.parse(reviewed.content) as { commit?: string; base?: string })
        : undefined;
      reviewedBase = record?.commit === commit && Boolean(record.base);
      base =
        record?.commit === commit && record.base
          ? record.base
          : // Once a pull request is merged, its commit is part of the target, and a
            // comparison no longer tells where its branch left it. ECF noted that.
            (link.baseCommit ??
            (await repository.compare(pull.base.branch, commit)).mergeBase ??
            undefined);
    }
    if (base === undefined) {
      return failed(
        `The branch of the pull request and ${pull.base.branch} have no commit in common.`,
      );
    }

    const [baseFiles, headFiles] = await Promise.all([
      repository.files(base),
      repository.files(commit),
    ]);
    const options = { rootPackage, folders: manifest.folders, settings };
    const baseRepository = readRepository(baseFiles.files, options);
    // Only what is written is held to the packages of the project: the base is what was.
    const head = readRepository(headFiles.files, { ...options, ownPackagesOnly: true });

    // What the development system may hold of an object before the change is written over it:
    // the version the change started from. Where the branch took in its target since, the
    // target as it was then counts as well, or a branch that was brought up to date could
    // never be deployed. A sandbox is not looked at this way: ECF brings it to a commit and
    // back whatever it holds (DEP-10).
    let earlier: Repository[] | undefined;
    if (role !== 'sandbox') {
      earlier = [baseRepository];
      if (pull.state === 'open' && !reviewedBase) {
        const joined = (await repository.compare(pull.base.branch, commit)).mergeBase;
        if (joined !== null && joined !== base && joined !== commit) {
          earlier.push(readRepository((await repository.files(joined)).files, options));
        }
      }
    }
    const planned = planDeployment(changesBetween(baseRepository, head), head, earlier);

    /** The later commit that is deployed in place of the approved one, once that is so. */
    let later: { commit: string; files: Repository } | undefined;
    const startedAt = new Date().toISOString();
    const keep = async (
      report: DeploymentReport,
      transport: string | null,
      restore?: { record: SandboxRestore; report: DeploymentReport | null },
      /** What ECF has to say of the deployment beside what the deployer noted. */
      also: readonly string[] = [],
    ): Promise<SystemCheckRecord> => {
      const judged = judgeDeployment(report, later?.files ?? head, blocking);
      const instead = later?.commit;
      const record: SystemCheckRecord = {
        system: systemName,
        role,
        rootPackage,
        commit,
        base: base as string,
        ...(instead === undefined ? {} : { deployedCommit: instead }),
        transport,
        outcome: judged.outcome,
        blocking,
        deployment: report.outcome,
        objects: report.objects.map((object) => ({
          object: `${object.type} ${object.name}`,
          package: object.package,
          result: object.result,
        })),
        checks: report.checks.map((check) => ({
          check: check.check,
          object: `${check.type} ${check.name}`,
          status: check.status,
          ...(check.reason === undefined ? {} : { reason: check.reason }),
        })),
        // A line of the later commit is not the same line in the approved one, which the pull
        // request and the page of the change show: the message names it instead.
        findings:
          instead === undefined
            ? judged.findings
            : judged.findings.map((finding) => ({
                ...finding,
                line: null,
                message:
                  finding.line === null
                    ? finding.message
                    : `${finding.message} (line ${finding.line} at commit ${instead.slice(0, 10)})`,
              })),
        notes: [...report.notes, ...also],
        ...(restore ? { restore: restore.record } : {}),
      };
      const content = canonicalJson(record as unknown as JsonValue);
      const now = new Date().toISOString();
      await cds.tx(async () => {
        await INSERT.into(DEPLOYMENTS).entries({
          ID: cds.utils.uuid(),
          ...at,
          system: systemName,
          role,
          commit: instead ?? commit,
          base,
          approvedCommit: instead === undefined ? null : commit,
          rootPackage,
          outcome: report.outcome,
          checks: judged.outcome,
          transport,
          report: canonicalJson(report as unknown as JsonValue),
          startedAt,
          endedAt: now,
        });
        // The restore is a deployment of its own: of the earlier commit, without checks. The
        // next check of the run starts from what the sandbox holds after it.
        if (restore?.report) {
          await INSERT.into(DEPLOYMENTS).entries({
            ID: cds.utils.uuid(),
            ...at,
            system: systemName,
            role,
            commit: restore.record.to,
            base: commit,
            rootPackage,
            outcome: restore.report.outcome,
            checks: 'none',
            transport,
            report: canonicalJson(restore.report as unknown as JsonValue),
            restores: true,
            startedAt: now,
            // After the check it undoes, also in the order of the records.
            endedAt: new Date(Date.parse(now) + 1).toISOString(),
          });
        }
        await INSERT.into(ARTIFACTS).entries({
          ID: cds.utils.uuid(),
          ...at,
          kind: SYSTEM_CHECK,
          content,
          hash: sha256(content),
          aiGenerated: false,
          invocation_ID: null,
          createdAt: now,
        });
      });
      return record;
    };
    const finish = async (
      record: SystemCheckRecord,
      /** What the summary of the step says beside the result. */
      also: readonly string[] = [],
    ): Promise<StepResult> => {
      if (judgesFirst) {
        // A commit after this one sends the run back here.
        await cds.tx(() =>
          cds.ql.UPDATE.entity(LINKS)
            .set({
              reviewedCommit: commit,
              reviewStage: request.stage,
              reviewOutcome: record.outcome,
            })
            .where({ run_ID: request.run.id }),
        );
      }
      if (step.publish?.store === 'pull-request') {
        const url =
          this.settings.publicUrl === undefined
            ? undefined
            : `${this.settings.publicUrl.replace(/\/+$/, '')}/runs/${request.run.id}`;
        const findings: CheckFinding[] = record.findings
          .filter(
            (finding): finding is SystemFinding & { path: string; line: number } =>
              finding.path !== null && finding.line !== null,
          )
          .map((finding) => ({
            path: finding.path,
            line: finding.line,
            severity: finding.severity,
            title: `${finding.check}${finding.object ? `: ${finding.object}` : ''}`.slice(0, 250),
            message: finding.message.slice(0, 8000),
          }));
        await repository.reportCheck({
          commit,
          name: SYSTEM_CHECK_NAME,
          state:
            record.outcome === 'blocked'
              ? 'failed'
              : record.outcome === 'incomplete'
                ? 'neutral'
                : 'passed',
          title: systemCheckTitle(record),
          summary: renderSystemCheck(record, url),
          findings,
          ...(url === undefined ? {} : { url }),
        });
      }
      LOG.info('system check made', {
        run: request.run.id,
        system: systemName,
        commit,
        outcome: record.outcome,
      });
      return {
        outcome: 'succeeded',
        checks: record.outcome,
        summary: `${systemCheckTitle(record)} at commit ${commit.slice(0, 10)}${
          record.transport ? `, transport request ${record.transport}` : ''
        }.${also.map((sentence) => ` ${sentence}`).join('')}`,
      };
    };

    // What the files do not allow is a reason in the change: it blocks.
    if ('problems' in planned) {
      return finish(
        await keep(
          {
            outcome: 'refused',
            problems: [...planned.problems],
            objects: [],
            checks: [],
            notes: [],
            transport: null,
            notRecorded: [],
          },
          null,
        ),
      );
    }
    const { plan } = planned;
    const touchedBy = (of: Plan) => [...of.writes, ...of.deletions];
    const touched = touchedBy(plan);

    // No other open run has deployed another version of one of these objects here (RUN-13).
    const fingerprintsOf = (files: Repository) =>
      new Map(files.objects.map((object) => [`${object.type} ${object.name}`, object.fingerprint]));
    let fingerprints = fingerprintsOf(head);
    if (touched.length > 0) {
      const others = (await cds.tx(() =>
        SELECT.from(DEPLOYED)
          .columns('type', 'name', 'run_ID', 'fingerprint')
          .where({ system: systemName, run_ID: { '!=': request.run.id } }),
      )) as { type: string; name: string; run_ID: string; fingerprint: string }[];
      const mine = new Set(touched.map((object) => `${object.type} ${object.name}`));
      const candidates = others.filter(
        (row) =>
          mine.has(`${row.type} ${row.name}`) &&
          row.fingerprint !== (fingerprints.get(`${row.type} ${row.name}`) ?? ''),
      );
      if (candidates.length > 0) {
        const live = (await cds.tx(() =>
          SELECT.from(RUNS)
            .columns('ID', 'displayId', 'status')
            .where({ ID: { in: [...new Set(candidates.map((row) => row.run_ID))] } }),
        )) as { ID: string; displayId: string; status: string }[];
        const open = new Map(
          live
            .filter((run) => run.status !== 'completed' && run.status !== 'stopped')
            .map((run) => [run.ID, run.displayId]),
        );
        const collisions = candidates.filter((row) => open.has(row.run_ID));
        if (collisions.length > 0) {
          return failed(
            `Another open run has deployed another version of ${collisions
              .map(
                (row) => `${row.type} ${row.name} (run ${row.run_ID} for ${open.get(row.run_ID)})`,
              )
              .join(', ')} to ${systemName}. ECF does not deploy over it.`,
          );
        }
      }
    }

    const checks: NonNullable<DeployOptions['checks']> = {
      syntax: step.checks.includes('syntax'),
      unitTests: step.checks.includes('abap-unit'),
      atc: step.checks.includes('atc')
        ? step.atcVariant === undefined && step.atcExcept === undefined
          ? true
          : {
              ...(step.atcVariant === undefined ? {} : { variant: step.atcVariant }),
              ...(step.atcExcept === undefined ? {} : { except: step.atcExcept }),
            }
        : false,
    };

    let session: AbapSession;
    try {
      session = await target.system.open(request.signal);
    } catch (error) {
      return failed((error as Error).message);
    }
    let report: DeploymentReport | undefined;
    let transport: string | undefined;
    /** Whether code of the run is on the transport request. */
    let onRequest = false;
    let restored: { record: SandboxRestore; report: DeploymentReport | null } | undefined;
    /** What went wrong after the deployment, before its record could be kept. */
    let afterwards: unknown;
    try {
      // A commit that changes no object of the system needs no transport request, and none
      // is created for it.
      const settled =
        touched.length === 0
          ? { request: undefined }
          : await this.transportFor(
              request,
              step,
              systemName,
              session,
              rootPackage,
              newPackages?.transportLayer,
              title || request.run.workItem.displayId,
            );
      if ('reason' in settled) return failed(settled.reason);
      transport = settled.request;
      // The deployment is given the signal of the step and stops where the system stays in
      // order. The session is not ended by it: what was written is taken back on it.
      const deployOptions: DeployOptions = {
        ...(transport ? { transport } : {}),
        ...(newPackages ? { newPackages } : {}),
        checks,
        signal: request.signal,
      };
      report = await deploy(plan, session, deployOptions);
      // Another change to the same objects was deployed since the branch of this one started,
      // and the pull request is merged: its commit cannot take the other change in any more. The
      // target branch holds both. It is deployed where that brings the approved change into the
      // system and nothing else, so that nobody's change is lost and none comes in unapproved.
      if (approved !== undefined && report.outcome === 'refused' && report.unexpected?.length) {
        const target = await repository.branchHead(pull.base.branch);
        const mine = changesBetween(baseRepository, head);
        for (const candidate of new Set([pull.mergeCommit, target])) {
          if (!candidate || candidate === commit) continue;
          const files = readRepository((await repository.files(candidate)).files, {
            ...options,
            ownPackagesOnly: true,
          });
          const onTarget = planOnTarget(mine, baseRepository, head, files);
          if (onTarget === undefined) continue;
          const tried = await deploy(onTarget, session, deployOptions);
          // Refused for what this commit holds: another may fit. Refused for anything else,
          // such as a lock, is the answer.
          if (
            tried.outcome === 'refused' &&
            (tried.unexpected?.length || tried.notApproved?.length)
          ) {
            continue;
          }
          later = { commit: candidate, files };
          fingerprints = fingerprintsOf(files);
          report = tried;
          break;
        }
      }
      if (transport !== undefined && report.outcome === 'deployed') {
        onRequest = true;
      } else if (transport !== undefined && report.outcome === 'unchanged') {
        // The system held the commit already. An attempt before this one may have brought it
        // there, on the request, and died before it could say so: the system tells.
        for (const object of touched) {
          const holder = await session
            .heldBy({ type: object.type, name: object.name })
            .catch(() => null);
          if (holder?.request === transport) {
            onRequest = true;
            break;
          }
        }
      }
      // A sandbox goes back to what it held before, whatever the check said (COD-07, DEP-10):
      // the result is kept in the run, and the sandbox is free for the next check and holds no
      // name the delivery needs. A deployment that was refused wrote nothing.
      if (role === 'sandbox' && step.restore !== 'keep' && report.outcome !== 'refused') {
        let origin = base;
        // Whatever goes wrong here, the database or git: the record of the deployment is kept
        // all the same, and says that the sandbox was not brought back.
        try {
          const first = (await cds.tx(() =>
            SELECT.one
              .from(DEPLOYMENTS)
              .columns('base')
              .where({ run_ID: request.run.id, system: systemName, restores: false })
              .orderBy('startedAt asc'),
          )) as { base: string } | undefined;
          origin = first?.base ?? base;
          const originRepository =
            origin === base
              ? baseRepository
              : readRepository((await repository.files(origin)).files, options);
          const back = planDeployment(changesBetween(head, originRepository), originRepository);
          if ('problems' in back) {
            restored = {
              record: { to: origin, outcome: 'failed', objects: [], problems: [...back.problems] },
              report: null,
            };
          } else {
            // Not with the signal of the step: a step that was cancelled, or whose time is
            // over, still brings its sandbox back. The restore has a time limit of its own.
            const undone = await deploy(back.plan, session, {
              ...(transport ? { transport } : {}),
              ...(newPackages ? { newPackages } : {}),
              checks: { syntax: false, unitTests: false, atc: false },
              signal: AbortSignal.timeout(RESTORE_LIMIT_MS),
            });
            const done = undone.outcome === 'deployed' || undone.outcome === 'unchanged';
            restored = {
              record: {
                to: origin,
                outcome: done ? 'restored' : 'failed',
                objects: undone.objects.map((object) => ({
                  object: `${object.type} ${object.name}`,
                  package: object.package,
                  result: object.result,
                })),
                problems: done ? [] : [...undone.problems],
              },
              report: undone,
            };
          }
        } catch (error) {
          restored = {
            record: {
              to: origin,
              outcome: 'failed',
              objects: [],
              problems: [`The sandbox could not be brought back: ${reasonOf(error)}`],
            },
            report: null,
          };
        }
      }
    } catch (error) {
      // Before the deployment nothing was written, and the step fails as it did. After it the
      // system holds what the report says: that is kept first, and the failure comes after.
      if (report === undefined) throw error;
      afterwards = error;
    } finally {
      await session.close().catch(() => {});
    }
    if (report === undefined) return failed('The deployment did not begin.');

    // A development system keeps what was written on the transport request. Where that request
    // belongs to a feature that was checked, the check did not see this change: it is outdated
    // from now on (COD-18, D65). Not for a sandbox, whose requests move nothing on, and not
    // for a deployment that wrote nothing or took everything back.
    const written =
      role === 'development' && transport !== undefined
        ? report.objects
            .filter((object) =>
              ['created', 'changed', 'activated', 'deleted'].includes(object.result),
            )
            .map((object) => `${object.type} ${object.name}`)
        : [];
    const outdated =
      transport !== undefined && written.length > 0
        ? outdatedNote(
            transport,
            await outdateChecks({
              system: systemName,
              request: transport,
              by: { run: request.run.id, stage: request.stage },
              objects: written,
            }),
          )
        : [];

    const said = [
      ...(later === undefined
        ? []
        : [
            `Another change to the same objects was deployed since the branch of this one started. ECF deployed them as commit ${later.commit.slice(0, 10)} of ${pull.base.branch} holds them, with both changes. It brings nothing into the system but the approved change.`,
          ]),
      ...outdated,
    ];
    const record = await keep(report, transport ?? null, restored, said);
    // What the system holds of this run from now on. A deployment that failed after its
    // activation left objects active or deleted all the same, because nothing is taken back
    // then: those are noted as well, so that no other run deploys over them unseen (RUN-13)
    // and the run is known to have left them there.
    const leftThere = new Set(
      report.outcome === 'failed'
        ? report.objects
            .filter((object) =>
              ['created', 'changed', 'activated', 'deleted'].includes(object.result),
            )
            .map((object) => `${object.type} ${object.name}`)
        : [],
    );
    const held =
      report.outcome === 'deployed' || report.outcome === 'unchanged'
        ? touched
        : touched.filter((object) => leftThere.has(`${object.type} ${object.name}`));
    if (held.length > 0) {
      const baseKeys = new Set(
        baseRepository.objects.map((object) => `${object.type} ${object.name}`),
      );
      const now = new Date().toISOString();
      const mine = { system: systemName, run_ID: request.run.id };
      const earlier = new Map(
        (
          (await cds.tx(() =>
            SELECT.from(DEPLOYED).columns('type', 'name', 'change').where(mine),
          )) as { type: string; name: string; change: string }[]
        ).map((row) => [`${row.type} ${row.name}`, row.change]),
      );
      const rows: Record<string, unknown>[] = [];
      const gone: { type: string; name: string }[] = [];
      for (const object of held) {
        const key = `${object.type} ${object.name}`;
        const was = earlier.get(key);
        const deleted = !fingerprints.has(key);
        // What the run created and took away again is not in the system any more.
        if (deleted && was === 'created') {
          gone.push({ type: object.type, name: object.name });
          continue;
        }
        rows.push({
          ...mine,
          type: object.type,
          name: object.name,
          commit: later?.commit ?? commit,
          fingerprint: fingerprints.get(key) ?? '',
          change: deleted ? 'deleted' : (was ?? (baseKeys.has(key) ? 'changed' : 'created')),
          deployedAt: now,
        });
      }
      await cds.tx(async () => {
        for (const object of gone) await cds.ql.DELETE.from(DEPLOYED).where({ ...mine, ...object });
        if (rows.length > 0) await UPSERT.into(DEPLOYED).entries(rows);
      });
    }
    if (afterwards !== undefined) {
      return failed(
        `The deployment to ${systemName} ended as ${report.outcome}, and what came after it failed: ${reasonOf(afterwards)}${outdated.map((sentence) => ` ${sentence}`).join('')}`,
      );
    }
    // Stopped before anything was written, for a reason that is not in the change: the request,
    // a lock, a package. The step fails, and runs again when that is settled.
    if (report.outcome === 'refused') {
      // The advice of the deployer, to bring the branch up to date, does not help a commit
      // that is merged: it is the commit people approved, and ECF deploys no other (D34).
      const merged = approved !== undefined && (report.unexpected ?? []).length > 0;
      const problems = report.problems.map((problem) =>
        merged ? problem.replace(UPDATE_THE_BRANCH, '').trim() : problem,
      );
      return failed(
        `The deployment to ${systemName} was refused before anything was written: ${problems.join(' ')}${
          merged
            ? ` The pull request is merged, and ${pull.base.branch} holds no version of these objects that would bring this change alone into the system. If another merged change to them waits for its deployment, let that one be deployed first. If an object was changed in the system directly, bring that version to ${pull.base.branch}. Then run the step again.`
            : ''
        }`,
      );
    }
    // Code of the run is on a transport request: its feature is in implementation from now on.
    if (onRequest && transport !== undefined) {
      await startImplementationOfRun(request.run.id, request.stage, transport);
    }
    if (restored?.record.outcome === 'restored') {
      // The sandbox holds nothing of the run any more.
      await cds.tx(() =>
        cds.ql.DELETE.from(DEPLOYED).where({ system: systemName, run_ID: request.run.id }),
      );
    }
    const result = await finish(record, said);
    if (restored?.record.outcome === 'failed') {
      // The result of the check is kept and shown. The step fails all the same: the sandbox
      // still holds objects of the change, which stay reserved for this run until a person
      // lets the step run again and the restore succeeds.
      if (report.outcome === 'failed') {
        const now = new Date().toISOString();
        await cds.tx(() =>
          UPSERT.into(DEPLOYED).entries(
            touched.map((object) => ({
              system: systemName,
              run_ID: request.run.id,
              type: object.type,
              name: object.name,
              commit,
              fingerprint: fingerprints.get(`${object.type} ${object.name}`) ?? '',
              change: 'changed',
              deployedAt: now,
            })),
          ),
        );
      }
      return failed(
        `The sandbox ${systemName} could not be brought back to commit ${restored.record.to.slice(0, 10)} after the check: ${restored.record.problems.join(' ')}`,
      );
    }
    return result;
  }
}
