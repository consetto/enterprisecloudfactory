import type { WorkItem } from '@ecf/core';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  setGitProvider,
  setStepExecutor,
  setTemplateSource,
  setWorkItemPort,
} from '../../srv/ports.ts';
import { readAllProjects } from '../../srv/reading/reader.ts';
import { handleTransitions } from '../../srv/runs/transitions.ts';
import { NO_PULL_REQUEST } from '../../srv/systems/system-check.ts';
import { FakeWorkItems } from './fake-work-items.ts';
import { commitOf, MemoryGit, REPOSITORY } from './memory-git.ts';
import { MemoryTemplates, StandIn, until } from './stand-ins.ts';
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
      approval: { channel: pull-request, by: Approver }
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
  await POST(`${ADMIN}/connectProject`, { projectId }, as('administrator'));
  await POST(
    `${ADMIN}/Projects('${projectId}')/connectRepository`,
    { repository: REPOSITORY },
    as('administrator'),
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
  await readAllProjects(port);
  await POST(
    '/odata/v4/template/activate',
    { project: projectId, template: 'views' },
    as('process-owner'),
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
  await readAllProjects(port);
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
  await POST(`${RUNS}/Runs(${waiting.ID})/attachPullRequest`, { number }, as('contributor'));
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
      asked: 'Approve',
      askedOf: 'Approver',
      waiting: true,
      statusColour: 2,
      hasChange: true,
    });
    expect(row.since).toEqual(row.changedAt);
    // Until ECF has read the pull request, the number is all it knows of it.
    expect(row.detail).toBe(`Pull request ${at.number}`);
  });

  it('is filled the same when the caller selects only some fields', async () => {
    const at = await run('passed');
    const row = await read(at.run.ID, 'approver', 'displayId,title,forMe,canCancel');
    expect(row).toMatchObject({ title: `Net amount ${counter}`, forMe: true, canCancel: false });
  });

  it('waits for a person by their role, and a filter on that is answered for who asks', async () => {
    const approval = await run('passed');
    const repair = await run('fail');
    const mine = (user: string) => list('forMe eq true and waiting eq true', user);
    expect(await mine('approver')).toContain(approval.item.displayId);
    expect(await mine('approver')).not.toContain(repair.item.displayId);
    expect(await mine('contributor')).toContain(repair.item.displayId);
    expect(await mine('contributor')).not.toContain(approval.item.displayId);
    expect(await mine('viewer')).toEqual([]);
    const others = await list('forMe eq false and waiting eq true', 'approver');
    expect(others).toContain(repair.item.displayId);
    expect(others).not.toContain(approval.item.displayId);

    const failed = await read(repair.run.ID, 'contributor');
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

  it('answers an action with the run as the views need it', async () => {
    const at = await run('fail');
    const { data } = await POST(`${RUNS}/Runs(${at.run.ID})/pause`, {}, as('contributor'));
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
    expect(await numbers('approver', approval.item.projectId)).toMatchObject({
      forMe: 1,
      waiting: 1,
      active: 1,
      failed: 0,
    });
    expect(await numbers('approver', repair.item.projectId)).toMatchObject({
      forMe: 0,
      waiting: 1,
      active: 1,
      failed: 1,
    });
    expect(await numbers('contributor', repair.item.projectId)).toMatchObject({ forMe: 1 });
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
        scoped('approver', second.item.projectId),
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

describe('the change of a run for the diff view', () => {
  const changeOf = async (id: string) =>
    JSON.parse((await GET(`${RUNS}/Runs(${id})/change()`, as('viewer'))).data.value as string);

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
});
