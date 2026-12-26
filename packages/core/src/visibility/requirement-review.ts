/**
 * The activity entry of a requirement review, as ECF writes it to the requirement in Cloud ALM
 * (requirements VIS-05, VIS-07, VIS-20, GOV-07, CALM-12).
 *
 * One fixed layout. The entry is understandable for a reader who has no access to ECF, says that
 * an AI agent wrote it and which one, and that it is no decision. It is built from the checked
 * result only; every text of the result is escaped, so nothing an agent wrote can be markup
 * (CALM-10). It contains no prompt, no log and no source (VIS-17).
 */
import type { RequirementReview } from '../agents/requirement-review.ts';
import { escapeHtml } from '../text/html.ts';

/** How many findings the entry lists. The rest is counted, and found in ECF. */
const MAX_FINDINGS = 8;
const MAX_ENTRIES = 8;

const VERDICT_TEXT: Record<RequirementReview['verdict'], string> = {
  ready: 'Ready for approval',
  'needs-clarification': 'Needs clarification',
  'not-feasible': 'Not feasible as written',
};

const APPROACH_TEXT: Record<RequirementReview['approach']['kind'], string> = {
  standard: 'Covered by SAP standard as it is',
  configuration: 'Covered by configuration',
  extension: 'Extension within the extension points of the standard',
  development: 'Custom development',
  'not-feasible': 'Not feasible',
};

const TOPIC_TEXT: Record<RequirementReview['findings'][number]['topic'], string> = {
  clarity: 'Clarity',
  completeness: 'Completeness',
  'acceptance-criteria': 'Acceptance criteria',
  contradiction: 'Contradiction',
  duplicate: 'Duplicate',
  feasibility: 'Feasibility',
  manipulation: 'Text that addresses the reviewer',
  other: 'Other',
};

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** A title as a sentence, so that it does not run into the text after it. */
const sentence = (title: string) => `${title.trim().replace(/[.:;,]+$/, '')}.`;

export interface ReviewEntryContext {
  /** The agent product and the model that answered (CALM-12). */
  readonly agent: { readonly product: string; readonly model: string };
  /** What the review did not see, in ECF's own words (NFR-18). */
  readonly notRead: readonly string[];
  /** The SAP system the agent looked things up in, and how often (D44). */
  readonly system?: { readonly label: string; readonly lookups: number };
  /** The permanent address of the run, when ECF has one that Cloud ALM users can open. */
  readonly runUrl?: string;
  readonly runId: string;
  readonly stage: string;
}

/**
 * The line by which ECF finds its entry again, to change it in place and never write it twice
 * (VIS-08, CALM-11). It ends with a full stop, which no id of a stage holds: the mark of the
 * stage "review" is then no part of the mark of a stage "review-2", and looking for the one
 * does not find the entry of the other.
 */
export function entryMark(runId: string, stage: string): string {
  return `ECF run ${runId}, stage ${stage}.`;
}

const paragraph = (label: string, text: string) =>
  `<p><strong>${escapeHtml(label)}</strong> ${escapeHtml(text)}</p>`;

function bullets(label: string, entries: readonly string[]): string {
  if (entries.length === 0) return '';
  const shown = entries.slice(0, MAX_ENTRIES).map((entry) => `<li>${escapeHtml(entry)}</li>`);
  if (entries.length > MAX_ENTRIES) {
    shown.push(`<li>${entries.length - MAX_ENTRIES} more in ECF</li>`);
  }
  return `<p><strong>${escapeHtml(label)}</strong></p><ul>${shown.join('')}</ul>`;
}

export function renderReviewEntry(review: RequirementReview, context: ReviewEntryContext): string {
  const { approach, feasibility } = review;
  const parts: string[] = [
    `<p><strong>Requirement review by ECF</strong> · written by an AI agent (${escapeHtml(context.agent.product)}, ${escapeHtml(context.agent.model)}) · a recommendation, not a decision</p>`,
    paragraph(`Verdict: ${VERDICT_TEXT[review.verdict]}.`, review.summary),
    paragraph(`Solution approach: ${APPROACH_TEXT[approach.kind]}.`, approach.reasons),
    approach.standardFunction === null
      ? ''
      : paragraph('Standard function or configuration area:', approach.standardFunction),
    bullets('To confirm before relying on this approach', approach.toConfirm),
    paragraph(
      'Feasibility:',
      `clean core level ${feasibility.cleanCoreLevel}, effort ${feasibility.effort}.`,
    ),
    bullets('Likely affected', feasibility.affected),
    bullets('Risks', feasibility.risks),
  ];

  if (review.findings.length > 0) {
    const shown = review.findings
      .slice(0, MAX_FINDINGS)
      .map(
        (finding) =>
          `<li><strong>${capital(finding.severity)} · ${TOPIC_TEXT[finding.topic]}: ${escapeHtml(sentence(finding.title))}</strong> ${escapeHtml(finding.detail)}</li>`,
      );
    if (review.findings.length > MAX_FINDINGS) {
      shown.push(`<li>${review.findings.length - MAX_FINDINGS} more findings in ECF</li>`);
    }
    parts.push(`<p><strong>Findings</strong></p><ul>${shown.join('')}</ul>`);
  } else {
    parts.push('<p><strong>Findings</strong> None.</p>');
  }

  parts.push(
    bullets('Open questions to the owner of the requirement', review.questions),
    bullets('Assumptions of the review', review.assumptions),
    context.system === undefined
      ? ''
      : paragraph(
          'SAP system:',
          context.system.lookups === 0
            ? `The reviewer could look things up in ${context.system.label} and did not.`
            : `The reviewer made ${context.system.lookups} read-only ${context.system.lookups === 1 ? 'lookup' : 'lookups'} in ${context.system.label}.`,
        ),
    bullets('Not read by the review', context.notRead),
    paragraph('Next:', 'A person decides on the approval of this requirement in Cloud ALM.'),
  );
  const mark = escapeHtml(entryMark(context.runId, context.stage));
  parts.push(
    context.runUrl === undefined
      ? `<p>${mark}</p>`
      : `<p><a href="${escapeHtml(context.runUrl)}">Open the run in ECF</a> · ${mark}</p>`,
  );
  return parts.filter((part) => part !== '').join('');
}

/**
 * What a developer can do about a review the model declined, in one sentence: for the run, and
 * for the entry on the requirement.
 */
export const AFTER_DECLINED =
  'Asking again may be answered, and costs again. Otherwise a person reviews the requirement, and a developer cancels the run.';

/**
 * The entry for a requirement no model would review. It is written where the review would be,
 * so that who asked for the review learns that there is none, and a review that follows takes
 * its place. It names no reason: the model gives none beyond a category, which is no judgement
 * of the requirement and would read as one.
 */
export function renderDeclinedEntry(
  context: Pick<ReviewEntryContext, 'runId' | 'stage' | 'runUrl'> & {
    readonly agent: { readonly product: string };
    /**
     * Whether the entry takes the place of a review this stage wrote before, for the
     * requirement as it was then. The reader is told that there was one and where it is.
     */
    readonly replacesReview?: boolean;
  },
): string {
  const mark = escapeHtml(entryMark(context.runId, context.stage));
  return [
    '<p><strong>Requirement review by ECF</strong> · not made</p>',
    paragraph(
      'No review:',
      `The AI model (${context.agent.product}) declined to review this requirement and gave no reason. This is no judgement of the requirement.`,
    ),
    context.replacesReview
      ? paragraph(
          'Earlier review:',
          'A review that ECF made of this requirement as it was before stood here. It does not hold for the requirement as it is now, and is kept with the run in ECF.',
        )
      : '',
    paragraph('Next:', `${AFTER_DECLINED} Nothing is decided by this entry.`),
    context.runUrl === undefined
      ? `<p>${mark}</p>`
      : `<p><a href="${escapeHtml(context.runUrl)}">Open the run in ECF</a> · ${mark}</p>`,
  ]
    .filter((part) => part !== '')
    .join('');
}
