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

/** The words for a review that a person took the place of, wherever the review would be shown. */
export const NOT_REVIEWED_BY_AI = 'not reviewed by AI';

/**
 * What people can do about a review every model declined: for the reason of the failed step,
 * and for the entry on the requirement.
 *
 * @param what What was to be reviewed: "the requirement", "the change", "the code of the feature".
 * @param role The role whose holders can continue the run without the AI review. Nothing where
 *   the template does not allow it.
 */
export function afterDeclined(what: string, role?: string): string {
  const again = 'Asking again may be answered, and costs again.';
  return role === undefined
    ? `${again} The template lets no run go on without this review: otherwise the run is cancelled, and people review ${what} without ECF.`
    : `${again} Otherwise a person with the role ${role} reviews ${what} and continues the run without the AI review, with a note of what they found: nothing then says that an AI reviewed it. Or the run is cancelled.`;
}

/**
 * What the model said of why it declined: the category it gave, or that it gave no reason. The
 * category is an identifier of the provider, such as `cyber`; its underscores read as blanks.
 */
export const givenAs = (category?: string): string =>
  category === undefined
    ? 'and gave no reason'
    : `(category given by the model: ${category.replaceAll('_', ' ')})`;

/** The text of a person as HTML: escaped, with its line breaks kept. */
const quoted = (text: string) =>
  `<blockquote>${escapeHtml(text.replace(/\r\n?/g, '\n').trim()).replaceAll('\n', '<br>')}</blockquote>`;

/**
 * The entry for a requirement no model would review. It is written where the review would be,
 * so that who asked for the review learns that there is none, and a review that follows takes
 * its place. It names the category the model gave, where it gave one, and says that this is no
 * judgement of the requirement.
 */
export function renderDeclinedEntry(
  context: Pick<ReviewEntryContext, 'runId' | 'stage' | 'runUrl'> & {
    readonly agent: { readonly product: string };
    /** The category the model gave for declining, where it gave one. */
    readonly category?: string;
    /**
     * Whether the entry takes the place of a review this stage wrote before, for the
     * requirement as it was then. The reader is told that there was one and where it is.
     */
    readonly replacesReview?: boolean;
    /**
     * The role whose holders can continue the run without the AI review. Nothing where the
     * template does not allow it.
     */
    readonly continuedBy?: string;
  },
): string {
  const mark = escapeHtml(entryMark(context.runId, context.stage));
  return [
    '<p><strong>Requirement review by ECF</strong> · not made</p>',
    paragraph(
      'No review:',
      `The AI model (${context.agent.product}) declined to review this requirement ${givenAs(context.category)}. This is no judgement of the requirement.`,
    ),
    context.replacesReview
      ? paragraph(
          'Earlier review:',
          'A review that ECF made of this requirement as it was before stood here. It does not hold for the requirement as it is now, and is kept with the run in ECF.',
        )
      : '',
    paragraph(
      'Next:',
      `${afterDeclined('the requirement', context.continuedBy)} Nothing is decided by this entry.`,
    ),
    context.runUrl === undefined
      ? `<p>${mark}</p>`
      : `<p><a href="${escapeHtml(context.runUrl)}">Open the run in ECF</a> · ${mark}</p>`,
  ]
    .filter((part) => part !== '')
    .join('');
}

/**
 * The entry for a requirement that a person reviewed in place of the AI agent, after every model
 * had declined: written where the review would be, in place of the entry that said so. It says
 * that no AI reviewed the requirement, who did, and what they wrote. Their words are text of a
 * person, escaped like every other text: nothing in them is markup.
 */
export function renderPersonEntry(
  context: Pick<ReviewEntryContext, 'runId' | 'stage' | 'runUrl'> & {
    readonly agent: { readonly product: string };
    /** The category the model gave for declining, where it gave one. */
    readonly category?: string;
    /** Who continued the run, and what they reviewed and found, in their words. */
    readonly by: string;
    readonly note: string;
    readonly replacesReview?: boolean;
  },
): string {
  const mark = escapeHtml(entryMark(context.runId, context.stage));
  return [
    `<p><strong>Requirement review by ECF</strong> · ${NOT_REVIEWED_BY_AI}; reviewed by ${escapeHtml(context.by)}</p>`,
    paragraph(
      'No AI review:',
      `The AI model (${context.agent.product}) declined to review this requirement ${givenAs(context.category)}. This is no judgement of the requirement. ${context.by} reviewed it instead and continued the run in ECF without the AI review.`,
    ),
    `<p><strong>${escapeHtml(`What ${context.by} reviewed and found:`)}</strong></p>`,
    quoted(context.note),
    context.replacesReview
      ? paragraph(
          'Earlier review:',
          'A review that ECF made of this requirement as it was before stood here. It does not hold for the requirement as it is now, and is kept with the run in ECF.',
        )
      : '',
    paragraph('Next:', 'A person decides on the approval of this requirement in Cloud ALM.'),
    context.runUrl === undefined
      ? `<p>${mark}</p>`
      : `<p><a href="${escapeHtml(context.runUrl)}">Open the run in ECF</a> · ${mark}</p>`,
  ]
    .filter((part) => part !== '')
    .join('');
}
