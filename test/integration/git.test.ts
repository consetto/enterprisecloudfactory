import { createHash, createHmac } from 'node:crypto';
import type { WorkItem } from '@ecf/core';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  archiveOf,
  fakeGitHub,
  ROOT,
  type Route,
} from '../../packages/adapter-github/test/fake-github.ts';
import { forgetOldDeliveries, resetRate } from '../../srv/git/deliveries.ts';
import { pullRequestOfRun } from '../../srv/git/own-changes.ts';
import { forgetOpenPullRequests, readPullRequests } from '../../srv/git/pull-requests.ts';
import { setGitProvider, setTemplateSource, setWorkItemPort } from '../../srv/ports.ts';
import { handleTransitions } from '../../srv/runs/transitions.ts';
import { FakeWorkItems } from './fake-work-items.ts';
import { MemoryTemplates, readProjects, until } from './stand-ins.ts';
import { as, backend } from './support.ts';

const SECRET = 'secret-for-tests';
const HEAD = 'b1e2d3c4f5a6978877665544332211ffeeddccbb';
const OLD = '603a6d1f0c8e4d2a9b7c5e3f1a0b9c8d7e6f5a4b';
const REPOSITORY = 'consetto/test-repo';
const UPGRADE = {
  status: 403,
  json: { message: 'Upgrade to GitHub Pro or make this repository public to enable this feature.' },
};

/** GitHub in memory. Tests change what it answers. */
const routes: Record<string, Route> = {};
/** How far the clock of the adapter is ahead: a test that GitHub told to wait moves it on. */
let ahead = 0;
const { github, work } = fakeGitHub(routes, {
  webhookSecret: SECRET,
  now: () => Date.now() + ahead,
});
const port = new FakeWorkItems();
const templates = new MemoryTemplates();
setWorkItemPort(port);
setTemplateSource(templates);
setGitProvider(github);
const { test, sql } = backend();
const { POST, GET } = test;

/** The address of the backend the test started. */
const url = () => (test as unknown as { url: string }).url;

const ADMIN = '/odata/v4/admin';
const RUNS = '/odata/v4/run';
const rows = async (query: string) => (await sql(query)).rows;

const MERGE_GATE = `schema: ecf/template/v1
id: merge-gate
name: Merge gate

start:
  workItem: requirement
  when: { field: approvalState, becomes: READY_4_APPR }

stages:
  - id: approval
    gate:
      approval: { channel: pull-request, by: Reviewer }
      onReject: stop
`;
const IN_CLOUD_ALM = MERGE_GATE.replace('merge-gate', 'in-cloud-alm').replace(
  '{ channel: pull-request, by: Reviewer }',
  '{ channel: cloud-alm, field: approvalState, approved: APPROVED }',
);

const SMALL_TEAM = MERGE_GATE.replace('merge-gate', 'small-team').replace(
  '{ channel: pull-request, by: Reviewer }',
  '{ channel: pull-request, by: Reviewer, separation: author }',
);

/** A rejection does not end the run: it comes back to the gate, three times at most. */
const COMES_BACK = MERGE_GATE.replace('merge-gate', 'comes-back')
  .replace('  - id: approval\n', '  - id: approval\n    maxRounds: 3\n')
  .replace('onReject: stop', 'onReject: { returnTo: approval }');

interface Run {
  ID: string;
  status: string;
  stage: string;
  endReason: string | null;
}

/** The pull request as GitHub returns it, and its reviews. */
function pull(number: number, change: Record<string, unknown> = {}, reviews: unknown[] = []) {
  routes[`GET ${ROOT}/pulls/${number}`] = () => ({
    json: {
      number,
      title: 'Promotions: overlap check',
      state: 'open',
      draft: false,
      merged_at: null,
      html_url: `https://github.com/${REPOSITORY}/pull/${number}`,
      head: { ref: `feature/${number}`, sha: HEAD },
      base: { ref: 'main' },
      user: { id: 500, login: 'developer', type: 'User' },
      ...change,
    },
  });
  routes[`GET ${ROOT}/pulls/${number}/reviews`] = () => ({ json: reviews });
  // The one commit of the pull request, by the account that opened it.
  routes[`GET ${ROOT}/pulls/${number}/commits`] = () => ({
    json: [{ sha: HEAD, author: DEVELOPER, committer: DEVELOPER }],
  });
}
const DEVELOPER = { id: 500, login: 'developer', type: 'User' };
const review = (account: number, state: string, commit = HEAD) => ({
  id: account * 10,
  user: { id: account, login: `login-${account}`, type: 'User' },
  state,
  commit_id: commit,
  submitted_at: '2026-12-04T12:00:00Z',
});
const MERGED = { state: 'closed', merged_at: '2026-12-04T12:30:00Z' };

let COMMIT = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
/**
 * The repository holds these files at the head of its branch. Other files are another commit,
 * as in a real repository: ECF reads a commit once and keeps what it read.
 */
function repositoryHolds(files: Record<string, string>) {
  COMMIT = createHash('sha1').update(JSON.stringify(files)).digest('hex');
  const commit = COMMIT;
  routes[`GET ${ROOT}/git/ref/heads/main`] = () => ({ json: { object: { sha: commit } } });
  routes[`GET ${ROOT}/tarball/${commit}`] = () => ({ bytes: archiveOf(files) });
}

let counter = 0;
/** A connected project with the repository and a template, and a requirement that started a run. */
async function runAtGate(template = 'merge-gate', repository: string | null = REPOSITORY) {
  counter += 1;
  const projectId = `00000000-0000-0000-0006-${String(counter).padStart(12, '0')}`;
  port.projects.set(projectId, { id: projectId, name: `Project ${counter}` });
  await POST(`${ADMIN}/connectProject`, { projectId }, as('system-admin'));
  if (repository !== null) {
    await POST(
      `${ADMIN}/Projects('${projectId}')/connectRepository`,
      { repository },
      as('system-admin'),
    );
  }
  const item: WorkItem = {
    kind: 'task',
    id: `${projectId.slice(0, 24)}${String(counter).padStart(4, '0')}${projectId.slice(28)}`,
    projectId,
    type: 'CALMREQU',
    displayId: `6-${counter}`,
    changedAt: `2026-12-04T10:00:${String(counter % 60).padStart(2, '0')}.000000Z`,
    fields: { title: 'A requirement', status: 'OPEN', approvalState: null },
  };
  port.put(item);
  await readProjects(port, projectId);
  await POST('/odata/v4/template/activate', { project: projectId, template }, as('process-admin'));
  port.put({
    ...item,
    fields: { ...item.fields, approvalState: 'READY_4_APPR' },
    changedAt: `2026-12-04T11:00:${String(counter % 60).padStart(2, '0')}.000000Z`,
  });
  await readProjects(port, projectId);
  await handleTransitions(port);
  const run = await runOf(item.id, 'awaiting-decision');
  return { projectId, item, run };
}

const runOf = (workItem: string, status: string) =>
  until(async () => {
    const { data } = await GET(`${RUNS}/Runs?$filter=workItem eq '${workItem}'`, as('viewer'));
    const [run] = data.value as Run[];
    return run?.status === status && run;
  }, `a run of ${workItem} that is ${status}`);

const attach = (run: Run, number: number, user = 'developer') =>
  POST(`${RUNS}/Runs(${run.ID})/attachPullRequest`, { number }, as(user));

async function refused(request: Promise<unknown>) {
  const error = (await request.then(
    () => undefined,
    (reason: unknown) => reason,
  )) as { response?: { status: number; data?: { error?: { message: string } } } } | undefined;
  if (!error?.response) throw new Error('The request was not refused.');
  return { status: error.response.status, message: error.response.data?.error?.message };
}

const mapAccount = (accountId: number, person: string, roles = ['Reviewer']) =>
  POST(
    `${ADMIN}/mapGitAccount`,
    { accountId: String(accountId), login: `login-${accountId}`, person, roles },
    as('system-admin'),
  );

beforeEach(async () => {
  for (const key of Object.keys(routes)) delete routes[key];
  routes[`GET ${ROOT}`] = () => ({
    json: {
      id: 1107,
      full_name: REPOSITORY,
      default_branch: 'main',
      private: true,
      html_url: `https://github.com/${REPOSITORY}`,
    },
  });
  // Nothing under .ecf/ unless a test puts it there: the templates of the installation count.
  repositoryHolds({ 'README.md': '# Test' });
  // As GitHub Free answers for a private repository.
  routes[`GET ${ROOT}/rules/branches/main`] = () => UPGRADE;
  routes[`GET ${ROOT}/branches/main/protection`] = () => UPGRADE;
  templates.clear();
  templates.put('merge-gate', MERGE_GATE);
  templates.put('in-cloud-alm', IN_CLOUD_ALM);
  templates.put('small-team', SMALL_TEAM);
  // The accounts of the tests, as GitHub names them.
  for (const id of [101, 102, 103]) {
    routes[`GET /user/${id}`] = () => ({ json: { id, login: `login-${id}`, type: 'User' } });
  }
  resetRate();
  await sql('DELETE FROM ecf_GitAccounts');
});

describe('the repository of a project', () => {
  it('is connected by a system admin, with what ECF found about its branch', async () => {
    const projectId = '00000000-0000-0000-0006-900000000001';
    port.projects.set(projectId, { id: projectId, name: 'Repository project' });
    await POST(`${ADMIN}/connectProject`, { projectId }, as('system-admin'));
    const { data } = await POST(
      `${ADMIN}/Projects('${projectId}')/connectRepository`,
      { repository: REPOSITORY },
      as('system-admin'),
    );
    expect(data).toMatchObject({
      repository: REPOSITORY,
      branch: 'main',
      private: true,
      protectionKnown: false,
      requiredChecks: [],
    });
    expect(data.protectionNote).toContain('Upgrade to GitHub Pro');
    expect(
      await rows(`SELECT repository, branch FROM ecf_Projects WHERE ID = '${projectId}'`),
    ).toEqual([{ repository: REPOSITORY, branch: 'main' }]);
    const [audit] = await rows(
      `SELECT actorId, details FROM ecf_AuditEvents
        WHERE action = 'project.repository-connected' AND subjectId = '${projectId}'`,
    );
    expect(audit?.actorid).toBe('system-admin');
    expect(JSON.parse(audit?.details)).toEqual({
      repository: REPOSITORY,
      before: null,
      branch: 'main',
      protected: false,
    });

    // With rules that protect the branch.
    routes[`GET ${ROOT}/rules/branches/main`] = () => ({
      json: [
        {
          type: 'pull_request',
          parameters: { required_approving_review_count: 1, dismiss_stale_reviews_on_push: true },
        },
      ],
    });
    const again = await POST(
      `${ADMIN}/Projects('${projectId}')/connectRepository`,
      { repository: REPOSITORY },
      as('system-admin'),
    );
    expect(again.data).toMatchObject({
      protectionKnown: true,
      pullRequestRequired: true,
      approvals: 1,
      dismissesStaleApprovals: true,
    });

    // Another branch than the default one, when it is named and exists.
    routes[`GET ${ROOT}/git/ref/heads/develop`] = () => ({ json: { object: { sha: COMMIT } } });
    const other = await POST(
      `${ADMIN}/Projects('${projectId}')/connectRepository`,
      { repository: REPOSITORY, branch: 'develop' },
      as('system-admin'),
    );
    expect(other.data).toMatchObject({ branch: 'develop' });
    expect(await rows(`SELECT branch FROM ecf_Projects WHERE ID = '${projectId}'`)).toEqual([
      { branch: 'develop' },
    ]);
    routes[`GET ${ROOT}/git/ref/heads/nowhere`] = () => ({ status: 404, json: {} });
    expect(
      await refused(
        POST(
          `${ADMIN}/Projects('${projectId}')/connectRepository`,
          { repository: REPOSITORY, branch: 'nowhere' },
          as('system-admin'),
        ),
      ),
    ).toEqual({ status: 400, message: `${REPOSITORY} has no branch "nowhere".` });
    // What git takes for no name of a branch is not asked for at GitHub.
    const asked = work().length;
    for (const branch of ['a..b', 'with blank', '-start', 'ends.lock', 'a//b', 'a:b']) {
      expect(
        await refused(
          POST(
            `${ADMIN}/Projects('${projectId}')/connectRepository`,
            { repository: REPOSITORY, branch },
            as('system-admin'),
          ),
        ),
      ).toEqual({ status: 400, message: 'The branch is not written as git names a branch.' });
    }
    expect(work().length).toBe(asked);

    // Empty: none.
    await POST(
      `${ADMIN}/Projects('${projectId}')/connectRepository`,
      { repository: '' },
      as('system-admin'),
    );
    expect(await rows(`SELECT repository FROM ecf_Projects WHERE ID = '${projectId}'`)).toEqual([
      { repository: null },
    ]);
  });

  it('is not connected when ECF does not reach it, and not by someone else', async () => {
    const projectId = '00000000-0000-0000-0006-900000000002';
    port.projects.set(projectId, { id: projectId, name: 'Second project' });
    await POST(`${ADMIN}/connectProject`, { projectId }, as('system-admin'));
    const connect = (repository: string, user: string) =>
      POST(`${ADMIN}/Projects('${projectId}')/connectRepository`, { repository }, as(user));
    expect(await refused(connect('consetto/elsewhere', 'system-admin'))).toEqual({
      status: 400,
      message:
        'GitHub does not let ECF work with "consetto/elsewhere": The GitHub App of ECF is not installed on the repository consetto/elsewhere.',
    });
    expect((await refused(connect(REPOSITORY, 'process-admin'))).status).toBe(403);
    expect(await rows(`SELECT repository FROM ecf_Projects WHERE ID = '${projectId}'`)).toEqual([
      { repository: null },
    ]);
  });
});

describe('the accounts of the git provider', () => {
  it('are mapped to persons by a system admin, with roles that exist', async () => {
    const { data } = await mapAccount(101, 'anna@example.com', ['Reviewer', 'Developer']);
    expect(data).toMatchObject({
      accountId: '101',
      login: 'login-101',
      person: 'anna@example.com',
      roles: 'Developer,Reviewer',
      mappedBy: 'system-admin',
    });
    expect(await refused(mapAccount(102, 'ben@example.com', ['Owner']))).toEqual({
      status: 400,
      message: 'ECF has no role called Owner.',
    });
    expect((await refused(mapAccount(102, 'ben@example.com', []))).status).toBe(400);
    expect(
      (
        await refused(
          POST(
            `${ADMIN}/mapGitAccount`,
            { accountId: '103', login: 'x', person: 'x', roles: ['Reviewer'] },
            as('reviewer'),
          ),
        )
      ).status,
    ).toBe(403);

    await POST(`${ADMIN}/unmapGitAccount`, { accountId: '101' }, as('system-admin'));
    expect(await rows('SELECT accountId FROM ecf_GitAccounts')).toEqual([]);
    expect(
      (await refused(POST(`${ADMIN}/unmapGitAccount`, { accountId: '101' }, as('system-admin'))))
        .status,
    ).toBe(404);
    const actions = await rows(
      `SELECT action FROM ecf_AuditEvents WHERE subjectType = 'git-account' AND subjectId = '101' ORDER BY sequence`,
    );
    expect(actions.map((row) => row.action)).toEqual([
      'git-account.mapped',
      'git-account.unmapped',
    ]);
  });

  it('are checked at GitHub: the id exists, is a person, and has the name GitHub gives it', async () => {
    const map = (accountId: string, login: string) =>
      POST(
        `${ADMIN}/mapGitAccount`,
        { accountId, login, person: 'anna@example.com', roles: ['Reviewer'] },
        as('system-admin'),
      );
    // The name typed is not what is stored: people recognise the account by GitHub's.
    routes['GET /user/104'] = () => ({ json: { id: 104, login: 'anna-at-github', type: 'User' } });
    expect((await map('104', 'someone-else')).data).toMatchObject({
      accountId: '104',
      login: 'anna-at-github',
    });
    const [audit] = await rows(
      `SELECT details FROM ecf_AuditEvents WHERE action = 'git-account.mapped' AND subjectId = '104'`,
    );
    expect(JSON.parse(audit?.details)).toMatchObject({ login: 'anna-at-github' });

    // An id typed wrong would give a stranger the word of the person.
    routes['GET /user/105'] = () => ({ status: 404, json: { message: 'Not Found' } });
    expect(await refused(map('105', 'anna'))).toEqual({
      status: 400,
      message: 'GitHub has no account with the id 105.',
    });
    routes['GET /user/106'] = () => ({ json: { id: 106, login: 'some-app[bot]', type: 'Bot' } });
    expect(await refused(map('106', 'anna'))).toEqual({
      status: 400,
      message:
        'The account 106 (some-app[bot]) is a program at GitHub. Only the account of a person is mapped to a person.',
    });
    // GitHub cannot be asked: nothing is mapped unchecked.
    routes['GET /user/107'] = () => ({ status: 500, text: 'Server Error' });
    const unasked = await refused(map('107', 'anna'));
    expect(unasked.status).toBe(503);
    expect(unasked.message).toContain(
      'GitHub could not be asked about the account, so it is not mapped:',
    );
    expect(
      await rows(`SELECT accountId FROM ecf_GitAccounts WHERE accountId IN ('105', '106', '107')`),
    ).toEqual([]);
  });
});

describe('a gate that a pull request decides', () => {
  it('is passed when the pull request is merged with the approval of a mapped person', async () => {
    const { run, item } = await runAtGate();
    pull(12);
    await attach(run, 12);
    expect(
      await rows(`SELECT repository, number, branch, state, headCommit, attachedBy
                    FROM ecf_RunPullRequests WHERE run_ID = '${run.ID}'`),
    ).toEqual([
      {
        repository: REPOSITORY,
        number: 12,
        branch: 'feature/12',
        state: 'open',
        headcommit: HEAD,
        attachedby: 'developer',
      },
    ]);

    // Open and not approved: the gate waits, and the row says why.
    expect(await readPullRequests(github)).toEqual({ read: 1, decided: 0, returned: 0, failed: 0 });
    const note = async () =>
      (await rows(`SELECT note FROM ecf_RunPullRequests WHERE run_ID = '${run.ID}'`))[0]?.note;
    expect(await note()).toBe(
      'The pull request is open; 0 of 1 approvals for the commit b1e2d3c come from accounts mapped to a person with the role Reviewer.',
    );

    // Merged with the approval of an account nobody mapped: that is no decision ECF can name.
    pull(12, MERGED, [review(101, 'APPROVED')]);
    expect(await readPullRequests(github)).toMatchObject({ decided: 0 });
    expect(await note()).toContain('The pull request is merged, but 0 of 1 approvals');
    expect((await runOf(item.id, 'awaiting-decision')).stage).toBe('approval');

    // Once the account is mapped, the same pull request decides.
    await mapAccount(101, 'anna@example.com');
    expect(await readPullRequests(github)).toEqual({ read: 1, decided: 1, returned: 0, failed: 0 });
    const done = await runOf(item.id, 'completed');
    expect(done.endReason).toBe('completed');
    expect(
      await rows(
        `SELECT outcome, channel, person, revision, comment FROM ecf_Decisions WHERE run_ID = '${run.ID}'`,
      ),
    ).toEqual([
      {
        outcome: 'approved',
        channel: 'pull-request',
        person: 'anna@example.com',
        revision: HEAD,
        comment: `Merged pull request 12 of ${REPOSITORY}.`,
      },
    ]);
    // A run that no longer waits is not read for.
    const before = work().length;
    expect(await readPullRequests(github)).toEqual({ read: 0, decided: 0, returned: 0, failed: 0 });
    expect(work().length).toBe(before);
  });

  it('does not count the approval of a person whose own work the change is', async () => {
    await mapAccount(101, 'anna@example.com');
    await mapAccount(102, 'ben@example.com');
    // Ben pushed a commit to the pull request that somebody else opened, and approves it.
    const withBen = (number: number) => {
      routes[`GET ${ROOT}/pulls/${number}/commits`] = () => ({
        json: [
          { sha: OLD, author: DEVELOPER, committer: DEVELOPER },
          // Written by the developer, and brought into the branch by Ben.
          {
            sha: HEAD,
            author: DEVELOPER,
            committer: { id: 102, login: 'login-102', type: 'User' },
          },
        ],
      });
    };
    const { run, item } = await runAtGate();
    pull(21);
    await attach(run, 21);
    pull(21, MERGED, [review(102, 'APPROVED')]);
    withBen(21);
    expect(await readPullRequests(github)).toMatchObject({ decided: 0 });
    expect(
      (await rows(`SELECT note FROM ecf_RunPullRequests WHERE run_ID = '${run.ID}'`))[0]?.note,
    ).toBe(
      'The pull request is merged, but 0 of 1 approvals for the commit b1e2d3c come from accounts mapped to a person with the role Reviewer. The approval of ben@example.com does not count: ben@example.com wrote a commit of the pull request.',
    );
    // Another person approves: that decides, and only their name is on the decision.
    pull(21, MERGED, [review(102, 'APPROVED'), review(101, 'APPROVED')]);
    withBen(21);
    expect(await readPullRequests(github)).toMatchObject({ decided: 1 });
    await runOf(item.id, 'completed');
    expect(await rows(`SELECT person FROM ecf_Decisions WHERE run_ID = '${run.ID}'`)).toEqual([
      { person: 'anna@example.com' },
    ]);

    // The person who started the run does not approve its change either.
    const byHand = await runAtGate();
    await sql(`UPDATE ecf_Runs SET startedBy = 'dora@example.com' WHERE ID = '${byHand.run.ID}'`);
    await mapAccount(103, 'dora@example.com');
    pull(22);
    await attach(byHand.run, 22);
    pull(22, MERGED, [review(103, 'APPROVED')]);
    expect(await readPullRequests(github)).toMatchObject({ decided: 0 });
    expect(
      (await rows(`SELECT note FROM ecf_RunPullRequests WHERE run_ID = '${byHand.run.ID}'`))[0]
        ?.note,
    ).toContain(
      'The approval of dora@example.com does not count: dora@example.com started the run.',
    );

    // A template for a team too small for that leaves out only who opened the pull request.
    const small = await runAtGate('small-team');
    pull(23);
    await attach(small.run, 23);
    pull(23, MERGED, [review(102, 'APPROVED')]);
    withBen(23);
    expect(await readPullRequests(github)).toMatchObject({ decided: 1 });
    await runOf(small.item.id, 'completed');
  });

  it('is not passed by a pull request that was merged into another branch', async () => {
    await mapAccount(101, 'anna@example.com');
    const { run, item } = await runAtGate();
    pull(24);
    await attach(run, 24);
    // After it was attached, its target is changed; approved, but still open.
    pull(24, { base: { ref: 'scratch' } }, [review(101, 'APPROVED')]);
    expect(await readPullRequests(github)).toMatchObject({ decided: 0 });
    expect(
      (await rows(`SELECT note FROM ecf_RunPullRequests WHERE run_ID = '${run.ID}'`))[0]?.note,
    ).toBe('The pull request goes into scratch, not into main, the branch of the project.');
    // Merged there, the change never reached the branch of the project: the gate is not passed.
    pull(24, { ...MERGED, base: { ref: 'scratch' } }, [review(101, 'APPROVED')]);
    expect(await readPullRequests(github)).toMatchObject({ decided: 1 });
    expect((await runOf(item.id, 'stopped')).endReason).toBe('rejected');
    expect(
      await rows(`SELECT outcome, person, comment FROM ecf_Decisions WHERE run_ID = '${run.ID}'`),
    ).toEqual([
      {
        outcome: 'rejected',
        person: 'merged into another branch',
        comment: `The pull request was merged into scratch, not into main, the branch of the project. Pull request 24 of ${REPOSITORY}.`,
      },
    ]);
  });

  it('says while the pull request is open that its target changed in the same objects, once in the pull request', async () => {
    const { run } = await runAtGate();
    pull(31);
    const START = 'c'.repeat(40);
    const compared = (files: string[], behind = 2) => ({
      json: {
        merge_base_commit: { sha: START },
        ahead_by: 1,
        behind_by: behind,
        files: files.map((filename) => ({ filename, status: 'modified' })),
      },
    });
    const mine = ['src/zcl_a.clas.testclasses.abap', 'docs/a.md', 'src/zcl_b.clas.abap'];
    let behind = 2;
    let theirs = ['src/zcl_a.clas.abap', 'src/zcl_c.clas.abap'];
    routes[`GET ${ROOT}/compare/main...${HEAD}`] = () => compared(mine, behind);
    routes[`GET ${ROOT}/compare/${START}...main`] = () => compared(theirs);
    const shown: Record<string, unknown>[] = [];
    routes[`POST ${ROOT}/check-runs`] = (request) => {
      shown.push(request.body as Record<string, unknown>);
      return { status: 201, json: { id: shown.length } };
    };
    await attach(run, 31);
    const note = async () =>
      (await rows(`SELECT note FROM ecf_RunPullRequests WHERE run_ID = '${run.ID}'`))[0]?.note;
    const WAITS =
      'The pull request is open; 0 of 1 approvals for the commit b1e2d3c come from accounts mapped to a person with the role Reviewer.';
    const SAID =
      'main got another version of CLAS ZCL_A since this branch started. Update the branch before the merge, so that the review and the checks see both changes.';

    // Other parts of the same class, in both.
    await readPullRequests(github);
    expect(await note()).toBe(`${WAITS} ${SAID}`);
    await readPullRequests(github);
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatchObject({
      name: 'ECF target branch',
      head_sha: HEAD,
      conclusion: 'neutral',
      output: { summary: SAID },
    });

    // Other objects only, or a branch that is up to date: nothing to say.
    theirs = ['src/zcl_c.clas.abap'];
    await readPullRequests(github);
    expect(await note()).toBe(WAITS);
    theirs = ['docs/a.md'];
    behind = 0;
    await readPullRequests(github);
    expect(await note()).toBe(WAITS);
    // A comparison GitHub does not answer keeps the gate from nothing.
    delete routes[`GET ${ROOT}/compare/main...${HEAD}`];
    expect(await readPullRequests(github)).toMatchObject({ failed: 0 });
    expect(await note()).toBe(WAITS);
    expect(shown).toHaveLength(1);
  });

  it('does not count an approval that was given for an earlier commit', async () => {
    const { run, item } = await runAtGate();
    pull(13);
    await attach(run, 13);
    await mapAccount(101, 'anna@example.com');
    pull(13, MERGED, [review(101, 'APPROVED', OLD)]);
    expect(await readPullRequests(github)).toMatchObject({ decided: 0 });
    expect((await runOf(item.id, 'awaiting-decision')).stage).toBe('approval');
  });

  it('is rejected when a person with the role asks for changes, or the pull request is closed', async () => {
    await mapAccount(101, 'anna@example.com');
    const first = await runAtGate();
    pull(14, {}, [review(101, 'CHANGES_REQUESTED')]);
    await attach(first.run, 14);
    expect(await readPullRequests(github)).toMatchObject({ decided: 1 });
    expect((await runOf(first.item.id, 'stopped')).endReason).toBe('rejected');
    expect(
      await rows(
        `SELECT outcome, person, comment FROM ecf_Decisions WHERE run_ID = '${first.run.ID}'`,
      ),
    ).toEqual([
      {
        outcome: 'rejected',
        person: 'anna@example.com',
        comment: `Changes were requested in the pull request. Pull request 14 of ${REPOSITORY}.`,
      },
    ]);

    const second = await runAtGate();
    pull(15);
    await attach(second.run, 15);
    pull(15, { state: 'closed' });
    expect(await readPullRequests(github)).toMatchObject({ decided: 1 });
    expect((await runOf(second.item.id, 'stopped')).endReason).toBe('rejected');
    expect(
      (await rows(`SELECT person FROM ecf_Decisions WHERE run_ID = '${second.run.ID}'`))[0]?.person,
    ).toBe('closed without a merge');
  });

  it('takes only an open pull request of the project that goes to its branch', async () => {
    const { run } = await runAtGate();
    pull(16, { state: 'closed' });
    pull(17, { base: { ref: 'release' } });
    expect(await refused(attach(run, 16))).toEqual({
      status: 409,
      message: 'The pull request 16 is not open.',
    });
    expect(await refused(attach(run, 17))).toEqual({
      status: 409,
      message: 'The pull request 17 goes to release, not to main.',
    });
    expect(await refused(attach(run, 99))).toEqual({
      status: 404,
      message: `${REPOSITORY} has no pull request 99.`,
    });
    pull(18);
    expect((await refused(attach(run, 18, 'viewer'))).status).toBe(403);

    // A run has one pull request: the same again is taken, another one is not.
    await attach(run, 18);
    await attach(run, 18);
    pull(20);
    expect(await refused(attach(run, 20))).toEqual({
      status: 409,
      message: 'The run already has the pull request 18. A run has one pull request.',
    });
    // A pull request belongs to the run, whatever stage it is in; a gate that Cloud ALM decides
    // does not wait for it.
    const elsewhere = await runAtGate('in-cloud-alm');
    await attach(elsewhere.run, 18);
    expect(await readPullRequests(github)).toMatchObject({ decided: 0 });
    // The repository of a project can be taken away while a run waits.
    const without = await runAtGate();
    await POST(
      `${ADMIN}/Projects('${without.projectId}')/connectRepository`,
      { repository: '' },
      as('system-admin'),
    );
    expect(await refused(attach(without.run, 18))).toEqual({
      status: 409,
      message: 'The project of the run has no repository connected.',
    });
  });

  it('is chosen from the open pull requests of the project, read from GitHub', async () => {
    const { projectId } = await runAtGate();
    const open = (number: number, title: string) => ({
      number,
      title,
      state: 'open',
      draft: false,
      merged_at: null,
      html_url: `https://github.com/${REPOSITORY}/pull/${number}`,
      head: { ref: `feature/${number}`, sha: HEAD },
      base: { ref: 'main' },
      user: { id: 500, login: 'developer', type: 'User' },
    });
    let asked: Record<string, string> | undefined;
    let listed = [open(31, 'Promotions: overlap check'), open(30, 'Tax of an order')];
    routes[`GET ${ROOT}/pulls`] = (call) => {
      asked = call.query;
      return { json: listed };
    };
    const list = async (more = '') =>
      (
        await GET(
          `${RUNS}/OpenPullRequests?$filter=project eq '${projectId}'${more}&$orderby=number desc`,
          as('developer'),
        )
      ).data.value as { number: number; title: string; branch: string; author: string }[];

    forgetOpenPullRequests();
    expect(await list()).toMatchObject([
      { number: 31, title: 'Promotions: overlap check', branch: 'feature/31', author: 'developer' },
      { number: 30, title: 'Tax of an order' },
    ]);
    // Only the open ones that go into the branch of the project are asked for.
    expect(asked).toMatchObject({ base: 'main', state: 'open' });
    // A person who types finds by the title, and one reading serves these reads.
    asked = undefined;
    expect((await list('&$search=tax')).map((one) => one.number)).toEqual([30]);
    expect((await list(' and number eq 31')).map((one) => one.number)).toEqual([31]);
    expect(asked).toBeUndefined();
    // The next reading shows what GitHub has then: one is merged, another one came.
    listed = [open(32, 'Net amount of an invoice'), open(31, 'Promotions: overlap check')];
    forgetOpenPullRequests();
    expect((await list()).map((one) => one.number)).toEqual([32, 31]);

    // Not without the project, and not for a project without a repository.
    expect(await refused(GET(`${RUNS}/OpenPullRequests`, as('developer')))).toEqual({
      status: 400,
      message: 'The open pull requests are read for one project: filter by it.',
    });
    const without = await runAtGate('in-cloud-alm', null);
    forgetOpenPullRequests();
    expect(
      await refused(
        GET(`${RUNS}/OpenPullRequests?$filter=project eq '${without.projectId}'`, as('developer')),
      ),
    ).toEqual({ status: 409, message: 'The project of the run has no repository connected.' });
  });

  it('goes on waiting when GitHub cannot be read, and is read again the next time', async () => {
    const { run, item } = await runAtGate();
    await mapAccount(101, 'anna@example.com');
    pull(19);
    await attach(run, 19);
    routes[`GET ${ROOT}/pulls/19/reviews`] = () => ({ status: 500, text: 'Server Error' });
    expect(await readPullRequests(github)).toMatchObject({ decided: 0, failed: 1 });
    pull(19, MERGED, [review(101, 'APPROVED')]);
    expect(await readPullRequests(github)).toMatchObject({ decided: 1 });
    await runOf(item.id, 'completed');
  });

  const noteOf = async (run: Run) =>
    (await rows(`SELECT note, waitsFor FROM ecf_RunPullRequests WHERE run_ID = '${run.ID}'`))[0];

  it('does not count an approval while a commit names no account of GitHub', async () => {
    await mapAccount(101, 'anna@example.com');
    const { run, item } = await runAtGate();
    pull(40);
    await attach(run, 40);
    // Written under an address no account has: it may be the work of whoever approves.
    pull(40, MERGED, [review(101, 'APPROVED')]);
    routes[`GET ${ROOT}/pulls/40/commits`] = () => ({
      json: [
        { sha: OLD, author: DEVELOPER, committer: DEVELOPER },
        { sha: HEAD, author: null, committer: null },
      ],
    });
    expect(await readPullRequests(github)).toMatchObject({ decided: 0 });
    expect(await noteOf(run)).toEqual({
      note: '1 commit of the pull request names no account of GitHub, so ECF cannot tell who wrote it. An approval does not count until every commit names an account, or the template says "separation: author" for this approval.',
      waitsfor: 'approval',
    });
    expect((await runOf(item.id, 'awaiting-decision')).stage).toBe('approval');

    // A team that leaves out only who opened the pull request is not asked who wrote the commits.
    const small = await runAtGate('small-team');
    pull(41);
    await attach(small.run, 41);
    pull(41, MERGED, [review(101, 'APPROVED')]);
    routes[`GET ${ROOT}/pulls/41/commits`] = () => ({
      json: [{ sha: HEAD, author: null, committer: null }],
    });
    expect(await readPullRequests(github)).toMatchObject({ decided: 1 });
    await runOf(small.item.id, 'completed');
  });

  it('takes what an account said last and still stands: a dismissed review says nothing', async () => {
    await mapAccount(101, 'anna@example.com');
    const said = (id: number, state: string) => ({ ...review(101, state), id });
    // Asked for changes, then approved, and the approval was dismissed: the request stands.
    const first = await runAtGate();
    pull(42, {}, [said(1, 'CHANGES_REQUESTED'), said(2, 'DISMISSED')]);
    await attach(first.run, 42);
    expect(await readPullRequests(github)).toMatchObject({ decided: 1 });
    expect((await runOf(first.item.id, 'stopped')).endReason).toBe('rejected');

    // Approved, then asked for changes, and that request was dismissed: no approval comes back
    // by what another person does. The account approves again, and that counts.
    const second = await runAtGate();
    pull(43);
    await attach(second.run, 43);
    pull(43, MERGED, [said(1, 'APPROVED'), said(2, 'DISMISSED'), said(3, 'COMMENTED')]);
    expect(await readPullRequests(github)).toMatchObject({ decided: 0, failed: 0 });
    pull(43, MERGED, [said(1, 'APPROVED'), said(2, 'DISMISSED'), said(4, 'APPROVED')]);
    expect(await readPullRequests(github)).toMatchObject({ decided: 1 });
    await runOf(second.item.id, 'completed');
  });

  it('waits when a pull request was merged over what a reviewer asked for', async () => {
    await mapAccount(101, 'anna@example.com');
    await mapAccount(102, 'ben@example.com');
    const { run, item } = await runAtGate();
    pull(46);
    await attach(run, 46);
    // Anna approves, Ben asks for changes to the same commit, and somebody merges all the same.
    const asked = { ...review(102, 'CHANGES_REQUESTED'), id: 2 };
    pull(46, MERGED, [{ ...review(101, 'APPROVED'), id: 1 }, asked]);
    expect(await readPullRequests(github)).toMatchObject({ decided: 0, failed: 0 });
    expect(await noteOf(run)).toEqual({
      note: expect.stringContaining(
        'is merged with the approvals the gate asks for, but ben@example.com requested changes',
      ),
      waitsfor: 'approval',
    });
    const waiting = await GET(
      `/odata/v4/run/Runs(${run.ID})?$select=status,asked`,
      as('developer'),
    );
    expect(waiting.data).toMatchObject({
      status: 'awaiting-decision',
      asked: 'Approve the merged pull request',
    });
    // Ben approves the merged commit after all: the gate passes, with both approvals.
    pull(46, MERGED, [
      { ...review(101, 'APPROVED'), id: 1 },
      asked,
      { ...review(102, 'APPROVED'), id: 3 },
    ]);
    expect(await readPullRequests(github)).toMatchObject({ decided: 1 });
    await runOf(item.id, 'completed');
    expect(
      (await rows(`SELECT outcome, person FROM ecf_Decisions WHERE run_ID = '${run.ID}'`)).at(-1),
    ).toEqual({ outcome: 'approved', person: 'anna@example.com, ben@example.com' });
  });

  it('decides nothing by the reviews while a pull request has more than ECF reads', async () => {
    await mapAccount(101, 'anna@example.com');
    const { run, item } = await runAtGate();
    pull(44);
    await attach(run, 44);
    pull(44, MERGED);
    // More than a thousand reviews: what the reviewer said last may be among those not read.
    routes[`GET ${ROOT}/pulls/44/reviews`] = (seen) => {
      const page = Number(seen.query.page ?? '1');
      return {
        json: Array.from({ length: 100 }, (_, index) => ({
          ...review(101, index === 0 && page === 1 ? 'APPROVED' : 'COMMENTED'),
          id: page * 1000 + index,
        })),
        link: `<https://api.github.com${ROOT}/pulls/44/reviews?per_page=100&page=${page + 1}>; rel="next"`,
      };
    };
    expect(await readPullRequests(github)).toMatchObject({ decided: 0, failed: 0 });
    expect((await noteOf(run))?.note).toBe(
      'The pull request has more reviews than ECF reads, so ECF cannot tell what every reviewer said last, and decides nothing. A new pull request for the branch starts afresh.',
    );
    expect((await runOf(item.id, 'awaiting-decision')).stage).toBe('approval');
  });

  it('does not take a pull request from a fork, and does not offer one', async () => {
    const { run, projectId } = await runAtGate();
    const fromFork = {
      head: { ref: 'feature/45', sha: HEAD, repo: { full_name: 'someone/test-repo' } },
      base: { ref: 'main', repo: { full_name: REPOSITORY } },
    };
    pull(45, fromFork);
    // ECF would write to a branch of that name in the repository itself, which is another one.
    expect(await refused(attach(run, 45))).toEqual({
      status: 409,
      message: `The pull request 45 comes from a fork. A run takes a pull request from a branch of ${REPOSITORY} itself.`,
    });
    const listed = (number: number, change: Record<string, unknown> = {}) => ({
      number,
      title: `Pull request ${number}`,
      state: 'open',
      draft: false,
      merged_at: null,
      html_url: `https://github.com/${REPOSITORY}/pull/${number}`,
      head: { ref: `feature/${number}`, sha: HEAD, repo: { full_name: REPOSITORY } },
      base: { ref: 'main', repo: { full_name: REPOSITORY } },
      user: DEVELOPER,
      ...change,
    });
    routes[`GET ${ROOT}/pulls`] = () => ({ json: [listed(46), listed(45, fromFork)] });
    forgetOpenPullRequests();
    const { data } = await GET(
      `${RUNS}/OpenPullRequests?$filter=project eq '${projectId}'`,
      as('developer'),
    );
    expect((data.value as { number: number }[]).map((one) => one.number)).toEqual([46]);
  });

  it('goes back once for a pull request that was closed, and takes another one in its place', async () => {
    templates.put('comes-back', COMES_BACK);
    const { run, item } = await runAtGate('comes-back');
    pull(47);
    await attach(run, 47);
    pull(47, { state: 'closed' });
    expect(await readPullRequests(github)).toMatchObject({ decided: 1 });
    const rounds = async () =>
      (await rows(`SELECT round FROM ecf_Decisions WHERE run_ID = '${run.ID}'`)).length;
    expect(await rounds()).toBe(1);
    // Back at the gate with the same closed pull request: read again, it is not rejected again,
    // which would use up the rounds of the stage within minutes.
    await until(async () => {
      const { data } = await GET(`${RUNS}/Runs?$filter=workItem eq '${item.id}'`, as('viewer'));
      const [back] = data.value as (Run & { round: number })[];
      return back?.status === 'awaiting-decision' && back.round === 2;
    }, 'the run to wait at its gate for the second time');
    expect(await readPullRequests(github)).toMatchObject({ decided: 0 });
    expect(await readPullRequests(github)).toMatchObject({ decided: 0 });
    expect(await rounds()).toBe(1);
    expect((await noteOf(run))?.note).toBe(
      'The pull request was closed without a merge. The run went back for that once, with the commit b1e2d3c4f5. It waits for a pull request that is open: this one opened again, or another one attached.',
    );
    expect((await runOf(item.id, 'awaiting-decision')).stage).toBe('approval');

    // The closed one decides nothing any more: an open one takes its place.
    await mapAccount(101, 'anna@example.com');
    pull(48);
    await attach(run, 48);
    expect(
      await rows(`SELECT number, state, note FROM ecf_RunPullRequests WHERE run_ID = '${run.ID}'`),
    ).toEqual([{ number: 48, state: 'open', note: null }]);
    const [audit] = await rows(
      `SELECT details FROM ecf_AuditEvents
        WHERE action = 'run.pull-request-attached' AND subjectId = '${run.ID}'
        ORDER BY sequence DESC LIMIT 1`,
    );
    expect(JSON.parse(audit?.details)).toMatchObject({ number: 48, replaces: 47 });
    pull(48, MERGED, [review(101, 'APPROVED')]);
    expect(await readPullRequests(github)).toMatchObject({ decided: 1 });
    await runOf(item.id, 'completed');
  });

  it('ends a reading when GitHub asks to wait, and asks nothing more until then', async () => {
    // Only the two runs of this test are read for: those of the tests before are set aside.
    await sql(`UPDATE ecf_Runs SET status = 'stopped' WHERE status <> 'completed'`);
    const first = await runAtGate();
    pull(49);
    await attach(first.run, 49);
    const second = await runAtGate();
    pull(50);
    await attach(second.run, 50);
    const limited = () => ({
      status: 403,
      text: 'You have exceeded a secondary rate limit.',
      retryAfter: 1800,
    });
    routes[`GET ${ROOT}/pulls/49`] = limited;
    routes[`GET ${ROOT}/pulls/50`] = limited;
    try {
      const before = work().length;
      // One call was told to wait. The pull request after it is not asked for.
      expect(await readPullRequests(github)).toMatchObject({ read: 0, failed: 1 });
      expect(work().length).toBe(before + 1);
      // The next reading, a minute later, makes no call at all.
      expect(await readPullRequests(github)).toMatchObject({ read: 0, failed: 1 });
      expect(work().length).toBe(before + 1);
    } finally {
      // The time GitHub named has passed for the tests that follow.
      ahead += 3_600_000;
    }
    pull(49);
    pull(50);
    expect(await readPullRequests(github)).toMatchObject({ read: 2, failed: 0 });
  });
});

describe('the pull request ECF opens for a run', () => {
  const WRITTEN = 'd4c3b2a1f5a6978877665544332211ffeeddccbb';

  it('is a new one when the one the run had was closed, since that takes no commit any more', async () => {
    const { run } = await runAtGate();
    pull(60);
    await attach(run, 60);
    const repository = github.repository(REPOSITORY);
    const input = {
      run: run.ID,
      stage: 'approval',
      branch: 'ecf/6-1-a-requirement-2',
      target: 'main',
      commit: WRITTEN,
      title: 'A requirement',
      body: 'What was built.',
    };
    // While it is open, the run keeps it, whatever branch the commit went to.
    pull(60, { head: { ref: 'feature/60', sha: WRITTEN } });
    expect(await pullRequestOfRun(repository, input)).toBe(60);

    // Closed, GitHub leaves it at the commit it had. ECF opens one for the branch it wrote to.
    pull(60, { state: 'closed' });
    routes[`GET ${ROOT}/pulls`] = () => ({ json: [] });
    let opened: unknown;
    routes[`POST ${ROOT}/pulls`] = (seen) => {
      opened = seen.body;
      pull(61, { head: { ref: input.branch, sha: WRITTEN } });
      return {
        status: 201,
        json: {
          number: 61,
          title: input.title,
          state: 'open',
          draft: false,
          merged_at: null,
          html_url: `https://github.com/${REPOSITORY}/pull/61`,
          head: { ref: input.branch, sha: WRITTEN },
          base: { ref: 'main' },
          user: { id: 900, login: 'ecf[bot]', type: 'Bot' },
        },
      };
    };
    expect(await pullRequestOfRun(repository, input)).toBe(61);
    expect(opened).toMatchObject({ head: input.branch, base: 'main', title: 'A requirement' });
    expect(
      await rows(
        `SELECT number, branch, state, headCommit, attachedBy, note FROM ecf_RunPullRequests WHERE run_ID = '${run.ID}'`,
      ),
    ).toEqual([
      {
        number: 61,
        branch: input.branch,
        state: 'open',
        headcommit: WRITTEN,
        attachedby: 'run-engine',
        note: null,
      },
    ]);
    const [audit] = await rows(
      `SELECT details FROM ecf_AuditEvents
        WHERE action = 'run.pull-request-attached' AND subjectId = '${run.ID}'
        ORDER BY sequence DESC LIMIT 1`,
    );
    expect(JSON.parse(audit?.details)).toMatchObject({ number: 61, replaces: 60 });
    // Asked again, it is the one the run has.
    opened = undefined;
    expect(await pullRequestOfRun(repository, input)).toBe(61);
    expect(opened).toBeUndefined();
  });
});

describe('the templates of a project with a repository', () => {
  const TEMPLATES = '/odata/v4/template';
  const FROM_GIT = MERGE_GATE.replace('merge-gate', 'from-git').replace('Merge gate', 'From git');

  async function project(): Promise<string> {
    counter += 1;
    const projectId = `00000000-0000-0000-0006-8${String(counter).padStart(11, '0')}`;
    port.projects.set(projectId, { id: projectId, name: `Template project ${counter}` });
    await POST(`${ADMIN}/connectProject`, { projectId }, as('system-admin'));
    await POST(
      `${ADMIN}/Projects('${projectId}')/connectRepository`,
      { repository: REPOSITORY },
      as('system-admin'),
    );
    return projectId;
  }
  const activate = (projectId: string, template: string) =>
    POST(`${TEMPLATES}/activate`, { project: projectId, template }, as('process-admin'));

  it('are those under .ecf/templates/ at the head of its branch, with their files', async () => {
    const projectId = await project();
    repositoryHolds({
      '.ecf/templates/from-git/template.yaml': FROM_GIT,
      '.ecf/templates/not a name/template.yaml': FROM_GIT,
      '.ecf/guidelines.md': '# Guidelines',
      'src/zcl_promo.clas.abap': 'CLASS zcl_promo DEFINITION.',
    });
    const { data: available } = await GET(
      `${TEMPLATES}/available(project='${projectId}')`,
      as('process-admin'),
    );
    expect(available.value).toEqual(['from-git']);
    const { data: checked } = await POST(
      `${TEMPLATES}/check`,
      { template: 'from-git', project: projectId },
      as('process-admin'),
    );
    expect(checked).toMatchObject({ template: 'from-git', valid: true, problems: [] });

    const { data: activation } = await activate(projectId, 'from-git');
    expect(activation).toMatchObject({ template: 'from-git', active: true });
    // GitHub Free does not tell how the branch is protected: noted, not refused.
    expect(activation.note).toContain(
      'ECF could not verify that the branch main of consetto/test-repo is protected.',
    );
    const [revision] = await rows(
      `SELECT source, location FROM ecf_TemplateRevisions WHERE template = 'from-git'`,
    );
    expect(revision).toEqual({
      source: 'git',
      location: `${REPOSITORY}@${COMMIT.slice(0, 12)}:.ecf/templates/from-git/template.yaml`,
    });
  });

  it('are those of the installation when the repository holds none', async () => {
    const projectId = await project();
    repositoryHolds({ 'README.md': '# Nothing that governs' });
    const { data } = await GET(
      `${TEMPLATES}/available(project='${projectId}')`,
      as('process-admin'),
    );
    expect(data.value).toEqual(['in-cloud-alm', 'merge-gate', 'small-team']);
  });

  it('are refused where a pull request decides and the branch takes changes without one', async () => {
    const projectId = await project();
    repositoryHolds({ '.ecf/templates/from-git/template.yaml': FROM_GIT });
    routes[`GET ${ROOT}/rules/branches/main`] = () => ({ json: [] });
    routes[`GET ${ROOT}/branches/main/protection`] = () => ({
      status: 404,
      json: { message: 'Branch not protected' },
    });
    const error = (await activate(projectId, 'from-git').catch((reason: unknown) => reason)) as {
      response: { status: number; data: { error: { details?: { message: string }[] } } };
    };
    expect(error.response.status).toBe(409);
    expect(error.response.data.error.details?.map((detail) => detail.message)).toEqual([
      'The branch main of consetto/test-repo is not protected: changes reach it without a pull request.',
    ]);

    routes[`GET ${ROOT}/rules/branches/main`] = () => ({
      json: [{ type: 'pull_request', parameters: { required_approving_review_count: 1 } }],
    });
    const { data } = await activate(projectId, 'from-git');
    expect(data).toMatchObject({ active: true, note: null });

    // A rule only GitHub can check is said, so that nobody looks for the reason in ECF.
    routes[`GET ${ROOT}/rules/branches/main`] = () => ({
      json: [
        {
          type: 'pull_request',
          parameters: { required_approving_review_count: 1, require_last_push_approval: true },
        },
      ],
    });
    expect((await activate(await project(), 'from-git')).data).toMatchObject({
      active: true,
      note: 'The branch main of consetto/test-repo asks that the last push is approved by someone other than who pushed it. GitHub checks that itself: a pull request can wait there for it although ECF counts its approvals.',
    });
  });

  it('need a repository only where a pull request decides', async () => {
    const plain = '00000000-0000-0000-0006-899999999999';
    port.projects.set(plain, { id: plain, name: 'Without a repository' });
    await POST(`${ADMIN}/connectProject`, { projectId: plain }, as('system-admin'));
    const error = (await activate(plain, 'merge-gate').catch((reason: unknown) => reason)) as {
      response: { status: number; data: { error: { details?: { message: string }[] } } };
    };
    expect(error.response.status).toBe(409);
    expect(error.response.data.error.details?.map((detail) => detail.message)).toEqual([
      'A pull request decides a gate of this template, and the project has no repository connected.',
    ]);
    expect((await activate(plain, 'in-cloud-alm')).data).toMatchObject({
      active: true,
      note: null,
    });
  });
});

describe('a delivery of GitHub to the backend', () => {
  const deliver = (payload: unknown, id: string, secret = SECRET) => {
    const body = JSON.stringify(payload);
    return fetch(`${url()}/webhooks/github`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-github-delivery': id,
        'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
      },
      body,
    });
  };
  const about = (number: number) => ({
    action: 'closed',
    pull_request: { number, merged: true },
    repository: { full_name: REPOSITORY },
  });

  it('makes ECF read the pull request at once, and what ECF reads decides', async () => {
    await mapAccount(101, 'anna@example.com');
    const { run, item } = await runAtGate();
    pull(20);
    await attach(run, 20);
    // The delivery says merged. GitHub, asked by ECF, still says open: nothing is decided.
    const early = await deliver(about(20), 'delivery-0001');
    expect(early.status).toBe(202);
    await until(
      async () =>
        (await rows(`SELECT readAt FROM ecf_RunPullRequests WHERE run_ID = '${run.ID}'`))[0]
          ?.readat,
      'the pull request to be read',
    );
    expect((await runOf(item.id, 'awaiting-decision')).stage).toBe('approval');

    pull(20, MERGED, [review(101, 'APPROVED')]);
    expect((await deliver(about(20), 'delivery-0002')).status).toBe(202);
    await runOf(item.id, 'completed');
    expect(
      await rows(
        `SELECT ID, event FROM ecf_GitDeliveries WHERE ID LIKE 'delivery-000%' ORDER BY ID`,
      ),
    ).toEqual([
      { id: 'delivery-0001', event: 'pull-request' },
      { id: 'delivery-0002', event: 'pull-request' },
    ]);
  });

  it('is taken once, and not at all without the signature', async () => {
    const first = await deliver(about(21), 'delivery-0003');
    expect([first.status, await first.text()]).toEqual([202, 'Taken.']);
    const again = await deliver(about(21), 'delivery-0003');
    expect([again.status, await again.text()]).toEqual([200, 'Taken before.']);
    const forged = await deliver(about(21), 'delivery-0004', 'another secret');
    expect([forged.status, await forged.text()]).toEqual([401, 'Refused.']);
    expect(await rows(`SELECT ID FROM ecf_GitDeliveries WHERE ID = 'delivery-0004'`)).toEqual([]);
  });

  it('is refused when it is too large or one too many', async () => {
    const large = await fetch(`${url()}/webhooks/github`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'x'.repeat(1024 * 1024 + 1),
    }).then(
      (response) => response.status,
      // The connection may be cut before the answer is read.
      () => 413,
    );
    expect(large).toBe(413);
    resetRate();
    // What nobody signed is refused, however much of it comes, and takes nothing from what
    // GitHub may deliver.
    const forged: number[] = [];
    for (let n = 0; n < 302; n += 1) {
      forged.push(
        (await deliver(about(22), `delivery-1${String(n).padStart(3, '0')}`, 'wrong')).status,
      );
    }
    expect(forged.every((status) => status === 401)).toBe(true);
    // Three hundred deliveries of GitHub in a minute are taken, and no more.
    const signed: number[] = [];
    for (let n = 0; n < 302; n += 1) {
      signed.push((await deliver(about(22), 'delivery-2000')).status);
    }
    expect(signed[0]).toBe(202);
    expect(signed.slice(1, 300).every((status) => status === 200)).toBe(true);
    expect(signed.slice(300)).toEqual([429, 429]);
    resetRate();
  });

  it('is forgotten when GitHub no longer sends it again', async () => {
    const days = (count: number) => new Date(Date.now() - count * 86_400_000).toISOString();
    await sql(
      `INSERT INTO ecf_GitDeliveries (ID, receivedAt, event) VALUES
         ('delivery-old', '${days(31)}', 'other'), ('delivery-recent', '${days(29)}', 'other')`,
    );
    expect(await forgetOldDeliveries()).toBeGreaterThanOrEqual(1);
    expect(
      await rows(
        `SELECT ID FROM ecf_GitDeliveries WHERE ID IN ('delivery-old', 'delivery-recent')`,
      ),
    ).toEqual([{ id: 'delivery-recent' }]);
    // The first delivery an instance takes clears them away, and then one a day.
    resetRate();
    await sql(
      `INSERT INTO ecf_GitDeliveries (ID, receivedAt, event) VALUES ('delivery-old', '${days(31)}', 'other')`,
    );
    expect((await deliver(about(23), 'delivery-3000')).status).toBe(202);
    await until(
      async () =>
        (await rows(`SELECT ID FROM ecf_GitDeliveries WHERE ID = 'delivery-old'`)).length === 0,
      'the old delivery to be deleted',
    );
  });
});
