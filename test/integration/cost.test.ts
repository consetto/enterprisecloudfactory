/**
 * What a whole run may cost, and what the switch that stops all agents does to jobs that run
 * (requirement AI-11).
 */
import type { Step, WorkItem } from '@ecf/core';
import cds from '@sap/cds';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  setGitProvider,
  setStepExecutor,
  setTemplateSource,
  setWorkItemPort,
} from '../../srv/ports.ts';
import { refusedForCost } from '../../srv/runs/cost.ts';
import { handleTransitions } from '../../srv/runs/transitions.ts';
import { FakeWorkItems } from './fake-work-items.ts';
import { MemoryGit, REPOSITORY } from './memory-git.ts';
import { MemoryTemplates, readProjects, StandIn, until } from './stand-ins.ts';
import { as, backend } from './support.ts';

/** Two agent steps that may cost 2.00 each. With a limit, a run may cost 3.00. */
const template = (id: string, limit: string) => `schema: ecf/template/v1
id: ${id}
name: Cost
${limit}start:
  workItem: requirement
  when: { field: tags, becomes: ecf-${id} }
stages:
  - id: review
    steps:
      - id: first
        type: agent
        mode: review
        runs: backend
        role: roles/reviewer.md
        result: code-review
        limits: { time: 10m, cost: 2.00 }
      - id: second
        type: agent
        mode: review
        runs: backend
        role: roles/reviewer.md
        result: code-review
        limits: { time: 10m, cost: 2.00 }
    gate:
      onReject: { returnTo: review, after: commit }
`;

const port = new FakeWorkItems();
const git = new MemoryGit({});
const templates = new MemoryTemplates();
const agent = new StandIn();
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
  detail: string | null;
  costSpent: number | null;
  costText: string | null;
  costLimitNow: number | null;
  canRaiseCost: boolean | null;
}
const read = async (id: string, user: string) =>
  (await GET(`${RUNS}/Runs(${id})`, as(user))).data as Run;

const refused = async (request: Promise<unknown>) => {
  try {
    await request;
    return { status: 200, message: '' };
  } catch (error) {
    const response = (
      error as { response?: { status: number; data?: { error?: { message?: string } } } }
    ).response;
    return { status: response?.status ?? 0, message: response?.data?.error?.message ?? '' };
  }
};

/** Notes that a call of an agent cost something, as an executor does after its call. */
const spend = (run: string, step: string, cost: number, outcome = 'answered') =>
  sql(
    `INSERT INTO ecf_AgentInvocations (ID, run_ID, stage, round, step, attempt, product, model, endpoint, instructionsHash, inputsHash, inputs, outcome, cost, costLimit, startedAt, endedAt)
     VALUES (gen_random_uuid(), '${run}', 'review', 1, '${step}', 1, 'Claude', 'claude-opus-5-5', 'https://api.anthropic.com', 'x', 'x', 'sections', '${outcome}', ${cost}, 2, now(), now())`,
  );

let counter = 0;
/** Starts a run of a template in a project of its own, and waits until it rests. */
async function start(id: string, limit: string, status: string) {
  counter += 1;
  const projectId = `00000000-0000-0000-0015-${String(counter).padStart(12, '0')}`;
  port.projects.set(projectId, { id: projectId, name: `Project ${counter}` });
  await POST(`${ADMIN}/connectProject`, { projectId }, as('system-admin'));
  templates.put(id, template(id, limit), { 'roles/reviewer.md': 'You review.' });
  const item: WorkItem = {
    kind: 'task',
    id: `${projectId.slice(0, 24)}${String(counter).padStart(4, '0')}${projectId.slice(28)}`,
    projectId,
    type: 'CALMREQU',
    displayId: `15-${counter}`,
    changedAt: `2026-12-21T10:00:${String(counter % 60).padStart(2, '0')}.000000Z`,
    fields: { title: `Cost ${counter}`, status: 'CIPREQUINP', tags: [] },
  };
  port.put(item);
  await readProjects(port, projectId);
  await POST(
    '/odata/v4/template/activate',
    { project: projectId, template: id },
    as('process-admin'),
  );
  port.put({
    ...item,
    fields: { ...item.fields, tags: [`ecf-${id}`] },
    changedAt: `2026-12-21T11:00:${String(counter % 60).padStart(2, '0')}.000000Z`,
  });
  await readProjects(port, projectId);
  await handleTransitions(port);
  return until(async () => {
    const { data } = await GET(`${RUNS}/Runs?$filter=workItem eq '${item.id}'`, as('viewer'));
    const [row] = data.value as Run[];
    return row?.status === status && row;
  }, `a run of ${item.displayId} that is ${status}`);
}

beforeEach(() => {
  agent.reset();
  templates.clear();
  setTemplateSource(templates);
  setGitProvider(git);
  setStepExecutor('agent:backend', agent);
  git.cancelled = [];
});

describe('what a whole run may cost', () => {
  it('stops an agent step that would take the run over the limit of its template, before it starts', async () => {
    // The first step costs 1.50: with the 2.00 the second may cost, 3.00 are not enough.
    agent.answers.set('first', async (request) => {
      await spend(request.run.id, 'first', 1.5);
      return { outcome: 'succeeded', checks: 'passed' };
    });
    const run = await start('limited', 'limits: { cost: 3.00 }\n', 'failed');
    expect(agent.steps).toEqual(['first']);
    const shown = await read(run.ID, 'developer');
    expect(shown.detail).toBe(
      'The run has cost 1.50 US dollars and may cost 3.00. Step "second" may cost 2.00 more, which does not fit. A process admin can raise the limit of this run; the step can be retried then.',
    );
    expect(shown).toMatchObject({
      costSpent: 1.5,
      costText: '1.50',
      costLimitNow: 3,
      canRaiseCost: false,
    });
    expect((await read(run.ID, 'process-admin')).canRaiseCost).toBe(true);
    // A job that did not say what it cost counts with its limit, and the run says "at most".
    await spend(run.ID, 'first', 2, 'no-answer');
    expect(await read(run.ID, 'viewer')).toMatchObject({
      costSpent: 3.5,
      costText: 'at most 3.50 (1.50 reported)',
    });
    const reckoned = await refused(POST(`${RUNS}/Runs(${run.ID})/retry`, {}, as('developer')));
    expect(reckoned.message).toContain('The run has cost at most 3.50 US dollars');
    await sql(
      `DELETE FROM ecf_AgentInvocations WHERE run_ID = '${run.ID}' AND outcome = 'no-answer'`,
    );
    // Retrying alone changes nothing: the retry is refused with the same reason, uses up no
    // attempt, and no agent ran.
    expect(await refused(POST(`${RUNS}/Runs(${run.ID})/retry`, {}, as('developer')))).toEqual({
      status: 409,
      message:
        'The run has cost 1.50 US dollars and may cost 3.00. Step "second" may cost 2.00 more, which does not fit. A process admin can raise the limit of this run; the step can be retried then.',
    });
    const attempts = await sql(
      `SELECT 1 FROM ecf_StepExecutions WHERE run_ID = '${run.ID}' AND step = 'second'`,
    );
    expect(attempts.rows).toHaveLength(1);
    expect((await read(run.ID, 'developer')).status).toBe('failed');
    expect(agent.steps).toEqual(['first']);
  });

  it('lets a process admin raise the limit of one run, on the record, and the step runs when retried', async () => {
    agent.answers.set('first', async (request) => {
      await spend(request.run.id, 'first', 1.5);
      return { outcome: 'succeeded', checks: 'passed' };
    });
    const run = await start('raised', 'limits: { cost: 3.00 }\n', 'failed');
    const raise = (user: string, limit: number) =>
      refused(POST(`${RUNS}/Runs(${run.ID})/raiseCostLimit`, { limit }, as(user)));
    // Not by who steers the run, and not downwards or to something that is no amount.
    for (const user of ['developer', 'requirement-engineer', 'reviewer', 'system-admin']) {
      expect((await raise(user, 10)).status, user).toBe(403);
    }
    expect(await raise('process-admin', 2)).toEqual({
      status: 409,
      message: 'The run may cost 3.00 US dollars already. A limit is raised, not lowered.',
    });
    expect((await raise('process-admin', 0)).status).toBe(400);
    expect((await raise('process-admin', 1_000_000)).status).toBe(400);
    expect((await read(run.ID, 'process-admin')).costLimitNow).toBe(3);

    expect((await raise('process-admin', 4)).status).toBe(200);
    expect(await read(run.ID, 'process-admin')).toMatchObject({ costSpent: 1.5, costLimitNow: 4 });
    const recorded = await sql(
      `SELECT actorId, details FROM ecf_AuditEvents WHERE action = 'run.cost-limit-raised'`,
    );
    expect(recorded.rows).toHaveLength(1);
    expect(recorded.rows[0].actorid ?? recorded.rows[0].actorId).toBe('process-admin');
    expect(JSON.parse(recorded.rows[0].details)).toEqual({ before: 3, after: 4, spent: 1.5 });

    await POST(`${RUNS}/Runs(${run.ID})/retry`, {}, as('developer'));
    await until(async () => agent.steps.includes('second'), 'the second step to run');
    // Another run of the same template keeps the limit of the template.
    const other = await start('raised', 'limits: { cost: 3.00 }\n', 'failed');
    expect((await read(other.ID, 'process-admin')).costLimitNow).toBe(3);
  });

  it('holds the limit of the installation for a template that names none, and no limit where neither does', async () => {
    const runs = (cds.env as unknown as { ecf: { runs: { costLimit?: number } } }).ecf.runs;
    runs.costLimit = 1;
    try {
      // The first step alone may cost more than the installation allows a run.
      const run = await start('ceiling', '', 'failed');
      expect(agent.steps).toEqual([]);
      const shown = await read(run.ID, 'process-admin');
      expect(shown.detail).toContain('The run has cost 0.00 US dollars and may cost 1.00.');
      expect(shown.costLimitNow).toBe(1);
    } finally {
      delete runs.costLimit;
    }
    agent.reset();
    agent.answers.set('first', async (request) => {
      await spend(request.run.id, 'first', 50);
      return { outcome: 'succeeded', checks: 'passed' };
    });
    // Fifty dollars after the first step, and the second runs all the same: nothing limits it.
    const open = await start('open', '', 'completed');
    expect((await read(open.ID, 'process-admin')).costLimitNow).toBeNull();
    expect(agent.steps).toEqual(['first', 'second']);
  });

  it('asks agent steps only: a check costs nothing and runs whatever the run has cost', async () => {
    const run = { ID: '00000000-0000-0000-0015-00000000ffff', costLimit: null };
    const tight = { limits: { cost: 0.01 } };
    const check = { id: 'lint', type: 'check', target: 'offline', checks: ['abaplint'] } as Step;
    const review = {
      id: 'look',
      type: 'agent',
      mode: 'review',
      runs: 'backend',
      role: 'roles/reviewer.md',
      result: 'code-review',
      limits: { time: '10m', cost: 2 },
    } as Step;
    expect(await refusedForCost(run, tight, check)).toBeUndefined();
    expect(await refusedForCost(run, tight, review)).toContain('may cost 0.01');
    // What a process admin set for the run comes before the template.
    expect(await refusedForCost({ ...run, costLimit: '5.00' }, tight, review)).toBeUndefined();
  });
});

describe('the switch that stops all agents', () => {
  it('ends the jobs in which agents work at the git provider, and leaves the jobs of unit tests', async () => {
    const repository = git.repository(REPOSITORY);
    const started = async (pipeline: string) => {
      const run = await repository.startPipeline({ pipeline, branch: 'main', inputs: {} });
      if (!run.ok) throw new Error(run.message);
      return run.id;
    };
    const agentJob = await started('ecf-agent-dispatch.yml');
    const testJob = await started('ecf-check-dispatch.yml');
    const over = await started('ecf-agent-dispatch.yml');
    const job = (key: string, kind: string, run: string, state: string) =>
      sql(
        `INSERT INTO ecf_RunnerJobs (stepKey, kind, run_ID, stage, round, step, attempt, repository, branch, target, governing, headCommit, pipeline, pipelineRun, state, startedAt, task, model, costLimit)
         VALUES ('${key}', '${kind}', gen_random_uuid(), 'implementation', 1, 'generate', 1, '${REPOSITORY}', 'ecf/x', 'main', '${'a'.repeat(40)}', '${'b'.repeat(40)}', 'ecf-agent-dispatch.yml', '${run}', '${state}', now(), 'task', 'claude-sonnet-5-5', 5)`,
      );
    await job('k-agent', 'agent', agentJob, 'started');
    await job('k-tests', 'unit-tests', testJob, 'started');
    await job('k-over', 'agent', over, 'taken');

    await POST(`${ADMIN}/stopAgents`, {}, as('system-admin'));
    try {
      expect(git.cancelled).toEqual([agentJob]);
      expect((await repository.pipelineRun(agentJob))?.conclusion).toBe('cancelled');
      expect((await repository.pipelineRun(testJob))?.state).toBe('running');
      // Asked again while the switch is set: a job that has ended is not asked for again.
      await POST(`${ADMIN}/stopAgents`, {}, as('system-admin'));
      expect(git.cancelled).toEqual([agentJob]);
    } finally {
      await POST(`${ADMIN}/allowAgents`, {}, as('system-admin'));
      await sql(`DELETE FROM ecf_RunnerJobs WHERE stepKey IN ('k-agent', 'k-tests', 'k-over')`);
    }
  });
});
