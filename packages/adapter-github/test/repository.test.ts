import { describe, expect, it } from 'vitest';
import { Api } from '../src/api.ts';
import { GitHubError } from '../src/index.ts';
import { archiveOf, fakeGitHub, ROOT, type Route } from './fake-github.ts';

const base64 = (text: string) => Buffer.from(text).toString('base64');
const HEAD = '603a6d1f0c8e4d2a9b7c5e3f1a0b9c8d7e6f5a4b';
/** Another commit of the repository. */
const OLD = 'c0ffee1f0c8e4d2a9b7c5e3f1a0b9c8d7e6f5a4b';
const NEXT = 'b1e2d3c4f5a6978877665544332211ffeeddccbb';

/** A pull request as GitHub returns it, with what ECF reads of it. */
const pull = (change: Record<string, unknown> = {}) => ({
  number: 12,
  title: 'Promotions: overlap check',
  state: 'open',
  draft: false,
  merged_at: null,
  html_url: 'https://github.com/consetto/test-repo/pull/12',
  head: { ref: 'ecf/3-49-promotions', sha: HEAD, repo: { full_name: 'consetto/test-repo' } },
  base: { ref: 'main', sha: NEXT, repo: { full_name: 'consetto/test-repo' } },
  user: { id: 4711, login: 'ecf-consetto-dev[bot]', type: 'Bot' },
  ...change,
});

describe('reading a repository at GitHub', () => {
  it('describes the repository', async () => {
    const { repository } = fakeGitHub({
      [`GET ${ROOT}`]: () => ({
        json: {
          id: 1107,
          full_name: 'consetto/test-repo',
          default_branch: 'main',
          private: true,
          html_url: 'https://github.com/consetto/test-repo',
        },
      }),
    });
    expect(await repository.info()).toEqual({
      id: '1107',
      name: 'consetto/test-repo',
      defaultBranch: 'main',
      private: true,
      url: 'https://github.com/consetto/test-repo',
    });
  });

  it('gives the commit of a branch, also of one with a slash in its name, or nothing', async () => {
    const { repository } = fakeGitHub({
      [`GET ${ROOT}/git/ref/heads/ecf/3-49-promotions`]: () => ({
        json: { ref: 'refs/heads/ecf/3-49-promotions', object: { type: 'commit', sha: HEAD } },
      }),
    });
    expect(await repository.branchHead('ecf/3-49-promotions')).toBe(HEAD);
    expect(await repository.branchHead('gone')).toBeNull();
  });

  // GitHub breaks the encoded content into lines.
  it('reads one file of a revision, a large one through its blob, and nothing for a folder', async () => {
    const { repository, work } = fakeGitHub({
      [`GET ${ROOT}/contents/.ecf/manifest.yaml`]: () => ({
        json: {
          type: 'file',
          encoding: 'base64',
          size: 11,
          content: `${base64('schema: ecf').slice(0, 8)}\n${base64('schema: ecf').slice(8)}\n`,
        },
      }),
      [`GET ${ROOT}/contents/src/large.abap`]: () => ({
        json: { type: 'file', encoding: 'none', size: 2_000_000, content: '', sha: 'b10b' },
      }),
      [`GET ${ROOT}/git/blobs/b10b`]: () => ({
        json: { encoding: 'base64', content: base64('REPORT z.') },
      }),
      [`GET ${ROOT}/contents/src`]: () => ({ json: [{ type: 'file', name: 'a.abap' }] }),
      [`GET ${ROOT}/contents/logo.png`]: () => ({
        json: {
          type: 'file',
          encoding: 'base64',
          size: 4,
          content: Buffer.from([0x89, 0x50, 0xff, 0xfe]).toString('base64'),
        },
      }),
    });
    expect(await repository.file(HEAD, '.ecf/manifest.yaml')).toBe('schema: ecf');
    expect(work()[0]?.query).toEqual({ ref: HEAD });
    expect(await repository.file(HEAD, 'src/large.abap')).toBe('REPORT z.');
    expect(await repository.file(HEAD, 'src')).toBeNull();
    expect(await repository.file(HEAD, 'missing.txt')).toBeNull();
    await expect(repository.file(HEAD, 'logo.png')).rejects.toThrow('logo.png is no text file.');
  });

  it('reads all text files of a revision with one call, and says which it left out', async () => {
    const long = `src/${'deep/'.repeat(25)}zcl_promo.clas.abap`;
    const { repository, work } = fakeGitHub({
      [`GET ${ROOT}/tarball/${HEAD}`]: () => ({
        bytes: archiveOf({
          'README.md': '# Test\n',
          'src/zcl_promo.clas.abap': 'CLASS zcl_promo DEFINITION.\nENDCLASS.\n',
          [long]: 'CLASS zcl_deep DEFINITION.\n',
          'src/umlaut.txt': 'Grüße',
          'docs/logo.png': new Uint8Array([0x89, 0x50, 0xff, 0xfe]),
        }),
      }),
    });
    const all = await repository.files(HEAD);
    expect(all.commit).toBe(HEAD);
    expect([...all.files.keys()]).toEqual([
      'README.md',
      'src/zcl_promo.clas.abap',
      long,
      'src/umlaut.txt',
    ]);
    expect(all.files.get('src/umlaut.txt')).toBe('Grüße');
    expect(all.files.get(long)).toBe('CLASS zcl_deep DEFINITION.\n');
    expect(all.skipped).toEqual([{ path: 'docs/logo.png', reason: 'not text' }]);

    const part = await repository.files(HEAD, { under: ['/docs/', 'README'] });
    expect([...part.files.keys()]).toEqual(['README.md']);
    expect(part.skipped).toEqual([{ path: 'docs/logo.png', reason: 'not text' }]);
    // A commit never changes: the second reader got what the first one fetched.
    expect(work()).toHaveLength(1);
  });

  it('fetches a commit once for all who ask, also at the same moment, and each gets files of their own', async () => {
    let fetched = 0;
    const { repository } = fakeGitHub({
      [`GET ${ROOT}/tarball/${HEAD}`]: () => {
        fetched += 1;
        return { bytes: archiveOf({ 'src/a.abap': 'a\n', 'src/b.abap': 'b\n' }) };
      },
      // A branch moves: what it names is read each time.
      [`GET ${ROOT}/tarball/main`]: () => {
        fetched += 1;
        return { bytes: archiveOf({ 'src/a.abap': 'a\n' }) };
      },
    });
    const [one, two, three] = await Promise.all([
      repository.files(HEAD),
      repository.files(HEAD),
      repository.files(HEAD, { under: ['src/b'] }),
    ]);
    expect(fetched).toBe(1);
    expect([...three.files.keys()]).toEqual(['src/b.abap']);
    // What one reader does to its files does not reach the next.
    const own = one.files as Map<string, string>;
    own.delete('src/a.abap');
    own.set('src/new.abap', 'x');
    expect([...two.files.keys()]).toEqual(['src/a.abap', 'src/b.abap']);
    expect([...(await repository.files(HEAD)).files.keys()]).toEqual(['src/a.abap', 'src/b.abap']);
    expect(fetched).toBe(1);
    await repository.files('main');
    await repository.files('main');
    expect(fetched).toBe(3);
  });

  it('reads one file of a commit once, takes it from a revision that was read, and asks anew for a branch', async () => {
    const content = (text: string) => ({
      json: { type: 'file', content: Buffer.from(text).toString('base64'), size: text.length },
    });
    const { repository, work } = fakeGitHub({
      [`GET ${ROOT}/contents/src/a.abap`]: (seen) => content(`a at ${seen.query.ref}`),
      [`GET ${ROOT}/contents/src/gone.abap`]: () => ({
        status: 404,
        json: { message: 'Not Found' },
      }),
      [`GET ${ROOT}/tarball/${OLD}`]: () => ({
        bytes: archiveOf({ 'src/a.abap': 'a of the revision\n' }),
      }),
    });
    // Two readers at the same moment, and a third later: one call.
    const [one, two] = await Promise.all([
      repository.file(HEAD, 'src/a.abap'),
      repository.file(HEAD, 'src/a.abap'),
    ]);
    expect([one, two, await repository.file(HEAD, 'src/a.abap')]).toEqual(
      Array(3).fill(`a at ${HEAD}`),
    );
    expect(work()).toHaveLength(1);
    // That a file is not there is known as well.
    expect(await repository.file(HEAD, 'src/gone.abap')).toBeNull();
    expect(await repository.file(HEAD, 'src/gone.abap')).toBeNull();
    expect(work()).toHaveLength(2);
    // A branch moves.
    await repository.file('main', 'src/a.abap');
    await repository.file('main', 'src/a.abap');
    expect(work()).toHaveLength(4);
    // A revision that was read as a whole answers for its files.
    await repository.files(OLD);
    expect(await repository.file(OLD, 'src/a.abap')).toBe('a of the revision\n');
    expect(work()).toHaveLength(5);
  });

  it('does not keep a reading that failed', async () => {
    let fetched = 0;
    const { repository } = fakeGitHub({
      [`GET ${ROOT}/tarball/${HEAD}`]: () => {
        fetched += 1;
        return fetched === 1
          ? { bytes: new TextEncoder().encode('<html>') }
          : { bytes: archiveOf({ 'src/a.abap': 'a\n' }) };
      },
    });
    await expect(repository.files(HEAD)).rejects.toThrow('is no archive');
    expect([...(await repository.files(HEAD)).files.keys()]).toEqual(['src/a.abap']);
    expect(fetched).toBe(2);
  });

  it('gives a download up that is larger than ECF reads, whatever size GitHub announced', async () => {
    const { repository } = fakeGitHub(
      {
        [`GET ${ROOT}/tarball/${HEAD}`]: () => ({
          bytes: archiveOf({ 'src/a.abap': 'a'.repeat(50_000) }),
        }),
      },
      { downloadLimitBytes: 64 },
    );
    await expect(repository.files(HEAD)).rejects.toThrow('The download is larger than ECF reads.');
  });

  it('refuses what is no archive', async () => {
    const { repository } = fakeGitHub({
      [`GET ${ROOT}/tarball/${HEAD}`]: () => ({ bytes: new TextEncoder().encode('<html>') }),
    });
    await expect(repository.files(HEAD)).rejects.toThrow(
      'What GitHub sent as the archive of the revision is no archive.',
    );
  });

  it('lists the commits of a branch that changed a file, newest first', async () => {
    const { repository } = fakeGitHub({
      [`GET ${ROOT}/commits`]: () => ({
        json: [
          {
            sha: NEXT,
            commit: {
              message: 'Round commercially\n\nAs the design says.',
              author: { name: 'Ada Example', date: '2026-12-10T10:00:00Z' },
            },
            author: { login: 'ada' },
          },
          {
            sha: HEAD,
            // A commit of someone without an account of the provider.
            commit: {
              message: 'Add the class',
              author: { name: 'Bo', date: '2026-12-09T09:00:00Z' },
            },
            author: null,
          },
        ],
      }),
    });
    expect(await repository.history('main', 'src/zcl_promo.clas.abap', 20)).toEqual([
      { commit: NEXT, message: 'Round commercially', author: 'ada', at: '2026-12-10T10:00:00Z' },
      { commit: HEAD, message: 'Add the class', author: 'Bo', at: '2026-12-09T09:00:00Z' },
    ]);
  });

  it('has no history for a branch that is not there', async () => {
    const { repository } = fakeGitHub({
      [`GET ${ROOT}/commits`]: () => ({ status: 404, json: { message: 'Not Found' } }),
    });
    expect(await repository.history('gone', 'src/zcl_promo.clas.abap', 20)).toEqual([]);
  });

  it('compares two revisions: the common commit, and what the head changed', async () => {
    const { repository } = fakeGitHub({
      [`GET ${ROOT}/compare/main...ecf/3-49-promotions`]: () => ({
        json: {
          status: 'diverged',
          ahead_by: 2,
          behind_by: 1,
          merge_base_commit: { sha: NEXT },
          files: [
            { filename: 'src/zcl_new.clas.abap', status: 'added' },
            { filename: 'src/zcl_promo.clas.abap', status: 'modified' },
            { filename: 'src/zcl_old.clas.abap', status: 'removed' },
            {
              filename: 'src/zcl_b.clas.abap',
              status: 'renamed',
              previous_filename: 'src/zcl_a.clas.abap',
            },
          ],
        },
      }),
      [`GET ${ROOT}/compare/main...orphan`]: () => ({
        status: 404,
        json: { message: 'No common ancestor between main and orphan.' },
      }),
    });
    expect(await repository.compare('main', 'ecf/3-49-promotions')).toEqual({
      mergeBase: NEXT,
      ahead: 2,
      behind: 1,
      files: [
        { path: 'src/zcl_new.clas.abap', change: 'added' },
        { path: 'src/zcl_promo.clas.abap', change: 'modified' },
        { path: 'src/zcl_old.clas.abap', change: 'removed' },
        { path: 'src/zcl_b.clas.abap', change: 'renamed', previousPath: 'src/zcl_a.clas.abap' },
      ],
      complete: true,
    });
    expect(await repository.compare('main', 'orphan')).toMatchObject({ mergeBase: null });
    // A revision that does not exist is an error, not an empty comparison.
    await expect(repository.compare('main', 'gone')).rejects.toThrow(GitHubError);
  });
});

describe('writing to a branch at GitHub', () => {
  it('creates and deletes a branch, and passes on a refusal', async () => {
    const { repository, work } = fakeGitHub({
      [`POST ${ROOT}/git/refs`]: (seen) =>
        (seen.body as { ref: string }).ref.endsWith('/taken')
          ? { status: 422, json: { message: 'Reference already exists' } }
          : { status: 201, json: {} },
      [`DELETE ${ROOT}/git/refs/heads/ecf-test/one`]: () => ({ status: 204, text: '' }),
    });
    expect(await repository.createBranch('ecf-test/one', HEAD)).toEqual({ ok: true });
    expect(work()[0]?.body).toEqual({ ref: 'refs/heads/ecf-test/one', sha: HEAD });
    expect(work()[0]?.token).toMatch(/^ghs_contents\+metadata_/);
    expect(await repository.createBranch('taken', HEAD)).toEqual({
      ok: false,
      message: 'GitHub answered 422: Reference already exists',
    });
    expect(await repository.deleteBranch('ecf-test/one')).toEqual({ ok: true });
  });

  /** The calls of one commit, on a branch that points to `head`. */
  const committing = (head: string, moved?: Route): Record<string, Route> => ({
    [`GET ${ROOT}/git/ref/heads/ecf/3-49-promotions`]: () => ({ json: { object: { sha: head } } }),
    [`GET ${ROOT}/git/commits/${HEAD}`]: () => ({
      json: { sha: HEAD, tree: { sha: 'tree-before' } },
    }),
    [`POST ${ROOT}/git/trees`]: () => ({ status: 201, json: { sha: 'tree-after' } }),
    [`POST ${ROOT}/git/commits`]: () => ({ status: 201, json: { sha: NEXT } }),
    [`PATCH ${ROOT}/git/refs/heads/ecf/3-49-promotions`]:
      moved ?? (() => ({ json: { object: { sha: NEXT } } })),
  });
  const change = {
    branch: 'ecf/3-49-promotions',
    expectedHead: HEAD,
    message: 'Add the overlap check\n\nCloud-ALM: 3-49',
    changes: [
      { path: 'src/zcl_promo.clas.abap', content: 'CLASS zcl_promo DEFINITION.\n' },
      { path: 'src/zcl_old.clas.abap', content: null },
    ],
  };

  it('adds one commit on the expected head: tree, commit without an author, branch not forced', async () => {
    const { repository, work } = fakeGitHub(committing(HEAD));
    expect(await repository.commit(change)).toEqual({ ok: true, commit: NEXT });
    expect(work().map((call) => `${call.method} ${call.path.replace(ROOT, '')}`)).toEqual([
      'GET /git/ref/heads/ecf/3-49-promotions',
      `GET /git/commits/${HEAD}`,
      'POST /git/trees',
      'POST /git/commits',
      'PATCH /git/refs/heads/ecf/3-49-promotions',
    ]);
    expect(work()[2]?.body).toEqual({
      base_tree: 'tree-before',
      tree: [
        {
          path: 'src/zcl_promo.clas.abap',
          mode: '100644',
          type: 'blob',
          content: 'CLASS zcl_promo DEFINITION.\n',
        },
        // A file leaves the tree by an entry without content.
        { path: 'src/zcl_old.clas.abap', mode: '100644', type: 'blob', sha: null },
      ],
    });
    // No author and no committer: the commit is the App's, and GitHub signs it.
    expect(work()[3]?.body).toEqual({
      message: change.message,
      tree: 'tree-after',
      parents: [HEAD],
    });
    expect(work()[4]?.body).toEqual({ sha: NEXT, force: false });
  });

  it('writes nothing when the branch points elsewhere, or does not exist', async () => {
    const elsewhere = fakeGitHub(committing(NEXT));
    expect(await elsewhere.repository.commit(change)).toEqual({
      ok: false,
      reason: 'head-moved',
      message: `The branch ecf/3-49-promotions points to ${NEXT}, not to ${HEAD}.`,
    });
    expect(elsewhere.work()).toHaveLength(1);
    const missing = fakeGitHub({});
    expect(await missing.repository.commit(change)).toMatchObject({ reason: 'head-moved' });
  });

  it('says that the head moved when GitHub does not move the branch at the end', async () => {
    const { repository } = fakeGitHub(
      committing(HEAD, () => ({ status: 422, json: { message: 'Update is not a fast forward' } })),
    );
    expect(await repository.commit(change)).toEqual({
      ok: false,
      reason: 'head-moved',
      message: 'GitHub did not move the branch ecf/3-49-promotions: Update is not a fast forward',
    });
  });

  it('passes on a refusal, and makes no commit without a change', async () => {
    const { repository, work } = fakeGitHub({
      ...committing(HEAD),
      [`POST ${ROOT}/git/trees`]: () => ({
        status: 403,
        json: { message: 'Resource not accessible by integration' },
      }),
    });
    expect(await repository.commit(change)).toEqual({
      ok: false,
      reason: 'refused',
      message: 'GitHub answered 403: Resource not accessible by integration',
    });
    expect(await repository.commit({ ...change, changes: [] })).toMatchObject({
      reason: 'refused',
    });
    expect(work()).toHaveLength(3);
  });
});

describe('pull requests at GitHub', () => {
  it('opens one, reads it, and tells merged from closed and a person from a program', async () => {
    const { repository, work } = fakeGitHub({
      [`POST ${ROOT}/pulls`]: () => ({ status: 201, json: pull({ draft: true }) }),
      [`GET ${ROOT}/pulls/12`]: () => ({
        json: pull({
          state: 'closed',
          merged_at: '2026-12-04T11:02:03Z',
          merge_commit_sha: 'd'.repeat(40),
          user: { id: 99, login: 'michaelconsetto', type: 'User' },
        }),
      }),
      // The commit of a trial merge, which GitHub gives while a pull request is not merged.
      [`GET ${ROOT}/pulls/13`]: () => ({
        json: pull({ number: 13, state: 'closed', merge_commit_sha: 'e'.repeat(40) }),
      }),
    });
    const opened = await repository.openPullRequest({
      head: 'ecf/3-49-promotions',
      base: 'main',
      title: 'Promotions: overlap check',
      body: 'Written by ECF.',
      draft: true,
    });
    expect(opened).toEqual({
      number: 12,
      title: 'Promotions: overlap check',
      state: 'open',
      draft: true,
      head: { branch: 'ecf/3-49-promotions', commit: HEAD },
      base: { branch: 'main' },
      author: { id: '4711', login: 'ecf-consetto-dev[bot]', kind: 'program' },
      fromFork: false,
      mergedAt: null,
      url: 'https://github.com/consetto/test-repo/pull/12',
    });
    expect(work()[0]?.body).toEqual({
      head: 'ecf/3-49-promotions',
      base: 'main',
      title: 'Promotions: overlap check',
      body: 'Written by ECF.',
      draft: true,
    });
    expect(await repository.pullRequest(12)).toMatchObject({
      state: 'merged',
      mergedAt: '2026-12-04T11:02:03Z',
      mergeCommit: 'd'.repeat(40),
      author: { id: '99', login: 'michaelconsetto', kind: 'person' },
    });
    const closed = await repository.pullRequest(13);
    expect(closed).toMatchObject({ state: 'closed', mergedAt: null });
    expect(closed).not.toHaveProperty('mergeCommit');
    expect(await repository.pullRequest(404)).toBeNull();
  });

  it('finds the pull requests of a branch, open ones first', async () => {
    const { repository, work } = fakeGitHub({
      [`GET ${ROOT}/pulls`]: () => ({
        json: [
          pull({ number: 14, state: 'closed' }),
          pull({ number: 13 }),
          pull({ number: 12, state: 'closed', merged_at: '2026-12-01T09:00:00Z' }),
        ],
      }),
    });
    const found = await repository.pullRequestsOf('ecf/3-49-promotions');
    expect(found.map((one) => `${one.number} ${one.state}`)).toEqual([
      '13 open',
      '14 closed',
      '12 merged',
    ]);
    expect(work()[0]?.query).toEqual({
      per_page: '100',
      head: 'consetto:ecf/3-49-promotions',
      state: 'all',
      sort: 'created',
      direction: 'desc',
    });
  });

  it('says when one comes from a fork, also from one that is gone', async () => {
    const fork = {
      ref: 'ecf/3-49-promotions',
      sha: HEAD,
      repo: { full_name: 'someone/test-repo' },
    };
    const gone = { ref: 'ecf/3-49-promotions', sha: HEAD, repo: null };
    const { repository } = fakeGitHub({
      [`GET ${ROOT}/pulls/12`]: () => ({ json: pull() }),
      [`GET ${ROOT}/pulls/13`]: () => ({ json: pull({ number: 13, head: fork }) }),
      [`GET ${ROOT}/pulls/14`]: () => ({ json: pull({ number: 14, head: gone }) }),
    });
    expect((await repository.pullRequest(12))?.fromFork).toBe(false);
    expect((await repository.pullRequest(13))?.fromFork).toBe(true);
    expect((await repository.pullRequest(14))?.fromFork).toBe(true);
  });

  it('lists the open ones that go into a branch, and says when there are more', async () => {
    const { repository, work } = fakeGitHub({
      [`GET ${ROOT}/pulls`]: () => ({
        json: [pull({ number: 13 }), pull({ number: 12 })],
      }),
    });
    const found = await repository.openPullRequests('main');
    expect(found.pulls.map((one) => one.number)).toEqual([13, 12]);
    expect(found.complete).toBe(true);
    expect(work()[0]?.query).toEqual({
      per_page: '100',
      base: 'main',
      state: 'open',
      sort: 'updated',
      direction: 'desc',
    });
  });

  it('changes and closes one, and comments on it', async () => {
    const { repository, work } = fakeGitHub({
      [`PATCH ${ROOT}/pulls/12`]: () => ({ json: pull({ state: 'closed' }) }),
      [`POST ${ROOT}/issues/12/comments`]: () => ({ status: 201, json: { id: 1 } }),
    });
    expect(await repository.updatePullRequest(12, { body: 'New text', close: true })).toMatchObject(
      {
        state: 'closed',
      },
    );
    expect(await repository.comment(12, 'The review found nothing.')).toBe('1');
    expect(work().map((call) => call.body)).toEqual([
      { body: 'New text', state: 'closed' },
      { body: 'The review found nothing.' },
    ]);
    expect(work()[0]?.token).toMatch(/^ghs_contents\+metadata\+pull_requests_/);
  });

  it('finds the comment that carries a mark, the newest of several, and none without', async () => {
    const app = { id: 4711, login: 'ecf[bot]', type: 'Bot' };
    const person = { id: 99, login: 'someone', type: 'User' };
    const { repository } = fakeGitHub({
      [`GET ${ROOT}/issues/12/comments`]: () => ({
        json: [
          { id: 70, user: person, body: 'A comment of a person.' },
          { id: 71, user: app, body: '<!-- ecf:code-review:r1 -->\nThe first review.' },
          { id: 72, user: app, body: '<!-- ecf:code-review:r1 -->\nWritten again.' },
          { id: 73, user: app, body: null },
          // A person copied the mark into a comment of their own: that is not ECF's comment.
          { id: 74, user: person, body: '<!-- ecf:code-review:r1 -->\nNot from ECF.' },
          {
            id: 75,
            user: null,
            body: '<!-- ecf:code-review:r1 -->\nFrom an account that is gone.',
          },
        ],
      }),
      [`GET ${ROOT}/issues/13/comments`]: () => ({ json: [] }),
    });
    expect(await repository.findComment(12, '<!-- ecf:code-review:r1 -->')).toBe('72');
    expect(await repository.findComment(12, '<!-- ecf:code-review:r2 -->')).toBeUndefined();
    expect(await repository.findComment(13, '<!-- ecf:code-review:r1 -->')).toBeUndefined();
  });

  it('looks for a comment from the newest back, however many the pull request has', async () => {
    const app = { id: 4711, login: 'ecf[bot]', type: 'Bot' };
    const mark = '<!-- ecf:code-review:r1 -->';
    const address = (page: number) =>
      `https://api.github.com${ROOT}/issues/12/comments?per_page=100&page=${page}`;
    // Fourteen pages, oldest first as GitHub lists them. ECF's comment is on the thirteenth.
    const { repository, work } = fakeGitHub({
      [`GET ${ROOT}/issues/12/comments`]: (seen) => {
        const page = Number(seen.query.page ?? '1');
        return {
          json: [
            { id: page * 10, user: app, body: page === 13 || page === 2 ? `${mark}\nReview` : 'x' },
          ],
          link: [
            ...(page < 14 ? [`<${address(page + 1)}>; rel="next"`] : []),
            `<${address(14)}>; rel="last"`,
          ].join(', '),
        };
      },
    });
    expect(await repository.findComment(12, mark)).toBe('130');
    // The first page, the last, and the one before it: not the fourteen there are.
    expect(work().map((call) => call.query.page ?? '1')).toEqual(['1', '14', '13']);
    // What lies further back than ECF reads is not found, and nothing is read twice for it.
    expect(await repository.findComment(12, 'a mark nobody wrote')).toBeUndefined();
    expect(work().length).toBeLessThanOrEqual(3 + 11);
  });

  it('changes a comment of its own in place, and says when it is gone', async () => {
    const { repository, work } = fakeGitHub({
      [`PATCH ${ROOT}/issues/comments/77`]: () => ({ json: { id: 77 } }),
      [`PATCH ${ROOT}/issues/comments/78`]: () => ({ status: 404, json: { message: 'Not Found' } }),
    });
    expect(await repository.updateComment('77', 'The review of the next commit.')).toBe(true);
    expect(await repository.updateComment('78', 'Too late.')).toBe(false);
    // What is no id of a comment never becomes part of an address.
    expect(await repository.updateComment('../../pulls/1', 'x')).toBe(false);
    expect(work().map((call) => call.body)).toEqual([
      { body: 'The review of the next commit.' },
      { body: 'Too late.' },
    ]);
  });

  it('reads what reviewers wrote: the text of a review, and what stands at lines', async () => {
    const reviewer = { id: 99, login: 'reviewer-one', type: 'User' };
    const { repository } = fakeGitHub({
      [`GET ${ROOT}/pulls/12/reviews`]: () => ({
        json: [
          {
            id: 1,
            user: reviewer,
            state: 'CHANGES_REQUESTED',
            body: '  The design misses the authorisation check.\n',
            commit_id: HEAD,
          },
          // Approved without a word, not submitted yet, and one whose author no longer exists.
          { id: 2, user: reviewer, state: 'APPROVED', body: '', commit_id: HEAD },
          { id: 3, user: reviewer, state: 'PENDING', body: 'A draft.', commit_id: HEAD },
          { id: 4, user: null, state: 'COMMENTED', body: 'From nobody.', commit_id: HEAD },
        ],
      }),
      [`GET ${ROOT}/pulls/12/comments`]: () => ({
        json: [
          {
            id: 21,
            pull_request_review_id: 1,
            user: reviewer,
            path: 'docs/design/7-1.md',
            line: 14,
            original_line: 14,
            body: 'Use the released interface here.',
          },
          // The line is gone from the newest commit: it is named as the reviewed commit had it.
          {
            id: 22,
            pull_request_review_id: 1,
            user: reviewer,
            path: 'docs/design/7-1.md',
            line: null,
            original_line: 30,
            body: 'This table is not needed.',
          },
          // About the file as a whole, and one that belongs to no review.
          {
            id: 23,
            pull_request_review_id: 5,
            user: reviewer,
            path: 'docs/design/7-1.md',
            line: null,
            original_line: null,
            subject_type: 'file',
            body: 'Shorter, please.',
          },
          { id: 24, pull_request_review_id: null, user: reviewer, path: 'a.md', body: 'Lost.' },
          { id: 25, pull_request_review_id: 1, user: reviewer, path: 'a.md', line: 1, body: ' ' },
        ],
      }),
    });
    const by = { id: '99', login: 'reviewer-one', kind: 'person' };
    expect(await repository.remarks(12)).toEqual({
      complete: true,
      remarks: [
        {
          review: '1',
          by,
          path: null,
          line: null,
          text: 'The design misses the authorisation check.',
        },
        {
          review: '1',
          by,
          path: 'docs/design/7-1.md',
          line: 14,
          text: 'Use the released interface here.',
        },
        {
          review: '1',
          by,
          path: 'docs/design/7-1.md',
          line: 30,
          text: 'This table is not needed.',
        },
        { review: '5', by, path: 'docs/design/7-1.md', line: null, text: 'Shorter, please.' },
      ],
    });
  });

  it('lists the reviews over all pages, each with the commit it was given for', async () => {
    const page2 = `https://api.github.com${ROOT}/pulls/12/reviews?per_page=100&page=2`;
    const { repository, work } = fakeGitHub({
      [`GET ${ROOT}/pulls/12/reviews`]: (seen) =>
        seen.query.page === '2'
          ? {
              json: [
                {
                  id: 3,
                  user: { id: 99, login: 'michaelconsetto', type: 'User' },
                  state: 'APPROVED',
                  commit_id: NEXT,
                  submitted_at: '2026-12-04T12:00:00Z',
                },
              ],
            }
          : {
              link: `<${page2}>; rel="next", <${page2}>; rel="last"`,
              json: [
                {
                  id: 1,
                  user: { id: 99, login: 'michaelconsetto', type: 'User' },
                  state: 'CHANGES_REQUESTED',
                  commit_id: HEAD,
                  submitted_at: '2026-12-04T11:00:00Z',
                },
                // Not submitted yet, and one whose author no longer exists.
                {
                  id: 2,
                  user: { id: 5, login: 'someone', type: 'User' },
                  state: 'PENDING',
                  commit_id: HEAD,
                },
                {
                  id: 4,
                  user: null,
                  state: 'APPROVED',
                  commit_id: HEAD,
                  submitted_at: '2026-12-04T11:30:00Z',
                },
                {
                  id: 5,
                  user: { id: 4711, login: 'some-app[bot]', type: 'Bot' },
                  state: 'COMMENTED',
                  commit_id: HEAD,
                  submitted_at: '2026-12-04T11:40:00Z',
                },
              ],
            },
    });
    expect(await repository.reviews(12)).toEqual([
      {
        id: '1',
        by: { id: '99', login: 'michaelconsetto', kind: 'person' },
        state: 'changes-requested',
        commit: HEAD,
        at: '2026-12-04T11:00:00Z',
      },
      {
        id: '5',
        by: { id: '4711', login: 'some-app[bot]', kind: 'program' },
        state: 'commented',
        commit: HEAD,
        at: '2026-12-04T11:40:00Z',
      },
      {
        id: '3',
        by: { id: '99', login: 'michaelconsetto', kind: 'person' },
        state: 'approved',
        commit: NEXT,
        at: '2026-12-04T12:00:00Z',
      },
    ]);
    expect(work()).toHaveLength(2);
    // The same, with the word that these are all.
    expect(await repository.reviewsOf(12)).toMatchObject({ complete: true });
    expect((await repository.reviewsOf(12)).reviews).toHaveLength(3);
  });

  it('says when a pull request has more reviews than it reads', async () => {
    const address = (page: number) =>
      `https://api.github.com${ROOT}/pulls/12/reviews?per_page=100&page=${page}`;
    const { repository, work } = fakeGitHub({
      [`GET ${ROOT}/pulls/12/reviews`]: (seen) => {
        const page = Number(seen.query.page ?? '1');
        return {
          json: Array.from({ length: 100 }, (_, index) => ({
            id: page * 1000 + index,
            user: { id: 99, login: 'reviewer', type: 'User' },
            state: 'COMMENTED',
            commit_id: HEAD,
            submitted_at: '2026-12-04T11:00:00Z',
          })),
          link: `<${address(page + 1)}>; rel="next"`,
        };
      },
    });
    const read = await repository.reviewsOf(12);
    expect(read.complete).toBe(false);
    expect(read.reviews).toHaveLength(1000);
    expect(work()).toHaveLength(10);
  });

  it('names who wrote the commits, and counts the commits that name no account', async () => {
    const anna = { id: 101, login: 'anna', type: 'User' };
    const app = { id: 4711, login: 'ecf[bot]', type: 'Bot' };
    const webFlow = { id: 19864447, login: 'web-flow', type: 'User' };
    const { repository } = fakeGitHub({
      [`GET ${ROOT}/pulls/12/commits`]: () => ({
        json: [
          { sha: OLD, author: app, committer: webFlow },
          { sha: HEAD, author: anna, committer: anna },
          // Written under an address no account of GitHub has: nobody is named.
          { sha: NEXT, author: null, committer: null },
          // Written by a known account, brought in by someone GitHub cannot name.
          { sha: NEXT, author: anna, committer: null },
        ],
      }),
      [`GET ${ROOT}/pulls/13/commits`]: () => ({
        json: [{ sha: HEAD, author: anna, committer: anna }],
      }),
    });
    expect(await repository.writers(12)).toEqual({
      accounts: [
        { id: '4711', login: 'ecf[bot]', kind: 'program' },
        { id: '19864447', login: 'web-flow', kind: 'person' },
        { id: '101', login: 'anna', kind: 'person' },
      ],
      complete: true,
      unattributed: 2,
    });
    expect(await repository.writers(13)).toMatchObject({ complete: true, unattributed: 0 });
  });

  it('does not take the writers for all of them when GitHub lists no more commits', async () => {
    // GitHub lists 250 commits of a pull request, however many it has.
    const anna = { id: 101, login: 'anna', type: 'User' };
    const commits = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        sha: index.toString(16).padStart(40, '0'),
        author: anna,
        committer: anna,
      }));
    const paged =
      (all: ReturnType<typeof commits>): Route =>
      (seen) => {
        const page = Number(seen.query.page ?? 1);
        const address = `https://api.github.com${seen.path}?per_page=100&page=${page + 1}`;
        const entries = all.slice((page - 1) * 100, page * 100);
        return page * 100 < all.length
          ? { json: entries, link: `<${address}>; rel="next"` }
          : { json: entries };
      };
    const { repository } = fakeGitHub({
      [`GET ${ROOT}/pulls/12/commits`]: paged(commits(250)),
      [`GET ${ROOT}/pulls/13/commits`]: paged(commits(249)),
    });
    expect(await repository.writers(12)).toEqual({
      accounts: [{ id: '101', login: 'anna', kind: 'person' }],
      complete: false,
      unattributed: 0,
    });
    expect(await repository.writers(13)).toMatchObject({ complete: true });
  });

  it('keeps a comment within the length GitHub takes, and says that it was cut', async () => {
    const { repository, work } = fakeGitHub({
      [`POST ${ROOT}/issues/12/comments`]: () => ({ status: 201, json: { id: 99 } }),
      [`PATCH ${ROOT}/issues/comments/99`]: () => ({ json: { id: 99 } }),
    });
    const long = `<!-- mark -->\n${'A finding. '.repeat(10_000)}`;
    await repository.comment(12, long);
    await repository.updateComment('99', long);
    await repository.comment(12, 'A short one.');
    const [created, changed, short] = work().map((call) => (call.body as { body: string }).body);
    for (const body of [created, changed]) {
      expect(body?.length).toBeLessThanOrEqual(65_000);
      expect(body?.startsWith('<!-- mark -->\nA finding.')).toBe(true);
      expect(body?.endsWith('The rest is left out here: GitHub takes no longer comment.')).toBe(
        true,
      );
    }
    expect(short).toBe('A short one.');
  });
});

describe('what a person chooses from at GitHub', () => {
  it('lists the branches of a repository, with what each points to and whether it is protected', async () => {
    const page2 = `https://api.github.com${ROOT}/branches?per_page=100&page=2`;
    const { repository, work } = fakeGitHub({
      [`GET ${ROOT}/branches`]: (seen) =>
        seen.query.page === '2'
          ? { json: [{ name: 'release/1.0', commit: { sha: OLD }, protected: true }] }
          : {
              link: `<${page2}>; rel="next"`,
              json: [
                { name: 'main', commit: { sha: HEAD }, protected: true },
                { name: 'ecf/3-106-net-amount', commit: { sha: NEXT }, protected: false },
              ],
            },
    });
    expect(await repository.branches()).toEqual({
      branches: [
        { name: 'main', commit: HEAD, protected: true },
        { name: 'ecf/3-106-net-amount', commit: NEXT, protected: false },
        { name: 'release/1.0', commit: OLD, protected: true },
      ],
      complete: true,
    });
    expect(work().every((call) => call.token.startsWith('ghs_contents+'))).toBe(true);
  });

  it('searches the branches by the start of their name at GitHub', async () => {
    const { repository, work } = fakeGitHub({
      [`GET ${ROOT}/git/matching-refs/heads/release/`]: () => ({
        json: [
          { ref: 'refs/heads/release/1.0', object: { sha: OLD } },
          { ref: 'refs/heads/release/2.0', object: { sha: HEAD } },
        ],
      }),
      [`GET ${ROOT}/branches`]: () => ({
        json: [
          { name: 'main', commit: { sha: HEAD }, protected: true },
          { name: 'release/1.0', commit: { sha: OLD }, protected: true },
        ],
      }),
    });
    expect(await repository.branches({ prefix: ' release/ ' })).toEqual({
      branches: [
        { name: 'release/1.0', commit: OLD, protected: true },
        { name: 'release/2.0', commit: HEAD, protected: false },
      ],
      complete: true,
    });
    expect(work().find((call) => call.path.endsWith('/branches'))?.query).toMatchObject({
      protected: 'true',
    });
    // What is no start of a name of a branch asks GitHub nothing.
    const before = work().length;
    expect(await repository.branches({ prefix: '../../pulls' })).toEqual({
      branches: [],
      complete: true,
    });
    expect(work()).toHaveLength(before);
  });

  it('says when a repository has more branches than the list holds', async () => {
    const address = (page: number) =>
      `https://api.github.com${ROOT}/branches?per_page=100&page=${page}`;
    const { repository } = fakeGitHub({
      [`GET ${ROOT}/branches`]: (seen) => {
        const page = Number(seen.query.page ?? '1');
        return {
          json: Array.from({ length: 100 }, (_, index) => ({
            name: `branch-${page}-${index}`,
            commit: { sha: HEAD },
            protected: false,
          })),
          link: `<${address(page + 1)}>; rel="next"`,
        };
      },
    });
    const listed = await repository.branches();
    expect(listed.complete).toBe(false);
    expect(listed.branches).toHaveLength(300);
  });

  it('lists the repositories the App is installed on, over all its installations', async () => {
    const page2 = 'https://api.github.com/installation/repositories?per_page=100&page=2';
    const repositoryOf = (id: number, name: string) => ({
      id,
      full_name: name,
      default_branch: 'main',
      private: true,
      html_url: `https://github.com/${name}`,
    });
    const { github, calls } = fakeGitHub({
      'GET /app/installations': () => ({ json: [{ id: 77 }, { id: 78 }] }),
      'POST /app/installations/78/access_tokens': () => ({
        status: 201,
        json: { token: 'ghs_other', expires_at: '2026-12-04T11:00:00Z' },
      }),
      'GET /installation/repositories': (seen) =>
        seen.token === 'ghs_other'
          ? { json: { total_count: 1, repositories: [repositoryOf(3, 'another/orders')] } }
          : seen.query.page === '2'
            ? { json: { total_count: 2, repositories: [repositoryOf(1, 'consetto/test-repo')] } }
            : {
                link: `<${page2}>; rel="next"`,
                json: { total_count: 2, repositories: [repositoryOf(2, 'consetto/zeta')] },
              },
    });
    expect(await github.repositories()).toEqual({
      repositories: [
        {
          id: '3',
          name: 'another/orders',
          defaultBranch: 'main',
          private: true,
          url: 'https://github.com/another/orders',
        },
        {
          id: '1',
          name: 'consetto/test-repo',
          defaultBranch: 'main',
          private: true,
          url: 'https://github.com/consetto/test-repo',
        },
        {
          id: '2',
          name: 'consetto/zeta',
          defaultBranch: 'main',
          private: true,
          url: 'https://github.com/consetto/zeta',
        },
      ],
      complete: true,
    });
    // The token for the list is of the whole installation and reads nothing but what it holds.
    const asked = calls.filter((call) => call.path.endsWith('/access_tokens'));
    expect(asked.map((call) => call.body)).toEqual([
      { permissions: { metadata: 'read' } },
      { permissions: { metadata: 'read' } },
    ]);
    // Asked again, the tokens are the ones it has.
    await github.repositories();
    expect(calls.filter((call) => call.path.endsWith('/access_tokens'))).toHaveLength(2);
  });

  it('lists nothing where the App is installed nowhere', async () => {
    const { github } = fakeGitHub({}, { installed: false });
    expect(await github.repositories()).toEqual({ repositories: [], complete: true });
  });

  it('says who an account is by its id: its name at GitHub, and whether it is a person', async () => {
    const { github, calls } = fakeGitHub({
      'GET /user/101': () => ({ json: { id: 101, login: 'anna-at-github', type: 'User' } }),
      'GET /user/4711': () => ({ json: { id: 4711, login: 'ecf[bot]', type: 'Bot' } }),
      'GET /user/5': () => ({ status: 404, json: { message: 'Not Found' } }),
    });
    expect(await github.account('101')).toEqual({
      id: '101',
      login: 'anna-at-github',
      kind: 'person',
    });
    expect(await github.account('4711')).toMatchObject({ kind: 'program' });
    expect(await github.account('5')).toBeNull();
    // What is no id of an account never becomes part of an address.
    const before = calls.length;
    expect(await github.account('../repos/x')).toBeNull();
    expect(calls).toHaveLength(before);
    // Without an installation GitHub cannot be asked, which is not the same as "no such account".
    const nowhere = fakeGitHub({}, { installed: false });
    await expect(nowhere.github.account('101')).rejects.toThrow(
      'The GitHub App of ECF is installed nowhere, so GitHub cannot be asked about an account.',
    );
  });
});

describe('checks and statuses of a commit at GitHub', () => {
  it('reports a check with its findings at their lines, in portions of fifty', async () => {
    const { repository, work } = fakeGitHub({
      [`POST ${ROOT}/check-runs`]: () => ({ status: 201, json: { id: 900 } }),
      [`PATCH ${ROOT}/check-runs/900`]: () => ({ json: { id: 900 } }),
    });
    const findings = Array.from({ length: 120 }, (_, index) => ({
      path: 'src/zcl_promo.clas.abap',
      line: index + 1,
      severity:
        index === 0 ? ('error' as const) : index === 1 ? ('warning' as const) : ('info' as const),
      message: `Finding ${index + 1}`,
    }));
    await repository.reportCheck({
      commit: HEAD,
      name: 'ECF code review',
      state: 'failed',
      title: '120 findings',
      summary: 'One of them blocks.',
      findings,
      url: 'https://ecf.example.com/runs/1',
    });
    expect(work().map((call) => call.method)).toEqual(['POST', 'PATCH', 'PATCH']);
    const first = work()[0]?.body as { output: { annotations: unknown[] } } & Record<
      string,
      unknown
    >;
    expect(first).toMatchObject({
      name: 'ECF code review',
      head_sha: HEAD,
      status: 'completed',
      conclusion: 'failure',
      details_url: 'https://ecf.example.com/runs/1',
      output: { title: '120 findings', summary: 'One of them blocks.' },
    });
    expect(first.output.annotations).toHaveLength(50);
    expect(first.output.annotations.slice(0, 3)).toEqual([
      {
        path: 'src/zcl_promo.clas.abap',
        start_line: 1,
        end_line: 1,
        annotation_level: 'failure',
        message: 'Finding 1',
      },
      {
        path: 'src/zcl_promo.clas.abap',
        start_line: 2,
        end_line: 2,
        annotation_level: 'warning',
        message: 'Finding 2',
      },
      {
        path: 'src/zcl_promo.clas.abap',
        start_line: 3,
        end_line: 3,
        annotation_level: 'notice',
        message: 'Finding 3',
      },
    ]);
    expect(
      (work()[2]?.body as { output: { annotations: unknown[] } } | undefined)?.output.annotations,
    ).toHaveLength(20);

    await repository.reportCheck({
      commit: HEAD,
      name: 'ECF code review',
      state: 'running',
      title: 'Reviewing',
      summary: '',
    });
    expect(work()[3]?.body).toMatchObject({ status: 'in_progress' });
    expect(work()[3]?.body).not.toHaveProperty('conclusion');
  });

  it('leaves a finding out at its line when the line is none, and says so in the check', async () => {
    const { repository, work } = fakeGitHub({
      [`POST ${ROOT}/check-runs`]: () => ({ status: 201, json: { id: 900 } }),
    });
    const finding = (line: number, endLine?: number) => ({
      path: 'src/zcl_promo.clas.abap',
      line,
      ...(endLine === undefined ? {} : { endLine }),
      severity: 'error' as const,
      message: `At ${line}`,
    });
    await repository.reportCheck({
      commit: HEAD,
      name: 'ECF system check',
      state: 'failed',
      title: 'Blocked',
      summary: 'Three findings.',
      // GitHub refuses the whole report for a line 0, and for an end before the start.
      findings: [finding(0), finding(7), finding(9, 3), finding(2.5)],
    });
    const output = (
      work()[0]?.body as { output: { summary: string; annotations: unknown[] } } | undefined
    )?.output;
    expect(output?.annotations).toEqual([
      {
        path: 'src/zcl_promo.clas.abap',
        start_line: 7,
        end_line: 7,
        annotation_level: 'failure',
        message: 'At 7',
      },
    ]);
    expect(output?.summary).toBe(
      'Three findings.\n\n3 findings are not shown at the lines of the files: they name no line of a file.',
    );
  });

  it('keeps the check when GitHub does not take a portion of its findings, and says so', async () => {
    let portions = 0;
    const { repository, work } = fakeGitHub({
      [`POST ${ROOT}/check-runs`]: () => ({ status: 201, json: { id: 900 } }),
      [`PATCH ${ROOT}/check-runs/900`]: (seen) => {
        const annotations = (seen.body as { output: { annotations?: unknown[] } }).output
          .annotations;
        if (annotations === undefined) return { json: { id: 900 } };
        portions += 1;
        return portions === 1
          ? { status: 422, json: { message: 'Invalid request.' } }
          : { json: { id: 900 } };
      },
    });
    const findings = Array.from({ length: 120 }, (_, index) => ({
      path: 'src/zcl_promo.clas.abap',
      line: index + 1,
      severity: 'info' as const,
      message: `Finding ${index + 1}`,
    }));
    // The report does not fail: the check is there, with what GitHub took.
    await repository.reportCheck({
      commit: HEAD,
      name: 'ECF code review',
      state: 'passed',
      title: 'Passed',
      summary: 'All of it.',
      findings,
    });
    // The second portion was refused, the third taken, and the check says what is missing.
    expect(work()).toHaveLength(4);
    expect(work()[3]?.body).toEqual({
      output: {
        title: 'Passed',
        summary:
          'All of it.\n\n50 findings are not shown at the lines of the files: GitHub did not take them, or they name no line of a file.',
      },
    });
  });

  it('sets a status and reads the newest of each context', async () => {
    const { repository, work } = fakeGitHub({
      [`POST ${ROOT}/statuses/${HEAD}`]: () => ({ status: 201, json: {} }),
      [`GET ${ROOT}/commits/${HEAD}/status`]: () => ({
        json: {
          state: 'pending',
          statuses: [
            {
              context: 'ecf/deployment',
              state: 'success',
              description: 'Deployed',
              target_url: 'https://ecf.example.com/runs/1',
            },
            { context: 'ci/build', state: 'pending', description: '', target_url: null },
          ],
        },
      }),
    });
    await repository.setStatus(HEAD, {
      context: 'ecf/deployment',
      state: 'success',
      description: 'x'.repeat(200),
      url: 'https://ecf.example.com/runs/1',
    });
    expect(work()[0]?.body).toEqual({
      state: 'success',
      context: 'ecf/deployment',
      description: 'x'.repeat(140),
      target_url: 'https://ecf.example.com/runs/1',
    });
    expect(await repository.statuses(HEAD)).toEqual([
      {
        context: 'ecf/deployment',
        state: 'success',
        description: 'Deployed',
        url: 'https://ecf.example.com/runs/1',
      },
      { context: 'ci/build', state: 'pending', description: '' },
    ]);
  });
});

describe('how a branch is protected at GitHub', () => {
  const UPGRADE = {
    status: 403,
    json: {
      message: 'Upgrade to GitHub Pro or make this repository public to enable this feature.',
    },
  };
  const rules = `GET ${ROOT}/rules/branches/main`;
  const classic = `GET ${ROOT}/branches/main/protection`;

  it('is read from the rules and from the protection of the branch, and both count', async () => {
    const { repository, work } = fakeGitHub({
      [rules]: () => ({
        json: [
          { type: 'deletion' },
          {
            type: 'pull_request',
            parameters: {
              required_approving_review_count: 1,
              dismiss_stale_reviews_on_push: false,
            },
          },
          {
            type: 'required_status_checks',
            parameters: { required_status_checks: [{ context: 'ECF code review' }] },
          },
        ],
      }),
      [classic]: () => ({
        json: {
          required_pull_request_reviews: {
            required_approving_review_count: 2,
            dismiss_stale_reviews: true,
          },
          required_status_checks: {
            contexts: ['ci/build'],
            checks: [{ context: 'ci/build', app_id: 1 }, { context: 'ecf/deployment' }],
          },
        },
      }),
    });
    expect(await repository.protection('main')).toEqual({
      known: true,
      pullRequestRequired: true,
      approvals: 2,
      dismissesStaleApprovals: true,
      approvalOfLastPush: false,
      requiredChecks: ['ECF code review', 'ci/build', 'ecf/deployment'],
    });
    // The protection of the branch is read with a token for settings.
    expect(work()[1]?.token).toMatch(/^ghs_administration\+metadata_/);
  });

  it('is none when both places answer and hold nothing', async () => {
    const { repository } = fakeGitHub({
      [rules]: () => ({ json: [] }),
      [classic]: () => ({ status: 404, json: { message: 'Branch not protected' } }),
    });
    expect(await repository.protection('main')).toEqual({
      known: true,
      pullRequestRequired: false,
      approvals: 0,
      dismissesStaleApprovals: false,
      approvalOfLastPush: false,
      requiredChecks: [],
    });
  });

  it('says whether the last push needs the approval of another, from either place', async () => {
    // Only GitHub knows who pushed a commit: ECF sees who wrote it.
    const inRules = fakeGitHub({
      [rules]: () => ({
        json: [
          {
            type: 'pull_request',
            parameters: { required_approving_review_count: 1, require_last_push_approval: true },
          },
        ],
      }),
      [classic]: () => ({ status: 404, json: { message: 'Branch not protected' } }),
    });
    expect(await inRules.repository.protection('main')).toMatchObject({
      known: true,
      approvalOfLastPush: true,
    });
    const inProtection = fakeGitHub({
      [rules]: () => ({ json: [] }),
      [classic]: () => ({
        json: {
          required_pull_request_reviews: {
            required_approving_review_count: 1,
            require_last_push_approval: true,
          },
        },
      }),
    });
    expect(await inProtection.repository.protection('main')).toMatchObject({
      known: true,
      approvalOfLastPush: true,
    });
  });

  it('is not known where the plan of the organisation does not offer it', async () => {
    // As GitHub Free answers for a private repository (seen on consetto/test-repo).
    const { repository } = fakeGitHub({ [rules]: () => UPGRADE, [classic]: () => UPGRADE });
    const protection = await repository.protection('main');
    expect(protection.known).toBe(false);
    expect(!protection.known && protection.reason).toContain('Upgrade to GitHub Pro');
  });

  it('is not taken for none when one place cannot be read and the other holds nothing', async () => {
    const { repository } = fakeGitHub({
      [rules]: () => ({ json: [] }),
      [classic]: () => ({
        status: 403,
        json: { message: 'Resource not accessible by integration' },
      }),
    });
    expect(await repository.protection('main')).toEqual({
      known: false,
      reason:
        'GitHub did not tell: the protection of the branch could not be read (GitHub answered 403: Resource not accessible by integration).',
    });
  });

  it('is what one place says when the other cannot be read: that much holds at least', async () => {
    const { repository } = fakeGitHub({
      [rules]: () => ({
        json: [
          {
            type: 'pull_request',
            parameters: { required_approving_review_count: 1, dismiss_stale_reviews_on_push: true },
          },
        ],
      }),
      [classic]: () => ({
        status: 403,
        json: { message: 'Resource not accessible by integration' },
      }),
    });
    expect(await repository.protection('main')).toEqual({
      known: true,
      pullRequestRequired: true,
      approvals: 1,
      dismissesStaleApprovals: true,
      approvalOfLastPush: false,
      requiredChecks: [],
    });
  });
});

describe('a call that GitHub does not answer well', () => {
  it('is repeated when it only reads, and not when it writes', async () => {
    let reads = 0;
    let writes = 0;
    const { repository } = fakeGitHub({
      [`GET ${ROOT}/pulls/12`]: () => {
        reads += 1;
        return reads < 3 ? { status: 503, text: 'Service Unavailable' } : { json: pull() };
      },
      [`POST ${ROOT}/issues/12/comments`]: () => {
        writes += 1;
        return { status: 503, text: 'Service Unavailable' };
      },
    });
    expect(await repository.pullRequest(12)).toMatchObject({ number: 12 });
    expect(reads).toBe(3);
    await expect(repository.comment(12, 'Once only')).rejects.toThrow('GitHub answered 503');
    expect(writes).toBe(1);
  }, 10_000);

  it('becomes an error with what GitHub said, its details, and when to come again', async () => {
    const { repository } = fakeGitHub({
      [`POST ${ROOT}/pulls`]: () => ({
        status: 422,
        json: {
          message: 'Validation Failed',
          errors: [
            {
              resource: 'PullRequest',
              code: 'custom',
              message: 'A pull request already exists for consetto:x.',
            },
          ],
        },
      }),
      [`GET ${ROOT}`]: () => ({ status: 429, text: 'slow down', retryAfter: 30 }),
    });
    await expect(
      repository.openPullRequest({ head: 'x', base: 'main', title: 't', body: '' }),
    ).rejects.toThrow(
      'GitHub answered 422: Validation Failed (A pull request already exists for consetto:x.)',
    );
    const limited = await repository.info().catch((error: unknown) => error);
    expect(limited).toBeInstanceOf(GitHubError);
    expect(limited).toMatchObject({ status: 429, retryAfter: 30 });
  });

  it('is given up when GitHub does not answer in time, and says so', async () => {
    let reads = 0;
    let writes = 0;
    const { repository } = fakeGitHub(
      {
        [`GET ${ROOT}/pulls/12`]: () => {
          reads += 1;
          return { hangs: true };
        },
        [`POST ${ROOT}/issues/12/comments`]: () => {
          writes += 1;
          return { hangs: true };
        },
      },
      { callTimeoutMs: 30 },
    );
    const read = await repository.pullRequest(12).catch((error: unknown) => error);
    expect(read).toBeInstanceOf(GitHubError);
    expect(read).toMatchObject({
      status: 504,
      message: 'GitHub did not answer within 0 seconds.',
    });
    // A read is tried again, a write is not: GitHub may have carried it out.
    expect(reads).toBe(3);
    await expect(repository.comment(12, 'Once only')).rejects.toMatchObject({ status: 504 });
    expect(writes).toBe(1);
  });

  it('is an error of GitHub also when no connection comes about, after a read was tried again', async () => {
    let reads = 0;
    const { repository } = fakeGitHub({
      [`GET ${ROOT}/pulls/12`]: () => {
        reads += 1;
        return reads < 3 ? { connection: 'ECONNRESET' } : { json: pull() };
      },
      [`GET ${ROOT}/pulls/13`]: () => ({ connection: 'ENOTFOUND' }),
    });
    expect(await repository.pullRequest(12)).toMatchObject({ number: 12 });
    const gone = await repository.pullRequest(13).catch((error: unknown) => error);
    expect(gone).toBeInstanceOf(GitHubError);
    expect(gone).toMatchObject({
      status: 503,
      message: 'GitHub could not be reached (ENOTFOUND).',
    });
  });

  it('waits as long as GitHub asks when a rate limit is reached, for reads and for writes', async () => {
    // The time passes while ECF waits, as it does outside a test.
    let now = Date.parse('2026-12-04T10:00:00Z');
    let reads = 0;
    let writes = 0;
    let searches = 0;
    const { repository, paused } = fakeGitHub(
      {
        // The secondary limit: GitHub says how long to wait.
        [`GET ${ROOT}/pulls/12`]: () => {
          reads += 1;
          return reads === 1
            ? { status: 403, text: 'You have exceeded a secondary rate limit.', retryAfter: 7 }
            : { json: pull() };
        },
        // The limit of the hour: GitHub says when it starts anew.
        [`POST ${ROOT}/issues/12/comments`]: () => {
          writes += 1;
          return writes === 1
            ? {
                status: 403,
                json: { message: 'API rate limit exceeded for installation.' },
                headers: {
                  'x-ratelimit-remaining': '0',
                  'x-ratelimit-reset': String(now / 1000 + 20),
                },
              }
            : { status: 201, json: { id: 99 } };
        },
        // A limit without a time: a minute, as GitHub asks.
        [`GET ${ROOT}/pulls/13`]: () => {
          searches += 1;
          return searches === 1
            ? { status: 403, json: { message: 'You have exceeded a secondary rate limit.' } }
            : { json: pull({ number: 13 }) };
        },
      },
      {
        now: () => now,
        onPause: (ms) => {
          now += ms;
        },
      },
    );
    expect(await repository.pullRequest(12)).toMatchObject({ number: 12 });
    expect(paused).toContain(7000);
    // A write GitHub refused for the limit was not carried out, and is made again.
    expect(await repository.comment(12, 'After the limit')).toBe('99');
    expect(writes).toBe(2);
    expect(paused).toContain(21_000);
    expect(await repository.pullRequest(13)).toMatchObject({ number: 13 });
    expect(paused).toContain(60_000);
  });

  it('says when the limit of the hour starts anew, by the clock it was given', async () => {
    // The clock of the test, not the one of the machine: the two are weeks apart.
    const now = Date.parse('2026-12-04T10:00:00Z');
    const { repository, paused } = fakeGitHub(
      {
        [`GET ${ROOT}/pulls/12`]: () => ({
          status: 403,
          json: { message: 'API rate limit exceeded for installation.' },
          headers: {
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset': String(now / 1000 + 7200),
          },
        }),
      },
      { now: () => now },
    );
    const error = await repository.pullRequest(12).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GitHubError);
    expect(error).toMatchObject({ status: 403, retryAfter: 7200 });
    // Two hours are not waited for.
    expect(paused.filter((ms) => ms > 1000)).toEqual([]);
  });

  it('does not wait for a rate limit longer than a minute, and takes no refusal for a rate limit', async () => {
    let limited = 0;
    let refused = 0;
    const { repository, paused } = fakeGitHub({
      [`GET ${ROOT}/pulls/12`]: () => {
        limited += 1;
        return { status: 403, text: 'API rate limit exceeded.', retryAfter: 1800 };
      },
      [`GET ${ROOT}/pulls/13`]: () => {
        refused += 1;
        return { status: 403, json: { message: 'Resource not accessible by integration' } };
      },
    });
    const error = await repository.pullRequest(12).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ status: 403, retryAfter: 1800 });
    expect(limited).toBe(1);
    expect(paused.filter((ms) => ms > 1000)).toEqual([]);
    // A refusal is an answer: nothing is waited for, and nothing is held back after it.
    const other = fakeGitHub({
      [`GET ${ROOT}/pulls/13`]: () => {
        refused += 1;
        return { status: 403, json: { message: 'Resource not accessible by integration' } };
      },
    });
    await expect(other.repository.pullRequest(13)).rejects.toMatchObject({ status: 403 });
    await expect(other.repository.pullRequest(13)).rejects.toMatchObject({ status: 403 });
    expect(refused).toBe(2);
    expect(other.paused.filter((ms) => ms > 1000)).toEqual([]);
  });

  it('makes no call while GitHub asks to wait, and calls again when the time has come', async () => {
    let now = Date.parse('2026-12-04T10:00:00Z');
    let limited = true;
    const { repository, work } = fakeGitHub(
      {
        [`GET ${ROOT}/pulls/12`]: () =>
          limited
            ? { status: 403, text: 'API rate limit exceeded.', retryAfter: 1800 }
            : { json: pull() },
        [`GET ${ROOT}/pulls/13`]: () => ({ json: pull({ number: 13 }) }),
        [`POST ${ROOT}/issues/12/comments`]: () => ({ status: 201, json: { id: 99 } }),
      },
      { now: () => now },
    );
    await expect(repository.pullRequest(12)).rejects.toMatchObject({ status: 403 });
    expect(work()).toHaveLength(1);
    // GitHub blocks a client that keeps calling: no reading call goes out, whatever it asks.
    const held = await repository.pullRequest(13).catch((caught: unknown) => caught);
    expect(held).toBeInstanceOf(GitHubError);
    expect(held).toMatchObject({ status: 429, retryAfter: 1800 });
    expect((held as Error).message).toBe(
      'GitHub asked ECF to wait: its rate limit is reached. ECF calls again in 1800 seconds.',
    );
    await expect(repository.pullRequest(12)).rejects.toMatchObject({ status: 429 });
    expect(work()).toHaveLength(1);
    // What was said to one token holds for that token: a write has another one.
    expect(await repository.comment(12, 'Still taken')).toBe('99');
    // Half an hour later the calls go out again.
    now += 1_800_000;
    limited = false;
    expect(await repository.pullRequest(13)).toMatchObject({ number: 13 });
    expect(await repository.pullRequest(12)).toMatchObject({ number: 12 });
  });

  it('follows the pages of a list at GitHub only, and takes no page for JSON that is none', async () => {
    const { repository, work } = fakeGitHub({
      [`GET ${ROOT}/pulls/12/reviews`]: () => ({
        json: [],
        link: '<https://elsewhere.example.com/reviews?page=2>; rel="next"',
      }),
      // A page of something in between, answered as if all were well.
      [`GET ${ROOT}/pulls/13`]: () => ({ status: 200, text: '<!DOCTYPE html><p>ghs_secret</p>' }),
    });
    // The token travels with every call: it is sent nowhere else.
    await expect(repository.reviews(12)).rejects.toThrow(
      'GitHub named an address that is not its own, https://elsewhere.example.com. ECF does not call it.',
    );
    expect(work()).toHaveLength(1);
    const error = await repository.pullRequest(13).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GitHubError);
    expect(error).toMatchObject({
      status: 502,
      message: 'GitHub answered 200 with what is no JSON.',
    });
  });

  it('asks for a new token once when GitHub no longer takes the one it has', async () => {
    // The App was removed and installed anew: the token ECF kept died with the installation.
    let dead: string | undefined;
    const { repository, calls } = fakeGitHub({
      [`GET ${ROOT}/pulls/12`]: (seen) => {
        dead ??= seen.token;
        return seen.token === dead
          ? { status: 401, json: { message: 'Bad credentials' } }
          : { json: pull() };
      },
      [`GET ${ROOT}/pulls/13`]: () => ({ status: 401, json: { message: 'Bad credentials' } }),
    });
    expect(await repository.pullRequest(12)).toMatchObject({ number: 12 });
    // Asked again for the installation and for a token, and the call made once more.
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      `GET ${ROOT}/installation`,
      'POST /app/installations/77/access_tokens',
      `GET ${ROOT}/pulls/12`,
      `GET ${ROOT}/installation`,
      'POST /app/installations/77/access_tokens',
      `GET ${ROOT}/pulls/12`,
    ]);
    // A token that is refused again is not asked for a third time.
    const before = calls.length;
    await expect(repository.pullRequest(13)).rejects.toMatchObject({ status: 401 });
    expect(calls.slice(before).filter((call) => call.path.endsWith('/pulls/13'))).toHaveLength(2);
  });

  it('is repeated when GitHub is unwell and the call only reads, also after an error 500', async () => {
    let reads = 0;
    const { repository, paused } = fakeGitHub({
      [`GET ${ROOT}/pulls/12`]: () => {
        reads += 1;
        return reads < 3 ? { status: 500, text: 'Server Error' } : { json: pull() };
      },
    });
    expect(await repository.pullRequest(12)).toMatchObject({ number: 12 });
    expect(reads).toBe(3);
    // The pauses grow.
    expect(paused).toEqual([500, 1000]);
  });
});

describe('a reading call for something that was read before', () => {
  it('asks GitHub only whether it changed, and takes what it has when it did not', async () => {
    let version = 1;
    const seenMarks: (string | undefined)[] = [];
    const { repository, work } = fakeGitHub({
      [`GET ${ROOT}/pulls/12`]: (seen) => {
        seenMarks.push(seen.headers['if-none-match']);
        const mark = `"v${version}"`;
        return seen.headers['if-none-match'] === mark
          ? { status: 304, text: '' }
          : { json: pull({ title: `Version ${version}` }), headers: { etag: mark } };
      },
      // An answer without a mark is asked for in full each time.
      [`GET ${ROOT}/pulls/13`]: () => ({ json: pull({ number: 13 }) }),
    });
    expect((await repository.pullRequest(12))?.title).toBe('Version 1');
    expect((await repository.pullRequest(12))?.title).toBe('Version 1');
    expect((await repository.pullRequest(12))?.title).toBe('Version 1');
    expect(seenMarks).toEqual([undefined, '"v1"', '"v1"']);
    // Changed at GitHub: the new answer comes, and its mark is the one asked with next.
    version = 2;
    expect((await repository.pullRequest(12))?.title).toBe('Version 2');
    expect((await repository.pullRequest(12))?.title).toBe('Version 2');
    expect(seenMarks.slice(3)).toEqual(['"v1"', '"v2"']);
    await repository.pullRequest(13);
    await repository.pullRequest(13);
    expect(work().filter((call) => call.path.endsWith('/pulls/13'))).toHaveLength(2);
    expect(
      work()
        .filter((call) => call.path.endsWith('/pulls/13'))
        .every((call) => call.headers['if-none-match'] === undefined),
    ).toBe(true);
  });
});

describe('the answers that are kept for asking whether something changed', () => {
  it('are a thousand at most: the one read longest ago is dropped', async () => {
    const marks = new Map<number, string | undefined>();
    const routes: Record<string, Route> = {};
    for (let number = 1; number <= 1001; number += 1) {
      routes[`GET ${ROOT}/pulls/${number}`] = (seen) => {
        marks.set(number, seen.headers['if-none-match']);
        return seen.headers['if-none-match'] === `"v${number}"`
          ? { status: 304, text: '' }
          : { json: pull({ number }), headers: { etag: `"v${number}"` } };
      };
    }
    const { repository } = fakeGitHub(routes);
    for (let number = 1; number <= 1001; number += 1) await repository.pullRequest(number);
    // The first answer made room for the last: it is asked for in full again.
    expect((await repository.pullRequest(1))?.number).toBe(1);
    expect(marks.get(1)).toBeUndefined();
    // That in turn dropped the second. The others are still kept.
    expect((await repository.pullRequest(3))?.number).toBe(3);
    expect(marks.get(3)).toBe('"v3"');
    expect((await repository.pullRequest(1001))?.number).toBe(1001);
    expect(marks.get(1001)).toBe('"v1001"');
    await repository.pullRequest(2);
    expect(marks.get(2)).toBeUndefined();
  });
});

describe('a page of a list that was read before', () => {
  const review = (id: number) => ({
    id,
    user: { id: 99, login: 'reviewer', type: 'User' },
    state: 'COMMENTED',
    commit_id: HEAD,
    submitted_at: '2026-12-04T11:00:00Z',
  });
  const page2 = `https://api.github.com${ROOT}/pulls/12/reviews?per_page=100&page=2`;

  it('is asked for anew when it is full and the last: the next entry opens a page after it', async () => {
    // A hundred reviews, and then one more. The first page itself stays as it was.
    let reviews = 100;
    const marks: (string | undefined)[] = [];
    const { repository } = fakeGitHub({
      [`GET ${ROOT}/pulls/12/reviews`]: (seen) => {
        if (seen.query.page === '2') return { json: [review(101)] };
        marks.push(seen.headers['if-none-match']);
        // As a provider that marks the entries of the page and nothing else.
        if (seen.headers['if-none-match'] === '"page-1"') return { status: 304, text: '' };
        return {
          json: Array.from({ length: 100 }, (_, index) => review(index + 1)),
          headers: { etag: '"page-1"' },
          ...(reviews > 100 ? { link: `<${page2}>; rel="next"` } : {}),
        };
      },
    });
    expect(await repository.reviews(12)).toHaveLength(100);
    reviews = 101;
    expect(await repository.reviews(12)).toHaveLength(101);
    // The full last page was not asked "has it changed": that would have hidden the next one.
    expect(marks).toEqual([undefined, undefined]);
    // A page that has a next one is asked whether it changed, and its next page is read.
    expect(await repository.reviews(12)).toHaveLength(101);
    expect(marks).toEqual([undefined, undefined, '"page-1"']);
  });

  it('takes where the pages go on from an answer "not changed" that says so', async () => {
    let more = false;
    const { repository } = fakeGitHub({
      [`GET ${ROOT}/pulls/13/reviews`]: (seen) => {
        if (seen.query.page === '2') return { json: [review(3)] };
        const link: Record<string, string> = more
          ? { link: `<${page2.replace('/12/', '/13/')}>; rel="next"` }
          : {};
        return seen.headers['if-none-match'] === '"p1"'
          ? { status: 304, text: '', headers: link }
          : { json: [review(1), review(2)], headers: { etag: '"p1"', ...link } };
      },
    });
    expect(await repository.reviews(13)).toHaveLength(2);
    more = true;
    expect(await repository.reviews(13)).toHaveLength(3);
  });
});

describe('a reading that holds much in memory', () => {
  it('waits for the one before it, also for one that failed', async () => {
    // Two archives of a repository at once are more than a small instance holds.
    const api = new Api('https://api.github.com', () => {
      throw new Error('No call is made here.');
    });
    let active = 0;
    let most = 0;
    const read = (fails = false) =>
      api.oneAtATime(async () => {
        active += 1;
        most = Math.max(most, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        if (fails) throw new Error('The archive could not be read.');
        return 'read';
      });
    const results = await Promise.allSettled([read(), read(true), read()]);
    expect(most).toBe(1);
    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
  });
});

describe('writes to GitHub', () => {
  it('go out one after the other, with a pause between them, however they were asked for', async () => {
    let atWork = 0;
    let most = 0;
    const order: string[] = [];
    const { repository, paused, calls } = fakeGitHub({
      [`POST ${ROOT}/issues/12/comments`]: (seen) => {
        atWork += 1;
        most = Math.max(most, atWork);
        order.push((seen.body as { body: string }).body);
        atWork -= 1;
        return { status: 201, json: { id: order.length } };
      },
      [`GET ${ROOT}/pulls/12`]: () => ({ json: pull() }),
    });
    // Asked for at the same moment.
    await Promise.all(['one', 'two', 'three'].map((text) => repository.comment(12, text)));
    expect(order).toEqual(['one', 'two', 'three']);
    expect(most).toBe(1);
    // The time of the test stands still: before the second and the third the pause is waited.
    expect(paused.filter((ms) => ms === 1000)).toHaveLength(2);
    // Reads are not held up by it, and asking for a token is no write to a repository.
    const before = paused.length;
    await repository.pullRequest(12);
    expect(paused).toHaveLength(before);
    expect(calls.filter((call) => call.path.startsWith('/app/')).length).toBeGreaterThan(0);
  });
});
