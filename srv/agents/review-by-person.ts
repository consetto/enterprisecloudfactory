/**
 * The record of a person who reviewed in place of the AI agent (requirement COD-08), and how the
 * pages and the mark of a feature read it. How a run is continued that way:
 * `srv/runs/without-review.ts`.
 *
 * The record is of a kind of its own, never the kind of a review of an agent: what reads the
 * reviews of agents does not find it, and cannot take a person's note for one.
 */
import { NOT_REVIEWED_BY_AI } from '@ecf/core';
import cds from '@sap/cds';

const ARTIFACTS = 'ecf.Artifacts';

/** The kind of the record that a person continued a run without the AI review of a step. */
export const REVIEW_BY_PERSON = 'review-by-person';
/** What the pull request of a run says of its review after that: no outcome of a review. */
export const OUTCOME_BY_PERSON = 'by-person';

/** What ECF keeps of a review a person made in place of the AI agent. */
export interface ReviewByPersonRecord {
  /** The review that was not made, by the name of its result: `code-review` for example. */
  readonly review: string;
  /** Always: no AI reviewed. What reads the record cannot take it for a review of an agent. */
  readonly reviewedByAi: false;
  readonly by: string;
  /** What the person reviewed and found, in their words. Untrusted text wherever it is shown. */
  readonly note: string;
  readonly at: string;
  /** The call of the agent that was declined: the attempt of the step, and what was asked. */
  readonly declined: {
    readonly invocation: string;
    readonly attempt: number;
    readonly product: string;
    readonly model: string;
    /** The category the model gave for declining, where it gave one. */
    readonly category?: string;
  };
  /** For a code review: the pull request, and the commit it pointed to when the run went on. */
  readonly repository?: string;
  readonly pullRequest?: number;
  readonly commit?: string;
}

/**
 * The review by a person a run has for a stage, where that is the last word on the review: no
 * review of an AI agent was kept for the run after it.
 *
 * @param kinds The kinds of the records of the AI reviews that would replace it.
 */
export async function reviewByPersonOf(
  runId: string,
  kinds: readonly string[],
): Promise<ReviewByPersonRecord | undefined> {
  const { SELECT } = cds.ql;
  const rows = (await SELECT.from(ARTIFACTS)
    .columns('kind', 'content')
    .where({ run_ID: runId, kind: { in: [REVIEW_BY_PERSON, ...kinds] } })
    .orderBy('createdAt desc')) as { kind: string; content: string }[];
  for (const row of rows) {
    // A review of an agent after it: that is what the run has.
    if (row.kind !== REVIEW_BY_PERSON) return undefined;
    try {
      const record = JSON.parse(row.content) as ReviewByPersonRecord;
      // A run can have a person in place of more than one of its reviews.
      if (kinds.includes(record.review)) return record;
    } catch {
      // A record that cannot be read says nothing.
    }
  }
  return undefined;
}

/** The words for a review that a person took the place of: "not reviewed by AI; reviewed by …". */
export function reviewedByText(record: Pick<ReviewByPersonRecord, 'by'>): string {
  return `${NOT_REVIEWED_BY_AI}; reviewed by ${record.by}`;
}

/**
 * Whether a person reviewed the requirement of a run in place of the agent, and no agent has
 * reviewed it since: what an agent then finds of an AI review is of an earlier round.
 */
export async function reviewedByPerson(runId: string): Promise<boolean> {
  return (await cds.tx(() => reviewByPersonOf(runId, ['requirement-review']))) !== undefined;
}
