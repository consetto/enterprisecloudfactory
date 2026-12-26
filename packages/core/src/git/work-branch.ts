/**
 * The branch, the commits and the pull request ECF writes for a work item (requirements COD-01,
 * COD-03, GOV-04).
 *
 * The texts here take words an agent or a work item brought. They are written as plain text on
 * one line each, so that they can neither pose as a labelled line of a commit nor as markup.
 */

import { plainMarkdown } from '../visibility/code-review.ts';

/** The first line of a commit message, as git tools show it without cutting. */
const SUBJECT_LENGTH = 72;
/** Longest name of a branch ECF creates. */
const MAX_BRANCH = 80;
/** Longest part of that name the display id of a work item may take. */
const MAX_BRANCH_ID = 40;
const DESIGN_SUFFIX = '-design';

/** A text on one line, without control characters, cut to a length. */
const plain = (text: string, length: number): string =>
  [...text]
    .map((character) => {
      const code = character.charCodeAt(0);
      return code < 32 || code === 127 ? ' ' : character;
    })
    .join('')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, length)
    .trim();

/**
 * Words of an agent as a git provider reads a commit message: nothing in them names an account,
 * an issue or an address. A provider notifies the account a message names with `@`, and closes
 * the issue a message names after a word like "fixes" once the commit reaches the main branch.
 */
const unlinked = (text: string): string =>
  text
    .replace(/@(?=\w)/g, '@\u200B')
    .replace(/#(?=\d)/g, '#\u200B')
    .replace(/:\/\//g, ':\u200B//');

/**
 * The branch of a work item: `ecf/<display id>-<short title>`, in the letters every git provider
 * takes.
 *
 * @param limit The longest name: for a branch that gets an ending of its own.
 */
export function workBranch(displayId: string, title: string, limit = MAX_BRANCH): string {
  const part = (text: string) =>
    text
      .normalize('NFKD')
      .replace(/\p{M}+/gu, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
  const id = part(displayId).slice(0, MAX_BRANCH_ID).replace(/-+$/, '') || 'work-item';
  const words = part(title).split('-').filter(Boolean);
  let name = `ecf/${id}`;
  for (const word of words) {
    if (`${name}-${word}`.length > limit) break;
    name = `${name}-${word}`;
  }
  return name;
}

/**
 * Whether a text, the branch or the title of a pull request, names a work item by its display
 * id: `3-103` in `feature/3-103-overview` or in "3-103: Better overview". The id stands by
 * itself: `13-103` and `3-1035` name other work items.
 */
export function namesWorkItem(text: string, displayId: string): boolean {
  const id = displayId.trim().toLowerCase();
  if (id === '') return false;
  const words = text.toLowerCase();
  for (let at = words.indexOf(id); at >= 0; at = words.indexOf(id, at + 1)) {
    const before = words[at - 1] ?? '';
    const after = words[at + id.length] ?? '';
    if (!/[\p{L}\p{N}]/u.test(before) && !/\p{N}/u.test(after)) return true;
  }
  return false;
}

/**
 * The pull request of a work item among the open ones of a repository: the one that names it in
 * its branch or its title and comes from a branch of the repository itself. Nothing when none
 * does or several do: then a person says which.
 */
export function pullRequestNaming<
  P extends {
    readonly title: string;
    readonly head: { readonly branch: string };
    readonly fromFork: boolean;
  },
>(pulls: readonly P[], displayId: string): P | undefined {
  const naming = pulls.filter(
    (pull) =>
      !pull.fromFork &&
      (namesWorkItem(pull.head.branch, displayId) || namesWorkItem(pull.title, displayId)),
  );
  return naming.length === 1 ? naming[0] : undefined;
}

export interface CommitWords {
  readonly displayId: string;
  /** What the agent says it changed. */
  readonly summary: string;
  readonly run: string;
  readonly stage: string;
  readonly round: number;
  readonly model: string;
  /** The agent product with its version. */
  readonly product: string;
  /** The person who answers for the change (GOV-04). */
  readonly accountable: string | null;
}

/**
 * The message of a commit ECF writes for an agent: a subject, the agent's summary, and labelled
 * lines that say where the commit comes from.
 */
export function commitMessage(words: CommitWords): string {
  const summary = unlinked(plain(words.summary, 600));
  const first = /^(.*?[.!?])(\s|$)/.exec(summary)?.[1] ?? summary;
  const whole = plain(`${words.displayId}: ${first}`, 400).replace(/[.:;,\s]+$/, '');
  // A subject that is too long ends at a word, and says that it goes on.
  const subject =
    whole.length <= SUBJECT_LENGTH
      ? whole
      : `${whole.slice(0, SUBJECT_LENGTH - 1).replace(/\s+\S*$/, '')}…`;
  return [
    subject,
    '',
    summary,
    '',
    `Work-Item: ${plain(words.displayId, 60)}`,
    `ECF-Run: ${plain(words.run, 60)}`,
    `ECF-Stage: ${plain(words.stage, 60)}, round ${words.round}`,
    `Generated-By: ${plain(words.model, 80)} (${plain(words.product, 60)})`,
    ...(words.accountable ? [`Accountable: ${plain(words.accountable, 120)}`] : []),
  ].join('\n');
}

export interface PullRequestWords {
  readonly displayId: string;
  /** The title of the work item. */
  readonly title: string;
  readonly summary: string;
  readonly notDone: readonly string[];
  readonly assumptions: readonly string[];
  readonly accountable: string | null;
}

/** Text of an agent or a work item inside Markdown: nothing in it is markup, a link or a mention. */
const inert = (text: string, length: number): string => plainMarkdown(plain(text, length));

export function pullRequestTitle(words: Pick<PullRequestWords, 'displayId' | 'title'>): string {
  return plain(`${words.displayId}: ${words.title}`, 120);
}

/** The description of the pull request ECF opens for a generated change, in Markdown. */
export function pullRequestBody(words: PullRequestWords): string {
  const items = (entries: readonly string[]) =>
    entries.slice(0, 30).map((entry) => `- ${inert(entry, 500)}`);
  return [
    `This change was generated by an AI agent for the work item ${inert(words.displayId, 60)}.` +
      (words.accountable ? ` ${inert(words.accountable, 120)} answers for it.` : ''),
    '',
    '**What the agent says it changed**',
    '',
    inert(words.summary, 1500),
    ...(words.notDone.length > 0
      ? ['', "**Not done, by the agent's account**", '', ...items(words.notDone)]
      : []),
    ...(words.assumptions.length > 0
      ? ['', '**Assumed by the agent**', '', ...items(words.assumptions)]
      : []),
    '',
    'Enterprise Cloud Factory committed the change and opened this pull request. It never merges: review and merge are for people.',
  ].join('\n');
}

export interface DesignPullRequestWords {
  readonly displayId: string;
  /** The file of the design in the repository. */
  readonly path: string;
  readonly summary: string;
  readonly openPoints: readonly string[];
  readonly accountable: string | null;
  /**
   * What asking for changes in a review does, as the gate of the stage says: the agent reworks
   * the design, or the run stops.
   */
  readonly changeRequest: 'rework' | 'stop';
}

/** The branch of the design of a work item: its pull request is merged before code is written. */
export function designBranch(displayId: string, title: string): string {
  return `${workBranch(displayId, title, MAX_BRANCH - DESIGN_SUFFIX.length)}${DESIGN_SUFFIX}`;
}

/** The description of the pull request ECF opens for a drafted design, in Markdown. */
export function designPullRequestBody(words: DesignPullRequestWords): string {
  return [
    `This design was drafted by an AI agent for the work item ${inert(words.displayId, 60)}.` +
      (words.accountable ? ` ${inert(words.accountable, 120)} answers for it.` : ''),
    '',
    '**What it proposes**',
    '',
    inert(words.summary, 1500),
    ...(words.openPoints.length > 0
      ? [
          '',
          "**Open points, by the agent's account**",
          '',
          ...words.openPoints.slice(0, 30).map((entry) => `- ${inert(entry, 500)}`),
        ]
      : []),
    '',
    `Merging this pull request approves the design in ${inert(words.path, 200)}: the code is then written to it. Comment on its lines, or change the file here, before you merge. Closing it without a merge stops the run.`,
    '',
    words.changeRequest === 'rework'
      ? 'A review that requests changes sends the design back to the agent: it reworks the file from what reviewers with the right to approve wrote in their reviews of that commit, in the review itself and at its lines.'
      : 'A review that requests changes stops the run as well.',
    '',
    'Enterprise Cloud Factory committed the file and opened this pull request. It never merges: review and merge are for people.',
  ].join('\n');
}
