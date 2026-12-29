import { judgePullRequest, type WorkItem } from '@ecf/core';
import cds from '@sap/cds';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readSettledPullRequests } from '../../srv/git/pull-requests.ts';
import {
  setGitProvider,
  setStepExecutor,
  setTemplateSource,
  setWorkItemPort,
} from '../../srv/ports.ts';
import { readAllProjects } from '../../srv/reading/reader.ts';
import { handleTransitions } from '../../srv/runs/transitions.ts';
import { NO_PULL_REQUEST } from '../../srv/systems/system-check.ts';
import { forgetFeatureFiles } from '../../srv/ui/features.ts';
import { forgetRequirementDetails } from '../../srv/ui/requirements.ts';
import { FakeWorkItems } from './fake-work-items.ts';
import { commitOf, MemoryGit, REPOSITORY } from './memory-git.ts';
import { MemoryTemplates, readProjects, StandIn, until } from './stand-ins.ts';
import { as, backend } from './support.ts';

const CLASS = 'src/zcl_tax.clas.abap';
const BEFORE = 'CLASS zcl_tax DEFINITION PUBLIC.\nENDCLASS.\n';
const AFTER = 'CLASS zcl_tax DEFINITION PUBLIC.\n  PUBLIC SECTION.\n    METHODS net.\nENDCLASS.\n';
const TEMPLATE = `schema: ecf/template/v1
id: views
name: Views
start:
  workItem: requirement
  when: { field: tags, becomes: ecf-views }
stages:
  - id: review
    maxRounds: 3
    steps:
      - id: look
        type: agent
        mode: review
        runs: backend
        role: roles/reviewer.md
        result: code-review
        limits: { time: 10m, cost: 1.00 }
    gate:
      onReject: { returnTo: review, after: commit }
  - id: approval
    gate:
      approval: { channel: pull-request, by: Reviewer }
`;

const port = new FakeWorkItems();
const git = new MemoryGit({ [CLASS]: BEFORE });
const templates = new MemoryTemplates();
const reviewer = new StandIn();
setWorkItemPort(port);
setTemplateSource(templates);
setGitProvider(git);
const { test, sql } = backend();
const { POST, GET } = test;
const ADMIN = '/odata/v4/admin';
const RUNS = '/odata/v4/run';

interface Run {
  ID: string;
  status: string;
  [name: string]: unknown;
}
const read = async (id: string, user: string, select?: string) =>
  (await GET(`${RUNS}/Runs(${id})${select ? `?$select=${select}` : ''}`, as(user))).data as Run;
const list = async (filter: string, user: string) =>
  (
    (await GET(`${RUNS}/Runs?$filter=${encodeURIComponent(filter)}&$select=ID,displayId`, as(user)))
      .data.value as Run[]
  ).map((run) => run.displayId);

let counter = 0;
/** A run of the template with an attached pull request; the review answers as given. */
async function run(checks: 'passed' | 'blocked' | 'fail') {
  counter += 1;
  const projectId = `00000000-0000-0000-0013-${String(counter).padStart(12, '0')}`;
  port.projects.set(projectId, { id: projectId, name: `Project ${counter}` });
  await POST(`${ADMIN}/connectProject`, { projectId }, as('system-admin'));
  await POST(
    `${ADMIN}/Projects('${projectId}')/connectRepository`,
    { repository: REPOSITORY },
    as('system-admin'),
  );
  templates.put('views', TEMPLATE, { 'roles/reviewer.md': 'You review.' });
  const item: WorkItem = {
    kind: 'task',
    id: `${projectId.slice(0, 24)}${String(counter).padStart(4, '0')}${projectId.slice(28)}`,
    projectId,
    type: 'CALMREQU',
    displayId: `13-${counter}`,
    changedAt: `2026-12-09T10:00:${String(counter % 60).padStart(2, '0')}.000000Z`,
    fields: { title: `Net amount ${counter}`, status: 'CIPREQUINP', tags: [] },
  };
  port.put(item);
  await readProjects(port, projectId);
  await POST(
    '/odata/v4/template/activate',
    { project: projectId, template: 'views' },
    as('process-admin'),
  );
  port.put({
    ...item,
    fields: { ...item.fields, tags: ['ecf-views'] },
    changedAt: `2026-12-09T11:00:${String(counter % 60).padStart(2, '0')}.000000Z`,
  });
  reviewer.answers.set('look', async (request) => {
    const linked = await sql(
      `SELECT 1 FROM ecf_RunPullRequests WHERE run_ID = '${request.run.id}'`,
    );
    if (linked.rows.length === 0) return { outcome: 'failed', reason: NO_PULL_REQUEST };
    if (checks === 'fail') return { outcome: 'failed', reason: 'The model did not answer.' };
    const content = JSON.stringify({
      commit: commitOf(1),
      outcome: checks,
      review: {
        findings: [
          {
            severity: 'error',
            topic: 'correctness',
            path: CLASS,
            line: 3,
            title: 'No range check',
            detail: 'NET accepts every rate.',
            suggestion: null,
          },
        ],
      },
    }).replaceAll("'", "''");
    await sql(
      `INSERT INTO ecf_Artifacts (ID, run_ID, stage, round, step, kind, content, hash, aiGenerated, createdAt) VALUES (gen_random_uuid(), '${request.run.id}', 'review', ${request.round}, 'look', 'code-review', '${content}', 'x', true, now())`,
    );
    return { outcome: 'succeeded', checks };
  });
  await readProjects(port, projectId);
  await handleTransitions(port);
  const found = (status: string) =>
    until(async () => {
      const { data } = await GET(`${RUNS}/Runs?$filter=workItem eq '${item.id}'`, as('viewer'));
      const [row] = data.value as Run[];
      return row?.status === status && row;
    }, `a run of ${item.displayId} that is ${status}`);
  const waiting = await found('failed');
  const number = 400 + counter;
  git.push(number, commitOf(1), { [CLASS]: AFTER });
  await POST(`${RUNS}/Runs(${waiting.ID})/attachPullRequest`, { number }, as('developer'));
  const status =
    checks === 'passed' ? 'awaiting-decision' : checks === 'blocked' ? 'awaiting-change' : 'failed';
  const reached = await found(status);
  if (checks === 'fail') {
    // The step failed once for the missing pull request and runs again: wait for its second end.
    await until(async () => {
      const failed = await sql(
        `SELECT 1 FROM ecf_StepExecutions WHERE run_ID = '${reached.ID}' AND state = 'failed'`,
      );
      return failed.rows.length === 2 && (await read(reached.ID, 'viewer')).status === 'failed';
    }, 'the second failure of the step');
  }
  return { item, number, run: reached };
}

beforeEach(() => {
  git.revisions = new Map([['b'.repeat(40), { [CLASS]: BEFORE }]]);
  git.histories.clear();
  forgetFeatureFiles();
  git.checks = [];
  reviewer.reset();
  templates.clear();
  setTemplateSource(templates);
  setGitProvider(git);
  setStepExecutor('agent:backend', reviewer);
});

describe('a run as the views read it', () => {
  it('says what it waits for, of whom, since when, and carries the title of its work item', async () => {
    const at = await run('passed');
    const row = await read(at.run.ID, 'viewer');
    expect(row).toMatchObject({
      title: `Net amount ${counter}`,
      status: 'awaiting-decision',
      statusText: 'Waits for approval',
      kindText: 'Requirement',
      // The approval is given in the pull request, and the gate passes with its merge.
      asked: 'Approve and merge',
      askedOf: 'Reviewer',
      waiting: true,
      statusColour: 2,
      hasChange: true,
    });
    expect(row.since).toEqual(row.changedAt);
    // Until ECF has read the pull request, the number is all it knows of it.
    expect(row.detail).toBe(`Pull request ${at.number}`);
  });

  it('asks for the merge alone once the pull request is approved, in the words of every list', async () => {
    const at = await run('passed');
    const asked = async () => ({
      run: (await read(at.run.ID, 'viewer', 'asked')).asked,
      list: (
        (
          await GET(`${RUNS}/PullRequestList?$select=asked`, {
            ...as('viewer'),
            headers: { 'ECF-Project': at.item.projectId },
          })
        ).data.value as Run[]
      )[0]?.asked,
    });
    expect(await asked()).toEqual({ run: 'Approve and merge', list: 'Approve and merge' });
    // The reading of the pull request notes why the gate still waits: in the words of the
    // judgement itself, which the views recognise.
    const verdict = judgePullRequest({
      pull: {
        number: at.number,
        state: 'open',
        author: { id: 'author', kind: 'person' },
        head: { branch: 'feature', commit: commitOf(1) },
        base: { branch: 'main' },
      } as unknown as Parameters<typeof judgePullRequest>[0]['pull'],
      reviews: [
        {
          by: { id: 'rev', kind: 'person' },
          state: 'approved',
          commit: commitOf(1),
        } as unknown as Parameters<typeof judgePullRequest>[0]['reviews'][number],
      ],
      accounts: new Map([['rev', { person: 'reviewer', roles: ['Reviewer'] }]]) as never,
      role: 'Reviewer',
      count: 1,
      target: 'main',
    });
    expect(verdict).toMatchObject({ outcome: 'waiting' });
    const note = (verdict as { reason: string }).reason.replaceAll("'", "''");
    await sql(`UPDATE ecf_RunPullRequests SET note = '${note}' WHERE run_ID = '${at.run.ID}'`);
    expect(await asked()).toEqual({
      run: 'Merge the pull request',
      list: 'Merge the pull request',
    });
    // The same from the reason kept beside the note, whatever the note says.
    await sql(
      `UPDATE ecf_RunPullRequests SET note = 'Waits.', waitsFor = 'merge' WHERE run_ID = '${at.run.ID}'`,
    );
    expect((await asked()).run).toBe('Merge the pull request');
    await sql(`UPDATE ecf_RunPullRequests SET waitsFor = 'approval' WHERE run_ID = '${at.run.ID}'`);
    expect(await asked()).toEqual({ run: 'Approve and merge', list: 'Approve and merge' });
  });

  it('is found, filtered and sorted by the title of its work item, and not by what is filled for a read', async () => {
    const first = await run('passed');
    const firstTitle = `Net amount ${counter}`;
    const second = await run('passed');
    const rows = async (query: string) =>
      (
        (await GET(`${RUNS}/Runs?$select=ID,displayId,title&${query}`, as('viewer'))).data
          .value as Run[]
      ).map((row) => row.displayId);
    expect(await rows(`$filter=title eq '${firstTitle}'`)).toEqual([first.item.displayId]);
    expect(await rows(`$filter=contains(title,'amount ${counter}')`)).toEqual([
      second.item.displayId,
    ]);
    expect(await rows(`$search="${firstTitle}"`)).toContain(first.item.displayId);
    // Every word is looked for, in any order and in any column; a phrase as it is written.
    const find = (text: string) => rows(`$search=${encodeURIComponent(text)}`);
    const [firstId, secondId] = [first.item.displayId, second.item.displayId];
    expect(await find('amount')).toEqual(expect.arrayContaining([firstId, secondId]));
    expect(await find('amount nowhere')).toEqual([]);
    expect(await find(`AMOUNT ${firstId} net`)).toEqual([firstId]);
    expect(await find(`${firstId} ${secondId}`)).toEqual([]);
    expect(await find('"amount net"')).toEqual([]);
    const mine = `ID eq ${first.run.ID} or ID eq ${second.run.ID}`;
    const sorted = async (direction: string) => rows(`$filter=${mine}&$orderby=title ${direction}`);
    expect(await sorted('asc')).toEqual(
      [first, second]
        .map((at, index) => ({ id: at.item.displayId, title: `Net amount ${counter - 1 + index}` }))
        .sort((a, b) => a.title.localeCompare(b.title, 'en'))
        .map((entry) => entry.id),
    );
    expect(await sorted('desc')).toEqual([...(await sorted('asc'))].reverse());
    // What ECF fills for each read is in no table: a filter by it is refused with a sentence.
    for (const filled of ["detail eq 'x'", 'canPause eq true', "contains(workItemUrl,'x')"]) {
      await expect(rows(`$filter=${filled}`), filled).rejects.toMatchObject({
        response: { status: 400 },
      });
    }
    await expect(
      GET(`${RUNS}/Requirements?$filter=url eq 'x'`, as('viewer')),
    ).rejects.toMatchObject({ response: { status: 400 } });
    await expect(
      GET(`${RUNS}/PullRequestList?$filter=runUrl eq 'x'`, as('viewer')),
    ).rejects.toMatchObject({ response: { status: 400 } });
  });

  it('names the codes of its parts in words, and does not show what an agent was given', async () => {
    const at = await run('passed');
    const part = async (path: string) =>
      (await GET(`${RUNS}/Runs(${at.run.ID})/${path}`, as('viewer'))).data.value as Record<
        string,
        unknown
      >[];
    expect((await part('steps')).map((step) => [step.state, step.stateText])).toContainEqual([
      'failed',
      'Failed',
    ]);
    expect((await part('stages')).map((stage) => stage.stateText)).toContain('Awaiting decision');
    expect((await part('artifacts')).map((artifact) => [artifact.kind, artifact.kindText])).toEqual(
      [['code-review', 'Code review']],
    );
    const history = await part('history');
    expect(history.length).toBeGreaterThan(0);
    for (const event of history) {
      const what = String(event.what);
      expect(event.whatText).toBe(`${what[0]?.toUpperCase()}${what.slice(1).replaceAll('-', ' ')}`);
    }
    expect((await GET(`${RUNS}/Runs(${at.run.ID})/pullRequest`, as('viewer'))).data).toMatchObject({
      state: 'open',
      stateText: 'Open',
    });
    // The call of an agent is listed without its inputs, also when they are asked for.
    await sql(
      `INSERT INTO ecf_AgentInvocations (ID, run_ID, stage, round, step, attempt, product, model, endpoint, instructionsHash, inputsHash, outcome, inputs, costLimit, startedAt, endedAt)
       VALUES (gen_random_uuid(), '${at.run.ID}', 'review', 1, 'look', 1, 'test', 'model', 'https://example.com', 'x', 'x', 'succeeded', '{"task":"secret text of the requirement"}', 1, now(), now())`,
    );
    const calls = await part('agentCalls');
    expect(calls).toMatchObject([{ outcome: 'succeeded', outcomeText: 'Succeeded' }]);
    expect(JSON.stringify(calls)).not.toContain('secret text');
    await expect(
      GET(`${RUNS}/Runs(${at.run.ID})/agentCalls?$select=inputs`, as('viewer')),
    ).rejects.toMatchObject({ response: { status: 400 } });
  });

  it('is filled the same when the caller selects only some fields', async () => {
    const at = await run('passed');
    const row = await read(at.run.ID, 'reviewer', 'displayId,title,forMe,canCancel');
    expect(row).toMatchObject({ title: `Net amount ${counter}`, forMe: true, canCancel: false });
  });

  it('waits for a person by their role, and a filter on that is answered for who asks', async () => {
    const approval = await run('passed');
    const repair = await run('fail');
    const mine = (user: string) => list('forMe eq true and waiting eq true', user);
    expect(await mine('reviewer')).toContain(approval.item.displayId);
    expect(await mine('reviewer')).not.toContain(repair.item.displayId);
    expect(await mine('developer')).toContain(repair.item.displayId);
    expect(await mine('developer')).not.toContain(approval.item.displayId);
    expect(await mine('viewer')).toEqual([]);
    const others = await list('forMe eq false and waiting eq true', 'reviewer');
    expect(others).toContain(repair.item.displayId);
    expect(others).not.toContain(approval.item.displayId);

    const failed = await read(repair.run.ID, 'developer');
    expect(failed).toMatchObject({
      asked: 'Repair the failed step',
      detail: 'The model did not answer.',
      statusColour: 1,
      forMe: true,
      canRetry: true,
      canPause: true,
      canResume: false,
      canStartStage: false,
    });
    // What a person may do depends on their role as well.
    expect(await read(repair.run.ID, 'viewer')).toMatchObject({
      canRetry: false,
      canCancel: false,
      forMe: false,
    });
  });

  it('says a failed step in the log of the installation, with the reason the run shows', async () => {
    const warned = vi.spyOn(cds.log('runs'), 'warn');
    try {
      const at = await run('fail');
      const said = warned.mock.calls
        .filter(([text]) => text === 'a step failed')
        .map(([, detail]) => detail as Record<string, unknown>)
        .filter((detail) => detail.run === at.run.ID);
      // Each failure once: the step first found no pull request, then the model did not answer.
      expect(said.map((detail) => [detail.step, detail.attempt, detail.reason])).toEqual([
        ['look', 1, NO_PULL_REQUEST],
        ['look', 2, 'The model did not answer.'],
      ]);
      // A step that passes is no warning: of this run only the missing pull request was one.
      const fine = await run('passed');
      expect(
        warned.mock.calls
          .filter(([text]) => text === 'a step failed')
          .map(([, detail]) => detail as Record<string, unknown>)
          .filter((detail) => detail.run === fine.run.ID)
          .map((detail) => detail.reason),
      ).toEqual([NO_PULL_REQUEST]);
    } finally {
      warned.mockRestore();
    }
  });

  it('answers an action with the run as the views need it', async () => {
    const at = await run('fail');
    const { data } = await POST(`${RUNS}/Runs(${at.run.ID})/pause`, {}, as('developer'));
    expect(data).toMatchObject({
      status: 'paused',
      asked: 'Resume the run',
      canResume: true,
      canPause: false,
    });
  });
});

describe('the frame of the UI', () => {
  const me = async (user: string) => (await GET(`${RUNS}/me()`, as(user))).data;
  const scoped = (user: string, project: string) => ({
    ...as(user),
    headers: { 'ECF-Project': project },
  });

  it('keeps what a person chose, per person, and refuses what does not exist', async () => {
    const at = await run('passed');
    expect(await me('auditor')).toMatchObject({ id: 'auditor', theme: 'device', project: null });
    // Under the development sign-in no router keeps a session, so no sign-out is offered.
    expect((await me('auditor')).signOut).toBeNull();
    const { data } = await POST(
      `${RUNS}/saveSettings`,
      { theme: 'dark', project: at.item.projectId },
      as('auditor'),
    );
    expect(data).toMatchObject({ theme: 'dark', project: at.item.projectId });
    expect(await me('auditor')).toMatchObject({ theme: 'dark', project: at.item.projectId });
    expect(await me('viewer')).toMatchObject({ theme: 'device', project: null });

    await expect(
      POST(`${RUNS}/saveSettings`, { theme: 'pink', project: null }, as('auditor')),
    ).rejects.toMatchObject({ response: { status: 400 } });
    await expect(
      POST(`${RUNS}/saveSettings`, { theme: 'light', project: 'no-such-project' }, as('auditor')),
    ).rejects.toMatchObject({ response: { status: 400 } });
    // All projects again.
    await POST(`${RUNS}/saveSettings`, { theme: 'contrast-black', project: null }, as('auditor'));
    expect(await me('auditor')).toMatchObject({ theme: 'contrast-black', project: null });
  });

  it('counts for the home page what the lists show, for who asks and in the project named', async () => {
    const approval = await run('passed');
    const repair = await run('fail');
    const numbers = async (user: string, project: string) =>
      (await GET(`${RUNS}/overview()`, scoped(user, project))).data;
    expect(await numbers('reviewer', approval.item.projectId)).toMatchObject({
      forMe: 1,
      waiting: 1,
      active: 1,
      failed: 0,
    });
    expect(await numbers('reviewer', repair.item.projectId)).toMatchObject({
      forMe: 0,
      waiting: 1,
      active: 1,
      failed: 1,
    });
    expect(await numbers('developer', repair.item.projectId)).toMatchObject({ forMe: 1 });
    // Without a project: everything, so at least both.
    const all = (await GET(`${RUNS}/overview()`, as('viewer'))).data;
    expect(all.waiting).toBeGreaterThanOrEqual(2);
    expect(all.forMe).toBe(0);
  });

  it('scopes a list to the project the UI names, and still opens one run by its key', async () => {
    const first = await run('passed');
    const second = await run('passed');
    const ids = async (config: object, query = '') =>
      ((await GET(`${RUNS}/Runs?$select=ID,displayId${query}`, config)).data.value as Run[]).map(
        (row) => row.displayId,
      );
    expect(await ids(scoped('viewer', first.item.projectId))).toEqual([first.item.displayId]);
    expect(
      await ids(
        scoped('reviewer', second.item.projectId),
        `&$filter=${encodeURIComponent('forMe eq true and waiting eq true')}`,
      ),
    ).toEqual([second.item.displayId]);
    const everything = await ids(as('viewer'));
    expect(everything).toEqual(
      expect.arrayContaining([first.item.displayId, second.item.displayId]),
    );
    // The count of a list follows the scope as well.
    const counted = await GET(`${RUNS}/Runs/$count`, scoped('viewer', first.item.projectId));
    expect(Number(counted.data)).toBe(1);
    // A run of another project, by its key.
    const other = await GET(
      `${RUNS}/Runs(${second.run.ID})`,
      scoped('viewer', first.item.projectId),
    );
    expect(other.data.displayId).toBe(second.item.displayId);
    // The UI reads in batches: the header of the batch scopes the reads in it.
    const batch = await POST(
      `${RUNS}/$batch`,
      { requests: [{ id: '1', method: 'GET', url: 'Runs?$select=displayId', headers: {} }] },
      scoped('viewer', first.item.projectId),
    );
    expect((batch.data.responses[0].body.value as Run[]).map((row) => row.displayId)).toEqual([
      first.item.displayId,
    ]);
  });
});

describe('requirements as the UI shows them', () => {
  const requirement = async (id: string, user = 'viewer') =>
    (await GET(`${RUNS}/Requirements('${id}')`, as(user))).data;
  const page = async (id: string, user = 'viewer') =>
    JSON.parse((await GET(`${RUNS}/Requirements('${id}')/page()`, as(user))).data.value);

  it('lists every requirement with its Cloud ALM state in words and what ECF does with it', async () => {
    const at = await run('passed');
    expect(await requirement(at.item.id)).toMatchObject({
      displayId: at.item.displayId,
      title: `Net amount ${counter}`,
      status: 'CIPREQUINP',
      statusText: 'In Progress',
      ecfActivity: true,
      ecfOpen: true,
      ecfState: 'Waits for approval',
      ecfColour: 2,
      run: at.run.ID,
      runStage: 'approval',
    });
    // A requirement ECF has read and not worked on, and a work item that is no requirement.
    const idle = `${at.item.id.slice(0, 20)}aaaa${at.item.id.slice(24)}`;
    const story = `${at.item.id.slice(0, 20)}bbbb${at.item.id.slice(24)}`;
    port.put({
      ...at.item,
      id: idle,
      displayId: `13-${counter}-idle`,
      changedAt: '2026-12-09T12:00:00.000000Z',
      fields: {
        title: 'Not started yet',
        status: 'CIPREQUOPEN',
        subStatus: 'CREATED',
        approvalState: 'READY_4_APPR',
        priority: 20,
        tags: [],
      },
    });
    port.put({
      ...at.item,
      id: story,
      type: 'CALMUS',
      displayId: `13-${counter}-story`,
      changedAt: '2026-12-09T12:00:01.000000Z',
    });
    await readAllProjects(port);
    expect(await requirement(idle)).toMatchObject({
      statusText: 'In Refinement',
      approvalText: 'Ready for Approval',
      priorityText: 'High',
      ecfActivity: false,
      ecfOpen: false,
      ecfState: null,
      run: null,
    });
    await expect(requirement(story)).rejects.toMatchObject({ response: { status: 404 } });

    // The list follows the project of the frame, and the filter "with ECF activity".
    const inProject = { ...as('viewer'), headers: { 'ECF-Project': at.item.projectId } };
    const ids = async (filter = '') =>
      (
        (await GET(`${RUNS}/Requirements?$select=ID,displayId${filter}`, inProject)).data
          .value as Run[]
      )
        .map((row) => row.displayId)
        .sort();
    expect(await ids()).toEqual([at.item.displayId, `13-${counter}-idle`].sort());
    expect(await ids('&$filter=ecfActivity eq true')).toEqual([at.item.displayId]);
    const numbers = (await GET(`${RUNS}/overview()`, inProject)).data;
    expect(numbers).toMatchObject({ requirements: 2, requirementsInWork: 1 });
  });

  it('shows on the page of a requirement what Cloud ALM says and where it stands', async () => {
    const at = await run('passed');
    port.details.set(at.item.id, {
      description: 'As a clerk I want the net amount.',
      // Cloud ALM keeps what a person typed as an address: only addresses of the web are shown.
      links: [
        { name: 'Process', url: 'https://example.com/process' },
        { name: 'Acts in the page', url: 'javascript:alert(1)' },
        { name: 'A file', url: 'file:///etc/passwd' },
      ],
    });
    const shown = await page(at.item.id, 'reviewer');
    expect(shown.requirement).toMatchObject({
      displayId: at.item.displayId,
      title: `Net amount ${counter}`,
      status: 'CIPREQUINP',
      description: 'As a clerk I want the net amount.',
      links: [{ name: 'Process', url: 'https://example.com/process' }],
      notRead: [],
    });
    expect(shown.progress).toMatchObject({
      run: at.run.ID,
      steps: [
        { id: 'review', state: 'done' },
        { id: 'approval', state: 'waiting' },
      ],
      statusText: 'Waits for approval',
      asked: 'Approve and merge',
      askedOf: 'Reviewer',
      forMe: true,
      ended: false,
    });
    expect(shown.review).toBeNull();
    expect(shown.runs).toMatchObject([{ id: at.run.ID, statusText: 'Waits for approval' }]);
    // A run is active: nobody can start another one.
    expect(shown.canStart).toBe(false);
    expect((await page(at.item.id, 'viewer')).progress.forMe).toBe(false);

    // The latest review of the requirement, as the agent wrote it.
    const review = JSON.stringify({ verdict: 'ready', summary: 'Clear.', questions: [] });
    await sql(
      `INSERT INTO ecf_Artifacts (ID, run_ID, stage, round, step, kind, content, hash, aiGenerated, createdAt) VALUES (gen_random_uuid(), '${at.run.ID}', 'review', 1, 'look', 'requirement-review', '${review}', 'x', true, now())`,
    );
    expect((await page(at.item.id)).review).toMatchObject({
      run: at.run.ID,
      result: { verdict: 'ready', summary: 'Clear.' },
    });
  });

  it('asks Cloud ALM for a requirement once in a while, and again when the requirement changed', async () => {
    const at = await run('passed');
    let asked = 0;
    const counting = Object.create(port) as typeof port;
    counting.readDetail = async (ref) => {
      asked += 1;
      return port.readDetail(ref);
    };
    setWorkItemPort(counting);
    try {
      forgetRequirementDetails();
      await page(at.item.id);
      await page(at.item.id, 'developer');
      await page(at.item.id);
      expect(asked).toBe(1);
      // Another requirement is another reading.
      const other = await run('passed');
      await page(other.item.id);
      expect(asked).toBe(2);
      // Changed in Cloud ALM and read by ECF: its change time moved, and the page asks anew.
      const item = port.items.get(at.item.id);
      if (!item) throw new Error('The requirement is gone.');
      port.put({
        ...item,
        fields: { ...item.fields, title: 'Net amount, with the rate' },
        changedAt: '2026-12-22T09:00:00.000000Z',
      });
      await readAllProjects(port);
      await page(at.item.id);
      expect(asked).toBe(3);
    } finally {
      setWorkItemPort(port);
    }
  });

  it('shows what ECF has when Cloud ALM cannot be asked, and says so', async () => {
    forgetRequirementDetails();
    const at = await run('fail');
    const failing = Object.create(port) as typeof port;
    failing.readDetail = async () => {
      throw new Error('503');
    };
    setWorkItemPort(failing);
    try {
      const shown = await page(at.item.id, 'developer');
      expect(shown.requirement).toMatchObject({
        title: `Net amount ${counter}`,
        description: null,
        notRead: ['Cloud ALM could not be reached now, so the description is not shown.'],
      });
      expect(shown.progress).toMatchObject({
        steps: [
          { id: 'review', state: 'failed' },
          { id: 'approval', state: 'todo' },
        ],
        asked: 'Repair the failed step',
        detail: 'The model did not answer.',
      });
    } finally {
      setWorkItemPort(port);
    }
    await expect(page('00000000-0000-0000-0000-000000000000')).rejects.toMatchObject({
      response: { status: 404 },
    });
  });
});

describe('features and pull requests as the UI shows them', () => {
  /** A feature in Cloud ALM that the run of a requirement works for. */
  async function featureOf(at: Awaited<ReturnType<typeof run>>) {
    const id = `${at.item.id.slice(0, 20)}ffff${at.item.id.slice(24)}`;
    port.put({
      kind: 'feature',
      id,
      projectId: at.item.projectId,
      type: 'CALMFEAT',
      displayId: `6-${counter}`,
      changedAt: '2026-12-09T12:00:02.000000Z',
      fields: { title: `Feature ${counter}`, status: 'IN_REALIZATION', priority: 20, tags: [] },
    });
    await readAllProjects(port);
    await sql(
      `INSERT INTO ecf_RunFeatures (run_ID, feature, displayId, title, origin, setAt, setBy) VALUES ('${at.run.ID}', '${id}', '6-${counter}', 'Feature ${counter}', 'taken', now(), 'test')`,
    );
    return id;
  }
  const featurePage = async (id: string, user = 'viewer') =>
    JSON.parse((await GET(`${RUNS}/Features('${id}')/page()`, as(user))).data.value);
  const path = encodeURIComponent(CLASS);

  it('counts a run for the feature itself, as its check, as activity of ECF for it', async () => {
    const at = await run('passed');
    // A feature no run noted: nothing was done for a requirement of it.
    const id = `${at.item.id.slice(0, 20)}cccc${at.item.id.slice(24)}`;
    port.put({
      kind: 'feature',
      id,
      projectId: at.item.projectId,
      type: 'CALMFEAT',
      displayId: `6-${counter}-checked`,
      changedAt: '2026-12-09T12:00:03.000000Z',
      fields: { title: 'Checked only', status: 'SUCCESSFULLY_TESTED', priority: 20, tags: [] },
    });
    await readAllProjects(port);
    const listed = async () => (await GET(`${RUNS}/Features('${id}')`, as('viewer'))).data;
    expect(await listed()).toMatchObject({
      ecfActivity: false,
      run: null,
      ecfState: null,
      statusText: 'Successfully Tested',
    });
    // A status ECF has no name for is shown in a readable form, not as the code.
    await sql(`UPDATE ecf_WorkItemStates SET status = 'SOME_NEW_STATUS' WHERE ID = '${id}'`);
    expect((await listed()).statusText).toBe('Some new status');
    await sql(`UPDATE ecf_WorkItemStates SET status = 'SUCCESSFULLY_TESTED' WHERE ID = '${id}'`);

    // Its check: a run for the feature, of a template without a step that notes the feature.
    const check = `${at.run.ID.slice(0, 20)}cccc${at.run.ID.slice(24)}`;
    await sql(
      `INSERT INTO ecf_Runs (ID, project_ID, kind, workItem, displayId, template, revision_ID, status, stage, round, state, startedBy, startedAt)
       SELECT '${check}', project_ID, 'feature', '${id}', '6-${counter}-checked', template, revision_ID, 'completed', stage, 1, state, 'run-engine', '2026-12-09T13:00:00.000Z'
       FROM ecf_Runs WHERE ID = '${at.run.ID}'`,
    );
    try {
      expect(await listed()).toMatchObject({
        ecfActivity: true,
        ecfOpen: false,
        ecfState: 'Done',
        run: check,
      });
      const inProject = { ...as('viewer'), headers: { 'ECF-Project': at.item.projectId } };
      const found = (
        await GET(`${RUNS}/Features?$select=ID&$filter=ecfActivity eq true`, inProject)
      ).data.value as { ID: string }[];
      expect(found.map((row) => row.ID)).toEqual([id]);
      // The page of the feature says of it what the list says, and leads to the same run.
      const page = JSON.parse(
        (await GET(`${RUNS}/Features('${id}')/page()`, as('viewer'))).data.value,
      );
      expect(page.standing).toMatchObject({ run: check, statusText: 'Done', ended: true });
      // Its check is no run that works for the feature.
      expect(page.runs).toEqual([]);
    } finally {
      await sql(`DELETE FROM ecf_Runs WHERE ID = '${check}'`);
    }
  });

  it('lists a feature with what ECF does for it, and shows its requirements and its code', async () => {
    const at = await run('passed');
    const id = await featureOf(at);
    expect((await GET(`${RUNS}/Features('${id}')`, as('viewer'))).data).toMatchObject({
      displayId: `6-${counter}`,
      title: `Feature ${counter}`,
      statusText: 'In Implementation',
      priorityText: 'High',
      ecfActivity: true,
      ecfOpen: true,
      ecfState: 'Waits for approval',
      run: at.run.ID,
    });
    // A requirement is no feature.
    await expect(GET(`${RUNS}/Features('${at.item.id}')`, as('viewer'))).rejects.toMatchObject({
      response: { status: 404 },
    });

    const shown = await featurePage(id, 'reviewer');
    expect(shown.feature).toMatchObject({
      displayId: `6-${counter}`,
      statusText: 'In Implementation',
    });
    expect(shown.requirements).toEqual([
      {
        id: at.item.id,
        displayId: at.item.displayId,
        title: `Net amount ${counter}`,
        statusText: 'In Progress',
      },
    ]);
    expect(shown.standing).toMatchObject({
      run: at.run.ID,
      asked: 'Approve and merge',
      forMe: true,
    });
    expect(shown.code).toMatchObject({
      repository: REPOSITORY,
      branch: 'main',
      files: [{ path: CLASS, change: 'modified', pullRequests: [at.number], pending: true }],
      notes: [],
    });
    expect(shown.pullRequests).toMatchObject([
      { number: at.number, state: 'open', run: at.run.ID },
    ]);
    expect(shown.deployments).toEqual([]);
  });

  it('shows a file of the feature as the main branch holds it, with its versions', async () => {
    const at = await run('passed');
    const id = await featureOf(at);
    git.histories.set(CLASS, [
      {
        commit: 'b'.repeat(40),
        message: 'Add the class',
        author: 'ada',
        at: '2026-12-01T09:00:00Z',
      },
    ]);
    const file = JSON.parse(
      (await GET(`${RUNS}/Features('${id}')/file(path='${path}')`, as('viewer'))).data.value,
    );
    expect(file).toMatchObject({ path: CLASS, branch: 'main', content: BEFORE, note: null });
    // The pull request that is open holds a version the branch does not have yet.
    expect(file.versions).toEqual([
      {
        commit: commitOf(1),
        message: `Pull request ${at.number}, not merged yet`,
        author: '',
        at: '',
        pullRequest: at.number,
      },
      {
        commit: 'b'.repeat(40),
        message: 'Add the class',
        author: 'ada',
        at: '2026-12-01T09:00:00Z',
        pullRequest: null,
      },
    ]);
    const version = JSON.parse(
      (
        await GET(
          `${RUNS}/Features('${id}')/version(path='${path}',commit='${commitOf(1)}')`,
          as('viewer'),
        )
      ).data.value,
    );
    expect(version).toMatchObject({ commit: commitOf(1), content: AFTER, note: null });

    // Only files of the feature, and only commits.
    await expect(
      GET(`${RUNS}/Features('${id}')/file(path='README.md')`, as('viewer')),
    ).rejects.toMatchObject({ response: { status: 404 } });
    await expect(
      GET(`${RUNS}/Features('${id}')/version(path='${path}',commit='main')`, as('viewer')),
    ).rejects.toMatchObject({ response: { status: 400 } });
  });

  it('lists each pull request once, with its state, its checks and what is asked of whom', async () => {
    const at = await run('passed');
    const scoped = { ...as('viewer'), headers: { 'ECF-Project': at.item.projectId } };
    const list = async () => (await GET(`${RUNS}/PullRequestList`, scoped)).data.value as Run[];
    // The stand-in for the review notes no outcome; the code review of ECF does.
    await sql(
      `UPDATE ecf_RunPullRequests SET reviewOutcome = 'passed' WHERE run_ID = '${at.run.ID}'`,
    );
    expect(await list()).toMatchObject([
      {
        number: at.number,
        displayId: at.item.displayId,
        title: `Net amount ${counter}`,
        stateText: 'Open',
        checksText: 'Passed',
        asked: 'Approve and merge',
        askedOf: 'Reviewer',
        runUrl: `#/Runs(${at.run.ID})`,
        past: false,
      },
    ]);
    expect((await GET(`${RUNS}/overview()`, scoped)).data).toMatchObject({
      pullRequests: 1,
      pullRequestsOpen: 1,
    });

    // The run ends while the pull request is open; what becomes of it is read all the same.
    await POST(`${RUNS}/Runs(${at.run.ID})/cancel`, {}, as('developer'));
    const pull = git.pulls.get(at.number);
    if (pull) git.pulls.set(at.number, { ...pull, state: 'merged' });
    expect(await readSettledPullRequests(git)).toBeGreaterThanOrEqual(1);
    expect(await list()).toMatchObject([{ number: at.number, stateText: 'Merged', asked: null }]);
    expect((await GET(`${RUNS}/overview()`, scoped)).data).toMatchObject({ pullRequestsOpen: 0 });
  });
});

describe('notifications', () => {
  interface Note {
    run: string;
    kind: string;
    [name: string]: unknown;
  }
  const notes = async (user: string, run: string) =>
    ((await GET(`${RUNS}/notifications()`, as(user))).data.value as Note[]).filter(
      (note) => note.run === run,
    );

  it('tells a person what waits for them and what failed, and nobody else', async () => {
    const approval = await run('passed');
    const repair = await run('fail');
    expect(await notes('reviewer', approval.run.ID)).toMatchObject([
      {
        kind: 'waiting',
        displayId: approval.item.displayId,
        title: `Net amount ${counter - 1}`,
        text: 'Approve and merge',
        seen: false,
        overdue: false,
      },
    ]);
    expect(await notes('developer', approval.run.ID)).toEqual([]);
    expect(await notes('developer', repair.run.ID)).toMatchObject([
      { kind: 'failed', text: 'Repair the failed step', detail: 'The model did not answer.' },
    ]);
    expect(await notes('reviewer', repair.run.ID)).toEqual([]);
    expect(await notes('viewer', approval.run.ID)).toEqual([]);
  });

  it('counts as new what a person has not seen in the state it is in', async () => {
    const at = await run('passed');
    expect(
      (await POST(`${RUNS}/notificationsSeen`, {}, as('reviewer'))).data.value,
    ).toBeGreaterThan(0);
    expect(await notes('reviewer', at.run.ID)).toMatchObject([{ kind: 'waiting', seen: true }]);
    expect((await POST(`${RUNS}/notificationsSeen`, {}, as('reviewer'))).data.value).toBe(0);
    // The run moved and waits again: that is new.
    await sql(
      `UPDATE ecf_Runs SET changedAt = now() + interval '1 minute' WHERE ID = '${at.run.ID}'`,
    );
    expect(await notes('reviewer', at.run.ID)).toMatchObject([{ kind: 'waiting', seen: false }]);
  });

  it('tells of a time limit that is close or has passed', async () => {
    const at = await run('passed');
    const due = (when: string) =>
      sql(
        `UPDATE ecf_StageInstances SET gateDueAt = now() + interval '${when}' WHERE run_ID = '${at.run.ID}' AND stage = 'approval'`,
      );
    await due('10 days');
    expect((await notes('reviewer', at.run.ID)).map((note) => note.kind)).toEqual(['waiting']);
    await due('3 hours');
    expect(await notes('reviewer', at.run.ID)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'waiting' }),
        expect.objectContaining({ kind: 'due', overdue: false }),
      ]),
    );
    await due('-1 hour');
    expect(await notes('reviewer', at.run.ID)).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: 'due', overdue: true })]),
    );
  });

  it('leaves out the kinds a person switched off, and keeps a switch that is not named', async () => {
    const at = await run('passed');
    const save = (settings: object) =>
      POST(`${RUNS}/saveSettings`, { theme: 'device', project: null, ...settings }, as('reviewer'));
    try {
      expect((await save({ notifyWaiting: false })).data).toMatchObject({
        notifyWaiting: false,
        notifyFailed: true,
        notifyDue: true,
      });
      expect(await notes('reviewer', at.run.ID)).toEqual([]);
      // Saving the theme alone changes no switch.
      expect((await save({})).data).toMatchObject({ notifyWaiting: false });
      expect((await GET(`${RUNS}/me()`, as('reviewer'))).data).toMatchObject({
        notifyWaiting: false,
        notifyDue: true,
      });
    } finally {
      await save({ notifyWaiting: true });
    }
    expect(await notes('reviewer', at.run.ID)).toMatchObject([{ kind: 'waiting' }]);
  });
});

describe('the change of a run for the diff view', () => {
  const changeOf = async (id: string) =>
    JSON.parse((await GET(`${RUNS}/Runs(${id})/change()`, as('viewer'))).data.value as string);
  /** Adds classes to the commit of the pull request, so that the change has this many files. */
  const withFiles = (count: number) => {
    const head = git.revisions.get(commitOf(1)) ?? {};
    for (let n = 2; n <= count; n += 1) head[`src/zcl_more_${n}.clas.abap`] = `CLASS ${n}.\n`;
    git.revisions.set(commitOf(1), head);
  };

  it('reads a change of few files file by file, a few at a time', async () => {
    const at = await run('passed');
    withFiles(8);
    git.reads = [];
    git.mostAtOnce = 0;
    const change = await changeOf(at.run.ID);
    expect(change.files).toHaveLength(8);
    expect(change.files.every((file: { after: string | null }) => file.after !== null)).toBe(true);
    // One file was there before, seven are new: nine reads, and no whole revision.
    expect(git.reads.filter((read) => read.startsWith('file '))).toHaveLength(9);
    expect(git.reads.filter((read) => read.startsWith('files '))).toEqual([]);
    // Six files at a time, each before and after.
    expect(git.mostAtOnce).toBeGreaterThan(1);
    expect(git.mostAtOnce).toBeLessThanOrEqual(7);
  });

  it('reads a change of many files as two whole revisions, and no file by itself', async () => {
    const at = await run('passed');
    withFiles(30);
    git.reads = [];
    const change = await changeOf(at.run.ID);
    expect(change.files).toHaveLength(30);
    expect(change.files[0]).toMatchObject({ path: CLASS, before: BEFORE, after: AFTER });
    expect(change.files.every((file: { after: string | null }) => file.after !== null)).toBe(true);
    expect(git.reads).toEqual([`files ${'b'.repeat(7)}`, `files ${commitOf(1).slice(0, 7)}`]);
  });

  it('holds each file before and after, and the findings at their lines', async () => {
    const at = await run('blocked');
    const change = await changeOf(at.run.ID);
    expect(change).toMatchObject({
      repository: REPOSITORY,
      pullRequest: at.number,
      commit: commitOf(1),
      files: [
        {
          path: CLASS,
          change: 'modified',
          previousPath: null,
          before: BEFORE,
          after: AFTER,
          note: null,
        },
      ],
      notes: [],
    });
    expect(change.findings).toEqual([
      {
        source: 'code-review',
        severity: 'error',
        check: 'AI code review',
        rule: 'correctness',
        path: CLASS,
        line: 3,
        message: 'No range check\nNET accepts every rate.',
        current: true,
      },
    ]);
  });

  it('says so when the findings are about an earlier commit than the one shown', async () => {
    const at = await run('passed');
    await sql(
      `UPDATE ecf_RunPullRequests SET reviewedCommit = '${commitOf(2)}' WHERE run_ID = '${at.run.ID}'`,
    );
    git.revisions.set(commitOf(2), { [CLASS]: `${AFTER}" later\n` });
    const change = await changeOf(at.run.ID);
    expect(change.commit).toBe(commitOf(2));
    expect(change.findings[0]).toMatchObject({ current: false });
    expect(change.notes).toEqual([
      `The findings of the AI code review are about the commit ${commitOf(1).slice(0, 10)}, not about the one shown.`,
    ]);
  });

  it('says why there is nothing to show for a run without a pull request', async () => {
    const at = await run('passed');
    await sql(`DELETE FROM ecf_RunPullRequests WHERE run_ID = '${at.run.ID}'`);
    expect(await changeOf(at.run.ID)).toEqual({ none: 'The run has no pull request.' });
    expect(await read(at.run.ID, 'viewer')).toMatchObject({ hasChange: false });
  });

  it('says so when the git provider cannot be asked, and shows nothing of its answer', async () => {
    const at = await run('passed');
    // A provider that fails at every question, as when it cannot be reached.
    setGitProvider({
      label: git.label,
      capabilities: git.capabilities,
      repository() {
        return new Proxy(
          {},
          {
            get: () => async () => {
              throw new Error('The provider answered 502: upstream of the test.');
            },
          },
        );
      },
    } as unknown as Parameters<typeof setGitProvider>[0]);
    const warned = vi.spyOn(cds.log('ecf'), 'warn');
    try {
      expect(await changeOf(at.run.ID)).toEqual({
        none: 'The git provider could not be asked for the change now. Try again in a moment.',
      });
      // What the provider said is in the log of the installation, for who operates it.
      expect(
        warned.mock.calls.some(
          ([text, detail]) =>
            text === 'the change of a run could not be read from the git provider' &&
            (detail as { run?: string }).run === at.run.ID,
        ),
      ).toBe(true);
    } finally {
      warned.mockRestore();
      setGitProvider(git);
    }
  });
});
