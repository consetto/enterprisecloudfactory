/**
 * What ECF's work looks like when CAP's persistent queue carries it out (architecture, section
 * 7.1). The other tests call the functions behind the queued tasks directly; these go through
 * the queue, because the queue runs a task inside the transaction of its message, and one task
 * after the other.
 */
import type { StepResult, WorkItem } from '@ecf/core';
import cds from '@sap/cds';
import { beforeEach, describe, expect, it } from 'vitest';
import { recordAuditEvent } from '../../srv/audit/audit-store.ts';
import { setGitProvider, setTemplateSource, setWorkItemPort } from '../../srv/ports.ts';
import { persistently, releaseStepsAtWork, stepsAtWork } from '../../srv/runs/steps.ts';
import { sweepRuns } from '../../srv/runs/sweep.ts';
import { handleTransitions } from '../../srv/runs/transitions.ts';
import { queuedTask } from '../../srv/tasks.ts';
import { FakeWorkItems } from './fake-work-items.ts';
import {
  FakeGit,
  installStandIn,
  MemoryTemplates,
  readProjects,
  StandIn,
  until,
} from './stand-ins.ts';
import { as, backend } from './support.ts';

const port = new FakeWorkItems();
const templates = new MemoryTemplates();
const standIn = new StandIn();
setWorkItemPort(port);
setTemplateSource(templates);
setGitProvider(new FakeGit());
const { test, sql, schema } = backend();
const { POST, GET } = test;

const RUNS = '/odata/v4/run';
const reviewed: StepResult = {
  outcome: 'succeeded',
  outputs: { verdict: 'ready', approach: 'development' },
};

let number = 0;
/** A connected project with a requirement that has just been set to Ready for Approval. */
async function requirementReady(): Promise<WorkItem> {
  number += 1;
  const projectId = `00000000-0000-0000-0009-${String(number).padStart(12, '0')}`;
  port.projects.set(projectId, { id: projectId, name: `Project ${number}` });
  await POST('/odata/v4/admin/connectProject', { projectId }, as('system-admin'));
  await POST(
    `/odata/v4/admin/Projects('${projectId}')/connectRepository`,
    { repository: FakeGit.REPOSITORY },
    as('system-admin'),
  );
  await readProjects(port, projectId);
  await POST(
    '/odata/v4/template/activate',
    { project: projectId, template: 'abap-feature' },
    as('process-admin'),
  );
  const item: WorkItem = {
    kind: 'task',
    id: `${projectId.slice(0, 24)}${String(number).padStart(4, '0')}${projectId.slice(28)}`,
    projectId,
    type: 'CALMREQU',
    displayId: `9-${number}`,
    changedAt: `2026-12-17T10:00:${String(number).padStart(2, '0')}.000000Z`,
    fields: { title: 'A requirement', status: 'OPEN', approvalState: null },
  };
  port.put(item);
  await readProjects(port, projectId);
  port.put({
    ...item,
    fields: { ...item.fields, approvalState: 'READY_4_APPR' },
    changedAt: `2026-12-17T11:00:${String(number).padStart(2, '0')}.000000Z`,
  });
  await readProjects(port, projectId);
  await handleTransitions(port);
  return item;
}

const statusOf = async (item: WorkItem) => {
  const { data } = await GET(`${RUNS}/Runs?$filter=workItem eq '${item.id}'`, as('viewer'));
  return (data.value as { status: string }[])[0]?.status;
};
const runIs = (item: WorkItem, status: string) =>
  until(
    async () => (await statusOf(item)) === status,
    `a run of ${item.displayId} that is ${status}`,
  );

/** A promise a test settles when it wants a step to end. */
function held() {
  let release: () => void = () => {};
  const done = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { done, release };
}

beforeEach(() => {
  standIn.reset();
  installStandIn(standIn);
  templates.clear();
  templates.putFixture('abap-feature');
});

describe('a step that the queue hands out', () => {
  it('commits what it writes as it goes, and not with the message of the queue', async () => {
    let seenByOthers = -1;
    let inMessage: unknown = 'not asked';
    standIn.answers.set('review', async () => {
      inMessage = (cds.context as { tx?: unknown } | undefined)?.tx;
      await recordAuditEvent({
        actor: { kind: 'system', id: 'test' },
        action: 'test.step-wrote',
        subject: { type: 'test', id: 'queue' },
        details: {},
      });
      // Another connection sees the event while the step is still at work: it is committed,
      // and the lock on the audit record is free again for everybody else.
      const found = await sql(`SELECT 1 FROM ecf_AuditEvents WHERE action = 'test.step-wrote'`);
      seenByOthers = found.rows.length;
      return reviewed;
    });
    const item = await requirementReady();
    await runIs(item, 'awaiting-decision');
    expect(inMessage).toBeUndefined();
    expect(seenByOthers).toBe(1);
  });

  it('does not hold up other steps, however long it takes', async () => {
    const slow = held();
    let slowItem: string | undefined;
    standIn.answers.set('review', async (request) => {
      if (request.run.workItem.id === slowItem) await slow.done;
      return reviewed;
    });
    const first = await requirementReady();
    slowItem = first.id;
    await until(async () => standIn.requests.length === 1, 'the slow step to start');
    // A second run starts while the first step is at work, and its step is carried out.
    const second = await requirementReady();
    try {
      await runIs(second, 'awaiting-decision');
      expect(await statusOf(first)).toBe('awaiting-step');
    } finally {
      slow.release();
    }
    await runIs(first, 'awaiting-decision');
  });
});

describe('an instance that carries out as many steps as it may', () => {
  it('leaves a further step in the queue and takes it when it has room', async () => {
    const runs = (cds.env as unknown as { ecf: { runs: Record<string, unknown> } }).ecf.runs;
    runs.parallelSteps = 1;
    runs.askAgainSeconds = 0.2;
    const slow = held();
    let slowItem: string | undefined;
    standIn.answers.set('review', async (request) => {
      if (request.run.workItem.id === slowItem) await slow.done;
      return reviewed;
    });
    try {
      const first = await requirementReady();
      slowItem = first.id;
      await until(async () => stepsAtWork() === 1, 'the slow step to be at work');
      const second = await requirementReady();
      // The second step is asked for again and again, and stays what it is: not taken, and
      // for the sweep not one that nobody took from the queue either.
      const execution = async () =>
        (
          await sql(
            `SELECT s.state, s.dispatchedAt, s.dispatches FROM ecf_StepExecutions s
               JOIN ecf_Runs r ON r.ID = s.run_ID WHERE r.workItem = '${second.id}'`,
          )
        ).rows[0] as { state: string; dispatchedat: string; dispatches: number };
      const before = await until(async () => {
        const row = await execution();
        return row?.state === 'pending' && row;
      }, 'the second step to wait');
      await until(
        async () => (await execution()).dispatchedat > before.dispatchedat,
        'the second step to be asked for again',
      );
      expect(standIn.requests).toHaveLength(1);
      expect(await sweepRuns()).toMatchObject({ redispatched: 0, lost: 0 });
      expect((await execution()).dispatches).toBe(before.dispatches);
      slow.release();
      await runIs(first, 'awaiting-decision');
      await runIs(second, 'awaiting-decision');
      expect(stepsAtWork()).toBe(0);
    } finally {
      slow.release();
      delete runs.parallelSteps;
      delete runs.askAgainSeconds;
    }
  });
});

describe('an instance at its limit with several steps waiting', () => {
  it('asks for each of them again, and none takes the place of another in the queue', async () => {
    const runs = (cds.env as unknown as { ecf: { runs: Record<string, unknown> } }).ecf.runs;
    runs.parallelSteps = 1;
    runs.askAgainSeconds = 0.2;
    const slow = held();
    let slowItem: string | undefined;
    standIn.answers.set('review', async (request) => {
      if (request.run.workItem.id === slowItem) await slow.done;
      return reviewed;
    });
    try {
      const first = await requirementReady();
      slowItem = first.id;
      await until(async () => stepsAtWork() === 1, 'the slow step to be at work');
      const waiting = [await requirementReady(), await requirementReady()];
      const execution = async (item: WorkItem) =>
        (
          await sql(
            `SELECT s.ID, s.state, s.dispatchedAt, s.dispatches FROM ecf_StepExecutions s
               JOIN ecf_Runs r ON r.ID = s.run_ID WHERE r.workItem = '${item.id}'`,
          )
        ).rows[0] as { id: string; state: string; dispatchedat: string; dispatches: number };
      const before = await Promise.all(
        waiting.map((item) =>
          until(async () => {
            const row = await execution(item);
            return row?.state === 'pending' && row;
          }, 'a further step to wait'),
        ),
      );
      // Each is asked for again more than once: with one place in the queue for all of them,
      // the one asked for last would be the only one.
      for (const round of [1, 2]) {
        const seen = await Promise.all(waiting.map(execution));
        await Promise.all(
          waiting.map((item, index) =>
            until(
              async () =>
                (await execution(item)).dispatchedat > (seen[index]?.dispatchedat as string),
              `the waiting step ${index + 1} to be asked for again, round ${round}`,
            ),
          ),
        );
      }
      expect(standIn.requests).toHaveLength(1);
      expect(await sweepRuns()).toMatchObject({ redispatched: 0, lost: 0 });
      for (const [index, item] of waiting.entries()) {
        expect((await execution(item)).dispatches).toBe(before[index]?.dispatches);
      }
      slow.release();
      for (const item of [first, ...waiting]) await runIs(item, 'awaiting-decision');
      expect(stepsAtWork()).toBe(0);
    } finally {
      slow.release();
      delete runs.parallelSteps;
      delete runs.askAgainSeconds;
    }
  });
});

describe('a step whose execution is taken from the instance that carries it out', () => {
  it('is told to stop, and its result is not waited for', async () => {
    const runs = (cds.env as unknown as { ecf: { runs: Record<string, unknown> } }).ecf.runs;
    runs.heartbeatSeconds = 0.1;
    let stopped = false;
    standIn.answers.set(
      'review',
      (request) =>
        new Promise<StepResult>(() => {
          // Never answers by itself: it works until it is told to stop.
          request.signal?.addEventListener('abort', () => {
            stopped = true;
          });
        }),
    );
    try {
      const item = await requirementReady();
      await until(async () => stepsAtWork() === 1, 'the step to be at work');
      const { data } = await GET(`${RUNS}/Runs?$filter=workItem eq '${item.id}'`, as('viewer'));
      const [run] = data.value as { ID: string }[];
      await POST(`${RUNS}/Runs(${run?.ID})/cancel`, {}, as('requirement-engineer'));
      await runIs(item, 'stopped');
      // With its next sign of life the instance sees that the execution is not its own any more.
      await until(async () => stopped && stepsAtWork() === 0, 'the step to be stopped');
    } finally {
      delete runs.heartbeatSeconds;
    }
  });
});

describe('a step whose result the database does not take at first', () => {
  it('is not carried out again: storing is tried again, with the sign of life going on', async () => {
    // The first result that is written fails in the database, as when it does not answer.
    // A sequence counts also when its transaction is rolled back.
    const counter = `"${schema}".stored_results`;
    await sql(`CREATE SEQUENCE ${counter}`);
    await sql(
      `CREATE FUNCTION "${schema}".refuse_first_result() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN
         IF NEW.state = 'succeeded' AND nextval('${counter}') = 1 THEN
           RAISE EXCEPTION 'the database does not answer (says a test)';
         END IF;
         RETURN NEW;
       END $$`,
    );
    await sql(
      `CREATE TRIGGER refuse_first_result BEFORE UPDATE ON ecf_StepExecutions
         FOR EACH ROW EXECUTE FUNCTION "${schema}".refuse_first_result()`,
    );
    try {
      const item = await requirementReady();
      await runIs(item, 'awaiting-decision');
      // Stored at the second try, and the step, an agent with its cost, ran once.
      expect((await sql(`SELECT last_value FROM ${counter}`)).rows[0]?.last_value).toBe('2');
      expect(standIn.requests).toHaveLength(1);
      const { rows } = await sql(
        `SELECT s.attempt, s.state FROM ecf_StepExecutions s
           JOIN ecf_Runs r ON r.ID = s.run_ID WHERE r.workItem = '${item.id}'`,
      );
      expect(rows).toEqual([{ attempt: 1, state: 'succeeded' }]);
      expect(await sweepRuns()).toMatchObject({ redispatched: 0, lost: 0 });
    } finally {
      await sql('DROP TRIGGER refuse_first_result ON ecf_StepExecutions');
      await sql(`DROP FUNCTION "${schema}".refuse_first_result()`);
      await sql(`DROP SEQUENCE ${counter}`);
    }
  });

  it('gives up after the last pause, with the error of the last try', async () => {
    let tries = 0;
    const always = persistently('a test', async () => {
      tries += 1;
      throw new Error(`try ${tries}`);
    }, [1, 1]);
    await expect(always).rejects.toThrow('try 3');
    tries = 0;
    const once = persistently(
      'a test',
      async () => (++tries < 2 ? Promise.reject(new Error('no')) : tries),
      [1, 1],
    );
    await expect(once).resolves.toBe(2);
  });
});

describe('an instance that is stopped while it carries out steps', () => {
  it('lets go of them, so that the next sweep has them started again at once', async () => {
    const slow = held();
    let asked = 0;
    let stopped = false;
    standIn.answers.set('review', async (request) => {
      asked += 1;
      if (asked > 1) return reviewed;
      // The first execution is the one of the instance that is stopped: it never answers.
      request.signal?.addEventListener('abort', () => {
        stopped = true;
      });
      await slow.done;
      return reviewed;
    });
    const runs = (cds.env as unknown as { ecf: { runs: Record<string, unknown> } }).ecf.runs;
    runs.heartbeatSeconds = 0.1;
    try {
      const item = await requirementReady();
      await until(async () => stepsAtWork() === 1, 'the step to be at work');
      // Alive, it is left alone by the sweep.
      expect(await sweepRuns()).toMatchObject({ lost: 0 });

      expect(await releaseStepsAtWork()).toBe(1);
      // No further sign of life is written for it, and the sweep need not wait a minute.
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(await sweepRuns()).toMatchObject({ lost: 1 });
      await runIs(item, 'awaiting-decision');
      const { rows } = await sql(
        `SELECT s.attempt, s.state FROM ecf_StepExecutions s
           JOIN ecf_Runs r ON r.ID = s.run_ID WHERE r.workItem = '${item.id}' ORDER BY s.attempt`,
      );
      expect(rows).toEqual([
        { attempt: 1, state: 'failed' },
        { attempt: 2, state: 'succeeded' },
      ]);
      // The execution that was let go is told to stop where it still runs.
      await until(async () => stopped, 'the execution that was let go to be told to stop');
      expect(await releaseStepsAtWork()).toBe(0);
    } finally {
      slow.release();
      delete runs.heartbeatSeconds;
    }
  });
});

describe('a queued task of ECF', () => {
  it('never throws at the queue, which would count the failure and give the task up', async () => {
    const task = queuedTask('test', async () => {
      throw new TypeError('A programming error.');
    });
    await expect(task({})).resolves.toBeUndefined();
  });
});
