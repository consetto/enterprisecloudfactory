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
  judgePullRequest({
    pull: pull(state),
    reviews,
    accounts,
    role: 'Reviewer',
    count,
    target: 'main',
  });

/** The review as the provider shows it once it was dismissed: the same entry, in its place. */
const dismissed = (given: Review): Review => ({ ...given, state: 'dismissed' });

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
      awaits: 'approval',
    });
    expect(judge('open', [review('1', 'approved')])).toEqual({
      outcome: 'waiting',
      reason: 'The pull request is approved and not merged yet.',
      awaits: 'merge',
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
      awaits: 'approval',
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
      target: 'main',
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
      target: 'main',
    });
    expect(own).toEqual({
      outcome: 'waiting',
      reason: `The pull request is merged, but 0 of 1 approvals for the commit ${HEAD.slice(0, 7)} come from accounts mapped to a person with the role Reviewer. The approval of anna@example.com does not count: anna@example.com opened the pull request.`,
      awaits: 'approval',
    });
  });

  it('does not count the approval of a person whose own work the change is', () => {
    // ECF opened the pull request; Ben pushed a commit to it, and approves that commit.
    const own = new Map([['ben@example.com', 'wrote a commit of the pull request']]);
    const input = {
      pull: pull('merged'),
      accounts,
      role: 'Reviewer',
      count: 1,
      target: 'main',
      own,
    };
    expect(judgePullRequest({ ...input, reviews: [review('2', 'approved')] })).toEqual({
      outcome: 'waiting',
      reason: `The pull request is merged, but 0 of 1 approvals for the commit ${HEAD.slice(0, 7)} come from accounts mapped to a person with the role Reviewer. The approval of ben@example.com does not count: ben@example.com wrote a commit of the pull request.`,
      awaits: 'approval',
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
    // The branch of the project is always said: without it nothing could be decided.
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
      unnamed: true,
    });
    expect(judgePullRequest({ ...input, pull: pull('merged'), target: 'main' }).outcome).toBe(
      'approved',
    );
  });

  it('compares persons without regard to case and to blanks around them', () => {
    // The mapping was typed by hand; the sign-in writes the same address in its own case.
    const typed = new Map<string, MappedAccount>([
      ['1', { person: ' Anna@Example.com ', roles: ['Reviewer'] }],
      ['4', { person: 'anna@example.com', roles: ['Reviewer'] }],
      ['2', { person: 'Ben@Example.com', roles: ['Reviewer'] }],
    ]);
    const input = { pull: pull('merged'), role: 'Reviewer', target: 'main', accounts: typed };
    // Ben started the stage: his approval is his own work, however his mapping is written.
    const own = new Map([['ben@example.com', 'started the stage "approval" of the run']]);
    expect(
      judgePullRequest({ ...input, count: 1, own, reviews: [review('2', 'approved')] }).outcome,
    ).toBe('waiting');
    // Two accounts of Anna, written differently, are one person.
    expect(
      judgePullRequest({
        ...input,
        count: 2,
        reviews: [review('1', 'approved'), review('4', 'approved')],
      }).outcome,
    ).toBe('waiting');
    // And an author is the same person under both of them.
    expect(
      judgePullRequest({
        ...input,
        count: 1,
        pull: { ...pull('merged'), author: { id: '4', login: 'anna', kind: 'person' } },
        reviews: [review('1', 'approved')],
      }).outcome,
    ).toBe('waiting');
  });

  it('takes what an account said last: an approval taken back, or given after an objection', () => {
    // A dismissed review stays one entry, where it was given: nothing is left of the approval.
    expect(judge('merged', [dismissed(review('1', 'approved'))])).toMatchObject({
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

  it('lets a request for changes stand again when the later review is dismissed, and no approval', () => {
    // Approved, then asked for changes, and that request was dismissed: no approval comes back
    // by what another person does.
    expect(
      judge('merged', [review('1', 'approved'), dismissed(review('1', 'changes-requested'))]),
    ).toMatchObject({ outcome: 'waiting', awaits: 'approval' });
    // The account approves again: that counts.
    expect(
      judge('merged', [
        review('1', 'approved'),
        dismissed(review('1', 'changes-requested')),
        review('1', 'approved'),
      ]),
    ).toEqual({ outcome: 'approved', by: ['anna@example.com'], revision: HEAD });
    // Asked for changes, then approved, and that approval was dismissed: the request stands.
    expect(
      judge('open', [review('2', 'changes-requested'), dismissed(review('2', 'approved'))]),
    ).toMatchObject({ outcome: 'rejected', by: 'ben@example.com', asks: 'changes' });
    // What stands again holds for its commit only.
    expect(
      judge('open', [review('2', 'changes-requested', OLD), dismissed(review('2', 'approved'))])
        .outcome,
    ).toBe('waiting');
    // The dismissed review of one account takes nothing from what another account said.
    expect(judge('merged', [review('1', 'approved'), dismissed(review('2', 'approved'))])).toEqual({
      outcome: 'approved',
      by: ['anna@example.com'],
      revision: HEAD,
    });
  });

  it('is rejected by a person with the role who asks for changes to this commit', () => {
    expect(judge('open', [review('2', 'changes-requested')])).toEqual({
      outcome: 'rejected',
      by: 'ben@example.com',
      revision: HEAD,
      reason: 'Changes were requested in the pull request.',
      // The pull request is open: what was reviewed can be reworked, where the gate says so.
      asks: 'changes',
    });
    // Asked for an earlier commit, or by someone without the role: the gate goes on waiting.
    expect(judge('open', [review('2', 'changes-requested', OLD)]).outcome).toBe('waiting');
    expect(judge('open', [review('3', 'changes-requested')]).outcome).toBe('waiting');
  });

  it('waits when it was merged over what another reviewer asked for, until that request no longer stands', () => {
    // The merge has happened and the approvals are there, but a reviewer asked for changes to
    // this commit: the gate waits for that reviewer, and says for whom.
    const merged = judge('merged', [review('1', 'approved'), review('2', 'changes-requested')]);
    expect(merged).toEqual({
      outcome: 'waiting',
      reason: `The pull request is merged with the approvals the gate asks for, but ben@example.com requested changes for the commit ${HEAD.slice(0, 7)}. The gate waits until ben@example.com approves the commit, or the request is dismissed at the git provider.`,
      awaits: 'approval',
    });
    // The reviewer approves after all, or the request is dismissed: the gate passes.
    expect(
      judge('merged', [
        review('1', 'approved'),
        review('2', 'changes-requested'),
        review('2', 'approved'),
      ]),
    ).toEqual({ outcome: 'approved', by: ['anna@example.com', 'ben@example.com'], revision: HEAD });
    expect(
      judge('merged', [review('1', 'approved'), dismissed(review('2', 'changes-requested'))]),
    ).toEqual({ outcome: 'approved', by: ['anna@example.com'], revision: HEAD });
    // A request for changes to an earlier commit holds nothing up.
    expect(
      judge('merged', [review('1', 'approved'), review('2', 'changes-requested', OLD)]),
    ).toMatchObject({ outcome: 'approved' });
    // Open, the same reviews reject it.
    expect(
      judge('open', [review('1', 'approved'), review('2', 'changes-requested')]),
    ).toMatchObject({ outcome: 'rejected', by: 'ben@example.com' });
    // Merged without the approvals, the request for changes is not what it waits for.
    expect(judge('merged', [review('2', 'changes-requested')])).toMatchObject({
      outcome: 'waiting',
      awaits: 'approval',
    });
  });

  it('does not take a request for changes of the account that opened it for an objection', () => {
    const byAnna = (reviews: Review[]) =>
      judgePullRequest({
        pull: { ...pull('open'), author: { id: '1', login: 'anna', kind: 'person' } },
        reviews,
        accounts,
        role: 'Reviewer',
        count: 1,
        target: 'main',
      });
    // An author cannot review their own pull request; what the provider lists all the same
    // stops nothing.
    expect(byAnna([review('1', 'changes-requested')])).toMatchObject({
      outcome: 'waiting',
      awaits: 'approval',
    });
    // Whoever may not approve their own work may still say that it is not ready: the same
    // person with another account, and a person who wrote a commit of the pull request.
    expect(byAnna([review('4', 'changes-requested')])).toMatchObject({
      outcome: 'rejected',
      by: 'anna@example.com',
    });
    expect(
      judgePullRequest({
        pull: pull('open'),
        reviews: [review('2', 'changes-requested')],
        accounts,
        role: 'Reviewer',
        count: 1,
        target: 'main',
        own: new Map([['ben@example.com', 'wrote a commit of the pull request']]),
      }),
    ).toMatchObject({ outcome: 'rejected', by: 'ben@example.com' });
  });

  it('goes by the order in which the reviews are listed, not by the times they carry', () => {
    // The provider lists reviews in the order they were given. A time on a review is when it
    // was submitted, and is not what decides.
    const approval = review('1', 'approved');
    const request = review('1', 'changes-requested');
    expect(judge('open', [approval, request])).toMatchObject({ outcome: 'rejected' });
    expect(judge('open', [request, approval])).toMatchObject({
      outcome: 'waiting',
      awaits: 'merge',
    });
  });

  it('is rejected when it is closed without a merge', () => {
    expect(judge('closed', [review('1', 'approved')])).toEqual({
      outcome: 'rejected',
      by: CLOSED_WITHOUT_MERGE,
      revision: HEAD,
      reason: 'The pull request was closed without a merge.',
      unnamed: true,
    });
    // Closed after changes were asked for: the matter is ended, nothing is reworked.
    expect(judge('closed', [review('2', 'changes-requested')])).toEqual({
      outcome: 'rejected',
      by: CLOSED_WITHOUT_MERGE,
      revision: HEAD,
      reason: 'The pull request was closed without a merge.',
      unnamed: true,
    });
  });
});
