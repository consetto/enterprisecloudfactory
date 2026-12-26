/**
 * What reviewers wrote in a pull request when they asked for changes, for the agent that reworks
 * what they reviewed: the design, or the code (requirements SOL-03, COD-02).
 *
 * Only the words of people who may approve at the gate reach an agent: who may not decide on a
 * change does not steer its rework. Their words are material, fenced like all material, and the
 * reviewers are numbered: who they are is nothing an agent needs.
 */
import type { GitAccount, GitRepository, Review } from '@ecf/core';
import cds from '@sap/cds';
import { mappedAccounts } from '../git/repositories.ts';

/** How much of what reviewers wrote an agent is given. */
export interface RemarkLimits {
  /** How many remarks at most. */
  readonly remarks: number;
  /** How long one remark may be, in characters. A longer one is cut, and says so. */
  readonly characters: number;
  /** How long all remarks together may be, in characters. */
  readonly total: number;
}

/** What reviewers wrote about what they sent back. */
export interface Rework {
  /** The commit the reviews were given for. */
  readonly commit: string;
  readonly remarks: readonly {
    readonly reviewer: number;
    readonly path: string | null;
    readonly line: number | null;
    readonly text: string;
  }[];
  /** How many remarks were left out because there were more than ECF gives. */
  readonly more: number;
  /** Whether the provider returned all it holds. */
  readonly complete: boolean;
}

/**
 * The request for changes a stage was entered for, where it was entered for one: the newest
 * decision of the run that rejected at a pull request.
 *
 * @param where.stage The stage whose gate decided.
 * @param where.round The round of that stage the decision was made in, where the caller knows it.
 * @param where.since Only a decision made after this moment, as the database writes it.
 */
export async function changeRequestOf(
  run: string,
  where: { readonly stage?: string; readonly round?: number; readonly since?: string } = {},
): Promise<{ stage: string; round: number; revision: string; time: string } | undefined> {
  const { SELECT } = cds.ql;
  const rows = (await cds.tx(() =>
    SELECT.from('ecf.Decisions')
      .columns('stage', 'round', 'revision', 'time')
      .where({
        run_ID: run,
        channel: 'pull-request',
        outcome: 'rejected',
        ...(where.stage === undefined ? {} : { stage: where.stage }),
        ...(where.round === undefined ? {} : { round: where.round }),
      })
      .orderBy('time desc')
      .limit(1),
  )) as {
    stage: string;
    round: number;
    revision: string | null;
    time: string;
  }[];
  const [decision] = rows;
  if (!decision || decision.revision === null) return undefined;
  if (
    where.since !== undefined &&
    new Date(decision.time).getTime() < new Date(where.since).getTime()
  ) {
    return undefined;
  }
  return { ...decision, revision: decision.revision };
}

/**
 * What each account said last about a pull request and has not taken back, as the gate reads
 * it: a comment says nothing about approval, and a review that was dismissed is taken back, so
 * that what the account said before it stands again.
 */
function standing(reviews: readonly Review[]): Map<string, Review> {
  const last = new Map<string, Review>();
  for (const review of reviews) {
    if (review.state === 'commented' || review.state === 'dismissed') continue;
    last.set(review.by.id, review);
  }
  return last;
}

/**
 * The words of the reviews given for a commit by people who may approve at the gate, where one
 * of them asks for changes and has not taken that back.
 *
 * A request counts as the gate counts it: it is the last thing its account said about the pull
 * request. One that the same reviewer replaced by an approval, or that was dismissed, is no
 * request any more, and its words are not given.
 *
 * @param role The role the gate asks of a reviewer.
 * @param commit The commit that was reviewed.
 * @param what What was reviewed, in words for a reason: "the design", "the change".
 * @returns The remarks; nothing when no request for changes to this commit stands; or, as a
 *   text, why there is nothing to rework from.
 */
export async function remarksOf(
  repository: GitRepository,
  number: number,
  role: string,
  commit: string,
  limits: RemarkLimits,
  what: string,
): Promise<Rework | undefined | string> {
  const accounts = await mappedAccounts();
  const mayApprove = (account: GitAccount) =>
    account.kind === 'person' && accounts.get(account.id)?.roles.includes(role) === true;
  const all = await repository.reviews(number);
  const last = standing(all);
  const asks = [...last.values()].filter(
    (review) =>
      review.state === 'changes-requested' && review.commit === commit && mayApprove(review.by),
  );
  if (asks.length === 0) return undefined;
  // The words that count: of the requests that stand, and of what else people who may approve
  // wrote about this commit. Not of a request its reviewer replaced, and not of a dismissed one.
  const counted = new Set(
    all
      .filter(
        (review) =>
          review.commit === commit &&
          review.state !== 'dismissed' &&
          mayApprove(review.by) &&
          (review.state !== 'changes-requested' || last.get(review.by.id)?.id === review.id),
      )
      .map((review) => review.id),
  );
  const read = await repository.remarks(number);
  const said = read.remarks.filter(
    (remark) => counted.has(remark.review) && mayApprove(remark.by) && remark.text.trim() !== '',
  );
  if (said.length === 0) {
    return `Changes to ${what} were asked for in pull request ${number}, without a word on what to change: there is nothing to rework it from. Once a reviewer has written it in a review of the commit ${commit.slice(0, 10)}, a retry reworks ${what}.`;
  }
  const reviewers = [...new Set(said.map((remark) => remark.by.id))];
  const remarks: Rework['remarks'][number][] = [];
  let used = 0;
  for (const remark of said) {
    if (remarks.length >= limits.remarks) break;
    const text =
      remark.text.length > limits.characters
        ? `${remark.text.slice(0, limits.characters)}\n[cut: ${remark.text.length - limits.characters} more characters]`
        : remark.text;
    // All of a remark or none of it: half a sentence of a reviewer says something else.
    if (used + text.length > limits.total) break;
    used += text.length;
    remarks.push({
      reviewer: reviewers.indexOf(remark.by.id) + 1,
      path: remark.path,
      line: remark.line,
      text,
    });
  }
  return {
    commit,
    remarks,
    more: said.length - remarks.length,
    complete: read.complete,
  };
}

/**
 * The remarks as an agent reads them: who, where, and what was said.
 *
 * @param whole What a remark without a file is about: "the design as a whole".
 * @param quote The line a remark stands at, as the reviewed commit has it, where the caller
 *   can tell it. The port does not say which side of a difference a remark stands at, so a
 *   caller quotes only where every line of the file is a line of the reviewed commit.
 */
export function remarksText(
  rework: Rework,
  whole: string,
  quote: (path: string, line: number) => string | undefined = () => undefined,
): string {
  return rework.remarks
    .map((remark) => {
      let where = `about ${whole}`;
      if (remark.path !== null) {
        const quoted = remark.line === null ? undefined : quote(remark.path, remark.line)?.trim();
        where =
          remark.line === null
            ? `about the file ${remark.path}`
            : `at line ${remark.line} of ${remark.path}${quoted ? `, which reads "${quoted.slice(0, 300)}"` : ''}`;
      }
      return `Reviewer ${remark.reviewer}, ${where}:\n${remark.text}`;
    })
    .join('\n\n');
}
