/**
 * A git provider in memory with one repository, for tests of the steps that work on the pull
 * request of a run: revisions, pull requests, and what ECF wrote.
 */
import type {
  BranchProtection,
  ChangedFile,
  CheckReport,
  GitProviderPort,
  GitRepository,
  PullRequest,
  Review,
} from '@ecf/core';

export const REPOSITORY = 'example/orders';
/** The commit the branches of the tests start from, and the head of the governing branch. */
export const BASE = 'b'.repeat(40);
export const commitOf = (n: number) => String(n).repeat(40);

export class MemoryGit implements GitProviderPort {
  readonly label = 'Git for tests';
  readonly capabilities = { checkRuns: true, protection: true, appIdentity: true };
  revisions: Map<string, Record<string, string>>;

  constructor(baseFiles: Record<string, string>) {
    this.revisions = new Map([[BASE, baseFiles]]);
  }

  skipped = new Map<string, { path: string; reason: string }[]>();
  pulls = new Map<number, PullRequest>();
  reviews = new Map<number, Review[]>();
  checks: CheckReport[] = [];
  comments = new Map<string, { number: number; body: string }>();
  commentFailure: Error | undefined;
  protection: BranchProtection = {
    known: true,
    pullRequestRequired: true,
    approvals: 1,
    dismissesStaleApprovals: true,
    requiredChecks: [],
  };

  /** Puts a revision in, and points the pull request to it. */
  push(
    number: number,
    commit: string,
    files: Record<string, string>,
    more: Partial<PullRequest> = {},
  ) {
    this.revisions.set(commit, files);
    const before = this.pulls.get(number);
    this.pulls.set(number, {
      number,
      title: 'Total of an order',
      state: 'open',
      draft: false,
      head: { branch: `feature/${number}`, commit },
      base: { branch: 'main' },
      author: { id: '500', login: 'developer', kind: 'person' },
      mergedAt: null,
      url: `https://git.example.com/${REPOSITORY}/pull/${number}`,
      ...before,
      ...more,
      ...(more.head ? {} : { head: { branch: `feature/${number}`, commit } }),
    });
  }

  repository(name: string): GitRepository {
    const answers: Partial<GitRepository> = {
      name,
      info: async () => ({
        id: '1',
        name,
        defaultBranch: 'main',
        private: true,
        url: `https://git.example.com/${name}`,
      }),
      protection: async () => this.protection,
      branchHead: async () => BASE,
      file: async (commit, path) => this.revisions.get(commit)?.[path] ?? null,
      files: async (commit, options) => {
        const files = this.revisions.get(commit);
        if (!files) throw new Error(`There is no commit ${commit}.`);
        const under = options?.under;
        return {
          commit,
          files: new Map(
            Object.entries(files).filter(
              ([path]) => !under || under.some((folder) => path.startsWith(folder)),
            ),
          ),
          skipped: this.skipped.get(commit) ?? [],
        };
      },
      compare: async (_base, head) => {
        const before = this.revisions.get(BASE) ?? {};
        const after = this.revisions.get(head) ?? {};
        const files: ChangedFile[] = [];
        for (const path of new Set([...Object.keys(before), ...Object.keys(after)])) {
          if (!(path in before)) files.push({ path, change: 'added' });
          else if (!(path in after)) files.push({ path, change: 'removed' });
          else if (before[path] !== after[path]) files.push({ path, change: 'modified' });
        }
        for (const file of this.skipped.get(head) ?? []) {
          files.push({ path: file.path, change: 'added' });
        }
        return { mergeBase: BASE, ahead: 1, behind: 0, files, complete: true };
      },
      pullRequest: async (number) => this.pulls.get(number) ?? null,
      reviews: async (number) => this.reviews.get(number) ?? [],
      reportCheck: async (report) => {
        this.checks.push(report);
      },
      comment: async (number, body) => {
        if (this.commentFailure) {
          const failure = this.commentFailure;
          this.commentFailure = undefined;
          throw failure;
        }
        const id = String(900 + this.comments.size);
        this.comments.set(id, { number, body });
        return id;
      },
      updateComment: async (id, body) => {
        const comment = this.comments.get(id);
        if (!comment) return false;
        comment.body = body;
        return true;
      },
    };
    return new Proxy(answers as GitRepository, {
      get(target, property) {
        if (property in target) return target[property as keyof GitRepository];
        return () => {
          throw new Error(`The test asked the git stand-in for ${String(property)}.`);
        };
      },
    });
  }

  delivery(): { accepted: false; reason: string } {
    return { accepted: false, reason: 'The git stand-in takes no deliveries.' };
  }
}
