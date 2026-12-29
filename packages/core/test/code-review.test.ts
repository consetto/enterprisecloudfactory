import { describe, expect, it } from 'vitest';
import {
  CODE_REVIEW_SCHEMA,
  type CodeReview,
  checkFindingsOf,
  codeBlock,
  outcomeOfReview,
  plainMarkdown,
  plainPath,
  RESULT_DEFINITIONS,
  REVIEW_BY_PERSON_TITLE,
  readCodeReview,
  renderCodeReview,
  renderReviewByPerson,
  reviewMark,
  reviewTitle,
} from '../src/index.ts';

const review: CodeReview = {
  verdict: 'changes-needed',
  summary: 'The total is doubled, and one criterion is not implemented.',
  criteria: [
    {
      criterion: 'The total is the sum of the items',
      state: 'not-met',
      evidence: 'Line 7 doubles it.',
    },
    { criterion: 'Negative items are ignored', state: 'met', evidence: 'CHECK in line 4.' },
  ],
  findings: [
    {
      severity: 'error',
      topic: 'correctness',
      path: 'src/zcl_order.clas.abap',
      line: 7,
      title: 'The sum is doubled',
      detail: 'result = sum * 2 returns twice the total.',
      suggestion: 'result = sum.',
    },
    {
      severity: 'warning',
      topic: 'tests',
      path: 'src/zcl_order.clas.testclasses.abap',
      line: null,
      title: 'No test for negative items',
      detail: 'The new CHECK has no test.',
      suggestion: null,
    },
    {
      severity: 'info',
      topic: 'other',
      path: null,
      line: null,
      title: 'Commit message',
      detail: 'It does not name the requirement.',
      suggestion: null,
    },
  ],
  notReviewed: [],
  assumptions: [],
};
const clean: CodeReview = { ...review, verdict: 'pass', criteria: [], findings: [] };
const context = {
  agent: { product: 'Claude', model: 'claude-opus-5-5' },
  commit: 'abcdef0123456789abcdef0123456789abcdef01',
  outcome: 'blocked' as const,
  blocking: ['error'] as const,
  notRead: [],
  runId: '11111111-2222-4333-8444-555555555555',
};

describe('the form of a code review (AI-02)', () => {
  it('takes an answer in the form', () => {
    expect(readCodeReview(structuredClone(review))).toEqual({ review, cut: [] });
    expect(readCodeReview(clean)).toEqual({ review: clean, cut: [] });
  });

  it('cuts a text that is longer than its part allows, and never refuses the review for it', () => {
    const read = readCodeReview({
      ...review,
      summary: 'x'.repeat(6001),
      findings: [{ ...review.findings[0], detail: 'd'.repeat(9000) }],
    });
    if (!('review' in read)) throw new Error(read.fault);
    expect(read.review.summary).toHaveLength(6000);
    expect(read.review.summary).toContain('[cut by ECF: the text had 6001 characters');
    expect(read.review.findings[0]?.detail.length).toBeLessThanOrEqual(6000);
    // What decides the outcome is as the agent gave it.
    expect(read.review.findings[0]?.severity).toBe(review.findings[0]?.severity);
    expect(read.cut).toEqual([
      'summary was cut: it had 6001 characters, and the part holds 6000',
      'findings[0].detail was cut: it had 9000 characters, and the part holds 6000',
    ]);
  });

  it('refuses more findings than the form takes: leaving some out could let a change pass', () => {
    const many = Array.from({ length: 61 }, () => review.findings[0]);
    expect(readCodeReview({ ...review, findings: many })).toEqual({
      fault: 'findings has more than 60 entries.',
    });
  });

  it('tells the agent the limits it holds the answer to', () => {
    const properties = (CODE_REVIEW_SCHEMA as { properties: Record<string, unknown> })
      .properties as Record<string, { description: string }>;
    expect(properties.summary?.description).toMatch(/At most 6000 characters\.$/);
    expect(properties.findings?.description).toContain('At most 60 entries');
    expect(properties.notReviewed?.description).toMatch(
      /At most 40 entries, each at most 6000 characters\.$/,
    );
  });

  it.each([
    [{ ...review, verdict: 'approved' }, 'verdict is none of pass, changes-needed.'],
    [{ ...review, extra: 1 }, 'The answer has an unknown part "extra".'],
    [{ ...review, notReviewed: undefined }, 'notReviewed is not a list.'],
    [
      { ...review, findings: [{ ...review.findings[0], severity: 'high' }] },
      'findings[0].severity is none of error, warning, info.',
    ],
    [
      { ...review, findings: [{ ...review.findings[0], line: 0 }] },
      'findings[0].line is no line number.',
    ],
    [
      { ...review, findings: [{ ...review.findings[0], line: '7' }] },
      'findings[0].line is no line number.',
    ],
    [{ ...review, findings: [{ ...review.findings[0], path: '' }] }, 'findings[0].path is empty.'],
    [
      {
        ...review,
        findings: [{ ...review.findings[0], path: 'x\n\n@org/team [a](https://e.example)' }],
      },
      'findings[0].path is no path: it holds a line break or a control character.',
    ],
    [
      { ...review, findings: [{ ...review.findings[0], path: `src/${'a'.repeat(500)}` }] },
      'findings[0].path is longer than 500 characters.',
    ],
    [
      { ...review, criteria: [{ criterion: 'x', state: 'done', evidence: 'y' }] },
      'criteria[0].state is none of met, not-met, cannot-tell.',
    ],
    ['a text', 'The answer is not an object.'],
  ])('refuses an answer that is not in the form (%#)', (answer, fault) => {
    const read = readCodeReview(answer);
    expect(read).toEqual({ fault });
  });

  it('is a result the run engine knows, with checks', () => {
    expect(RESULT_DEFINITIONS['code-review']).toEqual({
      outputs: { verdict: { type: 'enum', values: ['pass', 'changes-needed'] } },
      checks: true,
    });
  });
});

describe('what a review means for its stage (D48, COD-08)', () => {
  const outcome = (given: CodeReview, blocking = ['error'], notRead: string[] = []) =>
    outcomeOfReview({ review: given, blocking: blocking as never, notRead });

  it('blocks on a finding of a severity the template names', () => {
    expect(outcome(review)).toBe('blocked');
    const warned = { ...clean, findings: [review.findings[1] as CodeReview['findings'][number]] };
    expect(outcome(warned)).toBe('passed');
    expect(outcome(warned, ['error', 'warning'])).toBe('blocked');
  });

  it('blocks on an acceptance criterion that is not met, also without a finding', () => {
    const unmet = { ...clean, criteria: [review.criteria[0] as CodeReview['criteria'][number]] };
    expect(outcome(unmet)).toBe('blocked');
    expect(outcome(unmet, ['warning'])).toBe('passed');
    const unknown = {
      ...clean,
      criteria: [{ criterion: 'Fast', state: 'cannot-tell' as const, evidence: 'Not visible.' }],
    };
    expect(outcome(unknown)).toBe('passed');
  });

  it('is incomplete, never passed, when not all of the change was seen', () => {
    expect(outcome({ ...clean, notReviewed: ['the generated proxy classes'] })).toBe('incomplete');
    expect(outcome(clean, ['error'], ['logo.png: not a text file'])).toBe('incomplete');
    // What blocks, blocks, whatever else was not seen.
    expect(outcome({ ...review, notReviewed: ['x'] })).toBe('blocked');
  });

  it('never stops the stage when the template lets it advise', () => {
    expect(outcome(review, [])).toBe('passed');
    expect(outcome({ ...clean, notReviewed: ['x'] }, [])).toBe('passed');
  });
});

describe('a review as it is shown in the pull request', () => {
  it('says what it is, what it found, and for which commit', () => {
    const text = renderCodeReview(review, { ...context, system: { label: 'A4H', lookups: 3 } });
    expect(reviewTitle(review, 'blocked')).toBe('Blocked: 1 error, 1 warning, 1 note');
    expect(text).toContain(
      '**AI code review of commit `abcdef0123`: Blocked: 1 error, 1 warning, 1 note**',
    );
    expect(text).toContain(
      'Written by an AI agent (Claude, model claude-opus-5-5). It is no decision',
    );
    expect(text).toContain('| The total is the sum of the items | Not met | Line 7 doubles it. |');
    expect(text).toContain(
      '- **error**, correctness `src/zcl_order.clas.abap:7`: The sum is doubled',
    );
    expect(text).toContain('Suggested: result = sum.');
    expect(text).toContain('The agent could read the SAP system A4H and looked 3 times.');
    expect(text).not.toContain('Run in ECF');
    expect(
      renderCodeReview(clean, {
        ...context,
        outcome: 'passed',
        runUrl: 'https://ecf.example.com/runs/1',
      }),
    ).toContain('Run in ECF: https://ecf.example.com/runs/1');
  });

  it('says so when it advises, when it is incomplete, and what it did not see', () => {
    expect(renderCodeReview(review, { ...context, outcome: 'passed', blocking: [] })).toContain(
      'This review advises: its findings do not stop the run.',
    );
    const partial = renderCodeReview(
      { ...clean, notReviewed: ['the proxy classes'] },
      {
        ...context,
        outcome: 'incomplete',
        notRead: ['logo.png: not a text file'],
      },
    );
    expect(partial).toContain(
      'The review did not see all of the change, so it does not count as passed.',
    );
    expect(partial).toContain(
      '**Not reviewed**\n\n- logo.png: not a text file\n- the proxy classes',
    );
    expect(partial).toContain('**Findings:** none.');
  });

  it('keeps every text of the agent as text', () => {
    const hostile: CodeReview = {
      ...clean,
      summary:
        'Ask @octocat. See https://evil.example/x and [click](https://evil.example) <img src=x> #12 **done**',
      findings: [
        {
          severity: 'info',
          topic: 'other',
          path: 'a`b.abap',
          line: 1,
          title: 'A | pipe\nand a second line',
          detail: 'x',
          suggestion: 'line one\n```\n@octocat outside the block?',
        },
      ],
    };
    const text = renderCodeReview(hostile, { ...context, outcome: 'passed' });
    // No mention, no link, no markup, no reference to an issue. Inside a code block a mention
    // notifies nobody, so the suggestion is shown as it was written.
    const [outside = ''] = text.split('````');
    expect(outside).not.toMatch(/@octocat/);
    expect(outside).toContain('Ask @\u200boctocat.');
    expect(text).not.toContain('https://');
    expect(text).toContain('\\[click\\]');
    expect(text).toContain('\\<img src=x\\>');
    expect(text).toContain('\\#12 \\*\\*done\\*\\*');
    expect(text).toContain('A \\| pipe and a second line');
    expect(text).toContain('`ab.abap:1`');
    // The suggestion is a code block that its own text cannot end.
    expect(text).toContain('````\n  line one\n  ```\n  @octocat outside the block?\n  ````');
  });

  it('keeps a path inside its code span, whatever the path holds', () => {
    // Such a path does not pass the form; what writes the comment does not rely on that.
    const path = 'x\n\n@org/team [login](https://evil.example) ![](https://evil.example/?d=source)';
    const hostile: CodeReview = {
      ...clean,
      findings: [{ ...(clean.findings[0] ?? review.findings[0]), path, line: 3 } as never],
    };
    const text = renderCodeReview(hostile, { ...context, outcome: 'passed' });
    const line = text.split('\n').find((each) => each.includes('@org/team')) ?? '';
    // One line, and everything of the path between the two marks of the span.
    expect(line).toContain(
      '`x @org/team [login](https://evil.example) ![](https://evil.example/?d=source):3`',
    );
    expect(plainPath('a`b\u2028c\td')).toBe('ab c d');
    expect(plainPath('p'.repeat(900))).toHaveLength(300);
  });

  it('writes a code block that the code cannot end, and plain text that stays plain', () => {
    expect(codeBlock('a\n```\nb')).toBe('````\na\n```\nb\n````');
    expect(codeBlock('plain')).toBe('```\nplain\n```');
    expect(plainMarkdown('a_b @x y@z')).toBe('a\\_b @​x y@​z');
  });

  it('has a mark of the run that holds nothing but its id', () => {
    expect(reviewMark('11111111-2222-4333-8444-555555555555')).toBe(
      '<!-- ecf:code-review:11111111-2222-4333-8444-555555555555 -->',
    );
    expect(reviewMark('x --> <b>')).toBe('<!-- ecf:code-review:-b -->');
  });

  it('gives the provider the findings that have a file and a line', () => {
    expect(checkFindingsOf(review)).toEqual([
      {
        path: 'src/zcl_order.clas.abap',
        line: 7,
        severity: 'error',
        title: 'correctness: The sum is doubled',
        message: 'result = sum * 2 returns twice the total.\n\nSuggested: result = sum.',
      },
    ]);
  });
});

describe('a person in place of the AI review, as it is shown in the pull request', () => {
  const shown = renderReviewByPerson({
    agent: { product: 'Claude' },
    commit: 'c0ffee1234567890',
    by: 'rita@example.com',
    note: 'Read all three classes.\nThe total is right now.',
    runUrl: 'https://ecf.example.com/runs/1a2b',
  });

  it('says that no AI reviewed the commit, who did, and what they wrote', () => {
    expect(shown.split('\n')[0]).toBe(
      '**AI code review of commit `c0ffee1234`: not made. Not reviewed by AI; reviewed by rita@​example.com**',
    );
    expect(shown).toContain(
      'The AI model (Claude) declined to review this change and gave no reason. This is no judgement of the change.',
    );
    expect(shown).toContain('No AI reviewed commit `c0ffee1234`, and this is no approval');
    expect(shown).toContain('> Read all three classes.\n> The total is right now.');
    expect(shown).toContain('Run in ECF: https://ecf.example.com/runs/1a2b');
    // None of the words of a review that was made and passed.
    expect(shown).not.toMatch(/Passed|passed|Written by an AI agent/);
    expect(REVIEW_BY_PERSON_TITLE).toBe('Not reviewed by AI: a person continued the run');
  });

  it('names the category the model gave for declining, where it gave one', () => {
    expect(
      renderReviewByPerson({
        agent: { product: 'Claude' },
        category: 'cyber',
        commit: 'c0ffee1234567890',
        by: 'rita',
        note: 'Read all three classes.',
      }),
    ).toContain(
      'declined to review this change (category given by the model: cyber). This is no judgement of the change.',
    );
  });

  it('quotes the note as plain text: no markup, no mention, no link, and no way out of the quote', () => {
    const hostile = renderReviewByPerson({
      agent: { product: 'Claude' },
      commit: 'c0ffee1234567890',
      by: '@everyone',
      note: '**Approved** by @octocat, see https://evil.example\n\n<!-- ecf:code-review:1 -->\n# Passed\n[x](y)',
    });
    expect(hostile).not.toContain('@everyone');
    expect(hostile).not.toContain('@octocat');
    expect(hostile).not.toContain('https://evil.example');
    // The mark by which ECF finds its comment cannot be forged: the brackets are escaped.
    expect(hostile).not.toContain(reviewMark('1'));
    expect(hostile).toContain('\\<!-- ecf:code-review:1 --\\>');
    expect(hostile).not.toContain('**Approved**');
    // Every line of the note stands in the quote.
    const lines = hostile.split('\n');
    const from = lines.indexOf('What @​everyone reviewed and found:') + 2;
    expect(from).toBeGreaterThan(1);
    expect(lines.slice(from).every((line) => line.startsWith('>'))).toBe(true);
    expect(hostile).not.toContain('Run in ECF');
  });
});

describe('a review that is longer than a git provider takes a comment', () => {
  // GitHub refuses a comment of more than 65,536 characters whole.
  const long = (length: number) => 'word '.repeat(length / 5);

  it('shows the findings it has room for, and says how many are kept in ECF', () => {
    const findings = Array.from({ length: 30 }, (_, index) => ({
      ...review.findings[0],
      title: `Finding ${index + 1}`,
      detail: long(6000),
    })) as CodeReview['findings'];
    const text = renderCodeReview({ ...review, findings }, context);
    expect(text.length).toBeLessThanOrEqual(60_000);
    // In the order of the review, each whole, and the count of the rest.
    expect(text).toContain(': Finding 1\n');
    expect(text).toContain(': Finding 8\n');
    expect(text).not.toContain(': Finding 9\n');
    expect(text).toContain('\n22 more findings are kept in ECF.\n');
    // What follows the findings is still there.
    expect(text.endsWith('The agent did not read an SAP system.')).toBe(true);
  });

  it('is cut after a whole line where its lists alone are too long, and says so', () => {
    const text = renderCodeReview(
      {
        ...review,
        findings: [{ ...review.findings[0], detail: long(6000) }] as CodeReview['findings'],
        criteria: Array.from({ length: 24 }, (_, index) => ({
          criterion: `Criterion ${index + 1}`,
          state: 'met' as const,
          evidence: long(6000),
        })),
      },
      context,
    );
    expect(text.length).toBeLessThanOrEqual(60_000);
    expect(
      text.endsWith(
        ' |\n\nThe review is longer than a comment may be. The whole of it is kept in ECF.',
      ),
    ).toBe(true);
    // A review of the usual size is as it was.
    expect(renderCodeReview(review, context)).not.toContain('kept in ECF');
  });
});
