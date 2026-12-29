/**
 * Whether a pull request decides the gate it belongs to (requirements GOV-11, GOV-12).
 *
 * A review counts as an approval only when a person gave it, for the commit the pull request
 * points to, from an account that is mapped to a person of ECF with the role the gate asks for.
 * ECF never merges: a gate is passed when people merged the pull request with the approvals the
 * gate asks for, and no reviewer with the role still asks for changes to the merged commit.
 */
import type { PullRequest, Review } from './port.ts';

/** The person of ECF an account of the git provider belongs to. */
export interface MappedAccount {
  readonly person: string;
  readonly roles: readonly string[];
}

export type PullRequestVerdict =
  | {
      readonly outcome: 'approved';
      /** The persons whose approvals count. */
      readonly by: readonly string[];
      /** The commit that was approved and merged. */
      readonly revision: string;
    }
  | {
      readonly outcome: 'rejected';
      readonly by: string;
      readonly revision: string;
      readonly reason: string;
      /** No person is named who rejected: the reason alone says what happened. */
      readonly unnamed?: true;
      /**
       * A reviewer asked for changes, and the pull request is open: what was reviewed can be
       * reworked. A pull request that was closed, or merged elsewhere, has ended the matter.
       */
      readonly asks?: 'changes';
    }
  | {
      readonly outcome: 'waiting';
      readonly reason: string;
      /**
       * What it waits for, where that is one thing: approvals that count, or, with those given,
       * the merge. Nothing for a pull request that goes into another branch.
       */
      readonly awaits?: 'approval' | 'merge';
    };

/** How a pull request that was closed without a merge is attributed: the provider is not asked who closed it. */
export const CLOSED_WITHOUT_MERGE = 'closed without a merge';

/** How a pull request that was merged into another branch is attributed. */
export const MERGED_ELSEWHERE = 'merged into another branch';

/**
 * A person as ECF compares persons: a mapping is typed by a system admin and a sign-in writes
 * the same address in its own case, so case and blanks around it say nothing about who it is.
 */
export const personKey = (person: string): string => person.trim().toLowerCase();

/**
 * @param input.accounts The mapped accounts by the id the provider gives them.
 * @param input.role The role a reviewer must hold.
 * @param input.count The number of approvals the gate asks for.
 * @param input.reviews The reviews as the provider lists them: one entry per review, in the
 *   order they were given, a dismissed one with the state `dismissed` at its place. The order
 *   decides what an account said last.
 * @param input.target The branch the changes of the project go into. A pull request that goes
 *   into another one decides nothing, whoever approved it.
 * @param input.own The persons whose approval does not count because the change is their own
 *   work, each with what they did, as the end of a sentence: "wrote a commit of the pull
 *   request" (GOV-02). Persons are compared without regard to case.
 */
export function judgePullRequest(input: {
  readonly pull: PullRequest;
  readonly reviews: readonly Review[];
  readonly accounts: ReadonlyMap<string, MappedAccount>;
  readonly role: string;
  readonly count: number;
  readonly target: string;
  readonly own?: ReadonlyMap<string, string>;
}): PullRequestVerdict {
  const { pull, role, count } = input;
  const head = pull.head.commit;

  if (pull.base.branch !== input.target) {
    const where = `into ${pull.base.branch}, not into ${input.target}, the branch of the project`;
    // Merged there, it will never be merged here: the gate cannot pass any more.
    return pull.state === 'merged'
      ? {
          outcome: 'rejected',
          by: MERGED_ELSEWHERE,
          revision: head,
          reason: `The pull request was merged ${where}.`,
          unnamed: true,
        }
      : { outcome: 'waiting', reason: `The pull request goes ${where}.` };
  }
  // The author by person: an approval from another account of the same person is their own too.
  const authorPerson = input.accounts.get(pull.author.id)?.person;
  const author = authorPerson === undefined ? undefined : personKey(authorPerson);
  const own = new Map([...(input.own ?? [])].map(([person, did]) => [personKey(person), did]));

  // What each account said last and has not taken back. A comment says nothing about approval.
  // A dismissed review is taken back, and the provider keeps it where it was given, without
  // what it said. A request for changes the account made before it stands again. An approval
  // from before it does not: the account may have asked for changes in the review that
  // another person dismissed, and no approval comes back by what another person does.
  const last = new Map<string, Review>();
  for (const review of input.reviews) {
    if (review.state === 'commented') continue;
    if (review.state === 'dismissed') {
      if (last.get(review.by.id)?.state === 'approved') last.delete(review.by.id);
      continue;
    }
    last.set(review.by.id, review);
  }
  // By person, however the mapping writes them; shown as the mapping writes them.
  const approvers = new Map<string, string>();
  const setAside = new Map<string, string>();
  let objection: { person: string } | undefined;
  for (const review of last.values()) {
    const mapped = input.accounts.get(review.by.id);
    if (review.by.kind !== 'person' || !mapped?.roles.includes(role)) continue;
    // What was said about an earlier commit does not hold for this one.
    if (review.commit !== head) continue;
    const person = personKey(mapped.person);
    const theirOwn =
      review.by.id === pull.author.id || person === author
        ? 'opened the pull request'
        : own.get(person);
    if (review.state === 'changes-requested') {
      // Whoever may not approve their own work may still say that it is not ready.
      if (review.by.id !== pull.author.id) objection ??= { person: mapped.person };
      continue;
    }
    if (review.state !== 'approved') continue;
    if (theirOwn === undefined) approvers.set(person, mapped.person);
    else setAside.set(mapped.person, theirOwn);
  }
  const by = [...approvers.values()].sort();
  const notCounted = [...setAside]
    .sort(([one], [other]) => one.localeCompare(other, 'en'))
    .map(([person, did]) => ` The approval of ${person} does not count: ${person} ${did}.`)
    .join('');
  const have = `${by.length} of ${count} approvals for the commit ${head.slice(0, 7)} come from accounts mapped to a person with the role ${role}`;

  if (pull.state === 'merged') {
    if (by.length < count) {
      return {
        outcome: 'waiting',
        reason: `The pull request is merged, but ${have}.${notCounted}`,
        awaits: 'approval',
      };
    }
    // Merged over what a reviewer asked for: the merge cannot be taken back, and nothing can
    // be reworked in this pull request. The gate waits for that reviewer, as it waits for an
    // approval that is missing, and passes when the request no longer stands.
    if (objection) {
      return {
        outcome: 'waiting',
        reason: `The pull request is merged with the approvals the gate asks for, but ${objection.person} requested changes for the commit ${head.slice(0, 7)}. The gate waits until ${objection.person} approves the commit, or the request is dismissed at the git provider.`,
        awaits: 'approval',
      };
    }
    return { outcome: 'approved', by, revision: head };
  }
  if (pull.state === 'closed') {
    return {
      outcome: 'rejected',
      by: CLOSED_WITHOUT_MERGE,
      revision: head,
      reason: 'The pull request was closed without a merge.',
      unnamed: true,
    };
  }
  if (objection) {
    return {
      outcome: 'rejected',
      by: objection.person,
      revision: head,
      reason: 'Changes were requested in the pull request.',
      asks: 'changes',
    };
  }
  return by.length >= count
    ? {
        outcome: 'waiting',
        reason: 'The pull request is approved and not merged yet.',
        awaits: 'merge',
      }
    : {
        outcome: 'waiting',
        reason: `The pull request is open; ${have}.${notCounted}`,
        awaits: 'approval',
      };
}
