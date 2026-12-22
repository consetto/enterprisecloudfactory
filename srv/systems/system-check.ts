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
  planDeployment,
  type CheckReport as SystemCheckReport,
} from '@ecf/abap-deploy';
import {
  changesBetween,
  type Repository,
  type RepositoryObject,
  readRepository,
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
  const wanted = PART_FILES[part ?? 'main'] ?? part ?? 'main';
  const source =
    object.sources.find((each) => each.part === wanted) ??
    object.sources.find((each) => each.part === 'main');
  return source?.path ?? object.xml?.path ?? null;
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
    await cds.tx(async () => {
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
    if (!target) return failed(`ECF may not deploy to the SAP system ${systemName}.`);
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
      const detail = await workItemPort()?.readDetail(request.run.workItem);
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

    // Against what: what this run deployed here before, else where its branch started.
    const before = (await cds.tx(() =>
      SELECT.one
        .from(DEPLOYMENTS)
        .columns('commit', 'base')
        .where({
          run_ID: request.run.id,
          system: systemName,
          outcome: { in: ['deployed', 'unchanged'] },
        })
        .orderBy('endedAt desc'),
    )) as { commit: string; base: string | null } | undefined;
    // The same commit again: the step is repeated, after it failed or its instance died. The
    // commit is compared with what it was compared with before, so that its objects are checked
    // and judged again. Against itself it would hold nothing, and nothing would be checked.
    let base = before?.commit === commit ? (before.base ?? undefined) : before?.commit;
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
    const options = { rootPackage, folders: manifest.folders };
    const baseRepository = readRepository(baseFiles.files, options);
    const head = readRepository(headFiles.files, options);
    const planned = planDeployment(changesBetween(baseRepository, head), head);

    const startedAt = new Date().toISOString();
    const keep = async (
      report: DeploymentReport,
      transport: string | null,
      restore?: { record: SandboxRestore; report: DeploymentReport | null },
    ): Promise<SystemCheckRecord> => {
      const judged = judgeDeployment(report, head, blocking);
      const record: SystemCheckRecord = {
        system: systemName,
        role,
        rootPackage,
        commit,
        base: base as string,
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
        findings: judged.findings,
        notes: report.notes,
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
          commit,
          base,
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
    const finish = async (record: SystemCheckRecord): Promise<StepResult> => {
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
        }.`,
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
    const touched = [...plan.writes, ...plan.deletions];

    // No other open run has deployed another version of one of these objects here (RUN-13).
    const fingerprints = new Map(
      head.objects.map((object) => [`${object.type} ${object.name}`, object.fingerprint]),
    );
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
    let report: DeploymentReport;
    let transport: string | undefined;
    /** Whether code of the run is on the transport request. */
    let onRequest = false;
    let restored: { record: SandboxRestore; report: DeploymentReport | null } | undefined;
    try {
      const settled = await this.transportFor(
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
      report = await deploy(plan, session, {
        ...(transport ? { transport } : {}),
        ...(newPackages ? { newPackages } : {}),
        checks,
      });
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
        const first = (await cds.tx(() =>
          SELECT.one
            .from(DEPLOYMENTS)
            .columns('base')
            .where({ run_ID: request.run.id, system: systemName, restores: false })
            .orderBy('startedAt asc'),
        )) as { base: string } | undefined;
        const origin = first?.base ?? base;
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
          const undone = await deploy(back.plan, session, {
            ...(transport ? { transport } : {}),
            ...(newPackages ? { newPackages } : {}),
            checks: { syntax: false, unitTests: false, atc: false },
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
      }
    } finally {
      await session.close().catch(() => {});
    }

    const record = await keep(report, transport ?? null, restored);
    // Stopped before anything was written, for a reason that is not in the change: the request,
    // a lock, a package. The step fails, and runs again when that is settled.
    if (report.outcome === 'refused') {
      return failed(
        `The deployment to ${systemName} was refused before anything was written: ${report.problems.join(' ')}`,
      );
    }
    // Code of the run is on a transport request: its feature is in implementation from now on.
    if (onRequest && transport !== undefined) {
      await startImplementationOfRun(request.run.id, request.stage, transport);
    }
    if (report.outcome === 'deployed' || report.outcome === 'unchanged') {
      // What the system holds of this run from now on.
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
      for (const object of touched) {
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
          commit,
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
    if (restored?.record.outcome === 'restored') {
      // The sandbox holds nothing of the run any more.
      await cds.tx(() =>
        cds.ql.DELETE.from(DEPLOYED).where({ system: systemName, run_ID: request.run.id }),
      );
    }
    const result = await finish(record);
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
