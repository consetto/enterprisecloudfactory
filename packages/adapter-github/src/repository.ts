/**
 * One repository at GitHub, as ECF works with it through the git provider port.
 *
 * Every operation asks for a token of the kind of work it does (`app-auth.ts`). Each is one or a
 * few calls of GitHub's REST interface; the names of that interface stay in this file.
 */

import { createHash } from 'node:crypto';
import type {
  Branch,
  BranchProtection,
  ChangedFile,
  CheckFinding,
  CheckReport,
  CommitOutcome,
  CommitStatus,
  Comparison,
  FileChange,
  FileVersion,
  GitAccount,
  GitOutcome,
  GitRepository,
  PipelineRun,
  PipelineStart,
  PullRequest,
  RepositoryInfo,
  Review,
  ReviewRemark,
  RevisionFiles,
} from '@ecf/core';
import { type Api, GitHubError, path, slashed } from './api.ts';
import type { AppAuth, Scope } from './app-auth.ts';
import { type ArchiveFiles, readArchive } from './archive.ts';
import { FileCache, RevisionCache } from './revision-cache.ts';
import { readZip } from './zip.ts';

/** GitHub takes this many findings with one call. */
const FINDINGS_PER_CALL = 50;
/** GitHub lists at most this many commits of a pull request. */
const COMMITS_OF_PULL = 250;
/** GitHub lists at most this many changed files of a comparison. */
const COMPARED_FILES = 300;
/** The longest summary and the longest description GitHub takes. */
const SUMMARY_LENGTH = 65_000;
const DESCRIPTION_LENGTH = 140;
/** GitHub takes a comment of 65,536 characters at most. */
const COMMENT_LENGTH = 65_000;
const COMMENT_CUT = '\n\n…\n\nThe rest is left out here: GitHub takes no longer comment.';
/** How many branches a list for a person holds at most. */
const BRANCHES_LISTED = 300;
/** How many pages of comments are read from the newest back, a hundred comments each. */
const COMMENT_PAGES = 10;

/** What a workflow run stored is fetched packed; more than this is refused before unpacking. */
const MAX_PACKED_BYTES = 50 * 1024 * 1024;

type Json = Readonly<Record<string, unknown>>;

const RUN_STATES: Readonly<Record<string, PipelineRun['state']>> = {
  completed: 'ended',
  in_progress: 'running',
};
const CONCLUSIONS: Readonly<Record<string, PipelineRun['conclusion']>> = {
  success: 'succeeded',
  failure: 'failed',
  startup_failure: 'failed',
  cancelled: 'cancelled',
  timed_out: 'timed-out',
};

const text = (row: Json | undefined | null, name: string): string =>
  typeof row?.[name] === 'string' ? (row[name] as string) : '';
const number = (row: Json | undefined | null, name: string): number =>
  typeof row?.[name] === 'number' ? (row[name] as number) : 0;
const object = (row: Json | undefined | null, name: string): Json | null =>
  typeof row?.[name] === 'object' && row[name] !== null ? (row[name] as Json) : null;
const list = (value: unknown): Json[] => (Array.isArray(value) ? (value as Json[]) : []);

export const accountOf = (user: Json | null): GitAccount => ({
  id: String(user?.id ?? ''),
  login: text(user, 'login'),
  // Apps and bots have the type `Bot`. Only a `User` is a person.
  kind: text(user, 'type') === 'User' ? 'person' : 'program',
});

/** A repository as GitHub describes it, alone or in a list. */
export const repositoryInfoOf = (row: Json, name = ''): RepositoryInfo => ({
  id: String(row.id ?? ''),
  name: text(row, 'full_name') || name,
  defaultBranch: text(row, 'default_branch'),
  private: row.private === true,
  url: text(row, 'html_url'),
});

/** A comment within the length GitHub takes: one that is longer ends with a line that says so. */
const fitting = (body: string): string =>
  body.length <= COMMENT_LENGTH
    ? body
    : `${body.slice(0, COMMENT_LENGTH - COMMENT_CUT.length)}${COMMENT_CUT}`;

function pullRequestOf(row: Json): PullRequest {
  const merged = text(row, 'merged_at');
  const mergeCommit = text(row, 'merge_commit_sha');
  return {
    number: number(row, 'number'),
    title: text(row, 'title'),
    state: merged !== '' ? 'merged' : text(row, 'state') === 'open' ? 'open' : 'closed',
    draft: row.draft === true,
    head: { branch: text(object(row, 'head'), 'ref'), commit: text(object(row, 'head'), 'sha') },
    base: { branch: text(object(row, 'base'), 'ref') },
    author: accountOf(object(row, 'user')),
    // A fork that was deleted has no repository any more: it was not this one.
    fromFork:
      text(object(object(row, 'head'), 'repo'), 'full_name') !==
      text(object(object(row, 'base'), 'repo'), 'full_name'),
    mergedAt: merged === '' ? null : merged,
    // Of an open pull request GitHub gives the commit of a trial merge, which is in no branch.
    ...(merged === '' || mergeCommit === '' ? {} : { mergeCommit }),
    url: text(row, 'html_url'),
  };
}

const REVIEW_STATES: Readonly<Record<string, Review['state']>> = {
  APPROVED: 'approved',
  CHANGES_REQUESTED: 'changes-requested',
  COMMENTED: 'commented',
  DISMISSED: 'dismissed',
};

const CHANGES: Readonly<Record<string, ChangedFile['change']>> = {
  added: 'added',
  copied: 'added',
  removed: 'removed',
  modified: 'modified',
  changed: 'modified',
  renamed: 'renamed',
};

const LEVELS: Readonly<Record<CheckFinding['severity'], string>> = {
  error: 'failure',
  warning: 'warning',
  info: 'notice',
};

const refused = (error: unknown): string =>
  error instanceof GitHubError ? error.message : String((error as Error).message ?? error);

export class GitHubRepository implements GitRepository {
  readonly name: string;
  private readonly api: Api;
  private readonly auth: AppAuth;
  private readonly root: string;
  /** The revisions read lately, by commit. */
  private readonly revisions = new RevisionCache();
  /** Single files read lately, by commit and path. */
  private readonly single = new FileCache();

  /** @throws When the name is not of the form `owner/name`. */
  constructor(api: Api, auth: AppAuth, name: string) {
    // A part of dots only would lead the address elsewhere than to a repository.
    if (!/^[\w.-]+\/[\w.-]+$/.test(name) || name.split('/').some((part) => /^\.+$/.test(part))) {
      throw new Error(`"${name}" is no name of a repository at GitHub: owner/name is expected.`);
    }
    const [owner = '', repository = ''] = name.split('/');
    this.api = api;
    this.auth = auth;
    this.name = name;
    this.root = path('repos', owner, repository);
  }

  private async call(scope: Scope) {
    return {
      token: await this.auth.token(this.name, scope),
      // A token GitHub no longer takes, as after the App was installed anew, is replaced once.
      renew: (refused: string) => this.auth.renewed(this.name, scope, refused),
    };
  }

  async info(): Promise<RepositoryInfo> {
    const { body } = await this.api.json<Json>(this.root, await this.call('read'));
    return repositoryInfoOf(body, this.name);
  }

  async branches(
    options: { readonly prefix?: string } = {},
  ): Promise<{ readonly branches: readonly Branch[]; readonly complete: boolean }> {
    const call = await this.call('read');
    const prefix = options.prefix?.trim() ?? '';
    if (prefix === '') {
      const { entries, complete } = await this.api.list<Json>(
        `${this.root}/branches`,
        call,
        BRANCHES_LISTED,
      );
      return {
        branches: entries.slice(0, BRANCHES_LISTED).map((row) => ({
          name: text(row, 'name'),
          commit: text(object(row, 'commit'), 'sha'),
          protected: row.protected === true,
        })),
        complete,
      };
    }
    // No name of a branch has such a part, and in an address it would lead elsewhere.
    if (prefix.split('/').some((part) => part === '.' || part === '..')) {
      return { branches: [], complete: true };
    }
    // By the start of the name, so that a repository with very many branches is searched at
    // GitHub. That list does not say which are protected; the protected ones are few.
    const [refs, guarded] = await Promise.all([
      this.api.list<Json>(
        `${this.root}/git/matching-refs/heads/${slashed(prefix)}`,
        call,
        BRANCHES_LISTED,
      ),
      this.api.list<Json>(
        `${this.root}/branches`,
        { ...call, query: { protected: 'true' } },
        BRANCHES_LISTED,
      ),
    ]);
    const protectedNames = new Set(guarded.entries.map((row) => text(row, 'name')));
    return {
      branches: refs.entries
        .slice(0, BRANCHES_LISTED)
        .filter((row) => text(row, 'ref').startsWith('refs/heads/'))
        .map((row) => {
          const name = text(row, 'ref').slice('refs/heads/'.length);
          return {
            name,
            commit: text(object(row, 'object'), 'sha'),
            protected: protectedNames.has(name),
          };
        }),
      complete: refs.complete,
    };
  }

  async branchHead(branch: string): Promise<string | null> {
    const answer = await this.api.json<Json>(
      `${this.root}/git/ref/heads/${slashed(branch)}`,
      await this.call('read'),
      [404],
    );
    if (answer.status === 404) return null;
    return text(object(answer.body, 'object'), 'sha') || null;
  }

  async file(commit: string, filePath: string): Promise<string | null> {
    // From a revision that is kept as a whole, where it holds the file. A file it left out,
    // as too large or no text, is asked for by itself.
    const kept = this.revisions.peek(commit)?.files.get(filePath);
    if (kept !== undefined) return kept;
    return this.single.get(commit, filePath, () => this.readFile(commit, filePath));
  }

  private async readFile(commit: string, filePath: string): Promise<string | null> {
    const call = await this.call('read');
    const answer = await this.api.json<Json | Json[]>(
      `${this.root}/contents/${slashed(filePath)}`,
      { ...call, query: { ref: commit } },
      [404],
    );
    // A folder is answered as a list.
    if (answer.status === 404 || Array.isArray(answer.body)) return null;
    const entry = answer.body as Json;
    if (text(entry, 'type') !== 'file') return null;
    let encoded = text(entry, 'content');
    if (encoded === '' && number(entry, 'size') > 0) {
      // A large file comes without its content; its blob has it.
      const blob = await this.api.json<Json>(
        `${this.root}/git/blobs/${encodeURIComponent(text(entry, 'sha'))}`,
        call,
      );
      encoded = text(blob.body, 'content');
    }
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(encoded, 'base64'));
    } catch {
      throw new Error(`${filePath} is no text file.`);
    }
  }

  async files(
    commit: string,
    options: { readonly under?: readonly string[] } = {},
  ): Promise<RevisionFiles> {
    const under = options.under?.map((folder) => folder.replace(/^\/+/, ''));
    // A commit is read from GitHub once: its files never change.
    const whole = await this.revisions.get(commit, () => this.download(commit));
    // A reader gets a map of its own: what it does with it is not seen by the next one.
    const files = new Map<string, string>();
    for (const [filePath, content] of whole.files) {
      if (under === undefined || under.some((folder) => filePath.startsWith(folder))) {
        files.set(filePath, content);
      }
    }
    const skipped = whole.skipped.filter(
      (entry) => under === undefined || under.some((folder) => entry.path.startsWith(folder)),
    );
    return { commit, files, skipped };
  }

  private download(commit: string): Promise<ArchiveFiles> {
    // One revision at a time: an archive is held packed, unpacked and as text while it is
    // read, and two large ones at once are more than an instance has.
    return this.api.oneAtATime(async () => {
      const archive = await this.api.bytes(
        `${this.root}/tarball/${encodeURIComponent(commit)}`,
        await this.call('read'),
      );
      return readArchive(archive);
    });
  }

  async compare(base: string, head: string): Promise<Comparison> {
    const answer = await this.api.json<Json>(
      `${this.root}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`,
      { ...(await this.call('read')), query: { per_page: 1 } },
      [404],
    );
    if (answer.status === 404) {
      // Two revisions without a common commit are answered as not found, and so is a revision
      // that does not exist. The message tells them apart.
      if (/common ancestor/i.test(text(answer.body, 'message'))) {
        return { mergeBase: null, ahead: 0, behind: 0, files: [], complete: true };
      }
      throw new GitHubError(404, text(answer.body, 'message') || 'Not Found');
    }
    const files = list(answer.body.files).map((file): ChangedFile => {
      const change = CHANGES[text(file, 'status')] ?? 'modified';
      const previous = text(file, 'previous_filename');
      return {
        path: text(file, 'filename'),
        change,
        ...(change === 'renamed' && previous !== '' ? { previousPath: previous } : {}),
      };
    });
    return {
      mergeBase: text(object(answer.body, 'merge_base_commit'), 'sha') || null,
      ahead: number(answer.body, 'ahead_by'),
      behind: number(answer.body, 'behind_by'),
      files,
      complete: files.length < COMPARED_FILES,
    };
  }

  async history(branch: string, filePath: string, limit: number): Promise<FileVersion[]> {
    const answer = await this.api.json<Json[]>(
      `${this.root}/commits`,
      {
        ...(await this.call('read')),
        query: { sha: branch, path: filePath, per_page: Math.max(1, Math.min(limit, 100)) },
      },
      [404, 409],
    );
    // No such branch, or a repository without commits.
    if (answer.status === 404 || answer.status === 409) return [];
    return list(answer.body).map((row) => {
      const commit = object(row, 'commit');
      const author = object(commit, 'author');
      return {
        commit: text(row, 'sha'),
        message: (text(commit, 'message').split('\n')[0] ?? '').slice(0, 300),
        author: text(object(row, 'author'), 'login') || text(author, 'name'),
        at: text(author, 'date'),
      };
    });
  }

  async createBranch(branch: string, commit: string): Promise<GitOutcome> {
    try {
      await this.api.json(`${this.root}/git/refs`, {
        ...(await this.call('code')),
        method: 'POST',
        body: { ref: `refs/heads/${branch}`, sha: commit },
      });
      return { ok: true };
    } catch (error) {
      if (error instanceof GitHubError && error.status < 500) {
        return { ok: false, message: error.message };
      }
      throw error;
    }
  }

  async deleteBranch(branch: string): Promise<GitOutcome> {
    try {
      await this.api.json(`${this.root}/git/refs/heads/${slashed(branch)}`, {
        ...(await this.call('code')),
        method: 'DELETE',
      });
      return { ok: true };
    } catch (error) {
      if (error instanceof GitHubError && error.status < 500) {
        return { ok: false, message: error.message };
      }
      throw error;
    }
  }

  async commit(input: {
    readonly branch: string;
    readonly expectedHead: string;
    readonly message: string;
    readonly changes: readonly FileChange[];
  }): Promise<CommitOutcome> {
    if (input.changes.length === 0) {
      return { ok: false, reason: 'refused', message: 'A commit without a change is not made.' };
    }
    const head = await this.branchHead(input.branch);
    if (head !== input.expectedHead) {
      return {
        ok: false,
        reason: 'head-moved',
        message:
          head === null
            ? `The branch ${input.branch} does not exist.`
            : `The branch ${input.branch} points to ${head}, not to ${input.expectedHead}.`,
      };
    }
    const call = await this.call('code');
    try {
      const parent = await this.api.json<Json>(
        `${this.root}/git/commits/${encodeURIComponent(input.expectedHead)}`,
        call,
      );
      const tree = await this.api.json<Json>(`${this.root}/git/trees`, {
        ...call,
        method: 'POST',
        body: {
          base_tree: text(object(parent.body, 'tree'), 'sha'),
          tree: input.changes.map((change) =>
            change.content === null
              ? { path: change.path, mode: '100644', type: 'blob', sha: null }
              : { path: change.path, mode: '100644', type: 'blob', content: change.content },
          ),
        },
      });
      // Without an author of its own the commit is the App's, and GitHub signs it.
      const commit = await this.api.json<Json>(`${this.root}/git/commits`, {
        ...call,
        method: 'POST',
        body: {
          message: input.message,
          tree: text(tree.body, 'sha'),
          parents: [input.expectedHead],
        },
      });
      const sha = text(commit.body, 'sha');
      // Not forced: GitHub refuses when the branch moved since it was read above.
      const moved = await this.api.json<Json>(
        `${this.root}/git/refs/heads/${slashed(input.branch)}`,
        { ...call, method: 'PATCH', body: { sha, force: false } },
        [422],
      );
      if (moved.status === 422) {
        return {
          ok: false,
          reason: 'head-moved',
          message: `GitHub did not move the branch ${input.branch}: ${text(moved.body, 'message')}`,
        };
      }
      return { ok: true, commit: sha };
    } catch (error) {
      if (error instanceof GitHubError && error.status < 500) {
        return { ok: false, reason: 'refused', message: error.message };
      }
      throw error;
    }
  }

  async openPullRequest(input: {
    readonly head: string;
    readonly base: string;
    readonly title: string;
    readonly body: string;
    readonly draft?: boolean;
  }): Promise<PullRequest> {
    const { body } = await this.api.json<Json>(`${this.root}/pulls`, {
      ...(await this.call('pullRequests')),
      method: 'POST',
      body: {
        head: input.head,
        base: input.base,
        title: input.title,
        body: input.body,
        draft: input.draft === true,
      },
    });
    return pullRequestOf(body);
  }

  async pullRequest(pullNumber: number): Promise<PullRequest | null> {
    const answer = await this.api.json<Json>(
      `${this.root}/pulls/${pullNumber}`,
      await this.call('read'),
      [404],
    );
    return answer.status === 404 ? null : pullRequestOf(answer.body);
  }

  async pullRequestsOf(branch: string): Promise<readonly PullRequest[]> {
    const owner = this.name.split('/')[0] ?? '';
    const { entries } = await this.api.list<Json>(
      `${this.root}/pulls`,
      {
        ...(await this.call('read')),
        query: { head: `${owner}:${branch}`, state: 'all', sort: 'created', direction: 'desc' },
      },
      100,
    );
    const found = entries.map(pullRequestOf);
    return [
      ...found.filter((pull) => pull.state === 'open'),
      ...found.filter((pull) => pull.state !== 'open'),
    ];
  }

  async openPullRequests(
    base: string,
  ): Promise<{ readonly pulls: readonly PullRequest[]; readonly complete: boolean }> {
    const { entries, complete } = await this.api.list<Json>(
      `${this.root}/pulls`,
      {
        ...(await this.call('read')),
        query: { base, state: 'open', sort: 'updated', direction: 'desc' },
      },
      100,
    );
    return { pulls: entries.slice(0, 100).map(pullRequestOf), complete };
  }

  async updatePullRequest(
    pullNumber: number,
    change: { readonly title?: string; readonly body?: string; readonly close?: true },
  ): Promise<PullRequest> {
    const { body } = await this.api.json<Json>(`${this.root}/pulls/${pullNumber}`, {
      ...(await this.call('pullRequests')),
      method: 'PATCH',
      body: {
        ...(change.title === undefined ? {} : { title: change.title }),
        ...(change.body === undefined ? {} : { body: change.body }),
        ...(change.close ? { state: 'closed' } : {}),
      },
    });
    return pullRequestOf(body);
  }

  async comment(pullNumber: number, body: string): Promise<string> {
    // A comment on a pull request as a whole is a comment on the issue of the same number.
    const created = await this.api.json<Json>(`${this.root}/issues/${pullNumber}/comments`, {
      ...(await this.call('pullRequests')),
      method: 'POST',
      body: { body: fitting(body) },
    });
    return String(created.body.id);
  }

  async updateComment(commentId: string, body: string): Promise<boolean> {
    if (!/^\d+$/.test(commentId)) return false;
    const answer = await this.api.json(
      `${this.root}/issues/comments/${commentId}`,
      { ...(await this.call('pullRequests')), method: 'PATCH', body: { body: fitting(body) } },
      [404],
    );
    return answer.status !== 404;
  }

  async findComment(pullNumber: number, containing: string): Promise<string | undefined> {
    // GitHub lists the comments of a pull request oldest first only. Read from the end, so
    // that the newest are found however many there are.
    const pages = this.api.pagesFromEnd<Json>(
      `${this.root}/issues/${pullNumber}/comments`,
      await this.call('read'),
      COMMENT_PAGES,
    );
    for await (const page of pages) {
      for (let at = page.length - 1; at >= 0; at -= 1) {
        const entry = page[at];
        // Only what a program wrote: a person who copies the mark into a comment of their own
        // would otherwise have ECF write its review there, and leave its own comment as it was.
        if (
          typeof entry?.body === 'string' &&
          entry.body.includes(containing) &&
          text(object(entry, 'user'), 'type') === 'Bot'
        ) {
          return String(entry.id);
        }
      }
    }
    return undefined;
  }

  async reviews(pullNumber: number): Promise<readonly Review[]> {
    return (await this.reviewsOf(pullNumber)).reviews;
  }

  async reviewsOf(
    pullNumber: number,
  ): Promise<{ readonly reviews: readonly Review[]; readonly complete: boolean }> {
    const { entries, complete } = await this.api.list<Json>(
      `${this.root}/pulls/${pullNumber}/reviews`,
      await this.call('read'),
    );
    const reviews: Review[] = [];
    for (const entry of entries) {
      const state = REVIEW_STATES[text(entry, 'state')];
      const user = object(entry, 'user');
      // A review that is not submitted yet, or whose author no longer exists, says nothing.
      if (state === undefined || user === null) continue;
      reviews.push({
        id: String(entry.id ?? ''),
        by: accountOf(user),
        state,
        commit: text(entry, 'commit_id'),
        at: text(entry, 'submitted_at'),
      });
    }
    return { reviews, complete };
  }

  async remarks(
    pullNumber: number,
  ): Promise<{ readonly remarks: readonly ReviewRemark[]; readonly complete: boolean }> {
    const call = await this.call('read');
    const [reviews, atLines] = await Promise.all([
      this.api.list<Json>(`${this.root}/pulls/${pullNumber}/reviews`, call),
      this.api.list<Json>(`${this.root}/pulls/${pullNumber}/comments`, call),
    ]);
    const remarks: ReviewRemark[] = [];
    for (const entry of reviews.entries) {
      const user = object(entry, 'user');
      const said = text(entry, 'body').trim();
      // A review that is not submitted yet is not said; one without words says nothing here.
      if (REVIEW_STATES[text(entry, 'state')] === undefined || user === null || said === '') {
        continue;
      }
      remarks.push({
        review: String(entry.id ?? ''),
        by: accountOf(user),
        path: null,
        line: null,
        text: said,
      });
    }
    for (const entry of atLines.entries) {
      const user = object(entry, 'user');
      const said = text(entry, 'body').trim();
      // What is written at a line belongs to a review, also where GitHub made one for it alone.
      const review = entry.pull_request_review_id;
      if (
        user === null ||
        said === '' ||
        (typeof review !== 'number' && typeof review !== 'string')
      ) {
        continue;
      }
      // A line that a later commit moved or removed is named as the reviewed commit had it.
      const line = typeof entry.line === 'number' ? entry.line : entry.original_line;
      remarks.push({
        review: String(review),
        by: accountOf(user),
        path: text(entry, 'path') || null,
        line: typeof line === 'number' ? line : null,
        text: said,
      });
    }
    return { remarks, complete: reviews.complete && atLines.complete };
  }

  async writers(pullNumber: number): Promise<{
    readonly accounts: readonly GitAccount[];
    readonly complete: boolean;
    readonly unattributed: number;
  }> {
    const { entries, complete } = await this.api.list<Json>(
      `${this.root}/pulls/${pullNumber}/commits`,
      await this.call('read'),
      COMMITS_OF_PULL,
    );
    const accounts = new Map<string, GitAccount>();
    let unattributed = 0;
    for (const entry of entries) {
      let named = true;
      for (const user of [object(entry, 'author'), object(entry, 'committer')]) {
        // A commit whose e-mail address belongs to no account names nobody here: who wrote
        // it, or brought it to the branch, is then not known.
        const account = user === null ? undefined : accountOf(user);
        if (account === undefined || account.id === '') named = false;
        else accounts.set(account.id, account);
      }
      if (!named) unattributed += 1;
    }
    // GitHub lists no more commits of a pull request than this, however many it has.
    return {
      accounts: [...accounts.values()],
      complete: complete && entries.length < COMMITS_OF_PULL,
      unattributed,
    };
  }

  async reportCheck(report: CheckReport): Promise<void> {
    const call = await this.call('checks');
    // GitHub refuses the whole report for one finding at a line that is none. Such a finding
    // is left out at its line; the summary holds what the check found.
    const placed = (report.findings ?? []).filter((finding) => {
      const end = finding.endLine ?? finding.line;
      return (
        Number.isInteger(finding.line) &&
        finding.line >= 1 &&
        Number.isInteger(end) &&
        end >= finding.line
      );
    });
    const findings = placed.map((finding) => ({
      path: finding.path,
      start_line: finding.line,
      end_line: finding.endLine ?? finding.line,
      annotation_level: LEVELS[finding.severity],
      message: finding.message,
      ...(finding.title === undefined ? {} : { title: finding.title }),
    }));
    const notShown = (report.findings ?? []).length - placed.length;
    const output = (missing: number) => {
      const note =
        missing === 0
          ? ''
          : `\n\n${missing} ${missing === 1 ? 'finding is' : 'findings are'} not shown at the lines of the files: ${
              missing === notShown
                ? 'they name no line of a file'
                : 'GitHub did not take them, or they name no line of a file'
            }.`;
      return {
        title: report.title,
        summary: `${report.summary.slice(0, SUMMARY_LENGTH - note.length)}${note}`,
      };
    };
    const created = await this.api.json<Json>(`${this.root}/check-runs`, {
      ...call,
      method: 'POST',
      body: {
        name: report.name,
        head_sha: report.commit,
        ...(report.state === 'running'
          ? { status: 'in_progress' }
          : {
              status: 'completed',
              conclusion:
                report.state === 'passed'
                  ? 'success'
                  : report.state === 'failed'
                    ? 'failure'
                    : 'neutral',
            }),
        ...(report.url === undefined ? {} : { details_url: report.url }),
        output: { ...output(notShown), annotations: findings.slice(0, FINDINGS_PER_CALL) },
      },
    });
    // GitHub takes the findings in portions and adds each to those it has. The check stands
    // from here on: a portion GitHub does not take costs its findings at their lines, and
    // not the check.
    const check = `${this.root}/check-runs/${String(created.body.id)}`;
    let lost = 0;
    for (let from = FINDINGS_PER_CALL; from < findings.length; from += FINDINGS_PER_CALL) {
      const portion = findings.slice(from, from + FINDINGS_PER_CALL);
      try {
        await this.api.json(check, {
          ...call,
          method: 'PATCH',
          body: { output: { ...output(notShown), annotations: portion } },
        });
      } catch (error) {
        if (!(error instanceof GitHubError)) throw error;
        lost += portion.length;
        // Asked to wait, or unwell: the portions after this one would fare the same.
        if (error.status === 429 || error.status >= 500) {
          lost += Math.max(0, findings.length - from - FINDINGS_PER_CALL);
          break;
        }
      }
    }
    if (lost > 0) {
      // Said in the check, where the findings are missed. When that fails too, it stays unsaid.
      await this.api
        .json(check, { ...call, method: 'PATCH', body: { output: output(notShown + lost) } })
        .catch(() => undefined);
    }
  }

  async setStatus(commit: string, status: CommitStatus): Promise<void> {
    await this.api.json(`${this.root}/statuses/${encodeURIComponent(commit)}`, {
      ...(await this.call('checks')),
      method: 'POST',
      body: {
        state: status.state,
        context: status.context,
        description: status.description.slice(0, DESCRIPTION_LENGTH),
        ...(status.url === undefined ? {} : { target_url: status.url }),
      },
    });
  }

  async statuses(commit: string): Promise<readonly CommitStatus[]> {
    const { body } = await this.api.json<Json>(
      `${this.root}/commits/${encodeURIComponent(commit)}/status`,
      { ...(await this.call('read')), query: { per_page: 100 } },
    );
    return list(body.statuses).map((status) => {
      const state = text(status, 'state');
      const url = text(status, 'target_url');
      return {
        context: text(status, 'context'),
        state: state === 'success' || state === 'failure' || state === 'error' ? state : 'pending',
        description: text(status, 'description'),
        ...(url === '' ? {} : { url }),
      };
    });
  }

  /**
   * How the branch is protected, from GitHub's two places for it: the rules of the repository
   * and of its organisation, and the protection of the branch itself. What one of them says is
   * the least that holds. When one cannot be read and the other shows no protection, ECF does
   * not know, and says so.
   */
  async protection(branch: string): Promise<BranchProtection> {
    const unknown: string[] = [];
    let pullRequestRequired = false;
    let approvals = 0;
    let dismisses = false;
    let lastPush = false;
    const checks = new Set<string>();

    try {
      const { entries } = await this.api.list<Json>(
        `${this.root}/rules/branches/${slashed(branch)}`,
        await this.call('read'),
      );
      for (const rule of entries) {
        const parameters = object(rule, 'parameters');
        if (text(rule, 'type') === 'pull_request') {
          pullRequestRequired = true;
          approvals = Math.max(approvals, number(parameters, 'required_approving_review_count'));
          dismisses ||= parameters?.dismiss_stale_reviews_on_push === true;
          lastPush ||= parameters?.require_last_push_approval === true;
        } else if (text(rule, 'type') === 'required_status_checks') {
          for (const check of list(parameters?.required_status_checks)) {
            if (text(check, 'context') !== '') checks.add(text(check, 'context'));
          }
        }
      }
    } catch (error) {
      unknown.push(`the rules of the repository could not be read (${refused(error)})`);
    }

    try {
      const answer = await this.api.json<Json>(
        `${this.root}/branches/${slashed(branch)}/protection`,
        await this.call('settings'),
        [404],
      );
      // 404 with "Branch not protected" is an answer: this place holds no protection.
      if (answer.status !== 404) {
        const reviews = object(answer.body, 'required_pull_request_reviews');
        if (reviews) {
          pullRequestRequired = true;
          approvals = Math.max(approvals, number(reviews, 'required_approving_review_count'));
          dismisses ||= reviews.dismiss_stale_reviews === true;
          lastPush ||= reviews.require_last_push_approval === true;
        }
        const required = object(answer.body, 'required_status_checks');
        for (const context of Array.isArray(required?.contexts) ? required.contexts : []) {
          if (typeof context === 'string') checks.add(context);
        }
        for (const check of list(required?.checks)) {
          if (text(check, 'context') !== '') checks.add(text(check, 'context'));
        }
      } else if (!/not protected/i.test(text(answer.body, 'message'))) {
        unknown.push('the branch was not found');
      }
    } catch (error) {
      unknown.push(`the protection of the branch could not be read (${refused(error)})`);
    }

    if (unknown.length > 0 && !pullRequestRequired) {
      return { known: false, reason: `GitHub did not tell: ${unknown.join('; ')}.` };
    }
    return {
      known: true,
      pullRequestRequired,
      approvals,
      dismissesStaleApprovals: dismisses,
      approvalOfLastPush: lastPush,
      requiredChecks: [...checks].sort(),
    };
  }

  async startPipeline(input: {
    readonly pipeline: string;
    readonly branch: string;
    readonly inputs: Readonly<Record<string, string>>;
  }): Promise<PipelineStart> {
    try {
      const { body } = await this.api.json<Json | undefined>(
        `${this.root}/actions/workflows/${encodeURIComponent(input.pipeline)}/dispatches`,
        {
          ...(await this.call('pipelines')),
          method: 'POST',
          // Without the details GitHub answers with nothing, and the run could only be guessed.
          body: { ref: input.branch, inputs: input.inputs, return_run_details: true },
        },
      );
      const id = body?.workflow_run_id;
      if (typeof id !== 'number' && typeof id !== 'string') {
        return { ok: false, message: 'GitHub started the workflow and did not say which run.' };
      }
      return { ok: true, id: String(id), url: text(body, 'html_url') };
    } catch (error) {
      if (error instanceof GitHubError && error.status < 500) {
        return { ok: false, message: error.message };
      }
      throw error;
    }
  }

  async cancelPipelineRun(id: string): Promise<boolean> {
    if (!/^\d{1,20}$/.test(id)) return false;
    try {
      await this.api.json<Json | undefined>(`${this.root}/actions/runs/${id}/cancel`, {
        ...(await this.call('pipelines')),
        method: 'POST',
      });
      return true;
    } catch (error) {
      // 409: the run has ended. 404: the repository has no such run.
      if (error instanceof GitHubError && (error.status === 409 || error.status === 404)) {
        return false;
      }
      throw error;
    }
  }

  async pipelineRun(id: string): Promise<PipelineRun | null> {
    if (!/^\d{1,20}$/.test(id)) return null;
    const answer = await this.api.json<Json>(
      `${this.root}/actions/runs/${id}`,
      await this.call('pipelines'),
      [404],
    );
    if (answer.status === 404) return null;
    const row = answer.body;
    const state = RUN_STATES[text(row, 'status')] ?? 'waiting';
    return {
      id: String(row.id ?? id),
      state,
      conclusion: state === 'ended' ? (CONCLUSIONS[text(row, 'conclusion')] ?? 'other') : null,
      event: text(row, 'event'),
      pipeline: text(row, 'path').split('@')[0] ?? '',
      branch: text(row, 'head_branch'),
      commit: text(row, 'head_sha'),
      called: list(row.referenced_workflows).map((called) => {
        const [file = '', reference = ''] = text(called, 'path').split('@');
        const commit = text(called, 'sha');
        // Pinned: the caller wrote the commit itself, where a branch or a tag could move.
        return { pipeline: file, commit, pinned: commit !== '' && reference === commit };
      }),
      startedBy: accountOf(object(row, 'triggering_actor') ?? object(row, 'actor')),
      url: text(row, 'html_url'),
    };
  }

  async pipelineFiles(
    id: string,
    name: string,
    limit: number,
  ): Promise<ReadonlyMap<string, Uint8Array> | null> {
    if (!/^\d{1,20}$/.test(id)) return null;
    const call = await this.call('pipelines');
    const { body } = await this.api.json<Json>(`${this.root}/actions/runs/${id}/artifacts`, {
      ...call,
      query: { name, per_page: 10 },
    });
    const stored = list(body.artifacts).find(
      (artifact) => text(artifact, 'name') === name && artifact.expired !== true,
    );
    if (!stored) return null;
    if (number(stored, 'size_in_bytes') > MAX_PACKED_BYTES) {
      throw new Error(`What the run stored as "${name}" is larger than ECF fetches.`);
    }
    const digest = /^sha256:([0-9a-f]{64})$/.exec(text(stored, 'digest'))?.[1];
    if (digest === undefined) {
      throw new Error(`GitHub keeps no digest of what the run stored as "${name}".`);
    }
    const packed = await this.api.bytes(
      `${this.root}/actions/artifacts/${number(stored, 'id')}/zip`,
      call,
    );
    if (createHash('sha256').update(packed).digest('hex') !== digest) {
      throw new Error(`What was fetched as "${name}" does not match the digest GitHub keeps.`);
    }
    return readZip(packed, limit);
  }
}
