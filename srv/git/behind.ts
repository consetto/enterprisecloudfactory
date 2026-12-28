/**
 * Whether the target of a pull request got another version of something the pull request changes
 * since its branch started (requirements D70, D78).
 *
 * The provider merges such a pull request without a word when the lines do not collide. The
 * review and the checks then saw neither change with the other. ECF says so while the pull
 * request is open and its branch can still be updated.
 */
import { parseFileName } from '@ecf/abapgit';
import type { GitRepository, PullRequest } from '@ecf/core';
import cds from '@sap/cds';
import { asksToWait } from './repositories.ts';

/** The name under which it appears in the pull request. */
export const BEHIND_CHECK = 'ECF target branch';
/** How the sentence goes on after the name of the branch: a note that has it was said before. */
const BEHIND = 'got another version of';
/** How many objects the sentence names. */
const NAMED = 3;

const LOG = cds.log('git');

/** What a file belongs to: its object for a file of abapGit, else the file itself. */
const subjectOf = (path: string): string => {
  const object = parseFileName(path.slice(path.lastIndexOf('/') + 1));
  return object ? `${object.type} ${object.name}` : path;
};

/** Whether the note of a pull request says already that its branch is behind. */
export const saysBehind = (note: string | null | undefined): boolean =>
  note?.includes(` ${BEHIND} `) === true;

/**
 * What to tell people about an open pull request whose target moved on in what it changes.
 *
 * @returns The sentence, or nothing: also when the provider cannot be asked now, since this
 *   decides nothing and the next reading asks again.
 * @throws When the provider asks to wait: it would answer every further call the same.
 */
export async function behindNote(
  repository: GitRepository,
  pull: PullRequest,
): Promise<string | undefined> {
  const target = pull.base.branch;
  try {
    const mine = await repository.compare(target, pull.head.commit);
    if (mine.behind === 0 || mine.mergeBase === null) return undefined;
    const theirs = await repository.compare(mine.mergeBase, target);
    const changed = new Set(theirs.files.map((file) => subjectOf(file.path)));
    const both = [...new Set(mine.files.map((file) => subjectOf(file.path)))]
      .filter((subject) => changed.has(subject))
      .sort();
    if (both.length === 0) return undefined;
    const more = both.length - NAMED;
    return `${target} ${BEHIND} ${both.slice(0, NAMED).join(', ')}${
      more > 0 ? ` and ${more} more` : ''
    } since this branch started. Update the branch before the merge, so that the review and the checks see both changes.`;
  } catch (error) {
    if (asksToWait(error)) throw error;
    LOG.warn('whether a branch is behind its target could not be read', {
      repository: repository.name,
      number: pull.number,
      reason: (error as Error).message.slice(0, 300),
    });
    return undefined;
  }
}

/** Shows the sentence in the pull request, where people merge. It blocks nothing. */
export async function reportBehind(
  repository: GitRepository,
  pull: PullRequest,
  note: string,
): Promise<void> {
  try {
    await repository.reportCheck({
      commit: pull.head.commit,
      name: BEHIND_CHECK,
      state: 'neutral',
      title: `${pull.base.branch} has changed in what this pull request changes`,
      summary: note,
      findings: [],
    });
  } catch (error) {
    if (asksToWait(error)) throw error;
    LOG.warn('that a branch is behind its target could not be shown in the pull request', {
      repository: repository.name,
      number: pull.number,
      reason: (error as Error).message.slice(0, 300),
    });
  }
}
