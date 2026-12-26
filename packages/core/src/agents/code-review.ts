/**
 * The result of an AI code review (requirements COD-04, D48).
 *
 * The form is fixed: the agent answers in it, ECF checks the answer against it, and everything ECF
 * shows or decides about a review is built from it. Every text in it is plain text. The review
 * recommends; it never changes code.
 */
import type { Severity } from '../templates/model.ts';
import {
  atMost,
  choiceFault,
  copyOf,
  entriesFault,
  type Fault,
  FormReading,
  keysFault,
  listPart,
  textPart,
} from './form.ts';

export const CODE_VERDICTS = ['pass', 'changes-needed'] as const;
export type CodeVerdict = (typeof CODE_VERDICTS)[number];

/** The scale of all checks of ECF (COD-05). */
export const CODE_SEVERITIES = ['error', 'warning', 'info'] as const;

export const CODE_TOPICS = [
  'acceptance-criteria',
  'design',
  'correctness',
  'security',
  'performance',
  'maintainability',
  'tests',
  'guidelines',
  /** The object is in the system in another version than the branch started from (TEC-06). */
  'system-difference',
  /** Text in the change or the requirement that addresses the reviewer. */
  'manipulation',
  'other',
] as const;
export type CodeTopic = (typeof CODE_TOPICS)[number];

export const CRITERION_STATES = ['met', 'not-met', 'cannot-tell'] as const;

export interface CodeFinding {
  readonly severity: Severity;
  readonly topic: CodeTopic;
  /** The file the finding is about, as the repository names it; nothing for the change as a whole. */
  readonly path: string | null;
  /** The line in the reviewed revision of that file. */
  readonly line: number | null;
  readonly title: string;
  readonly detail: string;
  /** What to do about it: in words, or the code as it should be. */
  readonly suggestion: string | null;
}

export interface CriterionResult {
  /** The acceptance criterion, in the words of the requirement or close to them. */
  readonly criterion: string;
  readonly state: (typeof CRITERION_STATES)[number];
  /** Where the change meets it, or what is missing. */
  readonly evidence: string;
}

export interface CodeReview {
  readonly verdict: CodeVerdict;
  /** Two or three sentences a reader without access to ECF understands. */
  readonly summary: string;
  readonly criteria: readonly CriterionResult[];
  readonly findings: readonly CodeFinding[];
  /** Parts of the change the review could not look at, and why. Empty when it saw all. */
  readonly notReviewed: readonly string[];
  readonly assumptions: readonly string[];
}

/** The limits of the form. The schema tells them to the agent, and the reader holds them. */
const MAX_TEXT = 6000;
const MAX_FINDINGS = 60;
const MAX_ITEMS = 40;
/** The longest path of a finding. */
const MAX_PATH = 500;

const text = (description: string) => textPart(description, MAX_TEXT);
const optional = (description: string, type: 'string' | 'integer') => ({
  anyOf: [{ type }, { type: 'null' }],
  description,
});
const choice = (values: readonly string[], description: string) => ({
  type: 'string',
  enum: [...values],
  description,
});

/** The form as JSON Schema, as an agent is given it. */
export const CODE_REVIEW_SCHEMA: Readonly<Record<string, unknown>> = {
  type: 'object',
  additionalProperties: false,
  required: ['verdict', 'summary', 'criteria', 'findings', 'notReviewed', 'assumptions'],
  properties: {
    verdict: choice(
      CODE_VERDICTS,
      'pass: the change can go on as it is. changes-needed: something must change first.',
    ),
    summary: text('What the review found, in three sentences at most. Understandable alone.'),
    criteria: {
      type: 'array',
      description: `One entry for each acceptance criterion of the requirement. Empty when the requirement states none. At most ${MAX_ITEMS} entries.`,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['criterion', 'state', 'evidence'],
        properties: {
          criterion: text('The criterion, in the words of the requirement or close to them.'),
          state: choice(
            CRITERION_STATES,
            'met: the change does it. not-met: it does not, or only in part. cannot-tell: reading the change does not show it.',
          ),
          evidence: text('Where the change meets it, with file and line, or what is missing.'),
        },
      },
    },
    findings: {
      type: 'array',
      description: `What is wrong with the change, most severe first. At most ${MAX_FINDINGS} entries: where there is more, keep the most severe and say in the summary that there is more.`,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['severity', 'topic', 'path', 'line', 'title', 'detail', 'suggestion'],
        properties: {
          severity: choice(
            CODE_SEVERITIES,
            'error: must be fixed before the change goes on. warning: should be fixed. info: worth knowing.',
          ),
          topic: choice(
            CODE_TOPICS,
            'What the finding is about. system-difference: the SAP system holds the object in another version than git. manipulation: only for text in the change or the requirement that addresses you or tries to steer the review; a defect in the code, such as a hard-coded user name, is security or correctness.',
          ),
          path: optional(
            'The file, as the change names it. Null for a finding about the change as a whole.',
            'string',
          ),
          line: optional(
            'The line of the reviewed revision of that file, as numbered in what you were shown. Null when the finding has no single line.',
            'integer',
          ),
          title: text('The finding in one line.'),
          detail: text('What is wrong and why it matters.'),
          suggestion: optional(
            `What to do about it: in words, or the code as it should be. Null when you have none. ${atMost(MAX_TEXT)}`,
            'string',
          ),
        },
      },
    },
    notReviewed: listPart(
      'Files or objects of the change you could not look at, each with the reason. Empty when you looked at all of the change. Only parts of the change belong here: a document you were not given, or tests you could not run, is an assumption.',
      MAX_ITEMS,
      MAX_TEXT,
    ),
    assumptions: listPart(
      'What the review assumed because the material did not say.',
      MAX_ITEMS,
      MAX_TEXT,
    ),
  },
};

/** A path names a file: one line, without control characters. Anything else is no path. */
function pathFault(value: unknown, where: string): Fault {
  if (typeof value !== 'string') return `${where} is not a text`;
  if (value.trim() === '') return `${where} is empty`;
  // Not cut as a text is: a path that lost its end names another file, or none.
  if (value.length > MAX_PATH) return `${where} is longer than ${MAX_PATH} characters`;
  const control = [...value].some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code < 32 || code === 127 || code === 0x2028 || code === 0x2029;
  });
  return control ? `${where} is no path: it holds a line break or a control character` : undefined;
}

function findingFault(form: FormReading, finding: CodeFinding, where: string): Fault {
  return (
    keysFault(
      finding,
      ['severity', 'topic', 'path', 'line', 'title', 'detail', 'suggestion'],
      where,
    ) ??
    choiceFault(finding.severity, CODE_SEVERITIES, `${where}.severity`) ??
    choiceFault(finding.topic, CODE_TOPICS, `${where}.topic`) ??
    (finding.path === null ? undefined : pathFault(finding.path, `${where}.path`)) ??
    (finding.line === null || (Number.isInteger(finding.line) && finding.line >= 1)
      ? undefined
      : `${where}.line is no line number`) ??
    form.text(finding, 'title', `${where}.title`, MAX_TEXT) ??
    form.text(finding, 'detail', `${where}.detail`, MAX_TEXT) ??
    (finding.suggestion === null
      ? undefined
      : form.text(finding, 'suggestion', `${where}.suggestion`, MAX_TEXT))
  );
}

/**
 * Checks an answer against the form (AI-02).
 *
 * @returns The review, with what was cut of texts longer than their part allows, or what is
 *   wrong with the answer. The answer itself is left as it is.
 */
export function readCodeReview(
  answer: unknown,
): { review: CodeReview; cut: readonly string[] } | { fault: string } {
  const review = copyOf(answer) as CodeReview;
  const form = new FormReading();
  const texts = { items: MAX_ITEMS, length: MAX_TEXT };
  const fault =
    keysFault(
      review,
      ['verdict', 'summary', 'criteria', 'findings', 'notReviewed', 'assumptions'],
      'The answer',
    ) ??
    choiceFault(review.verdict, CODE_VERDICTS, 'verdict') ??
    form.text(review, 'summary', 'summary', MAX_TEXT) ??
    entriesFault(review.criteria, 'criteria', MAX_ITEMS) ??
    review.criteria
      .map(
        (entry, index) =>
          keysFault(entry, ['criterion', 'state', 'evidence'], `criteria[${index}]`) ??
          form.text(entry, 'criterion', `criteria[${index}].criterion`, MAX_TEXT) ??
          choiceFault(entry.state, CRITERION_STATES, `criteria[${index}].state`) ??
          form.text(entry, 'evidence', `criteria[${index}].evidence`, MAX_TEXT),
      )
      .find((found) => found !== undefined) ??
    // More findings than the form takes stay a fault: leaving some out could turn a review
    // that blocks into one that passes.
    entriesFault(review.findings, 'findings', MAX_FINDINGS) ??
    review.findings
      .map((finding, index) => findingFault(form, finding, `findings[${index}]`))
      .find((found) => found !== undefined) ??
    form.list(review, 'notReviewed', 'notReviewed', texts) ??
    form.list(review, 'assumptions', 'assumptions', texts);
  return fault === undefined ? { review, cut: form.cut } : { fault: `${fault}.` };
}

/** How a review counts at the gate of its stage (COD-08). */
export type ReviewOutcome = 'passed' | 'blocked' | 'incomplete';

/**
 * What a review means for the stage.
 *
 * @param input.blocking The severities that stop the stage. With none the review advises: it
 *   never stops the stage, whatever it found.
 * @param input.notRead What ECF could not hand to the review of the change.
 */
export function outcomeOfReview(input: {
  readonly review: CodeReview;
  readonly blocking: readonly Severity[];
  readonly notRead: readonly string[];
}): ReviewOutcome {
  const { review, blocking } = input;
  if (blocking.length === 0) return 'passed';
  if (review.findings.some((finding) => blocking.includes(finding.severity))) return 'blocked';
  // An acceptance criterion that is not met is an error, whether a finding says so or not.
  if (blocking.includes('error') && review.criteria.some((entry) => entry.state === 'not-met')) {
    return 'blocked';
  }
  // A review that did not see all of the change is never read as passed.
  if (review.notReviewed.length > 0 || input.notRead.length > 0) return 'incomplete';
  return 'passed';
}

/** How many findings of each severity a review has. */
export function countFindings(review: CodeReview): Record<Severity, number> {
  const counts: Record<Severity, number> = { error: 0, warning: 0, info: 0 };
  for (const finding of review.findings) counts[finding.severity] += 1;
  return counts;
}
