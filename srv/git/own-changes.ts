/**
 * What ECF writes to a repository for a run: a commit with what an agent produced, and the pull
 * request of the run (requirements COD-01, SOL-03, GOV-04).
 *
 * ECF writes to branches of its own only, one commit at a time, and only while the branch still
 * points to the commit the work was done on. It opens pull requests and never merges them.
 */
import type { FileChange, GitRepository } from '@ecf/core';
import cds from '@sap/cds';
import { recordAuditEvent } from '../audit/audit-store.ts';

const LINKS = 'ecf.RunPullRequests';

/** How often and how long apart ECF looks whether the pull request shows its commit. */
const SHOWN_ATTEMPTS = 30;
const SHOWN_PAUSE_MS = 1500;

const LOG = cds.log('git');

/**
 * Adds one commit to a branch, creating the branch from the commit the work was done on when it
 * does not exist yet.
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
    await cds.tx(async () => {
      await UPSERT.into(LINKS).entries({
        run_ID: input.run,
        repository: repository.name,
        number: pull.number,
        branch: input.branch,
        url: pull.url,
        state: pull.state,
        headCommit: input.commit,
        attachedAt: new Date().toISOString(),
        attachedBy: 'run-engine',
        readAt: null,
        note: null,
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
