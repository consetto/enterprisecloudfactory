/**
 * A code review as people see it in the pull request (requirements D48, COD-08, GOV-07).
 *
 * One fixed layout, in Markdown, used for the check on the reviewed commit and for the comment
 * ECF keeps up to date. It says that an AI agent wrote it, which commit it is about, and what it
 * did not see. Every text of the review is written so that it stays text: it cannot become a
 * link, a mention of a person, markup or the end of a code block. It contains no prompt and no
 * log.
 */
import {
  type CodeFinding,
  type CodeReview,
  countFindings,
  type ReviewOutcome,
} from '../agents/code-review.ts';
import type { CheckFinding } from '../git/port.ts';
import type { Severity } from '../templates/model.ts';
import { givenAs } from './requirement-review.ts';

const MAX_FINDINGS = 30;
const MAX_ENTRIES = 12;
/**
 * Longest text of a review. A git provider takes a comment and the text of a check up to a
 * length (GitHub: 65,536 characters) and refuses a longer one whole, so that nothing of the
 * review would be seen.
 */
const MAX_REVIEW_LENGTH = 60_000;
/** What is kept of that length for what follows the findings. */
const AFTER_FINDINGS = 6_000;
const REST_IN_ECF = 'The review is longer than a comment may be. The whole of it is kept in ECF.';

const OUTCOME_TEXT: Record<ReviewOutcome, string> = {
  passed: 'Passed',
  blocked: 'Blocked',
  incomplete: 'Incomplete',
};

const STATE_TEXT = { met: 'Met', 'not-met': 'Not met', 'cannot-tell': 'Cannot tell' } as const;

/**
 * A text of the review as Markdown that shows as that text and does nothing else: no markup, no
 * link that a reader did not see as an address, no mention that notifies a person.
 */
export function plainMarkdown(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[\\`*_[\]<>#|~]/g, (char) => `\\${char}`)
    .replace(/@(?=\w)/g, '@​')
    .replace(/:\/\//g, ':​//')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** One line of text, for a table cell or a list entry. */
const oneLine = (text: string) => plainMarkdown(text).replace(/\s*\n\s*/g, ' ');

/** Text as a code block that the text itself cannot end. */
export function codeBlock(text: string): string {
  const runs = text.match(/`+/g) ?? [];
  const longest = runs.reduce((length, run) => Math.max(length, run.length), 2);
  const fence = '`'.repeat(longest + 1);
  return `${fence}\n${text.replace(/\r\n?/g, '\n').replace(/\n+$/, '')}\n${fence}`;
}

export interface CodeReviewContext {
  /** The agent product and the model that answered. */
  readonly agent: { readonly product: string; readonly model: string };
  readonly commit: string;
  readonly outcome: ReviewOutcome;
  /** The severities that stop the stage. Empty: the review advises. */
  readonly blocking: readonly Severity[];
  /** What ECF could not hand to the review, in ECF's own words (NFR-18). */
  readonly notRead: readonly string[];
  /** The SAP system the agent could read, and how often it looked (D44). */
  readonly system?: { readonly label: string; readonly lookups: number };
  /** The permanent address of the run, when ECF has one. */
  readonly runUrl?: string;
  readonly runId: string;
}

/** The longest path shown. A longer one is no path of a repository a person would open. */
const MAX_PATH_SHOWN = 300;

/**
 * A path as the content of a code span: on one line and without the character that ends the
 * span, so that nothing in it is read as Markdown. A line break in a path would end the span,
 * and what follows would be links, mentions and pictures under the name of ECF.
 */
export function plainPath(path: string): string {
  return [...path]
    .map((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code < 32 || code === 127 || code === 0x2028 || code === 0x2029 ? ' ' : character;
    })
    .join('')
    .replaceAll('`', '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_PATH_SHOWN);
}

const where = (finding: CodeFinding) =>
  finding.path === null
    ? ''
    : ` \`${plainPath(finding.path)}${finding.line === null ? '' : `:${finding.line}`}\``;

function findingBlock(finding: CodeFinding): string {
  const lines = [
    `- **${finding.severity}**, ${finding.topic}${where(finding)}: ${oneLine(finding.title)}`,
    '',
    `  ${plainMarkdown(finding.detail).replaceAll('\n', '\n  ')}`,
  ];
  if (finding.suggestion !== null) {
    // A suggestion of more than a line is taken as code and shown as written.
    const suggestion = finding.suggestion.includes('\n')
      ? `\n\n${codeBlock(finding.suggestion)}`.replaceAll('\n', '\n  ')
      : ` ${plainMarkdown(finding.suggestion)}`;
    lines.push('', `  Suggested:${suggestion}`);
  }
  return lines.join('\n');
}

/**
 * The hidden mark by which ECF finds its own comment for a run again.
 *
 * @param runId A UUID; nothing else is put into the mark.
 */
export function reviewMark(runId: string): string {
  return `<!-- ecf:code-review:${runId.replace(/[^0-9a-fA-F-]/g, '').replace(/-{2,}/g, '-')} -->`;
}

/** The title of the check and the first line of the comment. */
export function reviewTitle(review: CodeReview, outcome: ReviewOutcome): string {
  const counts = countFindings(review);
  const part = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;
  return `${OUTCOME_TEXT[outcome]}: ${part(counts.error, 'error')}, ${part(counts.warning, 'warning')}, ${part(counts.info, 'note')}`;
}

/** The review as Markdown, for the check and for the comment. */
export function renderCodeReview(review: CodeReview, context: CodeReviewContext): string {
  const out: string[] = [];
  const short = context.commit.slice(0, 10);
  out.push(
    `**AI code review of commit \`${short}\`: ${reviewTitle(review, context.outcome)}**`,
    '',
    `Written by an AI agent (${plainMarkdown(context.agent.product)}, model ${plainMarkdown(context.agent.model)}). It is no decision and no approval: people decide in the pull request. It holds for commit \`${short}\` only.`,
    '',
    plainMarkdown(review.summary),
  );
  if (context.blocking.length === 0) {
    out.push('', 'This review advises: its findings do not stop the run.');
  } else if (context.outcome === 'incomplete') {
    out.push('', 'The review did not see all of the change, so it does not count as passed.');
  }

  if (review.criteria.length > 0) {
    out.push(
      '',
      '**Acceptance criteria**',
      '',
      '| Criterion | State | Evidence |',
      '| --- | --- | --- |',
    );
    for (const entry of review.criteria.slice(0, MAX_ENTRIES * 2)) {
      out.push(
        `| ${oneLine(entry.criterion)} | ${STATE_TEXT[entry.state]} | ${oneLine(entry.evidence)} |`,
      );
    }
  } else {
    out.push('', '**Acceptance criteria:** the review found none stated in the requirement.');
  }

  if (review.findings.length > 0) {
    out.push('', '**Findings**', '');
    // As many as the comment has room for, in the order the review gave them.
    let room =
      MAX_REVIEW_LENGTH - AFTER_FINDINGS - out.reduce((sum, part) => sum + part.length + 1, 0);
    let shown = 0;
    for (const finding of review.findings.slice(0, MAX_FINDINGS)) {
      const block = findingBlock(finding);
      if (block.length + 2 > room) break;
      room -= block.length + 2;
      out.push(block, '');
      shown += 1;
    }
    if (review.findings.length > shown) {
      const more = review.findings.length - shown;
      out.push(
        shown === 0
          ? `The ${more === 1 ? 'finding is' : `${more} findings are`} kept in ECF: there is no room for ${more === 1 ? 'it' : 'them'} here.`
          : `${more} more ${more === 1 ? 'finding is' : 'findings are'} kept in ECF.`,
      );
    }
  } else {
    out.push('', '**Findings:** none.');
  }

  const notSeen = [...context.notRead, ...review.notReviewed];
  if (notSeen.length > 0) {
    out.push('', '**Not reviewed**', '');
    for (const entry of notSeen.slice(0, MAX_ENTRIES)) out.push(`- ${oneLine(entry)}`);
    if (notSeen.length > MAX_ENTRIES) out.push(`- and ${notSeen.length - MAX_ENTRIES} more`);
  }
  if (review.assumptions.length > 0) {
    out.push('', '**Assumptions**', '');
    for (const entry of review.assumptions.slice(0, MAX_ENTRIES)) out.push(`- ${oneLine(entry)}`);
  }

  const foot = [
    context.system
      ? `The agent could read the SAP system ${plainMarkdown(context.system.label)} and looked ${
          context.system.lookups === 1 ? 'once' : `${context.system.lookups} times`
        }.`
      : 'The agent did not read an SAP system.',
  ];
  if (context.runUrl !== undefined) foot.push(`Run in ECF: ${context.runUrl}`);
  out.push('', foot.join(' '));
  const text = out.join('\n').replace(/\n{3,}/g, '\n\n');
  if (text.length <= MAX_REVIEW_LENGTH) return text;
  // The findings were given their room above, so what is too long here are lines of a table or
  // of a list: cut after a whole line, and said.
  const kept = text.slice(0, MAX_REVIEW_LENGTH - REST_IN_ECF.length - 2);
  return `${kept.slice(0, Math.max(kept.lastIndexOf('\n'), 0))}\n\n${REST_IN_ECF}`;
}

/** The title of the check of a review that a person took the place of. */
export const REVIEW_BY_PERSON_TITLE = 'Not reviewed by AI: a person continued the run';

/**
 * What stands in the pull request where the AI review would, when every model declined it and a
 * person continued the run without it: for the check and for the comment. It says that no AI
 * reviewed the commit, who continued, and what they wrote. Their words are quoted as plain text:
 * nothing in them is Markdown, a mention or a link.
 */
export function renderReviewByPerson(context: {
  readonly agent: { readonly product: string };
  /** The category the model gave for declining, where it gave one. */
  readonly category?: string;
  /** The commit the pull request pointed to when the person continued. */
  readonly commit: string;
  readonly by: string;
  readonly note: string;
  readonly runUrl?: string;
}): string {
  const short = context.commit.slice(0, 10);
  const by = plainMarkdown(context.by);
  const note = plainMarkdown(context.note)
    .split('\n')
    .map((line) => `> ${line}`.trimEnd())
    .join('\n');
  return [
    `**AI code review of commit \`${short}\`: not made. Not reviewed by AI; reviewed by ${by}**`,
    '',
    `The AI model (${plainMarkdown(context.agent.product)}) declined to review this change ${plainMarkdown(givenAs(context.category))}. This is no judgement of the change. ${by} continued the run in ECF without the AI review. No AI reviewed commit \`${short}\`, and this is no approval: people decide in the pull request.`,
    '',
    `What ${by} reviewed and found:`,
    '',
    note,
    ...(context.runUrl === undefined ? [] : ['', `Run in ECF: ${context.runUrl}`]),
  ].join('\n');
}

/** The findings with a file and a line, as the provider shows them at the line. */
export function checkFindingsOf(review: CodeReview): CheckFinding[] {
  return review.findings
    .filter(
      (finding): finding is CodeFinding & { path: string; line: number } =>
        finding.path !== null && finding.line !== null,
    )
    .map((finding) => ({
      path: finding.path,
      line: finding.line,
      severity: finding.severity,
      title: `${finding.topic}: ${finding.title}`.slice(0, 250),
      message: (finding.suggestion === null
        ? finding.detail
        : `${finding.detail}\n\nSuggested: ${finding.suggestion}`
      ).slice(0, 8000),
    }));
}
