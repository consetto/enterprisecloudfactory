/**
 * What ECF writes to a repository for a run: a commit with what an agent produced, and the pull
 * request of the run (requirements COD-01, SOL-03, GOV-04).
 *
 * ECF writes to branches of its own only, one commit at a time, and only while the branch still
 * points to the commit the work was done on. It opens pull requests and never merges them.
 */
import { type FileChange, findSecrets, type GitRepository } from '@ecf/core';
import cds from '@sap/cds';
import { recordAuditEvent } from '../audit/audit-store.ts';

const LINKS = 'ecf.RunPullRequests';

/** How often and how long apart ECF looks whether the pull request shows its commit. */
const SHOWN_ATTEMPTS = 30;
const SHOWN_PAUSE_MS = 1500;

const LOG = cds.log('git');

/**
 * Where a branch left its target, noted while the provider can still tell: once the branch is
 * merged, a comparison finds its own commit. Nothing when the provider cannot be asked now; a
 * step that needs it then asks again.
 */
export async function baseOf(
  repository: GitRepository,
  target: string,
  commit: string,
): Promise<string | null> {
  try {
    return (await repository.compare(target, commit)).mergeBase;
  } catch (error) {
    LOG.warn('where a branch left its target could not be read', {
      repository: repository.name,
      commit,
      reason: (error as Error).message.slice(0, 300),
    });
    return null;
  }
}

/** How many branches ECF tries for one work item before it gives up. */
const MAX_BRANCHES = 20;

/**
 * The branch ECF works on for a work item, starting from the name it would give it.
 *
 * A branch with an open pull request is continued. A branch that exists without one has had its
 * pull request merged or closed, or never got one: ECF leaves it as it is and takes the next
 * name, `<name>-2` and so on, so that work that follows a merge starts from the target again.
 *
 * @returns The branch and the commit it points to, or nothing for a branch that does not exist yet.
 */
export async function ownBranch(
  repository: GitRepository,
  natural: string,
): Promise<{ branch: string; head: string | null } | undefined> {
  for (let number = 1; number <= MAX_BRANCHES; number += 1) {
    const branch = number === 1 ? natural : `${natural}-${number}`;
    const head = await repository.branchHead(branch);
    if (head === null) return { branch, head: null };
    const pulls = await repository.pullRequestsOf(branch);
    if (pulls.some((pull) => pull.state === 'open')) return { branch, head };
  }
  return undefined;
}

/**
 * Whether a commit is exactly this change on the commit the change was made on: the commit ECF
 * wrote itself, when the instance that wrote it died before it could note it.
 */
async function isThisChange(
  repository: GitRepository,
  head: string,
  commit: string,
  changes: readonly FileChange[],
): Promise<boolean> {
  try {
    const compared = await repository.compare(head, commit);
    if (compared.mergeBase !== head || compared.ahead !== 1 || compared.behind !== 0) return false;
    if (!compared.complete) return false;
    const paths = new Set(changes.map((change) => change.path));
    if (compared.files.some((file) => !paths.has(file.path))) return false;
    for (const change of changes) {
      if ((await repository.file(commit, change.path)) !== change.content) return false;
    }
    return true;
  } catch (error) {
    LOG.warn('whether the branch holds the change already could not be read', {
      repository: repository.name,
      commit,
      reason: (error as Error).message.slice(0, 300),
    });
    return false;
  }
}

/**
 * Why a change of an agent is not committed for the secrets it holds (COD-16), or nothing. A
 * secret the file held before the agent changed it is none of this change; that is asked only
 * when something was found.
 *
 * @param input.texts What the agent wrote that ECF publishes beside the files: summaries, lists.
 */
export async function refusedForSecrets(
  repository: GitRepository,
  input: {
    readonly head: string;
    readonly changes: readonly FileChange[];
    readonly texts: readonly string[];
  },
): Promise<string | undefined> {
  const places: string[] = [];
  for (const { path, content } of input.changes) {
    const found = findSecrets(content ?? '');
    if (found.length === 0) continue;
    const before = (await repository.file(input.head, path)) ?? '';
    for (const { line, what, secret } of found) {
      if (!before.includes(secret)) places.push(`${path}, line ${line}: ${what}`);
    }
  }
  for (const { what } of input.texts.flatMap(findSecrets)) {
    places.push(`what the agent said about its change: ${what}`);
  }
  if (places.length === 0) return undefined;
  const shown = places.slice(0, 5).join('; ');
  const more = places.length > 5 ? `; and ${places.length - 5} more` : '';
  return `The change holds what looks like a secret (${shown}${more}). If it is real, replace it where it is used. Code reads a secret from a secure store; it does not hold one.`;
}

/**
 * Adds one commit to a branch, creating the branch from the commit the work was done on when it
 * does not exist yet. A repetition that finds the branch one commit further, with exactly this
 * change, returns that commit and writes nothing.
 *
 * @param input.head The commit the change was made on. The branch must point to it.
 * @returns The commit, or why nothing was written, in a sentence for people.
 */
export async function commitOnBranch(
  repository: GitRepository,
  input: {
    readonly branch: string;
    readonly head: string;
    readonly message: string;
    readonly changes: readonly FileChange[];
  },
): Promise<{ commit: string } | { refused: string }> {
  let current = await repository.branchHead(input.branch);
  if (current === null) {
    const created = await repository.createBranch(input.branch, input.head);
    if (!created.ok) {
      return { refused: `The branch ${input.branch} could not be created: ${created.message}` };
    }
    current = input.head;
  } else if (
    current !== input.head &&
    (await isThisChange(repository, input.head, current, input.changes))
  ) {
    return { commit: current };
  }
  const written = await repository.commit({
    branch: input.branch,
    expectedHead: input.head,
    message: input.message,
    changes: input.changes,
  });
  if (written.ok) return { commit: written.commit };
  return {
    refused:
      written.reason === 'head-moved' || current !== input.head
        ? `The branch ${input.branch} got another commit in the meantime. Nothing was committed; a retry works on the new commit.`
        : `The change could not be committed to ${input.branch}: ${written.message}`,
  };
}

/**
 * The pull request a run works with: the one it has, an open one of the branch, or a new one.
 * Returns when the provider shows the commit in it, because the steps that follow judge the
 * commit the pull request shows, and a provider shows a new commit a moment after the branch
 * has it.
 *
 * A pull request that was closed or merged takes no further commit: the provider leaves it at
 * the commit it ended with. The run gets an open one in its place then, and the record says
 * which one it had before.
 *
 * @returns The number of the pull request.
 */
export async function pullRequestOfRun(
  repository: GitRepository,
  input: {
    readonly run: string;
    readonly stage: string;
    readonly branch: string;
    /** The branch the pull request goes to. */
    readonly target: string;
    /** The commit ECF just wrote. */
    readonly commit: string;
    readonly title: string;
    /** Markdown. */
    readonly body: string;
  },
): Promise<number> {
  const { SELECT, UPDATE, UPSERT } = cds.ql;
  const link = (await cds.tx(() =>
    SELECT.one.from(LINKS).columns('number').where({ run_ID: input.run }),
  )) as { number: number } | undefined;
  let number = link?.number;
  let replaces: number | undefined;
  if (number !== undefined) {
    const linked = await repository.pullRequest(number);
    if (linked && linked.state !== 'open') {
      replaces = number;
      number = undefined;
    }
  }
  if (number === undefined) {
    const pull =
      (await repository.pullRequestsOf(input.branch)).find((entry) => entry.state === 'open') ??
      (await repository.openPullRequest({
        head: input.branch,
        base: input.target,
        title: input.title,
        body: input.body,
      }));
    number = pull.number;
    const base = await baseOf(repository, input.target, input.commit);
    await cds.tx(async () => {
      await UPSERT.into(LINKS).entries({
        run_ID: input.run,
        repository: repository.name,
        number: pull.number,
        branch: input.branch,
        url: pull.url,
        state: pull.state,
        headCommit: input.commit,
        baseCommit: base,
        attachedAt: new Date().toISOString(),
        attachedBy: 'run-engine',
        readAt: null,
        note: null,
        waitsFor: null,
        // The comment ECF keeps up to date was in the pull request before this one.
        ...(replaces === undefined ? {} : { commentId: null }),
      });
      await recordAuditEvent({
        actor: { kind: 'system', id: 'run-engine' },
        action: 'run.pull-request-attached',
        subject: { type: 'run', id: input.run },
        details: {
          stage: input.stage,
          repository: repository.name,
          number: pull.number,
          commit: input.commit,
          ...(replaces === undefined ? {} : { replaces }),
        },
      });
    });
  } else {
    await cds.tx(() =>
      UPDATE.entity(LINKS).set({ headCommit: input.commit }).where({ run_ID: input.run }),
    );
  }
  for (let attempt = 0; attempt < SHOWN_ATTEMPTS; attempt += 1) {
    if ((await repository.pullRequest(number))?.head.commit === input.commit) return number;
    await new Promise((resolve) => setTimeout(resolve, SHOWN_PAUSE_MS));
  }
  LOG.warn('the pull request does not show the commit of ECF yet', {
    number,
    commit: input.commit,
  });
  return number;
}
