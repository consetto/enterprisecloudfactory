/**
 * The AI review of what a tested feature is about to move on, against its specification
 * (requirements COD-18, D65; architecture, section 7.19).
 *
 * The step comes after the check of the transport requests of the feature. It takes the objects
 * that check found, reads their source from the development system as it is there, and has an
 * agent review it against what the feature was to do: the requirements the feature is linked
 * to in Cloud ALM, the documents linked to them, and their approved designs in git where ECF
 * wrote them. And against the guidelines of the project, as a review of a pull request is
 * (requirement AI-07): the files the template names, and the documents of Cloud ALM it names.
 * The answer has the form of a code review, with a file for every part of the source, named as
 * abapGit names it.
 *
 * Nothing here comes from a pull request: the code may never have been in git. Everything the
 * agent reads that people or a system wrote is material, fenced and never followed.
 */
import { createHash } from 'node:crypto';
import type { AbapSession } from '@ecf/abap-deploy';
import { type Include, SOURCE_TYPES, sourceFileName } from '@ecf/abapgit';
import {
  AgentFailure,
  type AgentPort,
  CODE_REVIEW_SCHEMA,
  type CodeReview,
  canonicalJson,
  cutNote,
  type JsonValue,
  linesOf,
  numbered,
  outcomeOfReview,
  type ReviewOutcome,
  readCodeReview,
  type Severity,
  type Stage,
  type Step,
  type StepExecutor,
  type StepRequest,
  type StepResult,
  type TaskSection,
  type WorkItemPort,
  type WorkItemRef,
} from '@ecf/core';
import cds from '@sap/cds';
import { deploymentTarget, gitProvider, workItemPort } from '../ports.ts';
import { TRANSPORT_CHECK, type TransportCheckRecord } from '../systems/transport-check.ts';
import { type DocumentRead, knowledgeDocuments } from './knowledge.ts';
import { isPlainName, parseKept } from './material.ts';

const PROJECTS = 'ecf.Projects';
const ARTIFACTS = 'ecf.Artifacts';
const INVOCATIONS = 'ecf.AgentInvocations';
const RUN_FEATURES = 'ecf.RunFeatures';
const RUNS = 'ecf.Runs';

/** The name of the result of this step, and the kind of the record it keeps. */
export const TRANSPORT_REVIEW = 'transport-review';

/** A part of a source longer than this is not given to the agent, and the review says so. */
export const MAX_FILE_CHARACTERS = 80_000;
/** All sources together; what goes beyond is not given, and the review is incomplete. */
export const MAX_SOURCE_CHARACTERS = 400_000;
/** The most requirements of a feature that are read. */
export const MAX_REQUIREMENTS = 10;
/** How long the answer may get: findings with their places and reasons. */
const REVIEW_ANSWER_TOKENS = 8000;

/**
 * What a person can do when no model would review the code of a feature. The review is a step
 * of the check: nothing lets a feature pass it unreviewed.
 */
const AFTER_DECLINED =
  'Asking again may be answered, and costs again. No feature passes this check without its review: otherwise a developer cancels the run, and people review what the transport requests hold without ECF.';

const LOG = cds.log('agents');
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim().slice(0, 300);

/** The result of the step as ECF keeps it. */
export interface TransportReviewRecord {
  readonly review: CodeReview | null;
  readonly outcome: ReviewOutcome;
  readonly blocking: readonly Severity[];
  readonly system: string;
  /** The requirements the code was reviewed against. */
  readonly requirements: readonly { id: string; displayId: string; title: string }[];
  /** The approved designs that were given, by their path in the repository. */
  readonly designs: readonly string[];
  /** The guideline files of the template that were given, by their path there (AI-07). */
  readonly guidelines: readonly string[];
  /** The Cloud ALM documents read as guidelines, each in the version read (AI-07). */
  readonly documents: readonly DocumentRead[];
  /** The files the agent was given: a part of the source of an object each. */
  readonly files: readonly { path: string; object: string; lines: number }[];
  /**
   * What of the code should have been read and was not: the review is incomplete with it. Also
   * that there was no specification at all, or no code.
   */
  readonly notRead: readonly string[];
  /**
   * What was not given to the agent, and why. A part of the specification that is missing, such
   * as a picture in a requirement, stands here: the agent is told, and judges what depends on
   * it as not shown. It does not make the review incomplete.
   */
  readonly notGiven: readonly string[];
}

/** The path a design of a requirement has, from the pattern of the template. */
export function designPath(pattern: string, displayId: string): string {
  return pattern.replace(/\{requirement\.displayId\}/g, displayId);
}

interface Requirement {
  readonly ref: WorkItemRef;
  readonly displayId: string;
  readonly title: string;
  readonly text: string;
}

export class TransportReviewExecutor implements StepExecutor {
  private readonly agent: AgentPort;

  constructor(agent: AgentPort) {
    this.agent = agent;
  }

  problems(step: Step, _stage: Stage): readonly string[] {
    if (step.type !== 'agent') return [`Step "${step.id}" is no agent step.`];
    const problems: string[] = [];
    if (step.mode !== 'review') {
      problems.push(`Step "${step.id}" reviews what transport requests hold: its mode is review.`);
    }
    if (step.limits?.cost !== undefined) problems.push(...this.agent.problems());
    if (step.publish) {
      problems.push(
        `Step "${step.id}" reviews code that is in no pull request: its result is shown with the feature, and it has no publish.`,
      );
    }
    if (step.sapSystem !== undefined) {
      problems.push(
        `Step "${step.id}" is given the source of the objects from the development system and looks nothing up itself: it has no sapSystem.`,
      );
    }
    return problems;
  }

  /**
   * The requirements of a feature: those Cloud ALM links to it, and those ECF worked on for it.
   *
   * @param notGiven Gets what of the specification could not be read: a requirement, a picture
   *   in one, a document. The code is reviewed against what there is, and the agent is told
   *   what there is not. Only a feature without any requirement has nothing to be checked
   *   against, which the caller sees by the empty result.
   */
  private async requirementsOf(
    port: WorkItemPort,
    feature: WorkItemRef,
    notGiven: string[],
  ): Promise<Requirement[]> {
    const { SELECT } = cds.ql;
    const refs = new Map<string, WorkItemRef>();
    try {
      for (const task of await port.tasksOf(feature)) {
        if (port.objectOf('task', task.type) === 'requirement') refs.set(task.ref.id, task.ref);
      }
    } catch (error) {
      notGiven.push(
        `the requirements of the feature: Cloud ALM did not give them (${oneLine((error as Error).message)})`,
      );
    }
    const known = (await cds.tx(async () => {
      const runs = (await SELECT.from(RUN_FEATURES)
        .columns('run_ID')
        .where({ feature: feature.id })) as { run_ID: string }[];
      if (runs.length === 0) return [];
      return SELECT.from(RUNS)
        .columns('workItem')
        .where({ ID: { in: runs.map((run) => run.run_ID) }, kind: 'task' });
    })) as { workItem: string }[];
    for (const run of known) refs.set(run.workItem, { kind: 'task', id: run.workItem });

    const requirements: Requirement[] = [];
    const all = [...refs.values()];
    if (all.length > MAX_REQUIREMENTS) {
      notGiven.push(
        `${all.length - MAX_REQUIREMENTS} of the ${all.length} requirements of the feature`,
      );
    }
    for (const ref of all.slice(0, MAX_REQUIREMENTS)) {
      try {
        const detail = await port.readDetail(ref);
        if (!detail) {
          notGiven.push(`a requirement of the feature that Cloud ALM no longer has (${ref.id})`);
          continue;
        }
        const documents = detail.documents.map(
          (document) => `Document ${document.displayId}, ${document.title}:\n${document.text}`,
        );
        for (const missing of detail.notRead) {
          notGiven.push(`of requirement ${detail.item.displayId}: ${missing}`);
        }
        requirements.push({
          ref,
          displayId: detail.item.displayId,
          title: detail.title || detail.item.displayId,
          text: [detail.description || '(The requirement has no description.)', ...documents].join(
            '\n\n',
          ),
        });
      } catch (error) {
        notGiven.push(
          `a requirement of the feature: Cloud ALM did not give it (${oneLine((error as Error).message)})`,
        );
      }
    }
    return requirements;
  }

  /** The source of the objects, as files, each with its lines numbered for the agent. */
  private async sourcesOf(
    session: AbapSession,
    objects: readonly string[],
    notRead: string[],
    notGiven: string[],
  ): Promise<Map<string, { object: string; content: string }>> {
    const files = new Map<string, { object: string; content: string }>();
    let total = 0;
    for (const object of objects) {
      const [type = '', name = ''] = object.split(' ');
      if (!SOURCE_TYPES.includes(type)) {
        notGiven.push(`${object}: an object without source, which the checks of the system cover`);
        continue;
      }
      try {
        const state = await session.state({ type, name });
        for (const part of Object.keys(state.parts) as Include[]) {
          const path = sourceFileName(type, name, part);
          if (path === undefined) continue;
          const content = await session.source({ type, name }, part);
          if (content === null || content.trim() === '') continue;
          if (content.length > MAX_FILE_CHARACTERS) {
            notRead.push(
              `${path}: its ${content.length} characters are more than one file may have`,
            );
            continue;
          }
          if (total + content.length > MAX_SOURCE_CHARACTERS) {
            notRead.push(
              `${path}: the sources of the feature together are more than one review reads`,
            );
            continue;
          }
          total += content.length;
          files.set(path, { object, content });
        }
      } catch (error) {
        notRead.push(
          `${object}: the system did not give its source (${oneLine((error as Error).message)})`,
        );
      }
    }
    return files;
  }

  async execute(request: StepRequest): Promise<StepResult> {
    const { step } = request;
    const port = workItemPort();
    if (step.type !== 'agent' || !port) {
      return { outcome: 'failed', reason: 'No connection to Cloud ALM is configured.' };
    }
    const failed = (reason: string): StepResult => ({ outcome: 'failed', reason });
    const feature = request.run.workItem;
    if (feature.kind !== 'feature') {
      return failed(
        'The step reviews what the transport requests of a feature hold, and this run is for a requirement.',
      );
    }
    const costLimit = step.limits?.cost;
    if (costLimit === undefined) return failed(`Step "${step.id}" has no cost limit.`);
    const { SELECT, INSERT } = cds.ql;
    const at = {
      run_ID: request.run.id,
      stage: request.stage,
      round: request.round,
      step: step.id,
    };
    const blocking: readonly Severity[] = step.blocking ?? ['error'];
    const resultOf = (record: TransportReviewRecord): StepResult => {
      const findings = record.review?.findings.length ?? 0;
      return {
        outcome: 'succeeded',
        checks: record.outcome,
        summary:
          record.review === null
            ? 'The code of the feature was not reviewed: there was nothing to review it against, or nothing to review.'
            : `Review of ${record.files.length} file(s) against ${record.requirements.length} requirement(s): ${record.review.verdict}, ${findings} finding(s).`,
      };
    };

    // A review that was made for this round of this stage is not made, and not paid for, twice:
    // the step is carried out again when the instance died before its result was taken.
    const kept = (await cds.tx(() =>
      SELECT.one
        .from(ARTIFACTS)
        .columns('content')
        .where({ ...at, kind: TRANSPORT_REVIEW })
        .orderBy('createdAt desc'),
    )) as { content: string } | undefined;
    if (kept) {
      return resultOf(
        parseKept<TransportReviewRecord>(kept.content, 'the review of the code of the feature'),
      );
    }

    // What to review: the objects the check of this run found in the transport requests.
    const checked = (await cds.tx(() =>
      SELECT.one
        .from(ARTIFACTS)
        .columns('content')
        .where({ run_ID: request.run.id, kind: TRANSPORT_CHECK })
        .orderBy('createdAt desc'),
    )) as { content: string } | undefined;
    if (!checked) {
      return failed(
        `Step "${step.id}" reviews what a check of the transport requests found: the template needs a check step with the target transports before it.`,
      );
    }
    const check = parseKept<TransportCheckRecord>(
      checked.content,
      'the check of the transport requests',
    );
    const objects = check.objects
      .filter((object) => object.state === 'checked')
      .map((object) => object.object);
    const target = deploymentTarget(check.system);
    if (!target) return failed(`ECF is not connected to the SAP system ${check.system}.`);

    const role = await request.file(step.role);
    if (role === undefined) return failed(`The template has no file ${step.role}.`);
    const criteria = step.criteria === undefined ? undefined : await request.file(step.criteria);
    if (step.criteria !== undefined && criteria === undefined) {
      return failed(`The template has no file ${step.criteria}.`);
    }

    const notRead: string[] = [];
    const notGiven: string[] = [];

    // The guidelines of the project: files of the template, which is loaded from the protected
    // branch, and documents of Cloud ALM the template names, which stay material (AI-07). A
    // review is not made without a guideline its template names.
    const guidelines: TaskSection[] = [];
    for (const path of step.knowledge ?? []) {
      const text = await request.file(path);
      if (text === undefined) return failed(`The template has no file ${path}.`);
      guidelines.push({ title: `Project knowledge: ${path}`, text, untrusted: false });
    }
    const knowledge = await knowledgeDocuments(port, step.documents ?? []);
    if (typeof knowledge === 'string') return failed(knowledge);
    guidelines.push(...knowledge.sections);
    notGiven.push(...knowledge.notGiven);

    const lost = notGiven.length;
    const requirements = await this.requirementsOf(port, feature, notGiven);
    /** What of the specification could not be read, where none of it could. */
    const specificationLost = notGiven.slice(lost);

    let files = new Map<string, { object: string; content: string }>();
    if (objects.length > 0) {
      let session: AbapSession;
      try {
        session = await target.system.open(request.signal);
      } catch (error) {
        return failed(
          `The SAP system ${check.system} could not be reached: ${oneLine((error as Error).message)}`,
        );
      }
      try {
        files = await this.sourcesOf(session, objects, notRead, notGiven);
      } finally {
        await session.close().catch(() => undefined);
      }
    }

    // The approved designs, where the template says where they are and the project has git.
    const designs = new Map<string, string>();
    if (step.design !== undefined && requirements.length > 0) {
      const project = (await cds.tx(() =>
        SELECT.one
          .from(PROJECTS)
          .columns('repository', 'branch')
          .where({ ID: request.run.project }),
      )) as { repository: string | null; branch: string | null } | undefined;
      const provider = gitProvider();
      if (!provider || !project?.repository) {
        notGiven.push('the approved designs: the project has no repository connected');
      } else {
        try {
          const repository = provider.repository(project.repository);
          const branch = project.branch ?? (await repository.info()).defaultBranch;
          const head = await repository.branchHead(branch);
          for (const requirement of requirements) {
            const path = designPath(step.design, requirement.displayId);
            const design = head === null ? null : await repository.file(head, path);
            if (design === null) {
              notGiven.push(
                `the approved design of ${requirement.displayId}: the branch ${branch} has no file ${path}`,
              );
            } else designs.set(path, design);
          }
        } catch (error) {
          notGiven.push(
            `the approved designs: the repository did not give them (${oneLine((error as Error).message)})`,
          );
        }
      }
    }

    /**
     * Keeps the record, with the call of the agent where there was one: both or neither, so
     * that no call is on record whose review is not, and a repetition finds what was paid for.
     */
    const keep = async (
      record: TransportReviewRecord,
      call?: Record<string, unknown> & { ID: string },
    ): Promise<StepResult> => {
      const content = canonicalJson(record as unknown as JsonValue);
      await cds.tx(async () => {
        if (call) await INSERT.into(INVOCATIONS).entries(call);
        await INSERT.into(ARTIFACTS).entries({
          ID: cds.utils.uuid(),
          ...at,
          kind: TRANSPORT_REVIEW,
          content,
          hash: sha256(content),
          aiGenerated: record.review !== null,
          ...(call === undefined ? {} : { invocation_ID: call.ID }),
          createdAt: new Date().toISOString(),
        });
      });
      return resultOf(record);
    };
    const base = {
      blocking,
      system: check.system,
      requirements: requirements.map((requirement) => ({
        id: requirement.ref.id,
        displayId: requirement.displayId,
        title: requirement.title,
      })),
      designs: [...designs.keys()],
      guidelines: [...(step.knowledge ?? [])],
      documents: knowledge.documents,
      files: [...files].map(([path, file]) => ({
        path,
        object: file.object,
        lines: linesOf(file.content).length,
      })),
      notGiven,
    };

    // Without a requirement there is nothing to review against, and without source nothing to
    // review. Neither is a pass, and no model is paid for it.
    if (requirements.length === 0 || files.size === 0) {
      if (requirements.length === 0) {
        notRead.push(
          specificationLost.length === 0
            ? 'the specification: the feature is linked to no requirement, so there is nothing to check the code against'
            : `the specification: no requirement of the feature could be read, so there is nothing to check the code against (${specificationLost.join('; ').slice(0, 600)})`,
        );
      }
      if (files.size === 0) {
        notRead.push(
          'the code: the transport requests of the feature hold no source ECF could read',
        );
      }
      return keep({ review: null, outcome: 'incomplete', notRead, ...base });
    }

    const paths = [...files.keys()];
    const sections: TaskSection[] = [
      ...(criteria === undefined
        ? []
        : [{ title: 'Review criteria', text: criteria, untrusted: false }]),
      ...guidelines,
      {
        title: 'What you review',
        text: [
          `The feature ${feature.displayId} was set to "Successfully Tested". Its transport requests (${check.transports.map((transport) => transport.id).join(', ')}) are about to move on from the development system ${check.system}.`,
          'You are given the source of the objects in these requests as the system holds it now: the whole source, not a difference. Each part of a source is a file, named as abapGit names it. The code may never have been in git, and there is no pull request.',
          `The files: ${paths.join(', ')}.`,
          'Name a finding by its file and by the line as numbered in what you are shown.',
          // Tried on real systems on 2026-12-23: the agent listed the metadata file of abapGit
          // as not shown, and a sound feature counted as not checked.
          // Tried again on 2026-12-24: a picture in a requirement, which nobody can give an
          // agent, was listed there too, and every feature with one counted as not checked.
          'These files are all this review covers. The files of abapGit that hold no source, such as the .xml with the attributes of a class, do not exist in the system and are not missing here. Under what you could not review, list only a file you were given and could not review. What you are told below was not given or could not be read is known to ECF, which says so itself: do not list it. Where an acceptance criterion depends on something you were not given, such as a picture or a document of a requirement, give it the state cannot-tell and say in an assumption what was missing. What lies outside the transport requests is not part of this review; where a judgement would need it, say so in the finding or in the summary.',
          ...(notGiven.length > 0 ? [`Not given to you: ${notGiven.join('; ')}.`] : []),
          ...(notRead.length > 0 ? [`Could not be read: ${notRead.join('; ')}.`] : []),
        ].join('\n'),
        untrusted: false,
      },
      // The title of a requirement is written by whoever may write in Cloud ALM: it stands
      // inside the fence with the text, not in the heading (AI-09).
      ...requirements.map((requirement) => ({
        title: `The requirement ${requirement.displayId}`,
        text: `Title: ${oneLine(requirement.title)}\n\n${requirement.text}`,
        untrusted: true,
      })),
      ...[...designs].map(([path, text]) => ({
        title: `An approved design (${path})`,
        text,
        untrusted: true,
      })),
      {
        title: 'What the checks of the system found',
        text:
          check.findings.length === 0
            ? 'The syntax check, the unit tests and the ATC, as far as they ran, found nothing.'
            : check.findings
                .map(
                  (finding) =>
                    `${finding.severity} (${finding.check}) ${finding.object ?? ''}: ${finding.message}`,
                )
                .join('\n'),
        untrusted: true,
      },
      ...[...files].map(([path, file]) => {
        // Names of the system. One that is more than a name is said inside the fence.
        const plain = isPlainName(path) && file.object.split(' ').every(isPlainName);
        const text = numbered(linesOf(file.content));
        return {
          title: plain
            ? `File ${path} (${file.object})`
            : 'A file, named in the first line of its text',
          text: plain ? text : `File: ${path} (${file.object})\n\n${text}`,
          untrusted: true,
        };
      }),
    ];

    const invocationId = cds.utils.uuid();
    const startedAt = new Date().toISOString();
    /** The record of this call (AI-08), whatever its outcome. */
    const invocation = (outcome: string, more: Record<string, unknown>) => ({
      ID: invocationId,
      ...at,
      attempt: request.attempt,
      product: this.agent.product,
      model: this.agent.model,
      endpoint: this.agent.endpoint,
      instructionsHash: sha256(role),
      inputsHash: sha256(canonicalJson(sections as unknown as JsonValue)),
      // What was given, not its content: who may read a call need not read the code.
      inputs: canonicalJson(
        sections.map((section) => ({
          title: section.title,
          characters: section.text.length,
          untrusted: section.untrusted,
        })),
      ),
      outcome,
      costLimit,
      startedAt,
      endedAt: new Date().toISOString(),
      ...more,
    });

    let answer: Awaited<ReturnType<AgentPort['run']>>;
    try {
      answer = await this.agent.run({
        instructions: role,
        sections,
        schema: CODE_REVIEW_SCHEMA,
        costLimit,
        signal: request.signal,
        answerTokens: REVIEW_ANSWER_TOKENS,
        // A part that is missing or empty: the agent is told and asked once more, in the same
        // conversation, before the paid answer is given up.
        check: (result) => {
          const checked = readCodeReview(result);
          return 'fault' in checked ? checked.fault : undefined;
        },
      });
    } catch (error) {
      if (!(error instanceof AgentFailure)) throw error;
      await cds.tx(() =>
        INSERT.into(INVOCATIONS).entries(
          invocation(error.kind, {
            requests: null,
            reason: error.message.slice(0, 1000),
            answeredBy: error.model ?? null,
            inputTokens: error.usage?.inputTokens ?? null,
            outputTokens: error.usage?.outputTokens ?? null,
            cost: error.cost ?? null,
          }),
        ),
      );
      return failed(
        error.kind === 'declined' ? `${error.message} ${AFTER_DECLINED}` : error.message,
      );
    }
    const spent = {
      requests: answer.requests,
      answeredBy: answer.model,
      inputTokens: answer.usage.inputTokens,
      outputTokens: answer.usage.outputTokens,
      cost: answer.cost,
      requestId: answer.requestId,
    };
    const read = readCodeReview(answer.result);
    if ('fault' in read) {
      const reason = `The answer of the agent is not a review: ${read.fault}`;
      await cds.tx(() =>
        INSERT.into(INVOCATIONS).entries(invocation('invalid', { reason, ...spent })),
      );
      return failed(reason);
    }
    // A finding points to a place that exists, or to none: a path the agent made up is text.
    const review: CodeReview = {
      ...read.review,
      findings: read.review.findings.map((finding) => {
        const path = finding.path?.replace(/^(\.?\/)+/, '') ?? null;
        const file = path === null ? undefined : files.get(path);
        if (file === undefined) return { ...finding, path: null, line: null };
        const last = linesOf(file.content).length;
        return {
          ...finding,
          path,
          line: finding.line !== null && finding.line <= last ? finding.line : null,
        };
      }),
    };
    const record: TransportReviewRecord = {
      review,
      outcome: outcomeOfReview({ review, blocking, notRead }),
      notRead,
      ...base,
    };
    LOG.info('transport review made', {
      run: request.run.id,
      files: files.size,
      outcome: record.outcome,
    });
    return keep(
      record,
      invocation('answered', {
        ...spent,
        reason:
          [...(answer.notes ?? []), cutNote(read.cut) ?? ''].join(' ').trim().slice(0, 1000) ||
          null,
      }),
    );
  }
}
