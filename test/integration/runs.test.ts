import type { StepResult, WorkItem } from '@ecf/core';
import cds from '@sap/cds';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AGENTS_STOPPED_REASON } from '../../srv/agents/settings.ts';
import { checkKeys, endingKeys } from '../../srv/operations/keys.ts';
import {
  setGitProvider,
  setPersonDirectory,
  setStepExecutor,
  setTemplateSource,
  setWorkItemPort,
} from '../../srv/ports.ts';
import { expectWrite } from '../../srv/reading/expected-writes.ts';
import { readAllProjects, readWorkItems } from '../../srv/reading/reader.ts';
import { reportStepResult, runStep } from '../../srv/runs/steps.ts';
import { applyRunEvent } from '../../srv/runs/store.ts';
import { MAX_DISPATCHES, sweepRuns } from '../../srv/runs/sweep.ts';
import { handleTransitions } from '../../srv/runs/transitions.ts';
import { followWorkItems } from '../../srv/runs/work-item-changes.ts';
import { FakeWorkItems } from './fake-work-items.ts';
import {
  FakeGit,
  installStandIn,
  MemoryTemplates,
  Persons,
  readProjects,
  StandIn,
  until,
} from './stand-ins.ts';
import { as, backend } from './support.ts';

const port = new FakeWorkItems();
const templates = new MemoryTemplates();
const standIn = new StandIn();
const persons = new Persons();
setWorkItemPort(port);
setTemplateSource(templates);
setGitProvider(new FakeGit());
const { test, sql } = backend();
const { POST, GET } = test;

const RUNS = '/odata/v4/run';
const rows = async (query: string) => (await sql(query)).rows;

interface Run {
  ID: string;
  status: string;
  stage: string;
  round: number;
  step: string | null;
  overdue: boolean;
  startedBy: string;
  endReason: string | null;
  endDetail: string | null;
  revision_ID: string;
}

let projectNumber = 0;
/** The projects the test at work has connected: the ones it reads Cloud ALM for. */
const connected: string[] = [];

/** A connected project of its own for every test, read once, with a template in use. */
async function project(
  template: string | null = 'abap-feature',
  seed: (projectId: string) => void = () => {},
): Promise<string> {
  projectNumber += 1;
  const id = `00000000-0000-0000-0002-${String(projectNumber).padStart(12, '0')}`;
  connected.push(id);
  port.projects.set(id, { id, name: `Project ${projectNumber}` });
  await POST('/odata/v4/admin/connectProject', { projectId: id }, as('system-admin'));
  // Templates in which a pull request decides need a repository with a protected branch.
  await POST(
    `/odata/v4/admin/Projects('${id}')/connectRepository`,
    { repository: FakeGit.REPOSITORY },
    as('system-admin'),
  );
  // What is in Cloud ALM before the first read is the baseline.
  seed(id);
  await readProjects(port, id);
  if (template !== null) {
    await POST('/odata/v4/template/activate', { project: id, template }, as('process-admin'));
  }
  return id;
}

let tick = 0;
/** A later moment every time it is asked, as Cloud ALM writes moments. */
function later(): string {
  tick += 1;
  const time = new Date(Date.UTC(2026, 10, 30, 10, 0, 0) + tick * 1000).toISOString();
  return time.replace('Z', '000000Z');
}

function requirement(projectId: string, fields: WorkItem['fields'] = {}): WorkItem {
  const n = String(++tick).padStart(4, '0');
  return {
    kind: 'task',
    id: `${projectId.slice(0, 24)}${n}${projectId.slice(28)}`,
    projectId,
    type: 'CALMREQU',
    displayId: `3-${tick}`,
    changedAt: later(),
    fields: { title: 'A requirement', status: 'OPEN', approvalState: null, ...fields },
  };
}

/** Changes the work item in Cloud ALM, as a person would. */
function change(item: WorkItem, fields: WorkItem['fields']): void {
  const current = port.items.get(item.id) ?? item;
  port.put({ ...current, fields: { ...current.fields, ...fields }, changedAt: later() });
}

/** What happens every minute: read Cloud ALM, then look at what changed. */
async function sync() {
  await readProjects(port, ...connected);
  return handleTransitions(port);
}

async function runsOf(item: WorkItem): Promise<Run[]> {
  const { data } = await GET(
    `${RUNS}/Runs?$filter=workItem eq '${item.id}'&$orderby=startedAt desc`,
    as('viewer'),
  );
  return data.value;
}

/** The newest run of a work item, once it has the status. */
const runIn = (item: WorkItem, status: string, stage?: string) =>
  until(
    async () => {
      const [run] = await runsOf(item);
      return run?.status === status && (stage === undefined || run.stage === stage) && run;
    },
    `a run of ${item.displayId} that is ${status}${stage ? ` in ${stage}` : ''}`,
  );

/**
 * Steers a run as a person. Without a name: as a developer to start a stage, and as a
 * requirement engineer for everything else, because the runs these tests pause, cancel and
 * repair are at the requirement (D61).
 */
const steer = (
  run: Run,
  action: string,
  user = action === 'startStage' ? 'developer' : 'requirement-engineer',
) => POST(`${RUNS}/Runs(${run.ID})/${action}`, {}, as(user));

async function refused(request: Promise<unknown>) {
  const error = (await request.then(
    () => undefined,
    (reason: unknown) => reason,
  )) as { response?: { status: number; data?: { error?: { message: string } } } } | undefined;
  if (!error?.response) throw new Error('The request was not refused.');
  // A request that is not signed in gets a status and no text.
  return { status: error.response.status, message: error.response.data?.error?.message };
}

const executions = (run: Run) =>
  rows(
    `SELECT ID, step, round, attempt, state, checks, reason, outputs FROM ecf_StepExecutions
      WHERE run_ID = '${run.ID}' ORDER BY dispatchedAt, attempt`,
  );

const history = async (run: Run) =>
  (await rows(`SELECT what FROM ecf_RunEvents WHERE run_ID = '${run.ID}' ORDER BY sequence`)).map(
    (row) => row.what as string,
  );

/** A decision in a pull request, as the git provider adapter will report it. */
const pullRequestDecision = (
  run: Run,
  stage: string,
  round: number,
  outcome: 'approved' | 'rejected',
) =>
  applyRunEvent(
    run.ID,
    { type: 'decision', stage, round, outcome, by: 'reviewer', channel: 'pull-request' },
    { kind: 'person', id: 'reviewer' },
    { revision: '4f2a9c1', comment: 'Looks right.' },
  );

const reviewed = (approach: string): StepResult => ({
  outcome: 'succeeded',
  outputs: { verdict: 'ready', approach },
});

/** A requirement that was set to Ready for Approval after ECF first looked. */
async function readyRequirement(projectId: string, fields: WorkItem['fields'] = {}) {
  const item = requirement(projectId, fields);
  port.put(item);
  await sync();
  change(item, { approvalState: 'READY_4_APPR' });
  return item;
}

beforeEach(() => {
  connected.length = 0;
  standIn.reset();
  installStandIn(standIn);
  setPersonDirectory(undefined);
  persons.known.clear();
  templates.clear();
  templates.putFixture('abap-feature');
  templates.putFixture('approval-only');
});

describe('a change in Cloud ALM', () => {
  it('starts a run, and the run has its first step carried out (RUN-01)', async () => {
    const id = await project();
    const item = await readyRequirement(id);
    expect(await sync()).toMatchObject({ started: 1, failed: 0 });
    const run = await runIn(item, 'awaiting-decision');
    expect(run).toMatchObject({ stage: 'requirement-review', round: 1, startedBy: 'transition' });

    // The executor got what it needs, with the role text of the template version.
    expect(standIn.steps).toEqual(['review']);
    const [request] = standIn.requests;
    expect(request).toMatchObject({
      key: `${run.ID}:requirement-review:1:review:1`,
      run: {
        id: run.ID,
        project: id,
        template: 'abap-feature',
        workItem: { kind: 'task', id: item.id, displayId: item.displayId },
      },
      attempt: 1,
      accountable: null,
    });
    expect(await request?.file('roles/requirement-reviewer.md')).toContain('Stand-in text');
    expect(await request?.file('roles/unknown.md')).toBeUndefined();

    expect(await executions(run)).toMatchObject([
      {
        step: 'review',
        attempt: 1,
        state: 'succeeded',
        outputs: '{"verdict":"ready","approach":"development"}',
      },
    ]);
    expect(await history(run)).toEqual([
      'run.started',
      'stage.entered',
      'step.dispatched',
      'step.succeeded',
      'gate.opened',
    ]);
    const transitions = await rows(
      `SELECT field, outcome, run_ID FROM ecf_WorkItemTransitions
        WHERE workItem = '${item.id}' ORDER BY detectedAt`,
    );
    expect(transitions).toEqual([
      { field: '$appeared', outcome: 'ignored', run_id: null },
      { field: 'approvalState', outcome: 'started-run', run_id: run.ID },
    ]);
    const [audit] = await rows(
      `SELECT action, actorKind, details FROM ecf_AuditEvents WHERE subjectId = '${run.ID}'`,
    );
    expect(audit).toMatchObject({ action: 'run.started', actorkind: 'system' });
    expect(JSON.parse(audit.details)).toMatchObject({
      template: 'abap-feature',
      workItem: item.displayId,
    });
  });

  it('starts nothing for what was there before ECF looked', async () => {
    let item = requirement('00000000-0000-0000-0002-000000000000');
    const id = await project('approval-only', (projectId) => {
      item = requirement(projectId, { approvalState: 'READY_4_APPR' });
      port.put(item);
    });
    expect(await sync()).toMatchObject({ started: 0, ignored: 0 });
    expect(await runsOf(item)).toEqual([]);
    expect(await rows(`SELECT ID FROM ecf_WorkItemTransitions WHERE project_ID = '${id}'`)).toEqual(
      [],
    );
  });

  it('starts a run for a work item that appears in the state the template waits for', async () => {
    const id = await project('approval-only');
    const item = requirement(id, { approvalState: 'READY_4_APPR' });
    port.put(item);
    expect(await sync()).toMatchObject({ started: 1 });
    const run = await runIn(item, 'awaiting-decision');
    const [transition] = await rows(
      `SELECT outcome, reason FROM ecf_WorkItemTransitions WHERE run_ID = '${run.ID}'`,
    );
    expect(transition).toEqual({ outcome: 'started-run', reason: 'The work item appeared.' });
  });

  it('starts nothing without an active template, or for another change', async () => {
    const id = await project(null);
    const item = await readyRequirement(id);
    expect(await sync()).toMatchObject({ started: 0, ignored: 1 });
    const withTemplate = await project('approval-only');
    const other = requirement(withTemplate);
    port.put(other);
    await sync();
    change(other, { status: 'IN_PROGRESS' });
    expect(await sync()).toMatchObject({ started: 0, ignored: 1 });
    const reasons = await rows(
      `SELECT reason FROM ecf_WorkItemTransitions
        WHERE workItem IN ('${item.id}', '${other.id}') AND field <> '$appeared' ORDER BY detectedAt`,
    );
    expect(reasons.map((row) => row.reason)).toEqual([
      'No template is active for this work item.',
      'Not the change that starts a run.',
    ]);
  });

  it('starts nothing when ECF made the change itself (CALM-08)', async () => {
    const id = await project('approval-only');
    const item = requirement(id);
    port.put(item);
    await sync();
    await expectWrite({ kind: 'task', id: item.id }, 'approvalState', 'READY_4_APPR');
    change(item, { approvalState: 'READY_4_APPR' });
    expect(await sync()).toMatchObject({ started: 0, ignored: 1 });
    const [transition] = await rows(
      `SELECT origin, reason FROM ecf_WorkItemTransitions
        WHERE workItem = '${item.id}' AND field = 'approvalState'`,
    );
    expect(transition).toEqual({ origin: 'ecf', reason: 'ECF made this change itself.' });
  });

  it('starts no second run while one is active, and a new one after it ended (RUN-01)', async () => {
    const id = await project('approval-only');
    const item = await readyRequirement(id);
    await sync();
    const first = await runIn(item, 'awaiting-decision');

    change(item, { approvalState: null });
    await sync();
    change(item, { approvalState: 'READY_4_APPR' });
    expect(await sync()).toMatchObject({ started: 0, ignored: 1 });
    const noted = await rows(
      `SELECT reason, run_ID FROM ecf_WorkItemTransitions
        WHERE workItem = '${item.id}' ORDER BY detectedAt DESC LIMIT 1`,
    );
    expect(noted).toEqual([
      { reason: 'A run is already active for this work item.', run_id: first.ID },
    ]);
    expect(await runsOf(item)).toHaveLength(1);

    await steer(first, 'cancel');
    change(item, { approvalState: null });
    await sync();
    change(item, { approvalState: 'READY_4_APPR' });
    expect(await sync()).toMatchObject({ started: 1 });
    expect(await runsOf(item)).toHaveLength(2);
  });

  it('looks at every change once, also when it is asked twice (NFR-09)', async () => {
    const id = await project('approval-only');
    const item = await readyRequirement(id);
    await readAllProjects(port);
    const both = await Promise.all([handleTransitions(port), handleTransitions(port)]);
    expect(both.reduce((sum, handled) => sum + handled.started, 0)).toBe(1);
    expect(await handleTransitions(port)).toEqual({
      started: 0,
      decided: 0,
      ignored: 0,
      failed: 0,
    });
    expect(await runsOf(item)).toHaveLength(1);
  });

  it('cannot lead to two active runs: the database refuses the second (RUN-01)', async () => {
    const id = await project('approval-only');
    const item = await readyRequirement(id);
    await sync();
    const run = await runIn(item, 'awaiting-decision');
    await expect(
      sql(`INSERT INTO ecf_Runs (ID, project_ID, kind, workItem, displayId, template, revision_ID,
                                 status, stage, round, state, startedBy, startedAt, activeKey)
           SELECT '${crypto.randomUUID()}', project_ID, kind, workItem, displayId, template,
                  revision_ID, status, stage, round, state, startedBy, now(), activeKey
             FROM ecf_Runs WHERE ID = '${run.ID}'`),
    ).rejects.toThrow(/oneactiverunperworkitem/i);
  });
});

describe('an approval in Cloud ALM (D35, CALM-13)', () => {
  it('lets the run go on, and is recorded as decided in Cloud ALM (GOV-01, GOV-11)', async () => {
    const id = await project('approval-only');
    const item = await readyRequirement(id);
    await sync();
    const waiting = await runIn(item, 'awaiting-decision');

    change(item, { approvalState: 'APPROVED' });
    expect(await sync()).toMatchObject({ decided: 1 });
    const run = await runIn(item, 'completed');
    expect(run.endReason).toBe('completed');

    const [decision] = await rows(`SELECT * FROM ecf_Decisions WHERE run_ID = '${waiting.ID}'`);
    expect(decision).toMatchObject({
      stage: 'approval',
      round: 1,
      outcome: 'approved',
      channel: 'cloud-alm',
      person: 'decided in Cloud ALM',
    });
    const [evidence] = await rows(
      `SELECT field, toValue, outcome FROM ecf_WorkItemTransitions WHERE ID = '${decision.evidence_id}'`,
    );
    expect(evidence).toEqual({
      field: 'approvalState',
      tovalue: '"APPROVED"',
      outcome: 'decided-gate',
    });
    const audits = await rows(
      `SELECT action FROM ecf_AuditEvents WHERE subjectId = '${run.ID}' ORDER BY sequence`,
    );
    expect(audits.map((audit) => audit.action)).toEqual([
      'run.started',
      'gate.decided',
      'run.ended',
    ]);
    // The run is over: the work item is free for a new one.
    const [{ activekey }] = await rows(`SELECT activeKey FROM ecf_Runs WHERE ID = '${run.ID}'`);
    expect(activekey).toBeNull();
  });

  it('stops the run when the requirement is rejected', async () => {
    const id = await project('approval-only');
    const item = await readyRequirement(id);
    await sync();
    change(item, { approvalState: 'REJECTED' });
    await sync();
    const run = await runIn(item, 'stopped');
    expect(run).toMatchObject({
      endReason: 'rejected',
      endDetail: 'Rejected in Cloud ALM.',
    });
  });

  it('counts when it was given while the run was still busy', async () => {
    const id = await project();
    let release: (result: StepResult) => void = () => {};
    standIn.answers.set('review', () => new Promise<StepResult>((resolve) => (release = resolve)));
    const item = await readyRequirement(id);
    await sync();
    await until(async () => standIn.steps.length === 1, 'the review to start');

    // The person approves before the review is done. Nothing waits for that yet.
    change(item, { approvalState: 'APPROVED' });
    expect(await sync()).toMatchObject({ decided: 0, ignored: 1 });
    release(reviewed('development'));

    // When the gate opens, the approval is there, and the run goes on to the next stage.
    const run = await runIn(item, 'awaiting-start', 'design');
    const [decision] = await rows(`SELECT * FROM ecf_Decisions WHERE run_ID = '${run.ID}'`);
    expect(decision).toMatchObject({
      outcome: 'approved',
      person: 'decided in Cloud ALM',
      comment: 'Read from the work item when the gate opened.',
    });
    expect(decision.evidence_id).not.toBeNull();
  });

  it('does not count when ECF wrote the value itself', async () => {
    const id = await project('approval-only');
    const item = await readyRequirement(id);
    await sync();
    const run = await runIn(item, 'awaiting-decision');
    await expectWrite({ kind: 'task', id: item.id }, 'approvalState', 'APPROVED');
    change(item, { approvalState: 'APPROVED' });
    expect(await sync()).toMatchObject({ decided: 0, ignored: 1 });
    expect((await runsOf(item))[0]?.status).toBe('awaiting-decision');
    const [transition] = await rows(
      `SELECT reason, run_ID FROM ecf_WorkItemTransitions WHERE workItem = '${item.id}' AND origin = 'ecf'`,
    );
    expect(transition).toEqual({
      reason: 'ECF wrote this value itself; it is no decision of a person.',
      run_id: run.ID,
    });
  });
});

describe('an approval in Cloud ALM that is already there when the gate opens', () => {
  it('does not count when ECF wrote the value itself', async () => {
    const id = await project();
    let release: (result: StepResult) => void = () => {};
    standIn.answers.set('review', () => new Promise<StepResult>((resolve) => (release = resolve)));
    const item = await readyRequirement(id);
    await sync();
    await until(async () => standIn.steps.length === 1, 'the review to start');
    await expectWrite({ kind: 'task', id: item.id }, 'approvalState', 'APPROVED');
    change(item, { approvalState: 'APPROVED' });
    await sync();
    release(reviewed('development'));
    const run = await runIn(item, 'awaiting-decision', 'requirement-review');
    expect(await rows(`SELECT ID FROM ecf_Decisions WHERE run_ID = '${run.ID}'`)).toEqual([]);
  });

  it('is not taken for a second round: a stage the run returns to needs a new decision', async () => {
    // Build is approved by a status in Cloud ALM; the check after it sends the run back once.
    templates.put(
      'status-gate',
      `schema: ecf/template/v1
id: status-gate
name: Approval by status, with rework
start:
  workItem: requirement
  when: { field: approvalState, becomes: READY_4_APPR }
stages:
  - id: build
    maxRounds: 2
    steps:
      - { id: offline, type: check, checks: [lint], target: offline }
    gate:
      approval: { channel: cloud-alm, field: status, approved: DONE }
  - id: verify
    steps:
      - { id: verification, type: check, checks: [tests], target: offline }
    gate:
      onReject: { returnTo: build }
`,
    );
    const id = await project('status-gate');
    let verifications = 0;
    standIn.answers.set('verification', () => {
      verifications += 1;
      return { outcome: 'succeeded', checks: verifications === 1 ? 'blocked' : 'passed' };
    });
    const item = await readyRequirement(id);
    await sync();
    await runIn(item, 'awaiting-decision', 'build');
    change(item, { status: 'DONE' });
    await sync();

    // The check blocked, the run is back in build, and the status still says DONE from before.
    const second = await until(async () => {
      const [run] = await runsOf(item);
      return run?.stage === 'build' && run.round === 2 && run.status === 'awaiting-decision' && run;
    }, 'the run to wait at the gate of build again');
    expect(await rows(`SELECT round FROM ecf_Decisions WHERE run_ID = '${second.ID}'`)).toEqual([
      { round: 1 },
    ]);

    // A new decision is a new change.
    change(item, { status: 'IN_PROGRESS' });
    await sync();
    change(item, { status: 'DONE' });
    await sync();
    await runIn(item, 'completed');
    expect(verifications).toBe(2);
  });
});

describe('a run of the process of the first milestone', () => {
  it('ends with a hand-over when the requirement needs no development (TPL-24)', async () => {
    const id = await project();
    standIn.answers.set('review', reviewed('configuration'));
    const item = await readyRequirement(id);
    await sync();
    const run = await runIn(item, 'completed');
    expect(run).toMatchObject({
      stage: 'requirement-review',
      endReason: 'handed-over',
      endDetail: 'review.approach is "configuration".',
    });
    expect(standIn.steps).toEqual(['review']);
  });

  it('passes every stage, returns for rework, and completes', async () => {
    const id = await project();
    // The code review finds something the first time, and nothing the second.
    let reviews = 0;
    standIn.answers.set('code-review', () => {
      reviews += 1;
      return { outcome: 'succeeded', checks: reviews === 1 ? 'blocked' : 'passed' };
    });
    const item = await readyRequirement(id);
    await sync();
    await runIn(item, 'awaiting-decision', 'requirement-review');
    change(item, { approvalState: 'APPROVED' });
    await sync();

    // Design: nobody is known as the assignee, so a developer starts it and answers for it.
    let run = await runIn(item, 'awaiting-start', 'design');
    await steer(run, 'startStage');
    run = await runIn(item, 'awaiting-decision', 'design');
    await pullRequestDecision(run, 'design', 1, 'approved');

    // Feature, then implementation, which again needs someone to answer for it.
    run = await runIn(item, 'awaiting-start', 'implementation');
    await steer(run, 'startStage');
    // Generate, offline checks, code review (blocked), again generate, offline, code review,
    // system check, and then the approval of the code.
    run = await runIn(item, 'awaiting-decision', 'approval');
    expect(standIn.steps).toEqual([
      'review',
      'draft',
      'create-feature',
      'generate',
      'offline',
      'code-review',
      'generate',
      'offline',
      'code-review',
      'system',
    ]);
    const second = standIn.requests.filter((request) => request.step.id === 'generate')[1];
    expect(second).toMatchObject({ round: 2, attempt: 1, accountable: 'developer' });
    expect(second?.outputs.review).toEqual({ verdict: 'ready', approach: 'development' });

    await pullRequestDecision(run, 'approval', 1, 'approved');
    run = await runIn(item, 'completed');
    expect(run.endReason).toBe('completed');

    const stages = await rows(
      `SELECT stage, round, state, accountable FROM ecf_StageInstances
        WHERE run_ID = '${run.ID}' ORDER BY enteredAt, round`,
    );
    expect(stages).toEqual([
      { stage: 'requirement-review', round: 1, state: 'passed', accountable: null },
      { stage: 'design', round: 1, state: 'passed', accountable: 'developer' },
      { stage: 'feature', round: 1, state: 'passed', accountable: null },
      { stage: 'implementation', round: 1, state: 'passed', accountable: 'developer' },
      { stage: 'review', round: 1, state: 'rejected', accountable: null },
      { stage: 'implementation', round: 2, state: 'passed', accountable: null },
      { stage: 'review', round: 2, state: 'passed', accountable: null },
      { stage: 'system-check', round: 1, state: 'passed', accountable: null },
      { stage: 'approval', round: 1, state: 'passed', accountable: null },
    ]);
    const decisions = await rows(
      `SELECT stage, channel, person, revision, comment FROM ecf_Decisions
        WHERE run_ID = '${run.ID}' ORDER BY time`,
    );
    expect(decisions).toEqual([
      {
        stage: 'requirement-review',
        channel: 'cloud-alm',
        person: 'decided in Cloud ALM',
        revision: null,
        comment: null,
      },
      {
        stage: 'design',
        channel: 'pull-request',
        person: 'reviewer',
        revision: '4f2a9c1',
        comment: 'Looks right.',
      },
      {
        stage: 'approval',
        channel: 'pull-request',
        person: 'reviewer',
        revision: '4f2a9c1',
        comment: 'Looks right.',
      },
    ]);
    // The audit record of the run verifies with everything else in it.
    const verification = await POST('/odata/v4/audit/verify', {}, as('auditor'));
    expect(verification.data.intact).toBe(true);
  });

  it('stops when the rework limit of a stage is reached (TPL-12)', async () => {
    const id = await project();
    standIn.answers.set('code-review', { outcome: 'succeeded', checks: 'blocked' });
    const item = await readyRequirement(id);
    await sync();
    await runIn(item, 'awaiting-decision', 'requirement-review');
    change(item, { approvalState: 'APPROVED' });
    await sync();
    const design = await runIn(item, 'awaiting-start', 'design');
    // From the design on the run is the developers': a requirement engineer no longer steers.
    expect(await refused(steer(design, 'pause', 'requirement-engineer'))).toEqual({
      status: 403,
      message: 'In the stage "design" this needs the role Developer.',
    });
    expect(
      (await GET(`${RUNS}/Runs(${design.ID})?$select=steeredBy,askedOf`, as('viewer'))).data,
    ).toMatchObject({ steeredBy: 'Developer', askedOf: 'Developer' });
    await steer(design, 'startStage');
    await pullRequestDecision(
      await runIn(item, 'awaiting-decision', 'design'),
      'design',
      1,
      'approved',
    );
    await steer(await runIn(item, 'awaiting-start', 'implementation'), 'startStage');

    const run = await runIn(item, 'stopped');
    expect(run).toMatchObject({
      endReason: 'rework-limit',
      endDetail: 'Stage "implementation" was entered 3 times, which is its limit.',
    });
    expect(standIn.steps.filter((step) => step === 'generate')).toHaveLength(3);
  });

  it('goes on by itself when the assignee is known and holds the role (RUN-11, GOV-04)', async () => {
    setPersonDirectory(persons);
    persons.known.set('dana@example.com', { id: 'dana', roles: ['Developer'] });
    persons.known.set('vera@example.com', { id: 'vera', roles: ['Viewer'] });
    const id = await project();

    const item = await readyRequirement(id, { assignee: 'dana@example.com' });
    await sync();
    await runIn(item, 'awaiting-decision', 'requirement-review');
    change(item, { approvalState: 'APPROVED' });
    await sync();
    const run = await runIn(item, 'awaiting-decision', 'design');
    expect(standIn.requests.at(-1)).toMatchObject({ step: { id: 'draft' }, accountable: 'dana' });
    const [audit] = await rows(
      `SELECT details FROM ecf_AuditEvents WHERE subjectId = '${run.ID}' AND action = 'stage.started'`,
    );
    expect(JSON.parse(audit.details)).toMatchObject({ accountable: 'dana', how: 'assignee' });

    // An assignee without the role cannot answer for generated work: the run waits.
    const other = await readyRequirement(id, { assignee: 'vera@example.com' });
    await sync();
    await runIn(other, 'awaiting-decision', 'requirement-review');
    change(other, { approvalState: 'APPROVED' });
    await sync();
    await runIn(other, 'awaiting-start', 'design');
  });

  it('lets only a person with the role of the stage start it', async () => {
    const id = await project();
    const item = await readyRequirement(id);
    await sync();
    const early = await runIn(item, 'awaiting-decision', 'requirement-review');
    expect(await refused(steer(early, 'startStage'))).toEqual({
      status: 409,
      message: 'The run does not wait for someone to start a stage.',
    });
    change(item, { approvalState: 'APPROVED' });
    await sync();
    const run = await runIn(item, 'awaiting-start', 'design');
    for (const user of ['viewer', 'reviewer', 'process-admin', 'system-admin']) {
      expect(await refused(steer(run, 'startStage', user)), user).toEqual({
        status: 403,
        message: 'Starting this stage needs the role Developer.',
      });
    }
    expect(standIn.steps).toEqual(['review']);
  });

  it('stays on the version of the template it started with (TPL-02)', async () => {
    const id = await project('approval-only');
    const item = await readyRequirement(id);
    await sync();
    const old = await runIn(item, 'awaiting-decision', 'approval');

    templates.putFixture('approval-only', (text) =>
      text.replace('- id: approval', '- id: sign-off'),
    );
    await POST(
      '/odata/v4/template/activate',
      { project: id, template: 'approval-only' },
      as('process-admin'),
    );
    const next = await readyRequirement(id);
    await sync();
    const newer = await runIn(next, 'awaiting-decision', 'sign-off');
    expect(newer.revision_ID).not.toBe(old.revision_ID);

    change(item, { approvalState: 'APPROVED' });
    await sync();
    expect(await runIn(item, 'completed')).toMatchObject({
      stage: 'approval',
      revision_ID: old.revision_ID,
    });
  });
});

describe('a step that goes wrong', () => {
  it('fails the run until a developer retries it (RUN-04)', async () => {
    const id = await project();
    let calls = 0;
    standIn.answers.set('review', () => {
      calls += 1;
      return calls === 1
        ? { outcome: 'failed', reason: 'The model endpoint answered 529.' }
        : reviewed('development');
    });
    const item = await readyRequirement(id);
    await sync();
    const failed = await runIn(item, 'failed');
    expect(failed).toMatchObject({ stage: 'requirement-review', step: 'review' });
    expect(await refused(steer(failed, 'retry', 'viewer'))).toMatchObject({ status: 403 });

    await steer(failed, 'retry');
    const run = await runIn(item, 'awaiting-decision');
    expect(await executions(run)).toMatchObject([
      { step: 'review', attempt: 1, state: 'failed', reason: 'The model endpoint answered 529.' },
      { step: 'review', attempt: 2, state: 'succeeded' },
    ]);
    expect(standIn.requests.map((request) => request.key)).toEqual([
      `${run.ID}:requirement-review:1:review:1`,
      `${run.ID}:requirement-review:1:review:2`,
    ]);
    expect(await refused(steer(run, 'retry'))).toEqual({
      status: 409,
      message: 'No step of the run has failed.',
    });
  });

  it('fails with the reason when the executor throws, in one line', async () => {
    const id = await project();
    standIn.answers.set('review', () => {
      throw new TypeError('fetch failed\n    at node:internal/deps/undici');
    });
    const item = await readyRequirement(id);
    await sync();
    const run = await runIn(item, 'failed');
    expect((await executions(run))[0]?.reason).toBe(
      'TypeError: fetch failed at node:internal/deps/undici',
    );
  });

  it('fails when the result is not one of its definition (AI-02)', async () => {
    const id = await project();
    standIn.answers.set('review', reviewed('customizing'));
    const item = await readyRequirement(id);
    await sync();
    const run = await runIn(item, 'failed');
    expect((await executions(run))[0]).toMatchObject({
      state: 'failed',
      reason:
        'Invalid result. The result "approach" is "customizing", which is none of its possible values.',
    });
  });

  it('fails when nothing is installed any more that runs the step', async () => {
    const id = await project();
    setStepExecutor('agent:backend', undefined);
    const item = await readyRequirement(id);
    await sync();
    const run = await runIn(item, 'failed');
    // The reason says who can change that, and what to do then.
    const reason =
      'Nothing is installed that runs steps of the kind "agent:backend": this installation has no key for the model. A system admin completes the configuration. Retry the step then.';
    expect((await executions(run))[0]?.reason).toBe(reason);
    // A retry would fail the same way at once: it is refused, and uses up no attempt.
    expect(await refused(steer(run, 'retry'))).toEqual({ status: 409, message: reason });
    expect(await executions(run)).toHaveLength(1);
    installStandIn(standIn);
    await steer(run, 'retry');
    await runIn(item, 'awaiting-decision');
  });

  it('takes no retry of an agent step while agents are stopped, and starts it when they are allowed again (AI-11)', async () => {
    const id = await project();
    await POST('/odata/v4/admin/stopAgents', {}, as('system-admin'));
    try {
      const item = await readyRequirement(id);
      await sync();
      const run = await runIn(item, 'failed');
      expect((await executions(run))[0]?.reason).toBe(AGENTS_STOPPED_REASON);
      // The retry is refused with the reason, and no attempt is used up.
      expect(await refused(steer(run, 'retry'))).toEqual({
        status: 409,
        message: AGENTS_STOPPED_REASON,
      });
      expect(await executions(run)).toHaveLength(1);
      expect(standIn.steps).toEqual([]);

      // A run that is paused is left as it is when agents are allowed again.
      const paused = await readyRequirement(id);
      await sync();
      const other = await runIn(paused, 'failed');
      await steer(other, 'pause');

      await POST('/odata/v4/admin/allowAgents', {}, as('system-admin'));
      await runIn(item, 'awaiting-decision');
      expect(await executions(run)).toMatchObject([
        { attempt: 1, state: 'failed' },
        { attempt: 2, state: 'succeeded' },
      ]);
      const [retried] = await rows(
        `SELECT actorKind, actorId FROM ecf_RunEvents WHERE run_ID = '${run.ID}' AND what = 'run.retried'`,
      );
      expect(retried).toEqual({ actorkind: 'system', actorid: 'run-engine' });
      expect((await runsOf(paused))[0]?.status).toBe('paused');
      expect(await executions(other)).toHaveLength(1);
      // Resumed, it shows the failure, and a person retries it.
      await steer(other, 'resume');
      await steer(other, 'retry');
      await runIn(paused, 'awaiting-decision');
    } finally {
      await POST('/odata/v4/admin/allowAgents', {}, as('system-admin'));
    }
  });

  it('takes no retry of an agent step for which the run may cost no more (AI-11)', async () => {
    const id = await project();
    standIn.answers.set('review', { outcome: 'failed', reason: 'The model was not reached.' });
    const item = await readyRequirement(id);
    await sync();
    const run = await runIn(item, 'failed');
    // The step may cost two dollars, and the run one.
    await rows(`UPDATE ecf_Runs SET costLimit = 1 WHERE ID = '${run.ID}'`);
    const answer = await refused(steer(run, 'retry'));
    expect(answer.status).toBe(409);
    expect(answer.message).toContain('The run has cost 0.00 US dollars and may cost 1.00.');
    expect(answer.message).toContain('A process admin can raise the limit of this run');
    expect(await executions(run)).toHaveLength(1);

    standIn.answers.delete('review');
    await POST(`${RUNS}/Runs(${run.ID})/raiseCostLimit`, { limit: 10 }, as('process-admin'));
    await steer(run, 'retry');
    await runIn(item, 'awaiting-decision');
  });

  it('stores the reason of a step that was lost for good or ran too long as the run shows it', async () => {
    templates.putFixture('abap-feature', (text) => text.replace('time: 10m', 'time: 1s'));
    const id = await project();
    standIn.answers.set('review', () => new Promise<StepResult>(() => {}));
    const item = await readyRequirement(id);
    await sync();
    const run = await runIn(item, 'failed');
    const [{ state }] = await rows(`SELECT state FROM ecf_Runs WHERE ID = '${run.ID}'`);
    const reason =
      'The step ran past its time limit of 1 second. Retry the step. If it needs longer, raise limits.time of the step in the template.';
    expect(JSON.parse(state).failure).toEqual({ step: 'review', reason });
    expect((await executions(run))[0]?.reason).toBe(reason);
  });

  it('fails when the step runs past its time limit, and takes no late result', async () => {
    templates.putFixture('abap-feature', (text) => text.replace('time: 10m', 'time: 1s'));
    const id = await project();
    standIn.answers.set('review', () => new Promise<StepResult>(() => {}));
    const item = await readyRequirement(id);
    await sync();
    const run = await runIn(item, 'failed');
    const [execution] = await executions(run);
    expect(execution).toMatchObject({
      state: 'failed',
      reason: expect.stringMatching(
        /^The step ran past its time limit of 1 second\. Retry the step\./,
      ),
    });
    expect(standIn.requests[0]?.signal.aborted).toBe(true);

    const late = await reportStepResult(execution.id, reviewed('standard'));
    expect(late).toMatchObject({
      taken: false,
      ignored: 'The execution is failed; it takes no result.',
    });
    expect((await runsOf(item))[0]?.status).toBe('failed');
  });
});

describe('a work item that changes under its run (CALM-04, RUN-05, RUN-14)', () => {
  /** The complete comparison, for the project of the test. */
  const compare = async (id: string) => {
    for (const kind of ['task', 'feature'] as const) {
      await readWorkItems(port, id, kind, { whole: true });
    }
    await handleTransitions(port);
    return followWorkItems(port);
  };
  const notes = async (user: string, run: Run) =>
    (
      (await GET(`${RUNS}/notifications()`, as(user))).data.value as Record<string, string>[]
    ).filter((note) => note.run === run.ID);

  async function reviewedItem(template = 'abap-feature') {
    const id = await project(template);
    standIn.answers.set('review', reviewed('development'));
    const item = await readyRequirement(id);
    await sync();
    return { id, item, run: await runIn(item, 'awaiting-decision') };
  }

  it('sees a tag that moved no change time, and starts the run for it', async () => {
    const id = await project();
    const item = await readyRequirement(id);
    const stored = port.items.get(item.id) as WorkItem;
    port.put({ ...stored, fields: { ...stored.fields, tags: ['seen'] } });
    await sync();
    const transitions = () =>
      rows(
        `SELECT field FROM ecf_WorkItemTransitions WHERE workItem = '${item.id}' AND field = 'tags'`,
      );
    await compare(id);
    expect(await transitions()).toHaveLength(1);
    await compare(id);
    expect(await transitions()).toHaveLength(1);
  });

  it('ends the run of a requirement that was deleted, says why, and tells who steers it', async () => {
    const { id, item, run } = await reviewedItem();
    port.items.delete(item.id);
    await sync();
    expect((await runsOf(item))[0]?.status).toBe('awaiting-decision');
    expect(await compare(id)).toMatchObject({ ended: 1, failed: 0 });
    const [ended] = await runsOf(item);
    expect(ended).toMatchObject({ status: 'stopped', endReason: 'work-item' });
    expect(ended?.endDetail).toContain('was deleted in Cloud ALM');
    expect(await notes('requirement-engineer', run)).toMatchObject([{ kind: 'failed' }]);
    // The lists show it no more, and no run is started for it.
    const { data } = await GET(`${RUNS}/Requirements?$filter=ID eq '${item.id}'`, as('viewer'));
    expect(data.value).toEqual([]);
    // It is there again: nothing of it was lost.
    port.put(item);
    await compare(id);
    const again = await GET(`${RUNS}/Requirements?$filter=ID eq '${item.id}'`, as('viewer'));
    expect(again.data.value).toHaveLength(1);
  });

  it('ends the run of one that was withdrawn, and of one that moved to another project', async () => {
    const withdrawn = await reviewedItem();
    change(withdrawn.item, { obsolete: true });
    await sync();
    await followWorkItems(port);
    expect((await runsOf(withdrawn.item))[0]?.endDetail).toContain('it is marked as obsolete');

    const moved = await reviewedItem();
    const other = await project(null);
    const stored = port.items.get(moved.item.id) as WorkItem;
    port.put({ ...stored, projectId: other });
    await compare(moved.id);
    expect((await runsOf(moved.item))[0]?.endDetail).toContain('moved to another project');
  });

  it('ends no run when Cloud ALM shows the project no longer, or does not answer', async () => {
    const { id, item } = await reviewedItem();
    const stored = port.items.get(item.id) as WorkItem;
    const shown = port.projects.get(id);
    port.items.delete(item.id);
    port.projects.delete(id);
    expect(await compare(id)).toMatchObject({ ended: 0 });
    expect((await runsOf(item))[0]?.status).toBe('awaiting-decision');
    port.projects.set(id, shown as { id: string; name: string });
    port.put(stored);
    expect(await compare(id)).toMatchObject({ ended: 0 });
    expect((await runsOf(item))[0]?.status).toBe('awaiting-decision');
  });

  it('marks the run, or returns it to the review, when the text changed after it', async () => {
    for (const next of ['continue', 'return'] as const) {
      templates.putFixture('abap-feature', (text) =>
        text.replace(
          '\nstages:',
          `\nchanges:\n  - { fields: [title, description], outdates: requirement-review, next: ${next} }\nstages:`,
        ),
      );
      const { item, run } = await reviewedItem();
      // What the run works from is noted, and nothing has changed yet.
      expect(await followWorkItems(port)).toMatchObject({ outdated: 0 });
      port.details.set(item.id, { description: 'Something else is wanted.' });
      change(item, { priority: 20 });
      await readProjects(port, ...connected);
      await handleTransitions(port);
      expect(await followWorkItems(port)).toMatchObject({ outdated: 1, failed: 0 });
      expect(await followWorkItems(port)).toMatchObject({ outdated: 0 });
      const { data } = await GET(`${RUNS}/Runs(${run.ID})`, as('viewer'));
      if (next === 'continue') {
        expect(data.detail).toContain('had worked from it: description.');
        expect(data.status).toBe('awaiting-decision');
      } else {
        const back = await until(async () => {
          const [found] = await runsOf(item);
          return found?.status === 'awaiting-decision' && found.round === 2 && found;
        }, 'the run in its second review');
        expect(back.stage).toBe('requirement-review');
      }
    }
    templates.putFixture('abap-feature');
  });
});

describe('a key that is refused (RUN-16)', () => {
  const REFUSED = 'Cloud ALM did not take the sign-in of ECF (401).';
  const keys = port as { keyRefused?: () => Promise<string | undefined> };
  afterEach(async () => {
    delete keys.keyRefused;
    await rows('DELETE FROM ecf_KeyChecks');
  });
  const told = async (user: string) =>
    (
      (await GET(`${RUNS}/notifications()`, as(user))).data.value as Record<string, string>[]
    ).filter((note) => note.kind === 'key');

  it('holds the run, tells the system admin, and lets the run go on once the key is taken', async () => {
    const id = await project();
    let answer: string | undefined = REFUSED;
    let calls = 0;
    standIn.answers.set('review', () => {
      calls += 1;
      return calls === 1
        ? { outcome: 'failed', reason: 'Cloud ALM could not be read.' }
        : reviewed('development');
    });
    const item = await readyRequirement(id);
    keys.keyRefused = async () => answer;
    await sync();
    const run = await runIn(item, 'paused');
    const { data } = await GET(`${RUNS}/Runs(${run.ID})`, as('requirement-engineer'));
    expect(data).toMatchObject({ canResume: true, canRetry: false });
    expect(data.detail).toContain(`SAP Cloud ALM is refused`);
    expect(data.detail).toContain(REFUSED);
    expect(await history(run)).toContain('run.held');
    expect(await history(run)).not.toContain('step.failed');

    expect(await checkKeys()).toEqual({ refused: 1, resumed: 0 });
    expect(await told('system-admin')).toMatchObject([
      { title: 'SAP Cloud ALM', text: 'Replace the key' },
    ]);
    expect(await told('developer')).toEqual([]);

    // No answer says nothing about the key: what was known stays, and the run stays held.
    keys.keyRefused = async () => {
      throw new Error('no answer');
    };
    expect(await checkKeys()).toEqual({ refused: 0, resumed: 0 });
    expect(await told('system-admin')).toHaveLength(1);

    answer = undefined;
    keys.keyRefused = async () => answer;
    expect(await checkKeys()).toMatchObject({ refused: 0, resumed: 1 });
    await runIn(item, 'awaiting-decision');
    expect(await told('system-admin')).toEqual([]);
  });

  it('fails a run as before when every connection takes its key', async () => {
    const id = await project();
    keys.keyRefused = async () => undefined;
    standIn.answers.set('review', { outcome: 'failed', reason: 'The form was wrong.' });
    const item = await readyRequirement(id);
    await sync();
    await runIn(item, 'failed');
  });

  it('warns before a key ends, as the installation was told', () => {
    const env = cds.env as unknown as { ecf: Record<string, unknown> };
    const before = env.ecf;
    env.ecf = {
      ...before,
      keys: {
        expires: { pipeline: '2027-02-10', git: '2027-01-01', model: '2027-12-31', x: 'soon' },
      },
    };
    try {
      const texts = endingKeys(Date.parse('2027-01-20T00:00:00Z')).map(({ text }) => text);
      expect(texts).toEqual([
        'The key for agents in the pipeline ends on 2027-02-10. Replace it before that.',
        expect.stringMatching(/ended on 2027-01-01, as configured\.$/),
      ]);
    } finally {
      env.ecf = before;
    }
  });
});

describe('the sweep (architecture 7.1)', () => {
  /** A run whose first step was handed to work that reports back later. */
  async function withWaitingStep() {
    const id = await project();
    standIn.answers.set('review', 'accepted');
    const item = await readyRequirement(id);
    await sync();
    const run = await runIn(item, 'awaiting-step');
    const open = () =>
      until(async () => {
        const all = await executions(run);
        const last = all.at(-1);
        return last?.state === 'waiting' && last;
      }, 'the step to be handed over');
    return { item, run, open };
  }

  it('takes the result of work that reports back later', async () => {
    const { item, run, open } = await withWaitingStep();
    const execution = await open();
    const reported = await reportStepResult(execution.id, reviewed('development'));
    expect(reported).toMatchObject({ taken: true, status: 'awaiting-decision' });
    await runIn(item, 'awaiting-decision');
    expect((await executions(run))[0]).toMatchObject({ state: 'succeeded' });
  });

  it('takes a result once when it is reported twice at the same moment (NFR-09)', async () => {
    const { run, open } = await withWaitingStep();
    const execution = await open();
    const both = await Promise.all([
      reportStepResult(execution.id, reviewed('development')),
      reportStepResult(execution.id, reviewed('standard')),
    ]);
    expect(both.filter((reported) => reported.taken)).toHaveLength(1);
    expect((await history(run)).filter((what) => what === 'step.succeeded')).toHaveLength(1);
    expect(await executions(run)).toMatchObject([{ state: 'succeeded', attempt: 1 }]);
  });

  it('hands a step to the queue again that nobody took from it', async () => {
    const { item, run, open } = await withWaitingStep();
    const execution = await open();
    // As if the message had been taken by an instance that died before it started the step.
    await rows(
      `UPDATE ecf_StepExecutions
          SET state = 'pending', startedAt = NULL, heartbeatAt = NULL, dueAt = NULL,
              dispatchedAt = now() - interval '5 minutes'
        WHERE ID = '${execution.id}'`,
    );
    standIn.answers.set('review', reviewed('development'));
    await sweepRuns();
    await runIn(item, 'awaiting-decision');
    const [after] = await rows(
      `SELECT state, dispatches, attempt FROM ecf_StepExecutions WHERE run_ID = '${run.ID}'`,
    );
    expect(after).toEqual({ state: 'succeeded', dispatches: 2, attempt: 1 });
    // The step was carried out twice, under the same key: at least once, by design.
    expect(standIn.requests.map((request) => request.key)).toEqual([
      `${run.ID}:requirement-review:1:review:1`,
      `${run.ID}:requirement-review:1:review:1`,
    ]);
  });

  it('gives a step up that was handed to the queue five times and never taken, and starts it as a new attempt', async () => {
    const { run, open } = await withWaitingStep();
    const execution = await open();
    // As if nobody had taken the message, after so many times of handing it out.
    const untaken = (dispatches: number) =>
      rows(
        `UPDATE ecf_StepExecutions
            SET state = 'pending', startedAt = NULL, heartbeatAt = NULL, dueAt = NULL,
                dispatchedAt = now() - interval '5 minutes', dispatches = ${dispatches}
          WHERE ID = '${execution.id}'`,
      );
    // Once more it is handed out: that is the fifth time.
    await untaken(MAX_DISPATCHES - 1);
    expect(await sweepRuns()).toMatchObject({ redispatched: 1, lost: 0 });
    expect(await open()).toMatchObject({ id: execution.id, attempt: 1 });
    const [handed] = await rows(
      `SELECT dispatches FROM ecf_StepExecutions WHERE ID = '${execution.id}'`,
    );
    expect(handed).toEqual({ dispatches: MAX_DISPATCHES });
    // Not a sixth time: a queue that takes nothing is not fed for ever.
    await untaken(MAX_DISPATCHES);
    expect(await sweepRuns()).toMatchObject({ redispatched: 0, lost: 1 });
    expect((await open()).attempt).toBe(2);
    expect(await executions(run)).toMatchObject([
      { attempt: 1, state: 'failed' },
      { attempt: 2, state: 'waiting' },
    ]);
  });

  it('carries out nothing for a second delivery of a step that is already taken', async () => {
    const { run, open } = await withWaitingStep();
    const execution = await open();
    await runStep(execution.id);
    await runStep(crypto.randomUUID());
    expect(standIn.steps).toEqual(['review']);
    expect(await executions(run)).toMatchObject([{ state: 'waiting', attempt: 1 }]);
  });

  it('leaves a step alone whose instance is alive', async () => {
    const id = await project();
    let release: (result: StepResult) => void = () => {};
    standIn.answers.set('review', () => new Promise<StepResult>((resolve) => (release = resolve)));
    const item = await readyRequirement(id);
    await sync();
    const run = await runIn(item, 'awaiting-step');
    await until(async () => (await executions(run))[0]?.state === 'running', 'the step to run');
    await sweepRuns();
    expect(await executions(run)).toMatchObject([{ state: 'running', attempt: 1 }]);
    release(reviewed('development'));
    await runIn(item, 'awaiting-decision');
    expect(standIn.steps).toEqual(['review']);
  });

  it('leaves alone what is still within its time', async () => {
    const { run, open } = await withWaitingStep();
    await open();
    await sweepRuns();
    expect(await executions(run)).toMatchObject([{ state: 'waiting', attempt: 1 }]);
  });

  /** As if the instance that ran the step had died: running, and silent for a while. */
  const silence = (executionId: string) =>
    rows(
      `UPDATE ecf_StepExecutions
          SET state = 'running', heartbeatAt = now() - interval '5 minutes'
        WHERE ID = '${executionId}'`,
    );

  it('starts a step again whose instance died, as a new attempt', async () => {
    const { item, run, open } = await withWaitingStep();
    await silence((await open()).id);
    standIn.answers.set('review', reviewed('development'));
    await sweepRuns();
    await runIn(item, 'awaiting-decision');
    expect(await executions(run)).toMatchObject([
      {
        attempt: 1,
        state: 'failed',
        reason: 'The execution was lost: the instance that ran it gave no sign of life.',
      },
      { attempt: 2, state: 'succeeded' },
    ]);
  });

  it('gives up after a step was lost three times, and a person can retry', async () => {
    const { item, run, open } = await withWaitingStep();
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const execution = await open();
      expect(execution.attempt).toBe(attempt);
      await silence(execution.id);
      await sweepRuns();
    }
    const failed = await runIn(item, 'failed');
    expect(await history(failed)).toContain('step.failed');
    const lost = await executions(run);
    expect(lost).toHaveLength(3);
    // The last one says what the run says, and what a person can do.
    expect(lost.map((execution) => execution.reason)).toEqual([
      'The execution was lost: the instance that ran it gave no sign of life.',
      'The execution was lost: the instance that ran it gave no sign of life.',
      'The execution was lost 3 times: each time the instance that ran the step gave no sign of life. Retry the step. If it is lost again, a system admin looks at the log of the backend.',
    ]);
    await steer(failed, 'retry');
    expect((await open()).attempt).toBe(4);
    // The retry started the count afresh: the next loss is the first again.
    await silence((await open()).id);
    await sweepRuns();
    expect((await open()).attempt).toBe(5);
  });

  it('fails work that never reported back when its time is over', async () => {
    const { item, open } = await withWaitingStep();
    const execution = await open();
    await rows(
      `UPDATE ecf_StepExecutions SET dueAt = now() - interval '1 minute' WHERE ID = '${execution.id}'`,
    );
    await sweepRuns();
    const run = await runIn(item, 'failed');
    expect((await executions(run))[0]?.reason).toBe(
      'The step ran past its time limit of 10 minutes. Retry the step. If it needs longer, raise limits.time of the step in the template.',
    );
  });

  it('marks a gate as overdue once, and the run keeps waiting (TPL-04)', async () => {
    const id = await project('approval-only');
    const item = await readyRequirement(id);
    await sync();
    const run = await runIn(item, 'awaiting-decision');
    expect(run.overdue).toBe(false);
    await sweepRuns();
    expect((await runsOf(item))[0]?.overdue).toBe(false);

    const inFifteenDays = new Date(Date.now() + 15 * 86_400_000);
    await sweepRuns({ now: inFifteenDays });
    await sweepRuns({ now: inFifteenDays });
    expect((await runsOf(item))[0]).toMatchObject({ status: 'awaiting-decision', overdue: true });
    expect((await history(run)).filter((what) => what === 'gate.overdue')).toHaveLength(1);

    change(item, { approvalState: 'APPROVED' });
    await sync();
    expect(await runIn(item, 'completed')).toMatchObject({ overdue: false });
  });
});

describe('those whose turn it is in a run (RUN-04, D61)', () => {
  it('pauses a run, which then starts nothing new, and resumes it', async () => {
    const id = await project();
    standIn.answers.set('review', 'accepted');
    const item = await readyRequirement(id);
    await sync();
    const run = await runIn(item, 'awaiting-step');
    const [execution] = await until(async () => {
      const all = await executions(run);
      return all[0]?.state === 'waiting' && all;
    }, 'the step to be handed over');

    expect((await steer(run, 'pause')).data.status).toBe('paused');
    expect(await refused(steer(run, 'pause'))).toEqual({
      status: 409,
      message: 'The run is already paused.',
    });
    // The step that was running finishes, and its result is kept.
    await reportStepResult(execution.id, reviewed('development'));
    change(item, { approvalState: 'APPROVED' });
    await sync();
    expect((await runsOf(item))[0]?.status).toBe('paused');
    expect(await history(run)).not.toContain('gate.opened');

    // Resumed, the run opens the gate, finds the approval, and goes on.
    await steer(run, 'resume');
    await runIn(item, 'awaiting-start', 'design');
    const audits = await rows(
      `SELECT action, actorId FROM ecf_AuditEvents
        WHERE subjectId = '${run.ID}' AND action IN ('run.paused', 'run.resumed') ORDER BY sequence`,
    );
    expect(audits).toEqual([
      { action: 'run.paused', actorid: 'requirement-engineer' },
      { action: 'run.resumed', actorid: 'requirement-engineer' },
    ]);
  });

  it('gives a transition up that fails every time, with the error as the reason, and handles the others', async () => {
    const id = await project();
    const item = await readyRequirement(id);
    // A change whose value nobody can read: looking at it fails, every time.
    await rows(
      `INSERT INTO ecf_WorkItemTransitions (ID, kind, workItem, project_ID, field, fromValue, toValue, origin, changedAt, detectedAt)
       VALUES ('00000000-0000-4000-9000-00000000dead', 'task', '${item.id}', '${id}', 'status', 'null', 'no value', 'external', '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z')`,
    );
    const broken = async () =>
      (
        await rows(
          `SELECT attempts, handledAt, outcome, reason FROM ecf_WorkItemTransitions WHERE ID = '00000000-0000-4000-9000-00000000dead'`,
        )
      )[0];
    // It holds up no other: the requirement starts its run at the first look.
    await sync();
    await runIn(item, 'awaiting-decision');
    expect(await broken()).toMatchObject({ attempts: 1, handledat: null });
    for (let attempt = 2; attempt <= 9; attempt += 1) {
      expect(await handleTransitions(port)).toMatchObject({ failed: 1 });
    }
    expect(await broken()).toMatchObject({ attempts: 9, handledat: null });
    expect(await handleTransitions(port)).toMatchObject({ failed: 1 });
    const given = await broken();
    expect(given).toMatchObject({ attempts: 10, outcome: 'ignored' });
    expect(given.handledat).not.toBeNull();
    expect(given.reason).toMatch(/^Given up after 10 attempts\. The last error: .*JSON/);
    // It is looked at no more.
    expect(await handleTransitions(port)).toEqual({
      started: 0,
      decided: 0,
      ignored: 0,
      failed: 0,
    });
  });

  it('starts no stage and retries no step while a run is paused, and says so', async () => {
    const id = await project();
    const item = await readyRequirement(id);
    await sync();
    change(item, { approvalState: 'APPROVED' });
    await sync();
    const run = await runIn(item, 'awaiting-start', 'design');
    await steer(run, 'pause', 'developer');
    expect(await refused(steer(run, 'startStage'))).toEqual({
      status: 409,
      message: 'The run is paused. Resume it first.',
    });
    expect(await history(run)).not.toContain('stage.started');
    await steer(run, 'resume', 'developer');
    await steer(run, 'startStage');
    expect(await history(run)).toContain('stage.started');

    // The same for a step that failed.
    standIn.answers.set('review', { outcome: 'failed', reason: 'The model was not reached.' });
    const second = await readyRequirement(id);
    await sync();
    const failed = await runIn(second, 'failed');
    await steer(failed, 'pause');
    expect(await refused(steer(failed, 'retry'))).toEqual({
      status: 409,
      message: 'The run is paused. Resume it first.',
    });
    expect(await executions(failed)).toHaveLength(1);
    standIn.answers.delete('review');
    await steer(failed, 'resume');
    await steer(failed, 'retry');
    await runIn(second, 'awaiting-decision');
  });

  it('takes no transport request for a run that has ended', async () => {
    const id = await project();
    const item = await readyRequirement(id);
    await sync();
    const run = await runIn(item, 'awaiting-decision');
    await steer(run, 'cancel');
    expect(
      await refused(
        POST(`${RUNS}/Runs(${run.ID})/nameTransport`, { request: 'DEVK900001' }, as('developer')),
      ),
    ).toEqual({ status: 409, message: 'The run has ended.' });
    expect(
      await rows(`SELECT 1 FROM ecf_WorkItemTransports WHERE workItem = '${item.id}'`),
    ).toEqual([]);
  });

  it('cancels a run: the running step no longer counts', async () => {
    const id = await project();
    standIn.answers.set('review', 'accepted');
    const item = await readyRequirement(id);
    await sync();
    const run = await runIn(item, 'awaiting-step');
    const [execution] = await until(async () => {
      const all = await executions(run);
      return all[0]?.state === 'waiting' && all;
    }, 'the step to be handed over');

    const { data } = await steer(run, 'cancel');
    expect(data).toMatchObject({ status: 'stopped', endReason: 'cancelled' });
    expect((await executions(run))[0]).toMatchObject({
      state: 'withdrawn',
      reason: 'The run ended before the step did.',
    });
    const late = await reportStepResult(execution.id, reviewed('development'));
    expect(late.taken).toBe(false);
    expect(await refused(steer(run, 'cancel'))).toEqual({
      status: 409,
      message: 'The run has ended.',
    });
  });

  it('starts a run by hand for a work item that was in its state before (TPL-05)', async () => {
    const id = await project(null);
    const item = requirement(id, { approvalState: 'READY_4_APPR' });
    port.put(item);
    await sync();
    const body = { kind: 'task', workItem: item.id };
    expect(await refused(POST(`${RUNS}/start`, body, as('developer')))).toEqual({
      status: 409,
      message: 'No template is active for this work item.',
    });
    await POST(
      '/odata/v4/template/activate',
      { project: id, template: 'approval-only' },
      as('process-admin'),
    );

    expect(await refused(POST(`${RUNS}/start`, body, as('viewer')))).toMatchObject({ status: 403 });
    const { data } = await POST(`${RUNS}/start`, body, as('requirement-engineer'));
    expect(data).toMatchObject({
      status: 'awaiting-decision',
      stage: 'approval',
      startedBy: 'requirement-engineer',
    });
    expect(await refused(POST(`${RUNS}/start`, body, as('developer')))).toEqual({
      status: 409,
      message: 'A run is already active for this work item.',
    });
    expect(
      await refused(
        POST(`${RUNS}/start`, { kind: 'task', workItem: crypto.randomUUID() }, as('developer')),
      ),
    ).toMatchObject({ status: 404 });
    expect(
      await refused(
        POST(`${RUNS}/start`, { kind: 'document', workItem: item.id }, as('developer')),
      ),
    ).toMatchObject({ status: 400 });
  });

  it('does not start a run by hand for a work item that is rejected in Cloud ALM: it would stop at its approval', async () => {
    const id = await project('abap-feature');
    const item = requirement(id, { approvalState: 'READY_4_APPR' });
    port.put(item);
    await sync();
    const [started] = await runsOf(item);
    if (started) await steer(started, 'cancel');
    const body = { kind: 'task', workItem: item.id };
    // Rejected a moment ago: ECF has not read it yet, and asks Cloud ALM before it starts.
    change(item, { approvalState: 'REJECTED' });
    standIn.reset();
    expect(await refused(POST(`${RUNS}/start`, body, as('developer')))).toEqual({
      status: 409,
      message:
        'The work item is rejected in Cloud ALM (approvalState is REJECTED): a run would stop at the approval of its stage "requirement-review". Take the rejection back in Cloud ALM, then start the run.',
    });
    // No run, and no step that a model would have been paid for.
    expect((await runsOf(item)).filter((run) => run.status !== 'stopped')).toEqual([]);
    expect(standIn.steps).toEqual([]);

    // Where Cloud ALM does not answer, what ECF read last counts: it is rejected there as well.
    await sync();
    const read = port.readDetail.bind(port);
    port.readDetail = async () => {
      throw new Error('Cloud ALM did not answer in time.');
    };
    try {
      expect(await refused(POST(`${RUNS}/start`, body, as('developer')))).toMatchObject({
        status: 409,
        message: expect.stringContaining('is rejected in Cloud ALM'),
      });
    } finally {
      port.readDetail = read;
    }

    // Taken back, the run starts; an approved work item starts one as before.
    change(item, { approvalState: 'READY_4_APPR' });
    const { data } = await POST(`${RUNS}/start`, body, as('developer'));
    expect(data).toMatchObject({ stage: 'requirement-review', startedBy: 'developer' });
  });

  it('are the only ones who steer; everyone with a role reads', async () => {
    const id = await project('approval-only');
    const item = await readyRequirement(id);
    await sync();
    const run = await runIn(item, 'awaiting-decision');
    for (const user of ['viewer', 'reviewer', 'process-admin', 'system-admin', 'auditor']) {
      const { data } = await GET(`${RUNS}/Runs(${run.ID})`, as(user));
      expect(data.status, user).toBe('awaiting-decision');
      // The inner state of the engine is not part of what the service shows.
      expect(data.state, user).toBeUndefined();
      expect(data.activeKey, user).toBeUndefined();
      for (const action of ['pause', 'resume', 'cancel', 'retry']) {
        expect((await refused(steer(run, action, user))).status, `${user} ${action}`).toBe(403);
      }
    }
    // The run is at the requirement: it is the requirement engineers', not the developers'.
    expect(
      (await GET(`${RUNS}/Runs(${run.ID})?$select=steeredBy,askedOf`, as('viewer'))).data,
    ).toMatchObject({ steeredBy: 'RequirementEngineer', askedOf: 'RequirementEngineer' });
    for (const action of ['pause', 'resume', 'cancel', 'retry']) {
      expect(await refused(steer(run, action, 'developer')), action).toEqual({
        status: 403,
        message: 'In the stage "approval" this needs the role RequirementEngineer.',
      });
    }
    expect((await refused(GET(`${RUNS}/Runs`, as('mallory')))).status).toBe(401);
    // Nobody decides a gate through this service.
    expect((await refused(steer(run, 'approve'))).status).toBeGreaterThanOrEqual(400);
    const expanded = await GET(
      `${RUNS}/Runs(${run.ID})?$expand=stages,steps,history,decisions`,
      as('viewer'),
    );
    expect(expanded.data.stages).toHaveLength(1);
    expect(expanded.data.history.length).toBeGreaterThan(0);
  });
});

describe('the queue', () => {
  it('is visible to system admins, without the content of its messages', async () => {
    // A message that failed and waits for its next attempt, with what it carries.
    const id = crypto.randomUUID();
    await rows(
      `INSERT INTO cds_outbox_Messages (ID, timestamp, target, msg, attempts, lastError, task)
       VALUES ('${id}', now() + interval '1 day', 'RunTasks', '{"event":"sweep","data":{"secret":"s3cret"}}', 3, 'connection refused', 'ecf-test-shown')`,
    );
    try {
      const { data } = await GET(
        `/odata/v4/admin/QueueMessages?$filter=ID eq ${id}`,
        as('system-admin'),
      );
      expect(data.value).toHaveLength(1);
      expect(data.value[0]).toMatchObject({
        ID: id,
        target: 'RunTasks',
        task: 'ecf-test-shown',
        attempts: 3,
        lastError: 'connection refused',
      });
      expect(data.value[0].msg).toBeUndefined();
      expect(JSON.stringify(data.value)).not.toContain('s3cret');
      // Nor when a request asks for the content by name.
      const asked = await refused(
        GET(`/odata/v4/admin/QueueMessages?$select=ID,msg`, as('system-admin')),
      );
      expect(asked.status).toBe(400);
    } finally {
      await rows(`DELETE FROM cds_outbox_Messages WHERE ID = '${id}'`);
    }
    expect((await refused(GET('/odata/v4/admin/QueueMessages', as('viewer')))).status).toBe(403);
  });
});
