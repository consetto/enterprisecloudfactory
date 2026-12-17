import { describe, expect, it } from 'vitest';
import {
  CLOSED_WITHOUT_MERGE,
  judgePullRequest,
  type MappedAccount,
  type PullRequest,
  type Review,
} from '../src/index.ts';

const HEAD = 'b1e2d3c4f5a6978877665544332211ffeeddccbb';
const OLD = '603a6d1f0c8e4d2a9b7c5e3f1a0b9c8d7e6f5a4b';
const ECF = { id: '4711', login: 'ecf[bot]', kind: 'program' as const };

const pull = (state: PullRequest['state'] = 'open'): PullRequest => ({
  number: 12,
  title: 'Promotions',
  state,
  draft: false,
  head: { branch: 'ecf/3-49', commit: HEAD },
  base: { branch: 'main' },
  author: ECF,
  fromFork: false,
  mergedAt: state === 'merged' ? '2026-12-04T12:00:00Z' : null,
  url: 'https://git.example.com/pull/12',
});

let at = 0;
const review = (
  account: string,
  state: Review['state'],
  commit = HEAD,
  kind: 'person' | 'program' = 'person',
): Review => {
  at += 1;
  return {
    id: String(at),
    by: { id: account, login: `login-${account}`, kind },
    state,
    commit,
    at: `2026-12-04T11:00:${String(at).padStart(2, '0')}Z`,
  };
};

const accounts = new Map<string, MappedAccount>([
  ['1', { person: 'anna@example.com', roles: ['Reviewer'] }],
  ['2', { person: 'ben@example.com', roles: ['Reviewer', 'Developer'] }],
  ['3', { person: 'carl@example.com', roles: ['Developer'] }],
  // A second account of the same person.
  ['4', { person: 'anna@example.com', roles: ['Reviewer'] }],
]);

const judge = (state: PullRequest['state'], reviews: Review[], count = 1) =>
  judgePullRequest({ pull: pull(state), reviews, accounts, role: 'Reviewer', count });

describe('a pull request at a gate', () => {
  it('passes the gate when it is merged with the approvals of mapped persons for the merged commit', () => {
    expect(judge('merged', [review('2', 'approved'), review('1', 'approved')], 2)).toEqual({
      outcome: 'approved',
      by: ['anna@example.com', 'ben@example.com'],
      revision: HEAD,
    });
  });

  it('waits while it is open, also when it is approved: people merge', () => {
    expect(judge('open', [])).toEqual({
      outcome: 'waiting',
      reason:
        'The pull request is open; 0 of 1 approvals for the commit b1e2d3c come from accounts mapped to a person with the role Reviewer.',
    });
    expect(judge('open', [review('1', 'approved')])).toEqual({
      outcome: 'waiting',
      reason: 'The pull request is approved and not merged yet.',
    });
  });

  it('does not count an approval for an earlier commit', () => {
    expect(judge('merged', [review('1', 'approved', OLD)])).toMatchObject({ outcome: 'waiting' });
  });

  it('does not count an account that is not mapped, lacks the role, or is a program', () => {
    const verdict = judge('merged', [
      review('9', 'approved'),
      review('3', 'approved'),
      review('1', 'approved', HEAD, 'program'),
    ]);
    expect(verdict).toEqual({
      outcome: 'waiting',
      reason:
        'The pull request is merged, but 0 of 1 approvals for the commit b1e2d3c come from accounts mapped to a person with the role Reviewer.',
    });
  });

  it('counts a person once, whatever the number of their accounts', () => {
    expect(judge('merged', [review('1', 'approved'), review('4', 'approved')], 2)).toMatchObject({
      outcome: 'waiting',
    });
  });

  it('does not count the approval of the author', () => {
    const own = judgePullRequest({
      pull: { ...pull('merged'), author: { id: '1', login: 'anna', kind: 'person' } },
      reviews: [review('1', 'approved')],
      accounts,
      role: 'Reviewer',
      count: 1,
    });
    expect(own.outcome).toBe('waiting');
  });

  it('does not count an approval from another account of the author', () => {
    // Anna opened it with one account and approves with her other one.
    const own = judgePullRequest({
      pull: { ...pull('merged'), author: { id: '1', login: 'anna', kind: 'person' } },
      reviews: [review('4', 'approved')],
      accounts,
      role: 'Reviewer',
      count: 1,
    });
    expect(own).toEqual({
      outcome: 'waiting',
      reason: `The pull request is merged, but 0 of 1 approvals for the commit ${HEAD.slice(0, 7)} come from accounts mapped to a person with the role Reviewer. The approval of anna@example.com does not count: anna@example.com opened the pull request.`,
    });
  });

  it('does not count the approval of a person whose own work the change is', () => {
    // ECF opened the pull request; Ben pushed a commit to it, and approves that commit.
    const own = new Map([['ben@example.com', 'wrote a commit of the pull request']]);
    const input = { pull: pull('merged'), accounts, role: 'Reviewer', count: 1, own };
    expect(judgePullRequest({ ...input, reviews: [review('2', 'approved')] })).toEqual({
      outcome: 'waiting',
      reason: `The pull request is merged, but 0 of 1 approvals for the commit ${HEAD.slice(0, 7)} come from accounts mapped to a person with the role Reviewer. The approval of ben@example.com does not count: ben@example.com wrote a commit of the pull request.`,
    });
    // Another person's approval passes the gate, and Ben's is not named among those that count.
    expect(
      judgePullRequest({ ...input, reviews: [review('2', 'approved'), review('1', 'approved')] }),
    ).toEqual({ outcome: 'approved', by: ['anna@example.com'], revision: HEAD });
    // Whoever may not approve their own work may still say that it is not ready.
    expect(
      judgePullRequest({
        ...input,
        pull: pull('open'),
        reviews: [review('2', 'changes-requested')],
      }),
    ).toMatchObject({ outcome: 'rejected', by: 'ben@example.com' });
  });

  it('decides nothing when it goes into another branch than that of the project', () => {
    const input = { reviews: [review('1', 'approved')], accounts, role: 'Reviewer', count: 1 };
    const elsewhere = (state: PullRequest['state']): PullRequest => ({
      ...pull(state),
      base: { branch: 'scratch' },
    });
    expect(judgePullRequest({ ...input, pull: elsewhere('open'), target: 'main' })).toEqual({
      outcome: 'waiting',
      reason: 'The pull request goes into scratch, not into main, the branch of the project.',
    });
    // Merged there, the change did not reach the branch: the gate cannot pass any more.
    expect(judgePullRequest({ ...input, pull: elsewhere('merged'), target: 'main' })).toEqual({
      outcome: 'rejected',
      by: 'merged into another branch',
      revision: HEAD,
      reason: 'The pull request was merged into scratch, not into main, the branch of the project.',
    });
    expect(judgePullRequest({ ...input, pull: pull('merged'), target: 'main' }).outcome).toBe(
      'approved',
    );
  });

  it('takes what an account said last: an approval taken back, or given after an objection', () => {
    expect(judge('merged', [review('1', 'approved'), review('1', 'dismissed')])).toMatchObject({
      outcome: 'waiting',
    });
    expect(
      judge('merged', [
        review('1', 'changes-requested'),
        review('1', 'commented'),
        review('1', 'approved'),
      ]),
    ).toMatchObject({ outcome: 'approved' });
  });

  it('is rejected by a person with the role who asks for changes to this commit', () => {
    expect(judge('open', [review('2', 'changes-requested')])).toEqual({
      outcome: 'rejected',
      by: 'ben@example.com',
      revision: HEAD,
      reason: 'Changes were requested in the pull request.',
    });
    // Asked for an earlier commit, or by someone without the role: the gate goes on waiting.
    expect(judge('open', [review('2', 'changes-requested', OLD)]).outcome).toBe('waiting');
    expect(judge('open', [review('3', 'changes-requested')]).outcome).toBe('waiting');
  });

  it('is rejected when it is closed without a merge', () => {
    expect(judge('closed', [review('1', 'approved')])).toEqual({
      outcome: 'rejected',
      by: CLOSED_WITHOUT_MERGE,
      revision: HEAD,
      reason: 'The pull request was closed without a merge.',
    });
  });
});
