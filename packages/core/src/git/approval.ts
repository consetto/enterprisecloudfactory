/**
 * Whether a pull request decides the gate it belongs to (requirements GOV-11, GOV-12).
 *
 * A review counts as an approval only when a person gave it, for the commit the pull request
 * points to, from an account that is mapped to a person of ECF with the role the gate asks for.
 * ECF never merges: a gate is passed when people merged the pull request with the approvals the
 * gate asks for.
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
    }
  | { readonly outcome: 'waiting'; readonly reason: string };

/** How a pull request that was closed without a merge is attributed: the provider is not asked who closed it. */
export const CLOSED_WITHOUT_MERGE = 'closed without a merge';

/** How a pull request that was merged into another branch is attributed. */
export const MERGED_ELSEWHERE = 'merged into another branch';

/**
 * @param input.accounts The mapped accounts by the id the provider gives them.
 * @param input.role The role a reviewer must hold.
 * @param input.count The number of approvals the gate asks for.
 * @param input.target The branch the changes of the project go into. A pull request that goes
 *   into another one decides nothing, whoever approved it.
 * @param input.own The persons whose approval does not count because the change is their own
 *   work, each with what they did, as the end of a sentence: "wrote a commit of the pull
 *   request" (GOV-02).
 */
export function judgePullRequest(input: {
  readonly pull: PullRequest;
  readonly reviews: readonly Review[];
  readonly accounts: ReadonlyMap<string, MappedAccount>;
  readonly role: string;
  readonly count: number;
  readonly target?: string;
  readonly own?: ReadonlyMap<string, string>;
}): PullRequestVerdict {
  const { pull, role, count } = input;
  const head = pull.head.commit;

  if (input.target !== undefined && pull.base.branch !== input.target) {
    const where = `into ${pull.base.branch}, not into ${input.target}, the branch of the project`;
    // Merged there, it will never be merged here: the gate cannot pass any more.
    return pull.state === 'merged'
      ? {
          outcome: 'rejected',
          by: MERGED_ELSEWHERE,
          revision: head,
          reason: `The pull request was merged ${where}.`,
        }
      : { outcome: 'waiting', reason: `The pull request goes ${where}.` };
  }
  // The author by person: an approval from another account of the same person is their own too.
  const author = input.accounts.get(pull.author.id)?.person;

  // What each account said last. A comment says nothing about approval; a dismissed review is
  // taken back.
  const last = new Map<string, Review>();
  for (const review of input.reviews) {
    if (review.state === 'commented') continue;
    last.set(review.by.id, review);
  }
  const approvers = new Set<string>();
  const setAside = new Map<string, string>();
  let objection: { person: string } | undefined;
  for (const review of last.values()) {
    const mapped = input.accounts.get(review.by.id);
    if (review.by.kind !== 'person' || !mapped?.roles.includes(role)) continue;
    // What was said about an earlier commit does not hold for this one.
    if (review.commit !== head) continue;
    const theirOwn =
      review.by.id === pull.author.id || mapped.person === author
        ? 'opened the pull request'
        : input.own?.get(mapped.person);
    if (review.state === 'changes-requested') {
      // Whoever may not approve their own work may still say that it is not ready.
      if (review.by.id !== pull.author.id) objection ??= { person: mapped.person };
      continue;
    }
    if (review.state !== 'approved') continue;
    if (theirOwn === undefined) approvers.add(mapped.person);
    else setAside.set(mapped.person, theirOwn);
  }
  const by = [...approvers].sort();
  const notCounted = [...setAside]
    .sort(([one], [other]) => one.localeCompare(other, 'en'))
    .map(([person, did]) => ` The approval of ${person} does not count: ${person} ${did}.`)
    .join('');
  const have = `${by.length} of ${count} approvals for the commit ${head.slice(0, 7)} come from accounts mapped to a person with the role ${role}`;

  if (pull.state === 'merged') {
    return by.length >= count
      ? { outcome: 'approved', by, revision: head }
      : { outcome: 'waiting', reason: `The pull request is merged, but ${have}.${notCounted}` };
  }
  if (pull.state === 'closed') {
    return {
      outcome: 'rejected',
      by: CLOSED_WITHOUT_MERGE,
      revision: head,
      reason: 'The pull request was closed without a merge.',
    };
  }
  if (objection) {
    return {
      outcome: 'rejected',
      by: objection.person,
      revision: head,
      reason: 'Changes were requested in the pull request.',
    };
  }
  return {
    outcome: 'waiting',
    reason:
      by.length >= count
        ? 'The pull request is approved and not merged yet.'
        : `The pull request is open; ${have}.${notCounted}`,
  };
}
