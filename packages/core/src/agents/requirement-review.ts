/**
 * The result of a requirement review (requirements REQ-01 to REQ-03, REQ-07).
 *
 * The form is fixed: the agent answers in it, ECF checks the answer against it, and everything ECF
 * shows or writes about a review is built from it. Every text in it is plain text.
 */

export const VERDICTS = ['ready', 'needs-clarification', 'not-feasible'] as const;
export type Verdict = (typeof VERDICTS)[number];

/** How the requirement is best met, from least to most own development (REQ-07, D38). */
export const APPROACHES = [
  'standard',
  'configuration',
  'extension',
  'development',
  'not-feasible',
] as const;
export type Approach = (typeof APPROACHES)[number];

export const FINDING_SEVERITIES = ['high', 'medium', 'low'] as const;
export const FINDING_TOPICS = [
  'clarity',
  'completeness',
  'acceptance-criteria',
  'contradiction',
  'duplicate',
  'feasibility',
  'manipulation',
  'other',
] as const;
export const CLEAN_CORE_LEVELS = ['A', 'B', 'C', 'D', 'unknown'] as const;
export const EFFORT_CLASSES = ['small', 'medium', 'large', 'unknown'] as const;

export interface ReviewFinding {
  readonly severity: (typeof FINDING_SEVERITIES)[number];
  readonly topic: (typeof FINDING_TOPICS)[number];
  readonly title: string;
  readonly detail: string;
}

export interface RequirementReview {
  readonly verdict: Verdict;
  /** Two or three sentences a reader without access to ECF understands (VIS-07). */
  readonly summary: string;
  readonly approach: {
    readonly kind: Approach;
    readonly reasons: string;
    /** The standard function or configuration area meant, where the approach names one. */
    readonly standardFunction: string | null;
    /** What a person has to confirm before the approach is relied on. */
    readonly toConfirm: readonly string[];
  };
  readonly feasibility: {
    readonly cleanCoreLevel: (typeof CLEAN_CORE_LEVELS)[number];
    readonly effort: (typeof EFFORT_CLASSES)[number];
    /** Objects and interfaces the solution is likely to touch. */
    readonly affected: readonly string[];
    readonly risks: readonly string[];
  };
  readonly findings: readonly ReviewFinding[];
  /** Open questions to the owner of the requirement. */
  readonly questions: readonly string[];
  readonly assumptions: readonly string[];
}

const text = (description: string) => ({ type: 'string', description });
const list = (description: string) => ({
  type: 'array',
  description,
  items: { type: 'string' },
});
const choice = (values: readonly string[], description: string) => ({
  type: 'string',
  enum: [...values],
  description,
});

/**
 * The form as JSON Schema, as an agent is given it. It uses only what model interfaces enforce:
 * types, fixed values, required keys, and no further keys.
 */
export const REQUIREMENT_REVIEW_SCHEMA: Readonly<Record<string, unknown>> = {
  type: 'object',
  additionalProperties: false,
  required: [
    'verdict',
    'summary',
    'approach',
    'feasibility',
    'findings',
    'questions',
    'assumptions',
  ],
  properties: {
    verdict: choice(
      VERDICTS,
      'ready: can be approved as it is. needs-clarification: open points must be settled first. not-feasible: cannot be met as written.',
    ),
    summary: text('What the review found, in three sentences at most. Understandable alone.'),
    approach: {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'reasons', 'standardFunction', 'toConfirm'],
      properties: {
        kind: choice(
          APPROACHES,
          'The earliest that meets the requirement: standard (SAP standard as it is), configuration, extension (within the extension points of the standard), development (custom development), not-feasible.',
        ),
        reasons: text('Why this approach, and why not an earlier one.'),
        standardFunction: {
          anyOf: [{ type: 'string' }, { type: 'null' }],
          description:
            'The name of the standard function or configuration area meant, in one line, for standard, configuration and extension. Otherwise null. Details belong to the reasons.',
        },
        toConfirm: list('What a person has to confirm before the approach is relied on.'),
      },
    },
    feasibility: {
      type: 'object',
      additionalProperties: false,
      required: ['cleanCoreLevel', 'effort', 'affected', 'risks'],
      properties: {
        cleanCoreLevel: choice(
          CLEAN_CORE_LEVELS,
          'The clean core level of the likely solution, A to D; unknown when the material does not allow a statement.',
        ),
        effort: choice(EFFORT_CLASSES, 'A rough class, not an estimate.'),
        affected: list('Objects and interfaces the solution is likely to touch.'),
        risks: list('Risks of the requirement or its likely solution.'),
      },
    },
    findings: {
      type: 'array',
      description: 'What is wrong with or missing in the requirement, most severe first.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['severity', 'topic', 'title', 'detail'],
        properties: {
          severity: choice(
            FINDING_SEVERITIES,
            'high: blocks approval. medium: should be fixed. low: note.',
          ),
          topic: choice(FINDING_TOPICS, 'What the finding is about.'),
          title: text('One line.'),
          detail: text('What exactly, where in the material, and what would resolve it.'),
        },
      },
    },
    questions: list('Open questions to the owner of the requirement, each answerable on its own.'),
    assumptions: list('What the review assumed because the material did not say.'),
  },
};

/** Texts longer than this are not a review but something else. */
const MAX_TEXT = 4000;
const MAX_ITEMS = 40;

type Fault = string | undefined;

function textFault(value: unknown, where: string): Fault {
  if (typeof value !== 'string') return `${where} is not a text`;
  if (value.trim() === '') return `${where} is empty`;
  if (value.length > MAX_TEXT) return `${where} is longer than ${MAX_TEXT} characters`;
  return undefined;
}

function listFault(value: unknown, where: string): Fault {
  if (!Array.isArray(value)) return `${where} is not a list`;
  if (value.length > MAX_ITEMS) return `${where} has more than ${MAX_ITEMS} entries`;
  for (const [index, entry] of value.entries()) {
    const fault = textFault(entry, `${where}[${index}]`);
    if (fault) return fault;
  }
  return undefined;
}

function choiceFault(value: unknown, values: readonly string[], where: string): Fault {
  return typeof value === 'string' && values.includes(value)
    ? undefined
    : `${where} is none of ${values.join(', ')}`;
}

function keysFault(value: unknown, keys: readonly string[], where: string): Fault {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return `${where} is not an object`;
  }
  const unknown = Object.keys(value).find((key) => !keys.includes(key));
  if (unknown !== undefined) return `${where} has an unknown part "${unknown}"`;
  const missing = keys.find((key) => !Object.hasOwn(value, key));
  return missing === undefined ? undefined : `${where} lacks "${missing}"`;
}

/**
 * Checks an answer against the form (AI-02).
 *
 * @returns The review, or what is wrong with the answer.
 */
export function readRequirementReview(
  answer: unknown,
): { review: RequirementReview } | { fault: string } {
  const review = answer as RequirementReview;
  const fault =
    keysFault(
      answer,
      ['verdict', 'summary', 'approach', 'feasibility', 'findings', 'questions', 'assumptions'],
      'The answer',
    ) ??
    choiceFault(review.verdict, VERDICTS, 'verdict') ??
    textFault(review.summary, 'summary') ??
    keysFault(review.approach, ['kind', 'reasons', 'standardFunction', 'toConfirm'], 'approach') ??
    choiceFault(review.approach.kind, APPROACHES, 'approach.kind') ??
    textFault(review.approach.reasons, 'approach.reasons') ??
    (review.approach.standardFunction === null
      ? undefined
      : textFault(review.approach.standardFunction, 'approach.standardFunction')) ??
    listFault(review.approach.toConfirm, 'approach.toConfirm') ??
    keysFault(
      review.feasibility,
      ['cleanCoreLevel', 'effort', 'affected', 'risks'],
      'feasibility',
    ) ??
    choiceFault(
      review.feasibility.cleanCoreLevel,
      CLEAN_CORE_LEVELS,
      'feasibility.cleanCoreLevel',
    ) ??
    choiceFault(review.feasibility.effort, EFFORT_CLASSES, 'feasibility.effort') ??
    listFault(review.feasibility.affected, 'feasibility.affected') ??
    listFault(review.feasibility.risks, 'feasibility.risks') ??
    (Array.isArray(review.findings) ? undefined : 'findings is not a list') ??
    (review.findings.length > MAX_ITEMS
      ? `findings has more than ${MAX_ITEMS} entries`
      : undefined) ??
    review.findings
      .map(
        (finding, index) =>
          keysFault(finding, ['severity', 'topic', 'title', 'detail'], `findings[${index}]`) ??
          choiceFault(finding.severity, FINDING_SEVERITIES, `findings[${index}].severity`) ??
          choiceFault(finding.topic, FINDING_TOPICS, `findings[${index}].topic`) ??
          textFault(finding.title, `findings[${index}].title`) ??
          textFault(finding.detail, `findings[${index}].detail`),
      )
      .find((found) => found !== undefined) ??
    listFault(review.questions, 'questions') ??
    listFault(review.assumptions, 'assumptions');
  return fault === undefined ? { review } : { fault: `${fault}.` };
}
