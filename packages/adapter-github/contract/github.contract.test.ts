/**
 * Contract tests: what ECF relies on in GitHub's interface, checked against GitHub itself as the
 * GitHub App of ECF. They WRITE to the repository they are given: a branch named `ecf-test/…`
 * with two commits, a pull request for it with a comment, a check and a status. They close the
 * pull request and delete the branch again, and never write to another branch.
 *
 * They run when an App is configured and are skipped otherwise, loudly:
 *
 *   ECF_CONTRACT_GITHUB_ENV_FILE=/path/to/file ECF_CONTRACT_GITHUB_REPOSITORY=owner/name \
 *     npm run test:contract
 *
 * The file sets ECF_GITHUB_APP_ID and ECF_GITHUB_APP_KEY_FILE, the path of the private key. Use
 * a repository for tests. Never commit such a file or the key.
 *
 * With ECF_CONTRACT_GITHUB_PIPELINE, the file name of a workflow on the default branch that can
 * be started by hand without inputs, they also START that workflow once. Use one that costs
 * nothing.
 *
 * With ECF_CONTRACT_GITHUB_REVIEWED_PULL, the number of a pull request of the repository that a
 * person reviewed with words, in the review and at a line of a file, they also read what that
 * person wrote. The App cannot review a pull request it opened, so the tests write no review.
 *
 * With ECF_CONTRACT_GITHUB_DISMISSED_PULL, the number of a pull request in which a person gave
 * a review that was dismissed afterwards, they also read how GitHub lists that review.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { GitHub } from '../src/index.ts';

const envFile = process.env.ECF_CONTRACT_GITHUB_ENV_FILE;
if (envFile) process.loadEnvFile(envFile);

const appId = process.env.ECF_GITHUB_APP_ID ?? '';
const keyFile = process.env.ECF_GITHUB_APP_KEY_FILE ?? '';
const name = process.env.ECF_CONTRACT_GITHUB_REPOSITORY ?? '';
const configured = Boolean(appId && keyFile && name);
if (!configured) {
  // Where the contract tests are asked for, as before a release, skipping them is a failure.
  if (process.env.ECF_CONTRACT_REQUIRED === '1') {
    throw new Error('ECF_CONTRACT_REQUIRED is set, and no GitHub App is configured.');
  }
  console.warn('Contract tests against GitHub are SKIPPED: no GitHub App is configured.');
}

describe.skipIf(!configured)('GitHub, as the App of ECF', () => {
  const github = () => new GitHub({ appId, privateKey: readFileSync(keyFile, 'utf8') });
  const repository = configured ? github().repository(name) : undefined;
  const repo = () => repository as NonNullable<typeof repository>;
  const branch = `ecf-test/${randomBytes(4).toString('hex')}`;
  const file = `ecf-test/${branch.slice(9)}.txt`;
  let base = '';
  let main = '';
  let first = '';
  let second = '';
  let pull = 0;

  afterAll(async () => {
    if (!configured) return;
    // Whatever a failed test left behind.
    if (pull > 0)
      await repo()
        .updatePullRequest(pull, { close: true })
        .catch(() => {});
    await repo()
      .deleteBranch(branch)
      .catch(() => {});
  }, 60_000);

  it('describes the repository and gives the commit of its default branch', async () => {
    const info = await repo().info();
    expect(info.name.toLowerCase()).toBe(name.toLowerCase());
    expect(info.id).toMatch(/^\d+$/);
    main = info.defaultBranch;
    base = (await repo().branchHead(main)) ?? '';
    expect(base).toMatch(/^[0-9a-f]{40}$/);
    expect(await repo().branchHead(`ecf-test/no-such-branch-${Date.now()}`)).toBeNull();
  });

  it('lists the repositories the App is installed on, and the branches of one', async () => {
    // What a person chooses from when a project is connected. Both only read.
    const { repositories } = await github().repositories();
    expect(repositories.map((one) => one.name.toLowerCase())).toContain(name.toLowerCase());
    const { branches } = await repo().branches();
    expect(branches.find((one) => one.name === main)).toMatchObject({ name: main, commit: base });
    const found = await repo().branches({ prefix: main.slice(0, 2) });
    expect(found.branches.map((one) => one.name)).toContain(main);
    expect(found.branches.every((one) => one.name.startsWith(main.slice(0, 2)))).toBe(true);
    expect(await repo().branches({ prefix: `ecf-test/no-such-branch-${Date.now()}` })).toEqual({
      branches: [],
      complete: true,
    });
  });

  it('reads the files of a revision in one archive, and one of them alone, alike', async () => {
    const revision = await repo().files(base);
    expect(revision.files.size).toBeGreaterThan(0);
    const [path, content] = [...revision.files][0] as [string, string];
    expect(await repo().file(base, path)).toBe(content);
    expect(await repo().file(base, 'ecf-test/no-such-file.txt')).toBeNull();
    const folder = path.includes('/') ? `${path.split('/')[0]}/` : path;
    const part = await repo().files(base, { under: [folder] });
    expect([...part.files.keys()].every((one) => one.startsWith(folder))).toBe(true);
  });

  it('creates a branch and adds commits to it only on the expected head', async () => {
    expect(await repo().createBranch(branch, base)).toEqual({ ok: true });
    expect(await repo().createBranch(branch, base)).toMatchObject({ ok: false });
    const one = await repo().commit({
      branch,
      expectedHead: base,
      message: 'ECF contract test: add a file',
      changes: [{ path: file, content: 'first\n' }],
    });
    expect(one).toMatchObject({ ok: true });
    first = one.ok ? one.commit : '';
    expect(await repo().branchHead(branch)).toBe(first);

    // The branch moved: a commit on the old head is not made.
    expect(
      await repo().commit({
        branch,
        expectedHead: base,
        message: 'ECF contract test: must not arrive',
        changes: [{ path: file, content: 'wrong\n' }],
      }),
    ).toMatchObject({ ok: false, reason: 'head-moved' });

    const two = await repo().commit({
      branch,
      expectedHead: first,
      message: 'ECF contract test: change the file, add and remove another',
      changes: [
        { path: file, content: 'second\n' },
        { path: `${file}.more`, content: 'Grüße\n' },
      ],
    });
    expect(two).toMatchObject({ ok: true });
    second = two.ok ? two.commit : '';
    expect(await repo().file(second, file)).toBe('second\n');
    expect(await repo().file(second, `${file}.more`)).toBe('Grüße\n');
    expect(await repo().file(first, `${file}.more`)).toBeNull();
  });

  it('compares the branch with its base', async () => {
    const comparison = await repo().compare(main, branch);
    expect(comparison).toMatchObject({ mergeBase: base, ahead: 2, complete: true });
    expect(comparison.files).toEqual([
      { path: file, change: 'added' },
      { path: `${file}.more`, change: 'added' },
    ]);
  });

  it('lists the commits that changed a file, newest first', async () => {
    const history = await repo().history(branch, file, 10);
    expect(history.map((version) => version.commit)).toEqual([second, first]);
    expect(history[0]).toMatchObject({
      message: 'ECF contract test: change the file, add and remove another',
    });
    expect(Date.parse(history[0]?.at ?? '')).not.toBeNaN();
    expect(await repo().history(`${branch}-not-there`, file, 10)).toEqual([]);
  });

  it('opens a pull request as a program, finds it, comments on it and reads its reviews', async () => {
    const opened = await repo().openPullRequest({
      head: branch,
      base: main,
      title: 'ECF contract test, safe to close',
      body: 'Opened by the contract tests of Enterprise Cloud Factory. It is closed again.',
      draft: true,
    });
    pull = opened.number;
    expect(opened).toMatchObject({
      state: 'open',
      draft: true,
      head: { branch, commit: second },
      base: { branch: main },
      author: { kind: 'program' },
      fromFork: false,
      mergedAt: null,
    });
    expect(await repo().pullRequest(pull)).toEqual(opened);
    expect((await repo().pullRequestsOf(branch)).map((one) => one.number)).toEqual([pull]);
    expect((await repo().openPullRequests(main)).pulls.map((one) => one.number)).toContain(pull);
    const comment = await repo().comment(pull, 'A comment of the contract tests.');
    expect(comment).toMatch(/^\d+$/);
    // The same comment is changed in place; one that is not there says so.
    expect(await repo().updateComment(comment, 'The comment, changed in place.')).toBe(true);
    expect(await repo().updateComment('1', 'No such comment.')).toBe(false);
    // A comment ECF could not note is found again by what it contains.
    expect(await repo().findComment(pull, 'changed in place')).toBe(comment);
    expect(await repo().findComment(pull, 'a text no comment contains')).toBeUndefined();
    expect(await repo().reviews(pull)).toEqual([]);
    expect(await repo().reviewsOf(pull)).toEqual({ reviews: [], complete: true });
    // Nobody reviewed it: both lists GitHub keeps of what reviewers write answer, with nothing.
    expect(await repo().remarks(pull)).toEqual({ remarks: [], complete: true });
    // The commits ECF writes name an account, the one of the App among them: a gate that asks
    // who wrote the change is not held up by ECF's own commits.
    const writers = await repo().writers(pull);
    expect(writers).toMatchObject({ complete: true, unattributed: 0 });
    expect(writers.accounts.map((account) => account.id)).toContain(opened.author.id);
    // An account is found by its id, with its name and whether it is a person; the comment
    // above was found because GitHub calls the App a program.
    expect(await github().account(opened.author.id)).toEqual(opened.author);
    expect(await github().account('99999999999999')).toBeNull();
  });

  const dismissed = Number(process.env.ECF_CONTRACT_GITHUB_DISMISSED_PULL ?? 0);
  it.skipIf(!(dismissed > 0))(
    'lists a review that was dismissed as that review, dismissed',
    async () => {
      // ECF takes the last review of each account that still stands. That holds only while
      // GitHub marks a dismissal on the review itself and adds no entry for it.
      const { reviews, complete } = await repo().reviewsOf(dismissed);
      expect(complete).toBe(true);
      const gone = reviews.filter((review) => review.state === 'dismissed');
      expect(gone.length).toBeGreaterThan(0);
      for (const review of gone) {
        expect(review.by.kind).toBe('person');
        expect(review.commit).toMatch(/^[0-9a-f]{40}$/);
      }
      expect(new Set(reviews.map((review) => review.id)).size).toBe(reviews.length);
    },
  );

  const reviewed = Number(process.env.ECF_CONTRACT_GITHUB_REVIEWED_PULL ?? 0);
  it.skipIf(!(reviewed > 0))(
    'reads what a person wrote in a review, and at a line of a file',
    async () => {
      const reviews = await repo().reviews(reviewed);
      const { remarks, complete } = await repo().remarks(reviewed);
      expect(complete).toBe(true);
      const whole = remarks.filter((remark) => remark.path === null);
      const atLine = remarks.filter((remark) => remark.path !== null && remark.line !== null);
      expect(whole.length).toBeGreaterThan(0);
      expect(atLine.length).toBeGreaterThan(0);
      for (const remark of remarks) {
        // Every remark belongs to a review that the list of reviews names, by the same account.
        const review = reviews.find((one) => one.id === remark.review);
        expect(review, `the review ${remark.review} of a remark`).toBeDefined();
        expect(remark.by).toEqual(review?.by);
        expect(remark.by.kind).toBe('person');
        expect(remark.text.trim()).toBe(remark.text);
        expect(remark.text).not.toBe('');
      }
      for (const remark of atLine) expect(remark.line).toBeGreaterThan(0);
    },
    60_000,
  );

  it('reports a check with a finding and a status on the commit', async () => {
    await repo().reportCheck({
      commit: second,
      name: 'ECF contract test',
      state: 'neutral',
      title: 'One finding',
      summary: 'Reported by the contract tests.',
      findings: [{ path: file, line: 1, severity: 'warning', message: 'A finding at line 1.' }],
    });
    await repo().setStatus(second, {
      context: 'ecf/contract-test',
      state: 'success',
      description: 'Set by the contract tests.',
    });
    expect(await repo().statuses(second)).toEqual([
      { context: 'ecf/contract-test', state: 'success', description: 'Set by the contract tests.' },
    ]);
  });

  it('says how the default branch is protected, or that GitHub does not tell', async () => {
    const protection = await repo().protection(main);
    if (protection.known) expect(protection.approvals).toBeGreaterThanOrEqual(0);
    else expect(protection.reason).toMatch(/GitHub did not tell/);
    console.warn(`Protection of ${main} in ${name}: ${JSON.stringify(protection)}`);
  });

  const pipeline = process.env.ECF_CONTRACT_GITHUB_PIPELINE ?? '';
  it.skipIf(pipeline === '')(
    'starts a pipeline, is told which run that is, and reads the run',
    async () => {
      const started = await repo().startPipeline({ pipeline, branch: main, inputs: {} });
      // Without the id of the run ECF could only guess which run is its own.
      expect(started.ok && /^\d+$/.test(started.id)).toBe(true);
      if (!started.ok) return;
      const run = await repo().pipelineRun(started.id);
      expect(run).toMatchObject({
        id: started.id,
        event: 'workflow_dispatch',
        pipeline: `.github/workflows/${pipeline}`,
        branch: main,
        conclusion: null,
      });
      expect(run?.startedBy.kind).toBe('program');
      expect(await repo().pipelineFiles(started.id, 'ecf-result', 1024)).toBeNull();
      expect(await repo().pipelineRun('1')).toBeNull();
      expect(
        await repo().startPipeline({ pipeline: 'ecf-no-such.yml', branch: main, inputs: {} }),
      ).toMatchObject({ ok: false });
    },
  );

  it('closes the pull request and deletes the branch', async () => {
    expect(await repo().updatePullRequest(pull, { close: true })).toMatchObject({
      state: 'closed',
    });
    expect(await repo().deleteBranch(branch)).toEqual({ ok: true });
    expect(await repo().branchHead(branch)).toBeNull();
    expect(await repo().deleteBranch(branch)).toMatchObject({ ok: false });
    pull = 0;
  });
});
