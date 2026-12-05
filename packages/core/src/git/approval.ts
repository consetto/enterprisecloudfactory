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

/**
 * @param input.accounts The mapped accounts by the id the provider gives them.
 * @param input.role The role an approver must hold.
 * @param input.count The number of approvals the gate asks for.
 */
export function judgePullRequest(input: {
  readonly pull: PullRequest;
  readonly reviews: readonly Review[];
  readonly accounts: ReadonlyMap<string, MappedAccount>;
  readonly role: string;
  readonly count: number;
}): PullRequestVerdict {
  const { pull, role, count } = input;
  const head = pull.head.commit;

  // What each account said last. A comment says nothing about approval; a dismissed review is
  // taken back.
  const last = new Map<string, Review>();
  for (const review of input.reviews) {
    if (review.state === 'commented') continue;
    last.set(review.by.id, review);
  }
  const approvers = new Set<string>();
  let objection: { person: string } | undefined;
  for (const review of last.values()) {
    const mapped = input.accounts.get(review.by.id);
    if (review.by.kind !== 'person' || !mapped?.roles.includes(role)) continue;
    // What was said about an earlier commit does not hold for this one.
    if (review.commit !== head || review.by.id === pull.author.id) continue;
    if (review.state === 'approved') approvers.add(mapped.person);
    else if (review.state === 'changes-requested') objection ??= { person: mapped.person };
  }
  const by = [...approvers].sort();
  const have = `${by.length} of ${count} approvals for the commit ${head.slice(0, 7)} come from accounts mapped to a person with the role ${role}`;

  if (pull.state === 'merged') {
    return by.length >= count
      ? { outcome: 'approved', by, revision: head }
      : { outcome: 'waiting', reason: `The pull request is merged, but ${have}.` };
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
        : `The pull request is open; ${have}.`,
  };
}
