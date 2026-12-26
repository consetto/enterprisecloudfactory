/**
 * A git provider in memory with one repository, for tests of the steps that work on the pull
 * request of a run: revisions, pull requests, and what ECF wrote.
 */
import type {
  BranchProtection,
  ChangedFile,
  CheckReport,
  FileChange,
  FileVersion,
  GitAccount,
  GitProviderPort,
  GitRepository,
  PipelineRun,
  PullRequest,
  Review,
  ReviewRemark,
} from '@ecf/core';

export const REPOSITORY = 'example/orders';
/** The commit the branches of the tests start from, and the head of the governing branch. */
export const BASE = 'b'.repeat(40);
export const commitOf = (n: number) => String(n).repeat(40);

export class MemoryGit implements GitProviderPort {
  readonly label = 'Git for tests';
  readonly capabilities = { checkRuns: true, protection: true, appIdentity: true };
  revisions: Map<string, Record<string, string>>;
  /** The commits that changed a file, newest first, as a test sets them. */
  histories = new Map<string, FileVersion[]>();

  constructor(baseFiles: Record<string, string>) {
    this.revisions = new Map([[BASE, baseFiles]]);
  }

  skipped = new Map<string, { path: string; reason: string }[]>();
  /** The commits whose comparison the provider does not list whole. */
  partial = new Set<string>();
  /**
   * Where the branch of a commit left its target, where a test says so: for a branch that took
   * in its target since it started. Every other commit left it at `BASE`.
   */
  mergeBases = new Map<string, string>();
  pulls = new Map<number, PullRequest>();
  /** The runs of pipelines ECF asked to end, in order. */
  cancelled: string[] = [];
  /** What was read of revisions, in order: single files and whole revisions. */
  reads: string[] = [];
  /** How many single files were being read at the same moment, at most. */
  mostAtOnce = 0;
  private atOnce = 0;
  /** Who wrote the commits of a pull request, where a test says so; its author otherwise. */
  writersOf = new Map<number, GitAccount[]>();
  /** How many commits of a pull request name no account, where a test says so. */
  unattributed = new Map<number, number>();
  reviews = new Map<number, Review[]>();
  /** The pull requests that have more reviews than the provider lists. */
  reviewsCut = new Set<number>();
  /**
   * What the provider says about an account, by its id, where a test says so: `null` for an id
   * it does not have. Any other id is a person whose name the provider does not tell, so that
   * the name a test typed stays.
   */
  accounts = new Map<string, GitAccount | null>();
  /** Makes asking about an account fail, as when the provider cannot be reached. */
  accountFailure: Error | undefined;
  /** The description of a pull request, where it was changed after it was opened. */
  bodies = new Map<number, string>();
  /** What reviewers wrote, by pull request. */
  remarks = new Map<number, ReviewRemark[]>();
  checks: CheckReport[] = [];
  comments = new Map<string, { number: number; body: string }>();
  /** The pull requests ECF opened, with what it wrote into them. */
  opened: { number: number; body: string }[] = [];
  commentFailure: Error | undefined;
  /** Makes the next report of a check fail, once. */
  checkFailure: Error | undefined;
  protection: BranchProtection = {
    known: true,
    pullRequestRequired: true,
    approvals: 1,
    dismissesStaleApprovals: true,
    requiredChecks: [],
  };

  /** The branches that exist, beside the governing ones, which point to the base. */
  branches = new Map<string, string>();
  /** What ECF committed, in order. */
  commits: {
    branch: string;
    commit: string;
    expectedHead: string;
    message: string;
    changes: readonly FileChange[];
  }[] = [];
  /** Makes the next commit fail as if the branch had moved, once. */
  moved = false;
  /** The pipelines ECF started, by the id of their run. */
  pipelines = new Map<
    string,
    {
      pipeline: string;
      branch: string;
      inputs: Readonly<Record<string, string>>;
      run: PipelineRun;
      files: Map<string, Uint8Array> | null;
    }
  >();
  /** Makes starting a pipeline fail, once. */
  startRefusal: string | undefined;

  /** Ends a run of a pipeline, with the files it stored. */
  finish(
    id: string,
    files: Record<string, string> | null,
    change: Partial<PipelineRun> = {},
  ): void {
    const started = this.pipelines.get(id);
    if (!started) throw new Error(`No pipeline run ${id} was started.`);
    started.run = { ...started.run, state: 'ended', conclusion: 'succeeded', ...change };
    started.files =
      files === null
        ? null
        : new Map(
            Object.entries(files).map(([name, text]) => [name, new TextEncoder().encode(text)]),
          );
  }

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
      fromFork: false,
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
      branchHead: async (branch) =>
        this.branches.get(branch) ?? (branch.startsWith('ecf/') ? null : BASE),
      createBranch: async (branch, commit) => {
        if (this.branches.has(branch)) return { ok: false, message: 'Reference already exists' };
        this.branches.set(branch, commit);
        return { ok: true };
      },
      commit: async (input) => {
        const head = this.branches.get(input.branch);
        if (this.moved || head !== input.expectedHead) {
          this.moved = false;
          return { ok: false, reason: 'head-moved', message: 'Update is not a fast forward' };
        }
        const files = { ...(this.revisions.get(head) ?? {}) };
        for (const change of input.changes) {
          if (change.content === null) delete files[change.path];
          else files[change.path] = change.content;
        }
        const commit = (this.commits.length + 1).toString(16).padStart(40, 'c');
        this.revisions.set(commit, files);
        this.branches.set(input.branch, commit);
        this.commits.push({ ...input, commit });
        for (const pull of this.pulls.values()) {
          if (pull.head.branch === input.branch && pull.state === 'open') {
            this.pulls.set(pull.number, { ...pull, head: { branch: input.branch, commit } });
          }
        }
        return { ok: true, commit };
      },
      openPullRequest: async (input) => {
        const number = 500 + this.pulls.size;
        const pull: PullRequest = {
          number,
          title: input.title,
          state: 'open',
          draft: false,
          head: { branch: input.head, commit: this.branches.get(input.head) ?? BASE },
          base: { branch: input.base },
          author: { id: '900', login: 'ecf[bot]', kind: 'program' },
          fromFork: false,
          mergedAt: null,
          url: `https://git.example.com/${REPOSITORY}/pull/${number}`,
        };
        this.pulls.set(number, pull);
        this.opened.push({ number, body: input.body });
        return pull;
      },
      pullRequestsOf: async (branch) =>
        [...this.pulls.values()].filter((pull) => pull.head.branch === branch),
      openPullRequests: async (base) => ({
        pulls: [...this.pulls.values()]
          .filter((pull) => pull.state === 'open' && pull.base.branch === base)
          .sort((a, b) => b.number - a.number),
        complete: true,
      }),
      startPipeline: async (input) => {
        if (this.startRefusal !== undefined) {
          const message = this.startRefusal;
          this.startRefusal = undefined;
          return { ok: false, message };
        }
        const id = String(7000 + this.pipelines.size);
        const url = `https://git.example.com/${REPOSITORY}/runs/${id}`;
        this.pipelines.set(id, {
          ...input,
          files: null,
          run: {
            id,
            state: 'running',
            conclusion: null,
            event: 'workflow_dispatch',
            pipeline: `.github/workflows/${input.pipeline}`,
            branch: input.branch,
            commit: BASE,
            called: [
              {
                // The caller is named `<job>-dispatch.yml` and calls `<job>.yml`.
                pipeline: `${REPOSITORY}/.github/workflows/${input.pipeline.replace('-dispatch', '')}`,
                commit: 'f'.repeat(40),
                pinned: true,
              },
            ],
            startedBy: { id: '900', login: 'ecf[bot]', kind: 'program' },
            url,
          },
        });
        return { ok: true, id, url };
      },
      pipelineRun: async (id) => this.pipelines.get(id)?.run ?? null,
      cancelPipelineRun: async (id) => {
        const known = this.pipelines.get(id);
        if (!known || known.run.state === 'ended') return false;
        this.cancelled.push(id);
        known.run = { ...known.run, state: 'ended', conclusion: 'cancelled' };
        return true;
      },
      pipelineFiles: async (id) => this.pipelines.get(id)?.files ?? null,
      file: async (commit, path) => {
        this.reads.push(`file ${commit.slice(0, 7)} ${path}`);
        this.atOnce += 1;
        this.mostAtOnce = Math.max(this.mostAtOnce, this.atOnce);
        // As a call over the network: others get their turn before it answers.
        await new Promise((resolve) => setImmediate(resolve));
        this.atOnce -= 1;
        return this.revisions.get(commit)?.[path] ?? null;
      },
      history: async (_branch, path, limit) => (this.histories.get(path) ?? []).slice(0, limit),
      files: async (commit, options) => {
        this.reads.push(`files ${commit.slice(0, 7)}`);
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
        return {
          mergeBase: this.mergeBases.get(head) ?? BASE,
          ahead: 1,
          behind: 0,
          files,
          complete: !this.partial.has(head),
        };
      },
      pullRequest: async (number) => this.pulls.get(number) ?? null,
      updatePullRequest: async (number, change) => {
        const pull = this.pulls.get(number);
        if (!pull) throw new Error(`There is no pull request ${number}.`);
        if (change.body !== undefined) this.bodies.set(number, change.body);
        return pull;
      },
      reviews: async (number) => this.reviews.get(number) ?? [],
      reviewsOf: async (number) => ({
        reviews: this.reviews.get(number) ?? [],
        complete: !this.reviewsCut.has(number),
      }),
      branches: async (options) => {
        const all = [
          { name: 'main', commit: BASE, protected: true },
          ...[...this.branches].map(([branch, commit]) => ({
            name: branch,
            commit,
            protected: false,
          })),
        ];
        return {
          branches: all.filter((branch) => branch.name.startsWith(options?.prefix ?? '')),
          complete: true,
        };
      },
      remarks: async (number) => ({ remarks: this.remarks.get(number) ?? [], complete: true }),
      writers: async (number) => {
        const pull = this.pulls.get(number);
        return {
          accounts: this.writersOf.get(number) ?? (pull ? [pull.author] : []),
          complete: true,
          unattributed: this.unattributed.get(number) ?? 0,
        };
      },
      reportCheck: async (report) => {
        if (this.checkFailure) {
          const failure = this.checkFailure;
          this.checkFailure = undefined;
          throw failure;
        }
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
      findComment: async (number, containing) =>
        [...this.comments.entries()]
          .filter(([, comment]) => comment.number === number && comment.body.includes(containing))
          .at(-1)?.[0],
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

  async repositories() {
    return { repositories: [await this.repository(REPOSITORY).info()], complete: true };
  }

  async account(id: string): Promise<GitAccount | null> {
    if (this.accountFailure) throw this.accountFailure;
    const said = this.accounts.get(id);
    return said === undefined ? { id, login: '', kind: 'person' } : said;
  }

  delivery(): { accepted: false; reason: string } {
    return { accepted: false, reason: 'The git stand-in takes no deliveries.' };
  }
}
