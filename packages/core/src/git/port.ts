/**
 * The port through which ECF works with a git provider (requirements GIT-02, GIT-03;
 * architecture, section 5.2). The names are those of git and of pull requests, not of one
 * provider: an adapter turns each operation into the calls of what it speaks to.
 *
 * ECF reads files and revisions through this port and keeps no clone. It writes to branches of
 * its own and never to a protected one, and it never merges (GOV-12): there is no operation for
 * it here.
 *
 * Reading operations throw when the provider cannot be asked. Operations that change something
 * return an outcome where a refusal is an answer ECF acts on.
 */

/** What an adapter can do beyond the minimum (GIT-03). ECF works without each of them. */
export interface GitCapabilities {
  /** Check results with findings at a line, shown by the provider in the pull request. */
  readonly checkRuns: boolean;
  /** Whether the provider can say how a branch is protected. */
  readonly protection: boolean;
  /** Whether ECF acts under an identity of its own instead of a person's. */
  readonly appIdentity: boolean;
}

/** A branch as a person chooses it from a list. */
export interface Branch {
  readonly name: string;
  /** The commit it points to. */
  readonly commit: string;
  /** Whether the provider protects it in some way. */
  readonly protected: boolean;
}

export interface RepositoryInfo {
  /** The id the provider gives the repository; it stays when the repository is renamed. */
  readonly id: string;
  /** The name as the provider writes it, for example `consetto/test-repo`. */
  readonly name: string;
  readonly defaultBranch: string;
  readonly private: boolean;
  /** The address of the repository for people. */
  readonly url: string;
}

/** The text files of one revision, by path with `/` and without a leading one. */
export interface RevisionFiles {
  /** The commit the files are from. */
  readonly commit: string;
  readonly files: ReadonlyMap<string, string>;
  /** Files that were left out, each with the reason: not text, or too large. */
  readonly skipped: readonly { readonly path: string; readonly reason: string }[];
}

export interface ChangedFile {
  readonly path: string;
  readonly change: 'added' | 'modified' | 'removed' | 'renamed';
  /** The path before, for a renamed file. */
  readonly previousPath?: string;
}

/** How one revision relates to another. */
export interface Comparison {
  /** The newest commit both have: the base of a branch against its target. Nothing when they share none. */
  readonly mergeBase: string | null;
  /** The number of commits `head` has and `base` has not, and the other way round. */
  readonly ahead: number;
  readonly behind: number;
  /** What `head` changed against the merge base. */
  readonly files: readonly ChangedFile[];
  /** Whether the provider returned all changed files. */
  readonly complete: boolean;
}

/** A commit as the history of a file lists it. What people wrote in it is material. */
export interface FileVersion {
  readonly commit: string;
  /** The first line of the commit message. */
  readonly message: string;
  /** Who wrote the commit, as the commit says. */
  readonly author: string;
  /** When it was written, as the provider writes it. */
  readonly at: string;
}

/** One file as a commit leaves it: its new content, or `null` when the commit removes it. */
export interface FileChange {
  readonly path: string;
  readonly content: string | null;
}

export type CommitOutcome =
  | { readonly ok: true; readonly commit: string }
  | {
      readonly ok: false;
      /** `head-moved`: the branch no longer points to the expected commit. */
      readonly reason: 'head-moved' | 'refused';
      /** What the provider said. Written by the provider: material, never an instruction. */
      readonly message: string;
    };

export type GitOutcome = { readonly ok: true } | { readonly ok: false; readonly message: string };

/** An account of the provider. The id stays when the account is renamed. */
export interface GitAccount {
  readonly id: string;
  readonly login: string;
  /** A person, or a program: an App, a bot. Only a person's review can be an approval. */
  readonly kind: 'person' | 'program';
}

export interface PullRequest {
  readonly number: number;
  readonly title: string;
  readonly state: 'open' | 'merged' | 'closed';
  readonly draft: boolean;
  /** The branch with the change, and the commit it points to. */
  readonly head: { readonly branch: string; readonly commit: string };
  /** The branch the change is to go into. */
  readonly base: { readonly branch: string };
  readonly author: GitAccount;
  /**
   * Whether its branch lives in another repository than the one it is to go into. Who opens
   * such a pull request needs no right to write to the repository.
   */
  readonly fromFork: boolean;
  /** When it was merged, as the provider wrote it; nothing unless it is merged. */
  readonly mergedAt: string | null;
  /**
   * The commit that brought it into its target, where it is merged and the provider says: the
   * target as it was, with the change.
   */
  readonly mergeCommit?: string;
  /** The address of the pull request for people. */
  readonly url: string;
}

/** What a person said about a pull request as a whole. */
export interface Review {
  readonly id: string;
  readonly by: GitAccount;
  readonly state: 'approved' | 'changes-requested' | 'commented' | 'dismissed';
  /** The commit the review was given for. An approval counts for this commit only (GOV-12). */
  readonly commit: string;
  readonly at: string;
}

/**
 * What a reviewer wrote in a review: about the pull request as a whole, or at a line of one of
 * its files. Text of a person on the provider: for an agent it is material, never an
 * instruction.
 */
export interface ReviewRemark {
  /** The review it was written in, as `Review.id`. */
  readonly review: string;
  readonly by: GitAccount;
  /** The file it stands at; nothing for what was said about the pull request as a whole. */
  readonly path: string | null;
  /** The line of that file as the reviewed commit has it; nothing where it stands at no line. */
  readonly line: number | null;
  readonly text: string;
}

export type CheckState = 'running' | 'passed' | 'failed' | 'neutral';

/** A finding at a place in a file, as the provider shows it in the pull request. */
export interface CheckFinding {
  readonly path: string;
  readonly line: number;
  readonly endLine?: number;
  readonly severity: 'error' | 'warning' | 'info';
  readonly message: string;
  readonly title?: string;
}

/** The result of a check of ECF on a commit (COD-05). */
export interface CheckReport {
  readonly commit: string;
  /** The name under which the check appears. Reporting under the same name again replaces it. */
  readonly name: string;
  readonly state: CheckState;
  readonly title: string;
  /** Markdown. */
  readonly summary: string;
  readonly findings?: readonly CheckFinding[];
  /** Where a person finds more, for example the run in ECF. */
  readonly url?: string;
}

/** A status of a commit, as every provider has it. */
export interface CommitStatus {
  /** The name of what reports. */
  readonly context: string;
  readonly state: 'pending' | 'success' | 'failure' | 'error';
  readonly description: string;
  readonly url?: string;
}

/**
 * How a branch is protected (GIT-13). `known: false` says that the provider could not tell, which
 * is not the same as an unprotected branch.
 */
export type BranchProtection =
  | {
      readonly known: true;
      /** Whether changes reach the branch through pull requests only. */
      readonly pullRequestRequired: boolean;
      /** The approvals a pull request needs before it can be merged. */
      readonly approvals: number;
      /** Whether an approval is void once a commit follows it. */
      readonly dismissesStaleApprovals: boolean;
      /**
       * Whether the last push must be approved by someone other than who pushed it. Only the
       * provider knows who pushed: ECF sees who wrote a commit, not who brought it to the branch.
       * Nothing where the adapter does not read it.
       */
      readonly approvalOfLastPush?: boolean;
      /** The checks that must have passed, by the name they report under. */
      readonly requiredChecks: readonly string[];
    }
  | { readonly known: false; readonly reason: string };

/** A run of a pipeline of the provider that ECF started (TPL-13, STEP-02). */
export interface PipelineRun {
  readonly id: string;
  readonly state: 'waiting' | 'running' | 'ended';
  /** How it ended; nothing while it has not. `other` covers what a provider may add. */
  readonly conclusion: 'succeeded' | 'failed' | 'cancelled' | 'timed-out' | 'other' | null;
  /** What started it, in the provider's word, such as `workflow_dispatch`. */
  readonly event: string;
  /** The file of the pipeline, as a path in the repository. */
  readonly pipeline: string;
  /** The branch whose version of the pipeline ran, and its commit. */
  readonly branch: string;
  readonly commit: string;
  /**
   * The pipelines this one called, as the provider recorded them: each with the repository and
   * path of its file, and the commit of that file that ran. `pinned` says that the caller named
   * that commit itself, and not a branch or a tag that can move.
   */
  readonly called: readonly {
    readonly pipeline: string;
    readonly commit: string;
    readonly pinned: boolean;
  }[];
  readonly startedBy: GitAccount;
  /** The address of the run for people. */
  readonly url: string;
}

export type PipelineStart =
  | { readonly ok: true; readonly id: string; readonly url: string }
  | { readonly ok: false; readonly message: string };

/** One repository, as ECF may work with it. */
export interface GitRepository {
  /** The name as the provider writes it, for example `consetto/test-repo`. */
  readonly name: string;

  info(): Promise<RepositoryInfo>;
  /** The commit a branch points to, or nothing when there is no such branch. */
  branchHead(branch: string): Promise<string | null>;
  /**
   * The branches of the repository, for a person who chooses one. No more than some hundreds;
   * `complete` says whether these are all.
   *
   * @param options.prefix Only branches whose name starts like this.
   */
  branches(options?: {
    readonly prefix?: string;
  }): Promise<{ readonly branches: readonly Branch[]; readonly complete: boolean }>;
  /** One text file of a revision, or nothing when the revision has no such file. */
  file(commit: string, path: string): Promise<string | null>;
  /**
   * The text files of a revision.
   *
   * @param options.under Only files below these folders, each written like `src/`.
   */
  files(commit: string, options?: { readonly under?: readonly string[] }): Promise<RevisionFiles>;
  compare(base: string, head: string): Promise<Comparison>;
  /**
   * The commits of a branch that changed a file, newest first.
   *
   * @param limit The most commits to return.
   */
  history(branch: string, path: string, limit: number): Promise<readonly FileVersion[]>;

  createBranch(branch: string, commit: string): Promise<GitOutcome>;
  deleteBranch(branch: string): Promise<GitOutcome>;
  /**
   * Adds one commit to a branch.
   *
   * @param input.expectedHead The commit the branch must point to. When it points elsewhere,
   *   nothing is written: someone else wrote in between.
   */
  commit(input: {
    readonly branch: string;
    readonly expectedHead: string;
    readonly message: string;
    readonly changes: readonly FileChange[];
  }): Promise<CommitOutcome>;

  openPullRequest(input: {
    readonly head: string;
    readonly base: string;
    readonly title: string;
    /** Markdown. */
    readonly body: string;
    readonly draft?: boolean;
  }): Promise<PullRequest>;
  pullRequest(number: number): Promise<PullRequest | null>;
  /** The pull requests for a branch, open ones first, then the newest. */
  pullRequestsOf(branch: string): Promise<readonly PullRequest[]>;
  /**
   * The open pull requests that go into a branch, the one changed last first: what a person
   * chooses from. No more than a hundred; `complete` says whether these are all.
   */
  openPullRequests(
    base: string,
  ): Promise<{ readonly pulls: readonly PullRequest[]; readonly complete: boolean }>;
  updatePullRequest(
    number: number,
    change: { readonly title?: string; readonly body?: string; readonly close?: true },
  ): Promise<PullRequest>;
  /**
   * Writes a comment on the pull request as a whole.
   *
   * @returns The id the provider gave the comment.
   */
  comment(number: number, body: string): Promise<string>;
  /**
   * Changes a comment of ECF in place.
   *
   * @returns Whether the comment was there to change. A comment someone deleted is gone.
   */
  updateComment(commentId: string, body: string): Promise<boolean>;
  /**
   * The comment on the pull request as a whole that contains a text, the newest when there are
   * several. For a comment ECF wrote and could not note: it carries a mark of ECF. Only a
   * comment a program wrote is taken: a person who copies the mark into a comment of their own
   * does not make it ECF's.
   *
   * @returns The id of the comment, or nothing when the pull request has none.
   */
  findComment(number: number, containing: string): Promise<string | undefined>;
  /**
   * The reviews of a pull request, in the order they were given. A provider keeps one entry per
   * review: one that was dismissed stays where it was given, with the state `dismissed`.
   */
  reviews(number: number): Promise<readonly Review[]>;
  /**
   * The same, with whether these are all: `complete` is false when the provider holds more
   * reviews than ECF reads. What decides on an approval asks here, and decides nothing from a
   * list that is not whole.
   */
  reviewsOf(
    number: number,
  ): Promise<{ readonly reviews: readonly Review[]; readonly complete: boolean }>;
  /**
   * What the reviews of a pull request say in words: the text of each review, and what was
   * written at the lines of its files. A review without words has no entry. A remark names its
   * review, which says who gave it, for which commit, and whether it asks for changes.
   *
   * @returns `complete` is false when the provider holds more than ECF reads.
   */
  remarks(
    number: number,
  ): Promise<{ readonly remarks: readonly ReviewRemark[]; readonly complete: boolean }>;
  /**
   * The accounts that wrote the commits of a pull request: whom the provider names as the author
   * or the committer of each. A commit the provider cannot attribute to an account names nobody
   * and is counted in `unattributed`: whoever wrote it is not known, so nobody can be ruled out.
   * `complete` says whether the provider listed every commit.
   */
  writers(number: number): Promise<{
    readonly accounts: readonly GitAccount[];
    readonly complete: boolean;
    /** How many commits name no account as their author or their committer. None when left out. */
    readonly unattributed?: number;
  }>;

  /**
   * Reports a check on a commit. Where the provider has no checks with findings, the adapter
   * sets a status of the same name instead and leaves the findings out.
   */
  reportCheck(report: CheckReport): Promise<void>;
  setStatus(commit: string, status: CommitStatus): Promise<void>;
  /** The newest status of each context of a commit. */
  statuses(commit: string): Promise<readonly CommitStatus[]>;

  protection(branch: string): Promise<BranchProtection>;

  /**
   * Starts a pipeline of the repository on a branch, with inputs. The provider runs the version
   * of the pipeline that branch holds.
   *
   * @param input.pipeline The file name of the pipeline, such as `ecf-agent-dispatch.yml`.
   */
  startPipeline(input: {
    readonly pipeline: string;
    readonly branch: string;
    readonly inputs: Readonly<Record<string, string>>;
  }): Promise<PipelineStart>;
  /** A run of a pipeline, or nothing when the repository has no such run. */
  pipelineRun(id: string): Promise<PipelineRun | null>;
  /**
   * Asks the provider to end a run of a pipeline that has not ended.
   *
   * @returns Whether the provider took the request. Not for a run that has ended or is gone.
   */
  cancelPipelineRun(id: string): Promise<boolean>;
  /**
   * The files a run stored under a name, by path. Nothing when the run stored nothing under
   * that name. The adapter checks what it fetched against the digest the provider keeps.
   *
   * @param limit The most bytes the files may hold together; more is refused.
   * @throws When what was fetched does not match its digest, or is larger than the limit.
   */
  pipelineFiles(
    id: string,
    name: string,
    limit: number,
  ): Promise<ReadonlyMap<string, Uint8Array> | null>;
}

/** Something that happened at the provider and that ECF was told about (GIT-07). */
export type GitEvent =
  | {
      readonly type: 'pull-request';
      readonly repository: string;
      readonly number: number;
      /** What happened to it: opened, new commits, a review, closed, merged. */
      readonly what: 'opened' | 'updated' | 'reviewed' | 'closed' | 'merged';
    }
  /** A delivery ECF has no use for. It is accepted and not acted on. */
  | { readonly type: 'other'; readonly name: string };

/** What a delivery of the provider turned out to be. */
export type Delivery =
  | {
      readonly accepted: true;
      /** The id the provider gave the delivery, to recognise one that is sent again. */
      readonly id: string;
      readonly event: GitEvent;
    }
  | { readonly accepted: false; readonly reason: string };

export interface GitProviderPort {
  /** The name of the provider for people, for example `GitHub`. */
  readonly label: string;
  readonly capabilities: GitCapabilities;
  /** A repository by its name at the provider. Nothing is asked until it is used. */
  repository(name: string): GitRepository;
  /**
   * The repositories ECF can work with at the provider, for a person who chooses one. No more
   * than some hundreds; `complete` says whether these are all.
   */
  repositories(): Promise<{
    readonly repositories: readonly RepositoryInfo[];
    readonly complete: boolean;
  }>;
  /**
   * An account of the provider by the id the provider gives it: its name there, and whether it
   * is a person. Nothing when the provider has no such account.
   *
   * @throws When the provider cannot be asked.
   */
  account(id: string): Promise<GitAccount | null>;
  /**
   * Why the provider does not take the key of ECF, or nothing when it does (RUN-16).
   *
   * @throws When it could not be told, as when the provider does not answer.
   */
  keyRefused?(): Promise<string | undefined>;
  /**
   * Checks that a delivery comes from the provider and says what it is about (NFR-05).
   *
   * @param headers The headers of the request, with names in lower case.
   * @param body The body exactly as it was received: the signature is over these bytes.
   */
  delivery(headers: Readonly<Record<string, string | undefined>>, body: Uint8Array): Delivery;
}
