/**
 * The AI code review (requirements COD-04, D47, D48; architecture AD-19, section 7.10): an agent
 * step in the backend that reviews the pull request of a run.
 *
 * It reviews the change as it is stored in git, at one commit, against the commit the branch left
 * its target at. Its rules, the role, the criteria and the knowledge, come from the template,
 * which is loaded from the protected branch, and from Cloud ALM documents the template names.
 * Everything on the reviewed branch is material. The agent gets tools that read the reviewed
 * revision and, where the template allows it, the SAP system; it has no tool that writes. Where
 * it may read the system, ECF first compares the objects of the change with the system and hands
 * the review what differs.
 *
 * The review recommends and never changes code. What it found is kept, shown in the pull request
 * as the template says, and counts at the gate of its stage: errors block unless the template
 * says otherwise, and a review that did not see all of the change is not read as passed.
 *
 * A review that was made is not made again: when the step is carried out a second time, the kept
 * review is used and only what is missing is done.
 */
import { createHash } from 'node:crypto';
import {
  AgentFailure,
  type AgentPort,
  type AgentStep,
  type AgentTools,
  agentUse,
  CODE_REVIEW_SCHEMA,
  type CodeFinding,
  type CodeReview,
  callRepositoryTool,
  canonicalJson,
  checkFindingsOf,
  countFindings,
  cutNote,
  DEFAULT_LOOKUP_TURNS,
  type GitRepository,
  isRepositoryTool,
  type JsonValue,
  linesOf,
  outcomeOfReview,
  type PullRequestForm,
  REPOSITORY_TOOLS,
  type RequirementReview,
  type ReviewOutcome,
  readCodeReview,
  renderCodeReview,
  reviewMark,
  reviewTitle,
  type Severity,
  type Stage,
  type Step,
  type StepExecutor,
  type StepRequest,
  type StepResult,
  type SystemSession,
  stepTimeLimitMs,
  type TaskSection,
} from '@ecf/core';
import cds from '@sap/cds';
import { assembleChange, objectsOf } from '../git/change.ts';
import { namedPullRequest } from '../git/pull-requests.ts';
import { gitProvider, systemPort, workItemPort } from '../ports.ts';
import { compareWithSystem, type SystemComparison, SystemNotAsked } from '../systems/comparison.ts';
import { NO_PULL_REQUEST } from '../systems/system-check.ts';
import { declinedAdvice } from './declined.ts';
import { type DocumentRead, knowledgeDocuments } from './knowledge.ts';
import { isPlainName, parseKept } from './material.ts';
import { type ReviewSettings, runUrl } from './requirement-review.ts';
import { reviewedByPerson } from './review-by-person.ts';

const INVOCATIONS = 'ecf.AgentInvocations';
const ARTIFACTS = 'ecf.Artifacts';
const PROJECTS = 'ecf.Projects';
const LINKS = 'ecf.RunPullRequests';
/**
 * How long a review may get, in tokens. While the agent looks things up, this much stays in
 * reserve for its answer: findings with their places and reasons, not a short verdict.
 */
const REVIEW_ANSWER_TOKENS = 8000;

export const CODE_REVIEW = 'code-review';
/** Said in the record of a review whose step names no design: for people, not for the agent. */
const NO_DESIGN_NAMED = 'an approved design: the template names none for this step';

/** The heading of a changed file, as the change is assembled. */
const CHANGED_FILE = 'Changed file ';

/** The name under which the review appears as a check in the pull request. */
export const CHECK_NAME = 'ECF code review';

const LOG = cds.log('agents');

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

interface LinkRow {
  repository: string;
  number: number;
  commentId: string | null;
}

/** A review as ECF keeps it: what the agent found, and what it was about. */
export interface CodeReviewRecord {
  readonly review: CodeReview;
  readonly repository: string;
  readonly pullRequest: number;
  /** The reviewed commit, and the commit the branch left its target at. */
  readonly commit: string;
  readonly base: string;
  readonly outcome: ReviewOutcome;
  readonly blocking: readonly Severity[];
  /** Parts of the change ECF could not hand to the review. */
  readonly notRead: readonly string[];
  /** What else the review was not given. */
  readonly notGiven: readonly string[];
  readonly system: {
    readonly label: string;
    readonly lookups: number;
    readonly compared: number;
    readonly differences: readonly string[];
    /** Objects changed in the system whose changes the reviewed revision contains. */
    readonly takenOver: readonly string[];
    readonly notCompared: readonly string[];
  } | null;
  /** The Cloud ALM documents read as project knowledge, each in the version read (AI-07). */
  readonly documents: readonly DocumentRead[];
}

/** One call of a tool, for the record (AI-08). */
interface ToolCall {
  tool: string;
  input: string;
  characters: number;
  failed: boolean;
  at: string;
}

const repositoryGuidance = [
  'You review a change in a git repository. Below you are shown what changed. With the tools repo_list, repo_read and repo_search you read the reviewed revision of the repository: every text file as it is at the reviewed commit, changed or not.',
  'Use them to see what the change depends on and what depends on it: callers of a changed method, the tests of a changed class, the definition of what is used.',
  'Name the file and the line of every finding as you were shown them: the path as written, and the line number of the reviewed revision.',
  'You cannot change anything. Say what should change as a suggestion in your findings: a person or the next round of generation writes it.',
].join('\n\n');

const systemGuidance = (label: string) =>
  [
    `You can look things up in the SAP system ${label} with the tools whose names start with SAP. They only read: search for objects, source and definitions, references, dependencies. You see no business data.`,
    'Use them for what git does not hold: whether an object of the SAP standard that the change uses exists and is released, how an object outside the repository is defined, what else uses a changed object.',
    'Each lookup takes time and money. Look up what would change your assessment, and stop when you know enough.',
  ].join('\n\n');

const differenceGuidance = (differences: SystemComparison['differences']) =>
  [
    'ECF compared the objects of the change with the SAP system, and found that the system does not hold these as the branch started from them:',
    differences.map((difference) => `- ${difference.finding}`).join('\n'),
    'Deploying the change would overwrite what is in the system. For each of these objects, write one finding with the topic system-difference and the severity error that names the object in its title. Say in it what the system has that git does not, and recommend one of: take the version of the change, take the version of the system, or combine them. For a combination give the combined code as the suggestion. The difference from git to the system follows as material.',
  ].join('\n\n');

/** The path of a file in the repository, with the placeholders of the template filled. */
export function pathOf(pattern: string, request: StepRequest): string {
  const values: Record<string, string> = {
    'workItem.displayId': request.run.workItem.displayId,
    'workItem.id': request.run.workItem.id,
    'run.id': request.run.id,
  };
  return pattern.replace(/\{([^{}]+)\}/g, (whole, name: string) => values[name] ?? whole);
}

/** What the review of a requirement found, as material for a later agent. */
export function reviewText(review: RequirementReview): string {
  return [
    `Verdict: ${review.verdict}. Approach: ${review.approach.kind}.`,
    review.summary,
    ...review.findings.map(
      (finding) => `- ${finding.severity}, ${finding.topic}: ${finding.title}. ${finding.detail}`,
    ),
  ].join('\n');
}

interface Gathered {
  instructions: string;
  sections: TaskSection[];
  notRead: string[];
  notGiven: string[];
  files: ReadonlyMap<string, string>;
  /** The files the change touches, also those it removes. */
  touched: ReadonlySet<string>;
  base: string;
  comparison: SystemComparison | undefined;
  documents: DocumentRead[];
  /** Files of the change that could not be handed to the review, each with why. */
  unreadable: { path: string; reason: string }[];
  /** Objects of the change whose files cannot be read as source, each with why. */
  notSource: string[];
}

/** Whether a character belongs to the name of a development object. */
const inName = (character: string | undefined) =>
  character !== undefined && /[A-Z0-9_]/.test(character);

/** Whether a text names an object: its name as a whole, not as the start of a longer one. */
function names(text: string, name: string): boolean {
  const all = text.toUpperCase();
  const wanted = name.toUpperCase();
  if (wanted === '') return false;
  for (let at = all.indexOf(wanted); at >= 0; at = all.indexOf(wanted, at + 1)) {
    if (!inName(all[at - 1]) && !inName(all[at + wanted.length])) return true;
  }
  return false;
}

export class CodeReviewExecutor implements StepExecutor {
  private readonly agent: AgentPort;
  private readonly settings: ReviewSettings;

  constructor(agent: AgentPort, settings: ReviewSettings = {}) {
    this.agent = agent;
    this.settings = settings;
  }

  uses() {
    return agentUse(this.agent);
  }

  problems(step: Step, _stage: Stage): readonly string[] {
    if (step.type !== 'agent') return [`Step "${step.id}" is no agent step.`];
    const problems: string[] = [];
    if (step.mode !== 'review') {
      problems.push(`Step "${step.id}" has the result ${CODE_REVIEW}, so its mode is review.`);
    }
    if (step.inputs !== undefined) {
      problems.push(
        `Step "${step.id}" is a code review: it reads the requirement and the change, and its inputs cannot be chosen.`,
      );
    }
    if (step.publish !== undefined && step.publish.store !== 'pull-request') {
      problems.push(
        `Step "${step.id}" is a code review: its result is shown in the pull request (publish with store pull-request), not on the work item.`,
      );
    }
    if (!gitProvider()) {
      problems.push(
        `Step "${step.id}" reviews a pull request, but no git provider is configured for this installation.`,
      );
    }
    if (step.limits?.cost !== undefined) problems.push(...this.agent.problems());
    return problems;
  }

  /** What the agent reads: its rules, the requirement, the change, and what the system says. */
  private async gather(
    request: StepRequest,
    step: AgentStep,
    repository: GitRepository,
    target: string,
    commit: string,
    session: SystemSession | undefined,
    systemLabel: string | undefined,
    systemName: string | undefined,
  ): Promise<Gathered | string> {
    const { SELECT } = cds.ql;
    const file = async (path: string) => {
      const content = await request.file(path);
      if (content === undefined) throw new Error(`The file "${path}" of the template is missing.`);
      return content;
    };
    const instructions = await file(step.role);
    const sections: TaskSection[] = [];
    const notRead: string[] = [];
    const notGiven: string[] = [];

    // The rules: from the template, which is loaded from the protected branch.
    if (step.criteria !== undefined) {
      sections.push({
        title: 'Review criteria',
        text: await file(step.criteria),
        untrusted: false,
      });
    }
    for (const path of step.knowledge ?? []) {
      sections.push({
        title: `Project knowledge: ${path}`,
        text: await file(path),
        untrusted: false,
      });
    }
    // Project knowledge from Cloud ALM: guidelines to check against, and still material (AI-07).
    const port = workItemPort();
    const knowledge = await knowledgeDocuments(port, step.documents ?? []);
    if (typeof knowledge === 'string') return knowledge;
    sections.push(...knowledge.sections);
    notGiven.push(...knowledge.notGiven);
    const { documents } = knowledge;

    // The requirement, and what the review of it found in this run.
    const detail = await port?.readDetail(request.run.workItem);
    if (!detail) return 'Cloud ALM no longer has this work item, or does not show it to ECF.';
    notGiven.push(...detail.notRead);
    sections.push({
      title: `The requirement the change is for (${request.run.workItem.displayId})`,
      text: `Title: ${detail.title}\n\nDescription:\n${detail.description || '(no description)'}`,
      untrusted: true,
    });
    const earlier = (await cds.tx(() =>
      SELECT.one
        .from(ARTIFACTS)
        .columns('content')
        .where({ run_ID: request.run.id, kind: 'requirement-review' })
        .orderBy('createdAt desc'),
    )) as { content: string } | undefined;
    // Not where a person reviewed in place of the agent after it: the review that is kept is
    // then of the requirement as it was before, and nothing an agent should build on.
    if (earlier && !(await reviewedByPerson(request.run.id))) {
      sections.push({
        title: 'What the AI review of the requirement found in this run',
        text: reviewText(
          parseKept<RequirementReview>(earlier.content, 'the review of the requirement'),
        ),
        untrusted: true,
      });
    }

    // The change.
    const comparison = await repository.compare(target, commit);
    if (comparison.mergeBase === null) {
      return `The branch of the pull request and ${target} have no commit in common.`;
    }
    if (comparison.files.length === 0) {
      return `The pull request changes nothing against ${target} at commit ${commit.slice(0, 10)}.`;
    }
    if (!comparison.complete) {
      // Nothing an agent repairs in the code, and nothing a review that is paid for could
      // make up for: the step fails before a model is asked.
      return `The git provider did not return the whole list of the files the pull request changes at commit ${commit.slice(0, 10)}: it changes more files than the provider lists. A review would not see all of the change, so none was made. A change with fewer files can be reviewed; a retry asks the provider again.`;
    }
    const [base, head] = await Promise.all([
      repository.files(comparison.mergeBase),
      repository.files(commit),
    ]);
    const change = assembleChange(comparison, base, head);
    notRead.push(...change.notRead);
    // The files of the change that are no text ECF reads. A change is reviewed whole, so each
    // of them becomes a finding of ECF itself (see `settle`).
    const skipped = new Map(head.skipped.map((file) => [file.path, file.reason]));
    const unreadable = comparison.files
      .filter((file) => file.change !== 'removed' && !head.files.has(file.path))
      .map((file) => ({
        path: file.path,
        reason: skipped.get(file.path) ?? 'it is not among the text files of the revision',
      }));

    if (step.design !== undefined) {
      const path = pathOf(step.design, request);
      const design = head.files.get(path);
      if (design === undefined) {
        notGiven.push(`the approved design: the reviewed revision has no file ${path}`);
      } else {
        sections.push({ title: `The approved design (${path})`, text: design, untrusted: true });
      }
    } else {
      notGiven.push(NO_DESIGN_NAMED);
    }

    sections.push({
      title: 'How you read the repository',
      text: repositoryGuidance,
      untrusted: false,
    });
    // A path of the reviewed branch is written by whoever pushed it. Where it is more than a
    // name, it stands inside the fence with the file, not in the heading (AI-09).
    sections.push(
      ...change.sections.map((section) => {
        if (!section.title.startsWith(CHANGED_FILE)) return section;
        const named = section.title.slice(CHANGED_FILE.length);
        const [path = '', ...object] = named.split(' (');
        const plain =
          isPlainName(path) &&
          (object.length === 0 || /^[A-Z0-9]{4} [\w/#$%-]+\)$/.test(object.join(' (')));
        return plain
          ? section
          : {
              ...section,
              title: 'A changed file, named in the first line of its text',
              text: `File: ${named}\n\n${section.text}`,
            };
      }),
    );

    // The system: what differs from git, found by ECF, for the review to judge (TEC-06).
    let compared: SystemComparison | undefined;
    if (session && systemLabel !== undefined) {
      sections.push({
        title: `The SAP system ${systemLabel}`,
        text: systemGuidance(systemLabel),
        untrusted: false,
      });
      if (change.objects.length > 0) {
        // What this run deployed to the system before is what the system should hold of its
        // objects: the comparison is with that commit, not with where the branch started.
        const deployed = (await cds.tx(() =>
          SELECT.one
            .from('ecf.Deployments')
            .columns('commit')
            .where({
              run_ID: request.run.id,
              system: systemName ?? '',
              outcome: { in: ['deployed', 'unchanged'] },
            })
            .orderBy('endedAt desc'),
        )) as { commit: string } | undefined;
        let objects = change.objects;
        if (deployed && deployed.commit !== comparison.mergeBase) {
          // The reviewed commit is loaded already: a deployment of it is not loaded again.
          const there = objectsOf(
            (deployed.commit === commit ? head : await repository.files(deployed.commit)).files,
          );
          objects = objects.map((object) => ({
            ...object,
            base: there.get(`${object.type}:${object.name}`) ?? object.base,
          }));
        }
        try {
          compared = await compareWithSystem(session, objects);
        } catch (error) {
          if (!(error instanceof SystemNotAsked)) throw error;
          // Not an incomplete review, which would send the change back to who wrote it: the
          // code is not what is wrong. The step fails before a model is asked, and a retry
          // makes the review once the system answers.
          return `The change could not be compared with the SAP system ${systemLabel}, and a review that is to look at the system is not made without it. ${error.message}`;
        }
        notRead.push(
          ...compared.failed.map((entry) => `the comparison with the system of ${entry}`),
        );
        if (compared.notCompared.length > 0) {
          notGiven.push(
            `a comparison with the system for ${compared.notCompared.join(', ')}: ECF compares objects that are source`,
          );
        }
        if (compared.takenOver.length > 0) {
          sections.push({
            title:
              'Objects that were changed in the system, and whose changes this change contains',
            text: `ECF compared the objects of the change with the SAP system. ${compared.takenOver.join(', ')} ${
              compared.takenOver.length === 1 ? 'was' : 'were'
            } changed in the system since the branch started, and the reviewed revision contains every line that was added there and none that was removed. Deploying it loses nothing of that. This needs no finding.`,
            untrusted: false,
          });
        }
        if (compared.differences.length > 0) {
          sections.push({
            title: 'Objects the system holds in another version than git',
            text: differenceGuidance(compared.differences),
            untrusted: false,
          });
          for (const difference of compared.differences) {
            const object = `${difference.type} ${difference.name}`;
            // The name comes from a file name of the reviewed branch: in the heading only
            // where it is a name and nothing more.
            const plain = isPlainName(difference.type) && isPlainName(difference.name);
            const parts = difference.parts
              .map((part) => `Part ${part.part}:\n${part.difference}`)
              .join('\n\n');
            sections.push({
              title: plain
                ? `From git to the system: ${object}`
                : 'From git to the system: an object named in the first line of the text',
              text: plain ? parts : `Object: ${object}\n\n${parts}`,
              untrusted: true,
            });
          }
        }
      }
    }

    return {
      instructions,
      sections,
      notRead,
      notGiven,
      files: head.files,
      touched: new Set(comparison.files.map((file) => file.path)),
      base: comparison.mergeBase,
      comparison: compared,
      documents,
      unreadable,
      notSource: [...(compared?.failed ?? [])],
    };
  }

  /**
   * What ECF adds to the answer and corrects in it. A difference to the system is an error
   * whatever the agent thought of it, and one the agent passed over is named by ECF itself.
   */
  private settle(review: CodeReview, gathered: Gathered): CodeReview {
    const differences = gathered.comparison?.differences ?? [];
    // The name as a whole: a finding about ZCL_ORDER_ITEM says nothing about ZCL_ORDER.
    const about = (finding: CodeFinding, name: string) =>
      finding.topic === 'system-difference' &&
      names(`${finding.title} ${finding.detail} ${finding.path ?? ''}`, name);
    const findings: CodeFinding[] = review.findings.map((finding) =>
      differences.some((difference) => about(finding, difference.name))
        ? { ...finding, severity: 'error' }
        : finding,
    );
    for (const difference of differences) {
      if (findings.some((finding) => about(finding, difference.name))) continue;
      findings.unshift({
        severity: 'error',
        topic: 'system-difference',
        path: null,
        line: null,
        title: `${difference.type} ${difference.name} differs in the system from git`,
        detail: `${difference.finding} The review did not assess this difference. A person has to decide which version is taken before the change is deployed.`,
        suggestion: null,
      });
    }
    // A part of the change the review could not be given is a fault of the change, and one the
    // next change can repair: ECF names it as an error, in place of a review that counts as
    // incomplete and sends the change back with nothing to do.
    for (const file of gathered.unreadable) {
      findings.push({
        severity: 'error',
        topic: 'other',
        path: file.path,
        line: null,
        title: 'The file cannot be reviewed',
        detail: `The change holds this file, and the review could not be given it: ${file.reason}. A change is reviewed whole. Take the file out of the change, or put one in its place that can be read as text.`,
        suggestion: null,
      });
    }
    for (const entry of gathered.notSource) {
      findings.push({
        severity: 'error',
        topic: 'other',
        path: null,
        line: null,
        title: 'An object of the change cannot be read as source',
        detail: `${entry}. So it could not be compared with the SAP system either. Repair the files of the object so that they are what abapGit writes for it.`,
        suggestion: null,
      });
    }
    // A finding points to a place that exists, or to none.
    const placed = findings.map((finding) => {
      if (finding.path === null) return { ...finding, line: null };
      const path = finding.path.replace(/^(\.?\/)+/, '');
      const content = gathered.files.get(path);
      if (content === undefined) {
        // A file the change removes has no line any more. A path that names neither a file of
        // the revision nor one of the change is not shown as a place: it is text of the agent.
        return { ...finding, path: gathered.touched.has(path) ? path : null, line: null };
      }
      const last = linesOf(content).length;
      return {
        ...finding,
        path,
        line: finding.line !== null && finding.line <= last ? finding.line : null,
      };
    });
    return { ...review, findings: placed };
  }

  /** Shows the review in the pull request as the template says: a check, a comment, or both. */
  private async publish(
    request: StepRequest,
    forms: readonly PullRequestForm[],
    repository: GitRepository,
    link: LinkRow,
    record: CodeReviewRecord,
    model: string,
  ): Promise<void> {
    const url =
      this.settings.publicUrl === undefined
        ? undefined
        : runUrl(this.settings.publicUrl, request.run.id);
    const { review } = record;
    const body = renderCodeReview(review, {
      agent: { product: this.agent.product, model },
      commit: record.commit,
      outcome: record.outcome,
      blocking: record.blocking,
      notRead: record.notRead,
      runId: request.run.id,
      ...(record.system ? { system: record.system } : {}),
      ...(url === undefined ? {} : { runUrl: url }),
    });

    if (forms.includes('check')) {
      const counts = countFindings(review);
      const state =
        record.outcome === 'blocked'
          ? 'failed'
          : record.outcome === 'incomplete' || counts.error > 0
            ? 'neutral'
            : 'passed';
      await repository.reportCheck({
        commit: record.commit,
        name: CHECK_NAME,
        state,
        title: reviewTitle(review, record.outcome),
        summary: body,
        // A finding with a line was placed in a file of the revision when the review was kept.
        findings: checkFindingsOf(review),
        ...(url === undefined ? {} : { url }),
      });
    }
    if (forms.includes('comment')) {
      const text = `${reviewMark(request.run.id)}\n${body}`;
      // The comment of this run, wherever it is known from: ECF's own note of it, or, when an
      // attempt before this one wrote it and could not note it, the comment itself by its mark.
      let commentId =
        link.commentId ??
        (await repository.findComment(link.number, reviewMark(request.run.id))) ??
        null;
      const changed = commentId !== null && (await repository.updateComment(commentId, text));
      if (!changed) commentId = await repository.comment(link.number, text);
      if (commentId !== link.commentId) {
        await cds.tx(() =>
          cds.ql.UPDATE.entity(LINKS).set({ commentId }).where({ run_ID: request.run.id }),
        );
      }
    }
  }

  /**
   * The review this step made of a commit in an earlier round of the run, where it is the last
   * one it made and it passed under the same rules.
   */
  private async passedBefore(
    request: StepRequest,
    commit: string,
    blocking: readonly Severity[],
  ): Promise<{ record: CodeReviewRecord; model: string } | undefined> {
    const { SELECT } = cds.ql;
    const [latest] = (await cds.tx(() =>
      SELECT.from(ARTIFACTS)
        .columns('content', 'invocation_ID')
        .where({
          run_ID: request.run.id,
          stage: request.stage,
          step: request.step.id,
          kind: CODE_REVIEW,
        })
        .orderBy('createdAt desc')
        .limit(1),
    )) as { content: string; invocation_ID: string | null }[];
    if (!latest) return undefined;
    const record = parseKept<CodeReviewRecord>(
      latest.content,
      'the code review of an earlier round',
    );
    if (record.commit !== commit || record.outcome !== 'passed') return undefined;
    if ([...record.blocking].sort().join() !== [...blocking].sort().join()) return undefined;
    const invocation = (await cds.tx(() =>
      SELECT.one.from(INVOCATIONS).columns('answeredBy').where({ ID: latest.invocation_ID }),
    )) as { answeredBy: string | null } | undefined;
    return { record, model: invocation?.answeredBy ?? this.agent.model };
  }

  async execute(request: StepRequest): Promise<StepResult> {
    const { step } = request;
    const provider = gitProvider();
    if (step.type !== 'agent') return { outcome: 'failed', reason: 'The step is no agent step.' };
    // When the time of the step is up: the agent gives its answer before that.
    const deadline = Date.now() + stepTimeLimitMs(step);
    if (!provider) return { outcome: 'failed', reason: 'No git provider is configured.' };
    if (!workItemPort()) {
      return { outcome: 'failed', reason: 'No connection to Cloud ALM is configured.' };
    }
    const { SELECT, INSERT, UPDATE } = cds.ql;
    const at = {
      run_ID: request.run.id,
      stage: request.stage,
      round: request.round,
      step: step.id,
    };
    const blocking: readonly Severity[] = step.blocking ?? ['error'];

    const linkOfRun = async () =>
      (await cds.tx(() =>
        SELECT.one
          .from(LINKS)
          .columns('repository', 'number', 'commentId')
          .where({ run_ID: request.run.id }),
      )) as LinkRow | undefined;
    // A run without a pull request takes the open one that names its work item (point 126).
    const link =
      (await linkOfRun()) ??
      ((await namedPullRequest(provider, request.run.id)) ? await linkOfRun() : undefined);
    if (!link) {
      return {
        outcome: 'failed',
        reason: NO_PULL_REQUEST,
      };
    }
    const repository = provider.repository(link.repository);

    // A review that was made for this round of this stage is not paid for twice.
    const kept = (await cds.tx(() =>
      SELECT.one
        .from(ARTIFACTS)
        .columns('content', 'invocation_ID')
        .where({ ...at, kind: CODE_REVIEW })
        .orderBy('createdAt desc'),
    )) as { content: string; invocation_ID: string | null } | undefined;

    let reused: { record: CodeReviewRecord; model: string } | undefined;
    if (kept) {
      const found = parseKept<CodeReviewRecord>(kept.content, 'the code review of this step');
      const invocation = (await cds.tx(() =>
        SELECT.one
          .from(INVOCATIONS)
          .columns('answeredBy', 'attempt')
          .where({ ID: kept.invocation_ID }),
      )) as { answeredBy: string | null; attempt: number | null } | undefined;
      // A review that did not see all of the change failed its step. Who retries that step asks
      // for the review again: the kept one would only fail it once more.
      const again =
        found.outcome === 'incomplete' && Number(invocation?.attempt ?? 0) < request.attempt;
      if (!again) reused = { record: found, model: invocation?.answeredBy ?? this.agent.model };
    }

    let record: CodeReviewRecord;
    let model: string;
    if (reused) {
      record = reused.record;
      model = reused.model;
    } else {
      const costLimit = step.limits?.cost;
      if (costLimit === undefined) {
        return { outcome: 'failed', reason: `Step "${step.id}" has no cost limit.` };
      }
      const pull = await repository.pullRequest(link.number);
      if (!pull) {
        return {
          outcome: 'failed',
          reason: `${link.repository} no longer has the pull request ${link.number}.`,
        };
      }
      if (pull.state !== 'open') {
        return {
          outcome: 'failed',
          reason:
            pull.state === 'merged'
              ? `The pull request ${link.number} was merged before ECF reviewed its commit ${pull.head.commit.slice(0, 10)}. A person has to look at what was merged.`
              : `The pull request ${link.number} is closed.`,
        };
      }
      const commit = pull.head.commit;

      // A commit this step reviewed in an earlier round, and passed: the run came back with the
      // same commit, because an agent that was to rework it changed nothing. The same review of
      // the same commit is not paid for twice.
      const before = await this.passedBefore(request, commit, blocking);
      if (before) {
        record = before.record;
        model = before.model;
      } else {
        // The SAP system, where the template allows the step to read it (D44). A review that was
        // to look at the system is not made without it.
        const notGivenFirst: string[] = [];
        let session: SystemSession | undefined;
        let systemLabel: string | undefined;
        let systemName: string | undefined;
        if (step.sapSystem === 'read') {
          const project = (await cds.tx(() =>
            SELECT.one
              .from(PROJECTS)
              .columns('sapSystem', 'sandboxSystem')
              .where({ ID: request.run.project }),
          )) as { sapSystem: string | null; sandboxSystem: string | null } | undefined;
          // The development system where the project names one, its sandbox otherwise.
          const named = project?.sapSystem ?? project?.sandboxSystem ?? null;
          systemName = named ?? undefined;
          const system = named ? systemPort(named) : undefined;
          if (!system) {
            notGivenFirst.push(
              named
                ? `the SAP system ${named}: it is not connected to this installation`
                : 'the SAP system: none is named for this project',
            );
          } else {
            try {
              session = await system.open(request.signal);
              systemLabel = system.label;
            } catch (error) {
              return { outcome: 'failed', reason: (error as Error).message };
            }
          }
        } else {
          notGivenFirst.push('the SAP system: the template does not let this step read it');
        }

        try {
          const gathered = await this.gather(
            request,
            step,
            repository,
            pull.base.branch,
            commit,
            session,
            systemLabel,
            systemName,
          );
          if (typeof gathered === 'string') return { outcome: 'failed', reason: gathered };
          gathered.notGiven.unshift(...notGivenFirst);
          // What the template does not ask for is not missing: the agent is not told of it, so
          // that it does not report a review as incomplete for the lack of it.
          const missing = [...gathered.notRead, ...gathered.notGiven].filter(
            (note) => note !== NO_DESIGN_NAMED,
          );
          gathered.sections.push({
            title: 'What you were not given',
            text:
              missing.length === 0
                ? 'Nothing is known to be missing.'
                : `${missing.map((note) => `- ${note}`).join('\n')}\n\nDo not guess what these contain. Where your assessment depends on them, say so in an assumption. ECF knows of every entry here and says so itself: do not repeat them under notReviewed, which is for a part of the change you were given and did not look at.`,
            untrusted: false,
          });

          const calls: ToolCall[] = [];
          let lookups = 0;
          const open = session;
          const tools: AgentTools = {
            definitions: [...REPOSITORY_TOOLS, ...(open?.tools ?? [])],
            maxTurns: step.limits?.turns ?? DEFAULT_LOOKUP_TURNS,
            call: async (name, input) => {
              let outcome: { text: string; failed: boolean };
              if (isRepositoryTool(name)) {
                outcome = callRepositoryTool(gathered.files, name, input);
              } else if (open) {
                lookups += 1;
                outcome = await open.call(name, input);
              } else {
                outcome = { text: `There is no tool "${name}".`, failed: true };
              }
              calls.push({
                tool: name.slice(0, 60),
                input: JSON.stringify(input).slice(0, 2000),
                characters: outcome.text.length,
                failed: outcome.failed,
                at: new Date().toISOString(),
              });
              return outcome;
            },
          };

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
            instructionsHash: sha256(gathered.instructions),
            inputsHash: sha256(canonicalJson(gathered.sections as unknown as JsonValue)),
            inputs: canonicalJson(
              gathered.sections.map((section) => ({
                title: section.title,
                characters: section.text.length,
                untrusted: section.untrusted,
              })),
            ),
            outcome,
            costLimit,
            startedAt,
            endedAt: new Date().toISOString(),
            sapSystem: systemLabel ?? null,
            lookups: systemLabel === undefined ? null : lookups,
            toolCalls: calls.map((call, index) => ({ sequence: index + 1, ...call })),
            ...more,
          });

          let answer: Awaited<ReturnType<AgentPort['run']>>;
          try {
            answer = await this.agent.run({
              instructions: gathered.instructions,
              sections: gathered.sections,
              schema: CODE_REVIEW_SCHEMA,
              costLimit,
              signal: request.signal,
              tools,
              answerTokens: REVIEW_ANSWER_TOKENS,
              // A part that is missing or empty: the agent is told and asked once more, in the
              // same conversation, before the paid answer is given up.
              check: (result) => {
                const checked = readCodeReview(result);
                return 'fault' in checked ? checked.fault : undefined;
              },
              deadline,
            });
          } catch (error) {
            if (!(error instanceof AgentFailure)) throw error;
            await cds.tx(() =>
              INSERT.into(INVOCATIONS).entries(
                invocation(error.kind, {
                  requests: null,
                  reason: error.message.slice(0, 1000),
                  declinedAs: error.category ?? null,
                  answeredBy: error.model ?? null,
                  inputTokens: error.usage?.inputTokens ?? null,
                  outputTokens: error.usage?.outputTokens ?? null,
                  cost: error.cost ?? null,
                }),
              ),
            );
            // A model that declines is no fault a developer repairs: the reason says what can be done.
            return {
              outcome: 'failed',
              reason:
                error.kind === 'declined'
                  ? `${error.message} ${await declinedAdvice(request, 'the change')}`
                  : error.message,
            };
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
            const reason = `The answer of the agent is not a code review: ${read.fault}`;
            await cds.tx(() =>
              INSERT.into(INVOCATIONS).entries(invocation('invalid', { reason, ...spent })),
            );
            return { outcome: 'failed', reason };
          }
          const review = this.settle(read.review, gathered);
          model = answer.model;
          record = {
            review,
            repository: link.repository,
            pullRequest: link.number,
            commit,
            base: gathered.base,
            outcome: outcomeOfReview({ review, blocking, notRead: gathered.notRead }),
            blocking,
            notRead: gathered.notRead,
            notGiven: gathered.notGiven,
            system:
              systemLabel === undefined
                ? null
                : {
                    label: systemLabel,
                    lookups,
                    compared: gathered.comparison?.compared ?? 0,
                    differences: (gathered.comparison?.differences ?? []).map(
                      (difference) => difference.finding,
                    ),
                    takenOver: gathered.comparison?.takenOver ?? [],
                    notCompared: gathered.comparison?.notCompared ?? [],
                  },
            documents: gathered.documents,
          };
          const content = canonicalJson(record as unknown as JsonValue);
          // The call and its result are kept together: there is no review without its record.
          await cds.tx(async () => {
            // What happened on the way, such as a request that was sent again, stays with the call.
            await INSERT.into(INVOCATIONS).entries(
              invocation('answered', {
                ...spent,
                reason:
                  [...(answer.notes ?? []), cutNote(read.cut) ?? '']
                    .join(' ')
                    .trim()
                    .slice(0, 1000) || null,
              }),
            );
            await INSERT.into(ARTIFACTS).entries({
              ID: cds.utils.uuid(),
              ...at,
              kind: CODE_REVIEW,
              content,
              hash: sha256(content),
              aiGenerated: true,
              invocation_ID: invocationId,
              createdAt: new Date().toISOString(),
            });
          });
        } finally {
          await session?.close().catch(() => {});
        }
      }
    }

    // What the run's pull request was judged at. A commit after it sends the run back here.
    await cds.tx(() =>
      UPDATE.entity(LINKS)
        .set({
          reviewedCommit: record.commit,
          reviewStage: request.stage,
          reviewOutcome: record.outcome,
        })
        .where({ run_ID: request.run.id }),
    );
    if (step.publish?.store === 'pull-request') {
      await this.publish(request, step.publish.as, repository, link, record, model);
    }

    const counts = countFindings(record.review);
    LOG.info('code review made', {
      run: request.run.id,
      commit: record.commit,
      outcome: record.outcome,
    });
    if (record.outcome === 'incomplete') {
      // Not a result that sends the change back to who wrote it: nothing in the code is named
      // that could be repaired, and an agent with nothing to change fails. The review is shown
      // as it is, and the step fails for a person to look at.
      const missed = [...record.notRead, ...record.review.notReviewed]
        .map((entry) => entry.replace(/\s+/g, ' ').trim())
        .filter((entry) => entry !== '');
      const shown = missed.slice(0, 5).join('; ').slice(0, 500);
      const more = missed.length > 5 ? `; and ${missed.length - 5} more` : '';
      return {
        outcome: 'failed',
        reason: `The review of commit ${record.commit.slice(0, 10)} did not look at all of the change${
          shown === '' ? '' : `: ${shown}${more}`
        }. It does not count as passed, and it names nothing an agent could repair, so the change does not go back to who wrote it. A retry has the pull request reviewed again, at the commit it then points to.`,
      };
    }
    return {
      outcome: 'succeeded',
      outputs: { verdict: record.review.verdict },
      checks: record.outcome,
      summary: `${reviewTitle(record.review, record.outcome)} at commit ${record.commit.slice(0, 10)}${
        blocking.length === 0 ? `, advisory (${counts.error} errors do not block)` : ''
      }.`,
    };
  }
}
