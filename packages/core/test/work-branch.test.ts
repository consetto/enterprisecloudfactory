import { describe, expect, it } from 'vitest';
import {
  commitMessage,
  namesWorkItem,
  pullRequestBody,
  pullRequestNaming,
  pullRequestTitle,
  workBranch,
} from '../src/index.ts';

describe('the branch of a work item', () => {
  it('is named after the work item, in letters every provider takes', () => {
    expect(workBranch('3-106', 'Net amount from a gross amount')).toBe(
      'ecf/3-106-net-amount-from-a-gross-amount',
    );
    expect(workBranch('3-7', 'Prüfung für Überträge: 100% / "neu"')).toBe(
      'ecf/3-7-prufung-fur-ubertrage-100-neu',
    );
    expect(workBranch('', '  ')).toBe('ecf/work-item');
  });

  it('ends at a word when the title is long', () => {
    const name = workBranch('3-106', 'word '.repeat(40));
    expect(name.length).toBeLessThanOrEqual(80);
    expect(name.endsWith('-word')).toBe(true);
  });
});

describe('the pull request of a work item', () => {
  it('names the work item in its branch or its title, with the id standing by itself', () => {
    expect(namesWorkItem('feature/3-103-overview', '3-103')).toBe(true);
    expect(namesWorkItem('ecf/3-103', '3-103')).toBe(true);
    expect(namesWorkItem('3-103: Better overview of open items', '3-103')).toBe(true);
    expect(namesWorkItem('Better overview (3-103)', '3-103')).toBe(true);
    // Other work items, and no id at all.
    expect(namesWorkItem('feature/13-103-overview', '3-103')).toBe(false);
    expect(namesWorkItem('feature/3-1035', '3-103')).toBe(false);
    expect(namesWorkItem('v3-103', '3-103')).toBe(false);
    expect(namesWorkItem('feature/overview', '3-103')).toBe(false);
    expect(namesWorkItem('anything', ' ')).toBe(false);
    // The second place counts when the first does not.
    expect(namesWorkItem('13-103 and 3-103', '3-103')).toBe(true);
  });

  it('is the only open one that names it and comes from the repository itself', () => {
    const pull = (number: number, branch: string, title: string, fromFork = false) => ({
      number,
      title,
      head: { branch },
      fromFork,
    });
    const other = pull(1, 'feature/tax', 'Tax of an order');
    const byBranch = pull(2, 'feature/3-103-overview', 'Overview');
    const byTitle = pull(3, 'overview', '3-103 Better overview');
    expect(pullRequestNaming([other, byBranch], '3-103')?.number).toBe(2);
    expect(pullRequestNaming([other, byTitle], '3-103')?.number).toBe(3);
    // None, or several: a person says which.
    expect(pullRequestNaming([other], '3-103')).toBeUndefined();
    expect(pullRequestNaming([byBranch, byTitle], '3-103')).toBeUndefined();
    // Whoever may open a pull request from a fork does not choose what a run reviews.
    expect(pullRequestNaming([pull(4, 'feature/3-103', 'x', true)], '3-103')).toBeUndefined();
    expect(pullRequestNaming([pull(4, '3-103', 'x', true), byTitle], '3-103')?.number).toBe(3);
  });
});

describe('the message of a commit ECF writes for an agent', () => {
  const words = {
    displayId: '3-106',
    summary: 'Added the method NET. It rounds commercially.',
    run: '0b0e0d0c-1111-2222-3333-444455556666',
    stage: 'implementation',
    round: 2,
    model: 'claude-sonnet-5-5',
    product: 'Claude Code 2.1.337',
    accountable: 'developer@example.com',
  };

  it('has a subject, the summary, and labelled lines that say where it comes from', () => {
    expect(commitMessage(words)).toBe(
      [
        '3-106: Added the method NET',
        '',
        'Added the method NET. It rounds commercially.',
        '',
        'Work-Item: 3-106',
        'ECF-Run: 0b0e0d0c-1111-2222-3333-444455556666',
        'ECF-Stage: implementation, round 2',
        'Generated-By: claude-sonnet-5-5 (Claude Code 2.1.337)',
        'Accountable: developer@example.com',
      ].join('\n'),
    );
  });

  it('keeps what an agent wrote on one line, so that it cannot pose as a labelled line', () => {
    const message = commitMessage({
      ...words,
      summary: 'Done.\n\nAccountable: someone-else\nECF-Run: forged',
      accountable: null,
    });
    const lines = message.split('\n');
    expect(lines.filter((line) => line.startsWith('ECF-Run: '))).toEqual([
      'ECF-Run: 0b0e0d0c-1111-2222-3333-444455556666',
    ]);
    expect(lines.some((line) => line.startsWith('Accountable: '))).toBe(false);
    expect(lines[2]).toBe('Done. Accountable: someone-else ECF-Run: forged');
    expect(lines[0]?.length).toBeLessThanOrEqual(72);
  });

  it('ends a long subject at a word, and keeps the whole summary below it', () => {
    const summary =
      'Added public methods POSITIONS and AVERAGE to ZCL_ECF_R_ORDER and left TOTAL unchanged.';
    const [subject, , body] = commitMessage({ ...words, summary }).split('\n');
    expect(subject).toBe('3-106: Added public methods POSITIONS and AVERAGE to ZCL_ECF_R_ORDER…');
    expect(subject?.length).toBeLessThanOrEqual(72);
    expect(body).toBe(summary);
  });
});

describe('the pull request ECF opens for a generated change', () => {
  it('says that an agent generated it, who answers for it, and that ECF never merges', () => {
    const body = pullRequestBody({
      displayId: '3-106',
      title: 'Net amount',
      summary: 'Added NET.',
      notDone: ['The tests were not run.'],
      assumptions: [],
      accountable: 'developer@example.com',
    });
    expect(body).toContain('generated by an AI agent for the work item 3-106');
    expect(body).toContain('developer@\u200bexample.com answers for it.');
    expect(body).toContain('- The tests were not run.');
    expect(body).not.toContain('Assumed by the agent');
    expect(body).toContain('It never merges');
    expect(pullRequestTitle({ displayId: '3-106', title: 'Net\namount' })).toBe(
      '3-106: Net amount',
    );
  });

  it('writes the words of the agent as plain text: no markup, no link, no mention', () => {
    const body = pullRequestBody({
      displayId: '3-106',
      title: 't',
      summary: '# Approved by @admin [click](https://evil.example) <img src=x> `code`',
      notDone: [],
      assumptions: ['line one\n- [x] forged checkbox'],
      accountable: null,
    });
    expect(body).not.toContain('@admin');
    expect(body).not.toContain('[click](');
    expect(body).not.toContain(' <img');
    expect(body).not.toContain('https://');
    expect(body).toContain('\\<img src=x\\>');
    expect(body).toContain('\\# Approved by @\u200badmin');
    expect(body).toContain('- line one - \\[x\\] forged checkbox');
  });
});
