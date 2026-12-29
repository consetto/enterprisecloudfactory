/**
 * A person in place of the AI review (requirements COD-08, GOV-01): when every model declines a
 * review, a person who approves at the next gate can review instead and continue the run
 * without the AI review, with a note of what they reviewed and found.
 *
 * Nothing then says that an AI reviewed: the step is recorded as failed and as continued by that
 * person, no check is recorded as passed, and where the review would have been shown, on the
 * requirement in Cloud ALM, in the pull request, on the page of the feature, stands "not
 * reviewed by AI; reviewed by" the person, with their note as plain text. No agent is called
 * and nothing is spent.
 *
 * Only a review that was declined is continued without. A step that failed for another reason
 * is retried: a fault of the installation is repaired, not worked around by a person's note.
 */

import { createHash } from 'node:crypto';
import {
  type AgentStep,
  canonicalJson,
  continuedBy,
  continuesWithoutReview,
  currentStep,
  isAgentReview,
  type JsonValue,
  REVIEW_BY_PERSON_TITLE,
  type RunState,
  renderPersonEntry,
  renderReviewByPerson,
  reviewMark,
  type Template,
} from '@ecf/core';
import cds from '@sap/cds';
import { publicUrl } from '../agents/claude.ts';
import { CHECK_NAME, CODE_REVIEW } from '../agents/code-review.ts';
import { runUrl, writeReviewEntry } from '../agents/requirement-review.ts';
import {
  OUTCOME_BY_PERSON,
  REVIEW_BY_PERSON,
  type ReviewByPersonRecord,
} from '../agents/review-by-person.ts';
import { gitProvider, workItemPort } from '../ports.ts';
import { templateOfRevision } from '../templates/templates.ts';
import { type Applied, applyToLockedRun, lockRun, type RunRow } from './store.ts';

const RUNS = 'ecf.Runs';
const INVOCATIONS = 'ecf.AgentInvocations';
const ARTIFACTS = 'ecf.Artifacts';
const LINKS = 'ecf.RunPullRequests';
const REQUIREMENT_REVIEW = 'requirement-review';

/** The shortest and the longest note a person gives, in characters, after trimming. */
export const MIN_NOTE = 10;
export const MAX_NOTE = 2000;

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/** A run that stands at a review every model declined, which a person can continue without. */
export interface ReviewToContinue {
  readonly run: RunRow;
  readonly stage: string;
  readonly round: number;
  readonly step: AgentStep;
  readonly attempt: number;
  readonly declined: ReviewByPersonRecord['declined'];
}

/**
 * Where a run stands for continuing it without the AI review: the role that can, and either the
 * review that was declined or why there is none to continue without.
 */
export type Continuation = { readonly stage: string; readonly role: string } & (
  | { readonly review: ReviewToContinue }
  | { readonly refused: string }
);

/** Why something was not done, in a sentence for the person, and whether another system failed. */
export interface Refused {
  readonly refused: string;
  /** Set where Cloud ALM or the git provider could not be written to. */
  readonly elsewhere?: true;
}

const NOT_DECLINED = (step: string) =>
  `Step "${step}" did not fail because every model declined the review. Retry it: a run is continued without the AI review only after the review was declined.`;

/**
 * Reads where a run stands for continuing it without the AI review.
 *
 * @returns Nothing when there is no such run.
 */
export async function reviewToContinue(runId: string): Promise<Continuation | undefined> {
  const { SELECT } = cds.ql;
  const run = (await SELECT.one.from(RUNS).where({ ID: runId })) as RunRow | undefined;
  if (!run) return undefined;
  const state = JSON.parse(run.state) as RunState;
  const template = await templateOfRevision(run.revision_ID);
  const stage = state.stage;
  const at = { stage, role: continuedBy(template, stage) };
  const refused = (sentence: string): Continuation => ({ ...at, refused: sentence });

  if (state.end) return refused('The run has ended.');
  if (!state.failure) {
    return refused('No step of the run has failed: there is no review to continue without.');
  }
  if (state.paused) return refused('The run is paused. Resume it first.');
  const step = currentStep(template, state);
  if (!step || step.id !== state.failure.step) return refused(NOT_DECLINED(state.failure.step));
  if (step.type !== 'agent' || !isAgentReview(step)) {
    return refused(
      `Step "${step.id}" is no review: only a review that every model declined is continued without. Retry the step.`,
    );
  }
  if (!continuesWithoutReview(step)) {
    return refused(
      `The template lets no run go on without the AI review of step "${step.id}". Retry the step, or cancel the run.`,
    );
  }
  const round = state.rounds[stage] ?? 0;
  // The last call of the agent for this step, and it must be of the attempt that failed: after
  // a retry that failed for another reason, the review was not declined any more.
  const [last] = (await SELECT.from(INVOCATIONS)
    .columns('ID', 'attempt', 'outcome', 'declinedAs', 'product', 'model')
    .where({ run_ID: runId, stage, round, step: step.id })
    .orderBy('endedAt desc', 'startedAt desc')
    .limit(1)) as {
    ID: string;
    attempt: number;
    outcome: string;
    declinedAs: string | null;
    product: string;
    model: string;
  }[];
  if (last?.outcome !== 'declined' || Number(last.attempt) !== state.attempt) {
    return refused(NOT_DECLINED(step.id));
  }
  return {
    ...at,
    review: {
      run,
      stage,
      round,
      step,
      attempt: state.attempt,
      declined: {
        invocation: last.ID,
        attempt: state.attempt,
        product: last.product,
        model: last.model,
        ...(last.declinedAs === null ? {} : { category: last.declinedAs }),
      },
    },
  };
}

/** What stands against a note, or nothing. */
export function noteProblem(note: string): string | undefined {
  if (note.length < MIN_NOTE) {
    return `Say in the note what you reviewed and what you found, in at least ${MIN_NOTE} characters.`;
  }
  if (note.length > MAX_NOTE) {
    return `The note is ${note.length} characters long. It may have ${MAX_NOTE} at most.`;
  }
  return undefined;
}

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Says on the requirement that a person reviewed it in place of the AI agent: in the entry of
 * the stage, in place of the one that said that no review was made.
 */
async function stateOnRequirement(
  review: ReviewToContinue,
  by: string,
  note: string,
): Promise<Refused | undefined> {
  // A review that is published nowhere left no entry, and none is written for it.
  if (review.step.publish?.store !== 'task-comment') return undefined;
  const port = workItemPort();
  if (!port?.writer) {
    return {
      refused:
        'ECF cannot write to Cloud ALM now, where the requirement is to say that no AI reviewed it. The run was not continued.',
      elsewhere: true,
    };
  }
  const url = publicUrl();
  const earlier = (await cds.tx(() =>
    cds.ql.SELECT.one
      .from(ARTIFACTS)
      .columns('ID')
      .where({ run_ID: review.run.ID, stage: review.stage, kind: REQUIREMENT_REVIEW }),
  )) as { ID: string } | undefined;
  try {
    await writeReviewEntry(
      {
        run: review.run.ID,
        stage: review.stage,
        workItem: { kind: review.run.kind, id: review.run.workItem },
      },
      port,
      renderPersonEntry({
        agent: { product: review.declined.product },
        ...(review.declined.category === undefined ? {} : { category: review.declined.category }),
        runId: review.run.ID,
        stage: review.stage,
        by,
        note,
        ...(url === undefined ? {} : { runUrl: runUrl(url, review.run.ID) }),
        ...(earlier ? { replacesReview: true } : {}),
      }),
    );
  } catch (error) {
    return {
      refused: `The entry on the requirement in Cloud ALM could not be written: ${reasonOf(error)} The run was not continued.`,
      elsewhere: true,
    };
  }
  return undefined;
}

/**
 * Says in the pull request that a person reviewed the change in place of the AI agent: in the
 * forms the review would have had there. The check is neutral: it did not pass.
 *
 * @returns The pull request and the commit it points to, which the run goes on with.
 */
async function stateInPullRequest(
  review: ReviewToContinue,
  by: string,
  note: string,
): Promise<Refused | { repository: string; pullRequest: number; commit: string }> {
  const provider = gitProvider();
  if (!provider) {
    return { refused: 'No git provider is configured. The run was not continued.' };
  }
  const link = (await cds.tx(() =>
    cds.ql.SELECT.one
      .from(LINKS)
      .columns('repository', 'number', 'commentId')
      .where({ run_ID: review.run.ID }),
  )) as { repository: string; number: number; commentId: string | null } | undefined;
  if (!link) {
    return {
      refused:
        'The run has no pull request: there is no change a person could have reviewed. Attach the pull request first.',
    };
  }
  const forms = review.step.publish?.store === 'pull-request' ? review.step.publish.as : [];
  const url = publicUrl();
  const address = url === undefined ? undefined : runUrl(url, review.run.ID);
  try {
    const repository = provider.repository(link.repository);
    const pull = await repository.pullRequest(link.number);
    if (!pull) {
      return { refused: `${link.repository} no longer has the pull request ${link.number}.` };
    }
    if (pull.state === 'closed') {
      return { refused: `The pull request ${link.number} is closed.` };
    }
    const commit = pull.head.commit;
    const body = renderReviewByPerson({
      agent: { product: review.declined.product },
      ...(review.declined.category === undefined ? {} : { category: review.declined.category }),
      commit,
      by,
      note,
      ...(address === undefined ? {} : { runUrl: address }),
    });
    if (forms.includes('check')) {
      await repository.reportCheck({
        commit,
        name: CHECK_NAME,
        state: 'neutral',
        title: REVIEW_BY_PERSON_TITLE,
        summary: body,
        ...(address === undefined ? {} : { url: address }),
      });
    }
    if (forms.includes('comment')) {
      const text = `${reviewMark(review.run.ID)}\n${body}`;
      // The comment of this run, in place: what a review of an earlier commit said there does
      // not stand beside the sentence that this commit was not reviewed by AI.
      let commentId =
        link.commentId ??
        (await repository.findComment(link.number, reviewMark(review.run.ID))) ??
        null;
      const changed = commentId !== null && (await repository.updateComment(commentId, text));
      if (!changed) commentId = await repository.comment(link.number, text);
      if (commentId !== link.commentId) {
        await cds.tx(() =>
          cds.ql.UPDATE.entity(LINKS).set({ commentId }).where({ run_ID: review.run.ID }),
        );
      }
    }
    return { repository: link.repository, pullRequest: link.number, commit };
  } catch (error) {
    return {
      refused: `The pull request could not be read or written to: ${reasonOf(error)} The run was not continued.`,
      elsewhere: true,
    };
  }
}

/**
 * Continues a run without the AI review of the step it failed at.
 *
 * What people read outside ECF is written first, and the run goes on only when it stands there:
 * a run never goes on unreviewed by AI without saying so where its review would be. Writing it
 * again changes nothing, so the action can be repeated when the run could not be continued
 * after it.
 *
 * @param review What `reviewToContinue` found. The caller has made sure the person holds the role.
 * @param by The person who reviewed in place of the agent.
 * @param note What they reviewed and found: within `MIN_NOTE` and `MAX_NOTE` characters.
 */
export async function continueWithoutReview(
  review: ReviewToContinue,
  by: string,
  note: string,
): Promise<Applied | Refused> {
  const { INSERT, UPDATE } = cds.ql;
  const result = review.step.result;
  let pull: { repository: string; pullRequest: number; commit: string } | undefined;
  if (result === CODE_REVIEW) {
    const stated = await stateInPullRequest(review, by, note);
    if ('refused' in stated) return stated;
    pull = stated;
  } else if (result === REQUIREMENT_REVIEW) {
    const refused = await stateOnRequirement(review, by, note);
    if (refused) return refused;
  }
  // The review of a feature is shown in ECF and in the mark of the feature, which both read
  // the record below.

  const at = new Date().toISOString();
  const record: ReviewByPersonRecord = {
    review: result,
    reviewedByAi: false,
    by,
    note,
    at,
    declined: review.declined,
    ...pull,
  };
  const content = canonicalJson(record as unknown as JsonValue);
  return cds.tx(async (): Promise<Applied | Refused> => {
    const run = await lockRun(review.run.ID);
    if (!run) return { refused: 'There is no such run.' };
    const template: Template = await templateOfRevision(run.revision_ID);
    const applied = await applyToLockedRun(run, template, {
      event: {
        type: 'step-waived',
        stage: review.stage,
        round: review.round,
        step: review.step.id,
        attempt: review.attempt,
        by,
        note,
      },
      actor: { kind: 'person', id: by },
    });
    // The run is no longer where the person saw it: retried, paused or cancelled meanwhile.
    if (applied.ignored !== undefined) return { refused: applied.ignored };
    await INSERT.into(ARTIFACTS).entries({
      ID: cds.utils.uuid(),
      run_ID: run.ID,
      stage: review.stage,
      round: review.round,
      step: review.step.id,
      kind: REVIEW_BY_PERSON,
      content,
      hash: sha256(content),
      aiGenerated: false,
      createdAt: at,
    });
    if (pull) {
      // The commit the person continued with is what the run goes on with: a later commit
      // sends it back to this stage, as after a review. The outcome is none of a review.
      await UPDATE.entity(LINKS)
        .set({
          reviewedCommit: pull.commit,
          reviewStage: review.stage,
          reviewOutcome: OUTCOME_BY_PERSON,
        })
        .where({ run_ID: run.ID });
    }
    return applied;
  });
}
