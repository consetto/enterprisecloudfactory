/**
 * Whether git has what a tested feature moves on (requirements COD-18, D65; architecture,
 * section 7.19).
 *
 * The check of the transport requests found the objects. This step reads each of them from the
 * development system and compares it with the protected branch of the repository of the
 * project. Code the system holds and git does not have was written in the system directly, and
 * the next deployment from git would not know of it.
 *
 * What happens then, the template says. `fail`: the step blocks. `pull-request`: ECF writes the
 * version of the system to a branch of its own and opens a pull request for people to approve;
 * it never merges. ECF writes what it can write faithfully: the source of an object git already
 * has, and the removal of an object the system no longer has. An object git does not have at
 * all needs its metadata file, which ECF cannot write; that blocks, with what to do. So do the
 * modules of a function group, whose interface is in such a file, and text elements.
 */

import { createHash } from 'node:crypto';
import {
  type AbapSession,
  definitionOf,
  type Part,
  sameRewritten,
  sameTexts,
  sameValues,
} from '@ecf/abap-deploy';
import {
  filesOfObject,
  type Repository,
  type RepositoryObject,
  readRepository,
  SOURCE_TYPES,
  sourceFileName,
  sourceObject,
} from '@ecf/abapgit';
import {
  type CheckStep,
  type Finding as CommonFinding,
  canonicalJson,
  type FileChange,
  GIT_CHECK,
  type GitRepository,
  type JsonValue,
  NOT_REVIEWED_BY_AI,
  plainMarkdown,
  type ReviewOutcome,
  type Severity,
  type Stage,
  type Step,
  type StepExecutor,
  type StepRequest,
  type StepResult,
} from '@ecf/core';
import cds from '@sap/cds';
import { reviewByPersonOf } from '../agents/review-by-person.ts';
import { TRANSPORT_REVIEW } from '../agents/transport-review.ts';
import { recordAuditEvent } from '../audit/audit-store.ts';
import { MANIFEST_PATH, readManifest, rootPackageIn } from '../git/manifest.ts';
import { commitOnBranch, ownBranch } from '../git/own-changes.ts';
import { deploymentTarget, gitProvider } from '../ports.ts';
import { normal } from './comparison.ts';
import { TRANSPORT_CHECK, type TransportCheckRecord } from './transport-check.ts';

const PROJECTS = 'ecf.Projects';
const ARTIFACTS = 'ecf.Artifacts';

/** The kind of the record this step keeps. */
export const TRANSPORT_GIT = 'transport-git';

const LOG = cds.log('systems');
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim().slice(0, 300);

const CLASS_PARTS: readonly Part[] = [
  'main',
  'definitions',
  'implementations',
  'macros',
  'testclasses',
];

/** How an object of the transport requests stands to git. */
export type GitState =
  /** Git has it as the system holds it; or neither has it. */
  | 'same'
  /** Git has it in another version. */
  | 'differs'
  /** The system has it, git does not. */
  | 'not-in-git'
  /** The system no longer has it, git still does. */
  | 'deleted'
  /** It could not be compared, with the reason. That is no pass. */
  | 'not-compared';

export interface ComparedObject {
  readonly object: string;
  readonly state: GitState;
  /** For an object of source that differs: the parts that differ. */
  readonly parts?: readonly string[];
  /** Why it was not compared, or why ECF cannot bring it to git. */
  readonly reason?: string;
  /** Whether the pull request of ECF holds the version of the system. */
  readonly written?: boolean;
}

/** The result of the step as ECF keeps it. */
export interface TransportGitRecord {
  readonly system: string;
  readonly feature: string;
  readonly repository: string | null;
  readonly branch: string | null;
  /** The commit of the branch the system was compared with. */
  readonly commit: string | null;
  readonly notInGit: 'fail' | 'pull-request';
  readonly objects: readonly ComparedObject[];
  /** The pull request ECF opened or continued with the version of the system. */
  readonly pullRequest: {
    readonly number: number;
    readonly url: string;
    readonly branch: string;
    readonly commit: string;
  } | null;
  readonly findings: readonly CommonFinding[];
  readonly outcome: ReviewOutcome;
  readonly blocking: readonly Severity[];
  readonly notes: readonly string[];
}

export interface TransportGitSettings {
  /** The address of ECF for people, for the link from the pull request to the check. */
  readonly publicUrl?: string;
}

function failed(reason: string): StepResult {
  return { outcome: 'failed', reason };
}

/** One line for people: how the comparison went. */
export function transportGitTitle(record: TransportGitRecord): string {
  const outcome =
    record.outcome === 'passed'
      ? 'Passed'
      : record.outcome === 'blocked'
        ? 'Blocked'
        : 'Incomplete';
  const count = (state: GitState) =>
    record.objects.filter((object) => object.state === state).length;
  const other = count('differs') + count('not-in-git') + count('deleted');
  return `${outcome}: ${record.objects.length} object(s) compared with ${
    record.branch === null ? 'git' : `the branch ${record.branch}`
  }, ${other} not as git has them${
    record.pullRequest ? `, pull request #${record.pullRequest.number}` : ''
  }${count('not-compared') > 0 ? `, ${count('not-compared')} not compared` : ''}`;
}

/** A source as a file of git holds it: `\n` as line end, and one at the end. */
const asFile = (source: string) => `${source.replace(/\r\n?/g, '\n').replace(/\n+$/, '')}\n`;

const folderOf = (path: string) =>
  path.includes('/') ? path.slice(0, path.lastIndexOf('/') + 1) : '';

interface Compared {
  readonly entry: ComparedObject;
  /** What brings git to the version of the system; nothing when ECF cannot write it. */
  readonly changes?: readonly FileChange[];
}

export class TransportGitExecutor implements StepExecutor {
  private readonly settings: TransportGitSettings;

  constructor(settings: TransportGitSettings = {}) {
    this.settings = settings;
  }

  problems(step: Step, _stage: Stage): readonly string[] {
    if (step.type !== 'check') return [`Step "${step.id}" is no check step.`];
    const problems: string[] = [];
    if (!gitProvider()) {
      problems.push(
        `Step "${step.id}" compares with git, but no git provider is configured for this installation.`,
      );
    }
    return problems;
  }

  /** One object of source: every part the system or git has. */
  private async compareSource(
    session: AbapSession,
    ref: { type: string; name: string },
    inGit: RepositoryObject,
    repository: Repository,
  ): Promise<Compared> {
    const object = `${ref.type} ${ref.name}`;
    const translated = sourceObject(inGit);
    if ('problems' in translated) {
      return {
        entry: {
          object,
          state: 'not-compared',
          reason: `its files in git could not be read as source (${oneLine(translated.problems.join(' '))})`,
        },
      };
    }
    const git = new Map(translated.value.includes.map((part) => [part.include, part.source]));
    const folder = folderOf(filesOfObject(inGit)[0] ?? '');
    const parts: string[] = [];
    const changes: FileChange[] = [];
    const notWritten: string[] = [];
    const held =
      ref.type === 'CLAS'
        ? CLASS_PARTS
        : ref.type === 'FUGR'
          ? (Object.keys((await session.state(ref)).parts) as Part[])
          : (['main'] as const);
    for (const part of new Set<Part>([...held, ...(ref.type === 'FUGR' ? git.keys() : [])])) {
      const system = await session.source(ref, part);
      if (normal(system) === normal(git.get(part))) continue;
      const name = sourceFileName(ref.type, ref.name, part);
      if (name === undefined) continue;
      parts.push(part);
      // Of a function group only the source of an include both have stands in one file alone.
      if (
        ref.type === 'FUGR' &&
        (part.startsWith('module ') || system === null || !git.has(part))
      ) {
        notWritten.push(part);
        continue;
      }
      // A part nobody wrote in the system has no file in git.
      changes.push({
        path: `${folder}${name}`,
        content: normal(system) === '' ? null : asFile(system ?? ''),
      });
    }
    const defined = definitionOf(inGit, repository);
    const texts = 'object' in defined ? defined.object.texts : undefined;
    if (texts !== undefined && !sameTexts(await session.texts(ref), texts)) {
      parts.push('text elements');
      notWritten.push('text elements');
    }
    if (parts.length === 0) return { entry: { object, state: 'same' } };
    if (notWritten.length > 0) {
      return {
        entry: {
          object,
          state: 'differs',
          parts,
          reason: `it writes no files for ${notWritten.join(', ')}; bring it to git with abapGit`,
        },
      };
    }
    return { entry: { object, state: 'differs', parts }, changes };
  }

  /** One object that is written from values, or in the layout of the system. */
  private async compareValues(
    session: AbapSession,
    ref: { type: string; name: string },
    inGit: RepositoryObject,
    repository: Repository,
  ): Promise<Compared> {
    const object = `${ref.type} ${ref.name}`;
    const defined = definitionOf(inGit, repository);
    if ('problems' in defined) {
      return {
        entry: {
          object,
          state: 'not-compared',
          reason: `its files in git could not be read (${oneLine(defined.problems.join(' '))})`,
        },
      };
    }
    const { definition } = defined.object;
    let same: boolean;
    if (definition.kind === 'source') {
      const system = await session.source(ref, 'main');
      same = system !== null && sameRewritten(system, definition.parts[0]?.source ?? '');
    } else if (definition.kind === 'package') {
      same = true;
    } else {
      const { values } = await session.state(ref);
      same = values !== null && sameValues(values, definition);
    }
    if (same) return { entry: { object, state: 'same' } };
    return {
      entry: {
        object,
        state: 'differs',
        reason: `ECF writes no files for objects of the type ${ref.type}`,
      },
    };
  }

  /** The branch of ECF with the version of the system, and its pull request. */
  private async bringToGit(
    repository: GitRepository,
    input: {
      readonly request: StepRequest;
      readonly target: string;
      readonly head: string;
      readonly system: string;
      readonly changes: readonly FileChange[];
      readonly objects: readonly ComparedObject[];
    },
  ): Promise<{ pull: NonNullable<TransportGitRecord['pullRequest']> } | { refused: string }> {
    const { request } = input;
    const displayId = request.run.workItem.displayId;
    const natural = `ecf/check-${displayId.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
    const own = await ownBranch(repository, natural);
    if (!own) return { refused: `No branch is free for the pull request (${natural}).` };

    // A branch of an earlier check, with its pull request still open, is continued: it gets
    // what it does not hold yet.
    const from = own.head ?? input.head;
    let changes = input.changes;
    if (own.head !== null) {
      const missing: FileChange[] = [];
      for (const change of changes) {
        if ((await repository.file(own.head, change.path)) !== change.content) missing.push(change);
      }
      changes = missing;
    }
    let commit = from;
    if (changes.length > 0 || own.head === null) {
      const written = await commitOnBranch(repository, {
        branch: own.branch,
        head: from,
        message: `Bring to git what ${input.system} holds for ${displayId}\n\n${input.objects
          .map((object) => `- ${oneLine(object.object)}`)
          .join('\n')}\n\nWritten by ECF from the system, after the check of the tested feature.`,
        changes,
      });
      if ('refused' in written) return { refused: written.refused };
      commit = written.commit;
    }

    const run =
      this.settings.publicUrl === undefined
        ? undefined
        : `${this.settings.publicUrl.replace(/\/+$/, '')}/runs/${request.run.id}`;
    const byPerson = await cds.tx(() => reviewByPersonOf(request.run.id, [TRANSPORT_REVIEW]));
    const body = [
      `The development system ${plainMarkdown(input.system)} holds these objects of the feature ${plainMarkdown(displayId)} in another version than the branch ${plainMarkdown(input.target)}. They were changed in the system directly. This pull request brings the version of the system to git, so that git has what the feature moves on.`,
      '',
      ...input.objects.map((object) =>
        object.state === 'deleted'
          ? `- ${plainMarkdown(object.object)}: no longer in the system, removed here`
          : `- ${plainMarkdown(object.object)}${
              object.parts && object.parts.length > 0
                ? `: ${object.parts.map(plainMarkdown).join(', ')}`
                : ''
            }`,
      ),
      '',
      // Where every model declined the review and a person continued the check without it, no
      // AI review passed, and the pull request does not say that one did.
      byPerson
        ? `ECF wrote the files from the system and changed nothing in them. The checks of the system passed for this version before the pull request was opened. It was ${NOT_REVIEWED_BY_AI}: the AI model declined the review, and ${plainMarkdown(byPerson.by)} reviewed in its place and continued the check. A person approves and merges it; ECF does not.`
        : 'ECF wrote the files from the system and changed nothing in them. The checks of the system and the AI review passed for this version before the pull request was opened. A person approves and merges it; ECF does not.',
      ...(run === undefined ? [] : ['', `The check in ECF: ${run}`]),
    ].join('\n');
    const pull =
      (await repository.pullRequestsOf(own.branch)).find((entry) => entry.state === 'open') ??
      (await repository.openPullRequest({
        head: own.branch,
        base: input.target,
        title: `${displayId}: bring to git what ${input.system} holds`,
        body,
      }));
    await recordAuditEvent({
      actor: { kind: 'system', id: 'run-engine' },
      action: 'run.system-version-proposed',
      subject: { type: 'run', id: request.run.id },
      details: {
        stage: request.stage,
        repository: repository.name,
        number: pull.number,
        branch: own.branch,
        commit,
        objects: input.objects.map((object) => object.object),
      },
    });
    return { pull: { number: pull.number, url: pull.url, branch: own.branch, commit } };
  }

  async execute(request: StepRequest): Promise<StepResult> {
    const step = request.step as CheckStep;
    if (step.type !== 'check' || step.target !== 'transports' || !step.checks.includes(GIT_CHECK)) {
      return failed('The step is no comparison of transport requests with git.');
    }
    const mode = step.notInGit;
    if (mode === undefined) {
      return failed(`Step "${step.id}" does not say what happens to code that is not in git.`);
    }
    const feature = request.run.workItem;
    if (feature.kind !== 'feature') {
      return failed(
        'The step compares the transport requests of a feature with git, and this run is for a requirement.',
      );
    }
    const blocking: readonly Severity[] = step.blocking ?? ['error'];
    const { SELECT, INSERT } = cds.ql;

    const checked = (await cds.tx(() =>
      SELECT.one
        .from(ARTIFACTS)
        .columns('content')
        .where({ run_ID: request.run.id, kind: TRANSPORT_CHECK })
        .orderBy('createdAt desc'),
    )) as { content: string } | undefined;
    if (!checked) {
      return failed(
        `Step "${step.id}" compares what a check of the transport requests found: the template needs a check step with the target transports before it.`,
      );
    }
    const check = JSON.parse(checked.content) as TransportCheckRecord;
    const target = deploymentTarget(check.system);
    if (!target) return failed(`ECF is not connected to the SAP system ${check.system}.`);

    const findings: CommonFinding[] = [];
    const notes: string[] = [];
    const finding = (severity: Severity, object: string | null, message: string) =>
      findings.push({ severity, check: GIT_CHECK, object, path: null, line: null, message });

    const keep = async (
      record: Omit<TransportGitRecord, 'system' | 'feature' | 'notInGit' | 'blocking'>,
    ): Promise<StepResult> => {
      const full: TransportGitRecord = {
        system: check.system,
        feature: feature.id,
        notInGit: mode,
        blocking,
        ...record,
      };
      const content = canonicalJson(full as unknown as JsonValue);
      await cds.tx(() =>
        INSERT.into(ARTIFACTS).entries({
          ID: cds.utils.uuid(),
          run_ID: request.run.id,
          stage: request.stage,
          round: request.round,
          step: step.id,
          kind: TRANSPORT_GIT,
          content,
          hash: sha256(content),
          aiGenerated: false,
          createdAt: new Date().toISOString(),
        }),
      );
      LOG.info('transport requests compared with git', {
        run: request.run.id,
        system: check.system,
        outcome: full.outcome,
        pullRequest: full.pullRequest?.number,
      });
      return {
        outcome: 'succeeded',
        checks: full.outcome,
        summary: `${transportGitTitle(full)}.`,
      };
    };

    const project = (await cds.tx(() =>
      SELECT.one.from(PROJECTS).columns('repository', 'branch').where({ ID: request.run.project }),
    )) as { repository: string | null; branch: string | null } | undefined;
    const provider = gitProvider();
    if (!provider || !project?.repository) {
      // Without a repository none of the code is in git, and there is nowhere to bring it.
      finding(
        'error',
        null,
        'The project has no repository connected: none of what the feature moves on is in git. A project admin connects a repository, or the template leaves this step out.',
      );
      return keep({
        repository: null,
        branch: null,
        commit: null,
        objects: [],
        pullRequest: null,
        findings,
        outcome: 'blocked',
        notes,
      });
    }

    let repository: GitRepository;
    let branch: string;
    let head: string | null;
    let inGit: Repository;
    try {
      repository = provider.repository(project.repository);
      branch = project.branch ?? (await repository.info()).defaultBranch;
      head = await repository.branchHead(branch);
      if (head === null) {
        return failed(`The repository ${project.repository} has no branch ${branch}.`);
      }
      const manifestText = await repository.file(head, MANIFEST_PATH);
      if (manifestText === null) {
        return failed(
          `The branch ${branch} of ${project.repository} has no ${MANIFEST_PATH}. It names the package of the repository.`,
        );
      }
      const manifestRead = readManifest(manifestText);
      if ('problems' in manifestRead) {
        return failed(`${MANIFEST_PATH} on ${branch}: ${manifestRead.problems.join(' ')}`);
      }
      const { manifest } = manifestRead;
      inGit = readRepository((await repository.files(head)).files, {
        rootPackage: rootPackageIn(manifest, 'development'),
        folders: manifest.folders,
      });
    } catch (error) {
      return failed(
        `The repository ${project.repository} could not be read: ${oneLine((error as Error).message)}`,
      );
    }
    const gitObjects = new Map(
      inGit.objects.map((object) => [`${object.type} ${object.name}`, object]),
    );

    let session: AbapSession;
    try {
      session = await target.system.open(request.signal);
    } catch (error) {
      return failed(
        `The SAP system ${check.system} could not be reached: ${oneLine((error as Error).message)}`,
      );
    }
    const compared: Compared[] = [];
    try {
      // What moves on is the active version. Of an object with a version that is not active,
      // the system gives the one a developer sees, which is not what the requests carry.
      const inactive = new Set(
        (await session.inactive()).map((object) => `${object.type} ${object.name}`),
      );
      for (const entry of check.objects) {
        // The session is not ended with the step, so the step looks itself between two objects.
        request.signal?.throwIfAborted();
        const [type = '', name = ''] = entry.object.split(' ');
        const ref = { type, name };
        const known = gitObjects.get(entry.object);
        if (inactive.has(entry.object)) {
          compared.push({
            entry: {
              object: entry.object,
              state: 'not-compared',
              reason: `${check.system} holds a version of it that is not active, and the transport request carries the active one`,
            },
          });
          continue;
        }
        if (entry.state === 'not-there') {
          // Deleted in the system: git follows by losing the files of the object.
          compared.push(
            known === undefined
              ? { entry: { object: entry.object, state: 'same' } }
              : {
                  entry: { object: entry.object, state: 'deleted' },
                  changes: filesOfObject(known).map((path) => ({ path, content: null })),
                },
          );
          continue;
        }
        // The system generates the class of a communication target, with a key of its own in it.
        if (type === 'CLAS' && gitObjects.has(`COTA ${name}`)) {
          compared.push({ entry: { object: entry.object, state: 'same' } });
          continue;
        }
        if (known === undefined) {
          compared.push({
            entry: {
              object: entry.object,
              state: 'not-in-git',
              reason:
                'a new object needs its metadata file, which ECF cannot write: bring it to git with abapGit once',
            },
          });
          continue;
        }
        try {
          compared.push(
            SOURCE_TYPES.includes(type)
              ? await this.compareSource(session, ref, known, inGit)
              : await this.compareValues(session, ref, known, inGit),
          );
        } catch (error) {
          compared.push({
            entry: {
              object: entry.object,
              state: 'not-compared',
              reason: `the system did not give it (${oneLine((error as Error).message)})`,
            },
          });
        }
      }
    } finally {
      await session.close().catch(() => undefined);
    }

    const other = compared.filter((each) =>
      ['differs', 'not-in-git', 'deleted'].includes(each.entry.state),
    );
    const writable = other.filter((each) => each.changes !== undefined);
    const unwritable = other.filter((each) => each.changes === undefined);
    const where = `the branch ${branch} of ${project.repository}`;
    const says = (each: Compared): string => {
      const { entry } = each;
      if (entry.state === 'deleted') {
        return `${entry.object} is no longer in ${check.system}, and ${where} still has it.`;
      }
      if (entry.state === 'not-in-git') {
        return `${entry.object} is in ${check.system}, and ${where} does not have it.`;
      }
      return `${entry.object} is in ${check.system} in another version than on ${where}${
        entry.parts && entry.parts.length > 0 ? ` (${entry.parts.join(', ')})` : ''
      }.`;
    };

    let pullRequest: TransportGitRecord['pullRequest'] = null;
    const written = new Set<string>();
    if (mode === 'fail') {
      for (const each of other) finding('error', each.entry.object, says(each));
    } else {
      for (const each of unwritable) {
        finding(
          'error',
          each.entry.object,
          `${says(each)} ECF cannot bring it to git: ${each.entry.reason ?? 'it writes no files for it'}.`,
        );
      }
      if (unwritable.length > 0) {
        // Half of the feature in git would look like all of it.
        for (const each of writable) {
          finding(
            'warning',
            each.entry.object,
            `${says(each)} No pull request was opened, because other objects of the feature cannot be brought to git by ECF.`,
          );
        }
      } else if (writable.length > 0) {
        let brought: Awaited<ReturnType<TransportGitExecutor['bringToGit']>>;
        try {
          brought = await this.bringToGit(repository, {
            request,
            target: branch,
            head,
            system: check.system,
            changes: writable.flatMap((each) => each.changes ?? []),
            objects: writable.map((each) => each.entry),
          });
        } catch (error) {
          brought = { refused: oneLine((error as Error).message) };
        }
        if ('refused' in brought) {
          return failed(
            `The pull request with the version of ${check.system} could not be written: ${brought.refused}`,
          );
        }
        pullRequest = brought.pull;
        for (const each of writable) {
          written.add(each.entry.object);
          finding(
            'info',
            each.entry.object,
            `${says(each)} The pull request #${pullRequest.number} brings the version of the system to git; a person approves it.`,
          );
        }
      }
    }

    const notCompared = compared.filter((each) => each.entry.state === 'not-compared');
    for (const each of notCompared) {
      notes.push(
        `${each.entry.object} was not compared: ${each.entry.reason ?? 'no reason given'}.`,
      );
    }
    if (compared.length === 0) {
      notes.push('The check of the transport requests found no object to compare with git.');
    }
    let outcome: ReviewOutcome = 'passed';
    if (findings.some((each) => blocking.includes(each.severity))) outcome = 'blocked';
    // What was not compared may be code git does not have: that is no pass.
    else if (notCompared.length > 0) outcome = 'incomplete';

    return keep({
      repository: project.repository,
      branch,
      commit: head,
      objects: compared.map((each) =>
        written.has(each.entry.object) ? { ...each.entry, written: true } : each.entry,
      ),
      pullRequest,
      findings,
      outcome,
      notes,
    });
  }
}
