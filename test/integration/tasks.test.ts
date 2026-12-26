/**
 * The watch over the scheduled tasks (architecture, section 7.1): a task that was being carried
 * out when its instance died, or whose instance is gone, is asked for again by another instance.
 * An instance whose queue carries out nothing any more ends, so that a new one is started. And
 * the work of a scheduled task does not run inside the queue.
 */
import cds from '@sap/cds';
import { beforeAll, describe, expect, it } from 'vitest';
import { queuedTask, scheduleTask, tasksAtWork, watchTasks } from '../../srv/tasks.ts';
import { until } from './stand-ins.ts';
import { backend } from './support.ts';

const { sql } = backend();

const row = async () =>
  (
    await sql(
      `SELECT status, timestamp > now() AS ahead FROM cds_outbox_Messages WHERE task = 'ecf-test-sweep'`,
    )
  ).rows[0] as { status: string | null; ahead: boolean } | undefined;
/** The task was carried out, and waits for its next time. */
const waiting = () =>
  until(async () => {
    const found = await row();
    return found?.status === null && found.ahead;
  }, 'the task to be carried out and planned again');

// The task every test here is about: asked for once, carried out, and planned for its next time.
// Each test then puts it into the state it is about, so that each can run alone.
beforeAll(async () => {
  await scheduleTask({
    service: 'RunTasks',
    event: 'sweep',
    every: '1h',
    name: 'ecf-test-sweep',
  });
  await waiting();
});

describe('the watch over the scheduled tasks', () => {
  it('leaves a task alone that is carried out in time', async () => {
    await sql(
      `UPDATE cds_outbox_Messages SET status = NULL, timestamp = now() + interval '1 hour' WHERE task = 'ecf-test-sweep'`,
    );
    expect(await watchTasks()).toEqual([]);
    // Nor one whose time has passed a moment ago: an instance may be at it.
    await sql(
      `UPDATE cds_outbox_Messages SET status = 'processing', timestamp = now() - interval '30 seconds' WHERE task = 'ecf-test-sweep'`,
    );
    expect(await watchTasks()).toEqual([]);
    expect(await row()).toMatchObject({ status: 'processing' });
  });

  it('asks again for a task that was being carried out when its instance died', async () => {
    // As the instance left it: marked as being carried out, never attempted, long overdue. The
    // queue does not take such a task again by itself.
    await sql(
      `UPDATE cds_outbox_Messages SET status = 'processing', lastAttemptTimestamp = NULL, timestamp = now() - interval '10 minutes' WHERE task = 'ecf-test-sweep'`,
    );
    expect(await watchTasks()).toEqual(['ecf-test-sweep']);
    // This instance carried it out, and it is planned again.
    await waiting();
    expect(await watchTasks()).toEqual([]);
  });

  it('asks again for a task that nobody carries out any more', async () => {
    // The instance that ran the task is gone: the task is due, and no instance has it in mind.
    await sql(
      `UPDATE cds_outbox_Messages SET status = NULL, timestamp = now() - interval '10 minutes' WHERE task = 'ecf-test-sweep'`,
    );
    expect(await watchTasks()).toEqual(['ecf-test-sweep']);
    await waiting();
  });

  it('starts a task afresh that the queue gave up after it had failed', async () => {
    // A database that was away for two minutes: the task failed as often as the queue tries,
    // and the queue takes it no more. Asking for it again alone does not change that.
    await sql(
      `UPDATE cds_outbox_Messages SET status = NULL, attempts = 20, lastError = 'connection refused',
              lastAttemptTimestamp = now() - interval '10 minutes', timestamp = now() - interval '10 minutes'
        WHERE task = 'ecf-test-sweep'`,
    );
    expect(await watchTasks()).toEqual(['ecf-test-sweep']);
    await waiting();
    expect(
      (
        await sql(
          `SELECT attempts, lastError FROM cds_outbox_Messages WHERE task = 'ecf-test-sweep'`,
        )
      ).rows[0],
    ).toEqual({ attempts: 0, lasterror: null });
  });

  it('asks for a task the queue no longer has', async () => {
    await sql(`DELETE FROM cds_outbox_Messages WHERE task = 'ecf-test-sweep'`);
    expect(await watchTasks()).toEqual(['ecf-test-sweep']);
    await waiting();
  });
});

describe('an instance whose queue carries out nothing any more', () => {
  const MINUTE = 60_000;
  /** The task as nobody carries it out: long overdue, whoever asks for it. */
  const overdue = async () => {
    // First as carried out, and seen so by the watch: what the tests before waited for is over.
    await sql(
      `UPDATE cds_outbox_Messages SET status = NULL, timestamp = now() + interval '1 day' WHERE task = 'ecf-test-sweep'`,
    );
    expect(await watchTasks()).toEqual([]);
    await sql(
      `UPDATE cds_outbox_Messages SET timestamp = now() - interval '10 minutes' WHERE task = 'ecf-test-sweep'`,
    );
  };
  /** A watch whose asking reaches no queue, as when the queue of the instance has stopped. */
  const watching = () => {
    const ended: string[][] = [];
    return { ended, ask: async () => {}, end: (tasks: string[]) => void ended.push(tasks) };
  };
  /** A message as the queue delivers it: the queue of this instance works. */
  const delivery = () =>
    queuedTask('test', async () => {})({ queue: { task: 'ecf-test-other' } } as object);

  it('ends when a task it asked for again was carried out by nobody for ten minutes', async () => {
    await overdue();
    const watch = watching();
    const start = Date.now();
    expect(await watchTasks(start, watch)).toEqual(['ecf-test-sweep']);
    expect(await watchTasks(start + 5 * MINUTE, watch)).toEqual(['ecf-test-sweep']);
    expect(await watchTasks(start + 10 * MINUTE - 1, watch)).toEqual(['ecf-test-sweep']);
    expect(watch.ended).toEqual([]);
    await watchTasks(start + 10 * MINUTE, watch);
    expect(watch.ended).toEqual([['ecf-test-sweep']]);
    // Said once: the ten minutes start again.
    await watchTasks(start + 11 * MINUTE, watch);
    expect(watch.ended).toHaveLength(1);
  });

  it('goes on when its queue has delivered anything in that time', async () => {
    await overdue();
    const watch = watching();
    const start = Date.now() + 60 * MINUTE;
    await watchTasks(start, watch);
    await delivery();
    // The queue works: the task is waited for from now on, for ten minutes again.
    await watchTasks(start + 10 * MINUTE, watch);
    await watchTasks(start + 20 * MINUTE - 1, watch);
    expect(watch.ended).toEqual([]);
    await watchTasks(start + 20 * MINUTE, watch);
    expect(watch.ended).toEqual([['ecf-test-sweep']]);
    // A call that does not come from the queue says nothing about the queue.
    await watchTasks(start + 21 * MINUTE, watch);
    await queuedTask('test', async () => {})({});
    await watchTasks(start + 31 * MINUTE, watch);
    expect(watch.ended).toHaveLength(2);
  });

  it('goes on when the task was carried out meanwhile, by any instance', async () => {
    await overdue();
    const watch = watching();
    const start = Date.now() + 120 * MINUTE;
    await watchTasks(start, watch);
    // Another instance carried it out: it is planned for its next time.
    await sql(
      `UPDATE cds_outbox_Messages SET timestamp = now() + interval '1 day' WHERE task = 'ecf-test-sweep'`,
    );
    expect(await watchTasks(start + 5 * MINUTE, watch)).toEqual([]);
    // Overdue again later: that is a new wait, and not the old one.
    await overdue();
    await watchTasks(start + 10 * MINUTE, watch);
    await watchTasks(start + 15 * MINUTE, watch);
    expect(watch.ended).toEqual([]);
  });

  it('goes on when the database did not answer in that time', async () => {
    await overdue();
    const watch = watching();
    const start = Date.now() + 180 * MINUTE;
    await watchTasks(start, watch);
    // The watch opens a transaction first: that is where a database that is away shows.
    const env = cds as unknown as { tx: unknown };
    const tx = env.tx;
    env.tx = () => {
      throw new Error('The database does not answer.');
    };
    let failed: Promise<string[]>;
    try {
      failed = watchTasks(start + 5 * MINUTE, watch);
    } finally {
      env.tx = tx;
    }
    await expect(failed).rejects.toThrow('The database does not answer.');
    // No queue carries anything out without the database: the wait starts again.
    await watchTasks(start + 10 * MINUTE, watch);
    await watchTasks(start + 15 * MINUTE - 1, watch);
    expect(watch.ended).toEqual([]);
  });

  it('only says so when the installation switched the restart off', async () => {
    await overdue();
    const env = cds.env as unknown as { ecf: { tasks?: Record<string, unknown> } };
    const before = env.ecf.tasks;
    env.ecf.tasks = { ...before, restartWhenStuck: false };
    const watch = watching();
    const start = Date.now() + 240 * MINUTE;
    try {
      await watchTasks(start, watch);
      await watchTasks(start + 10 * MINUTE, watch);
      expect(watch.ended).toEqual([]);
    } finally {
      if (before === undefined) delete env.ecf.tasks;
      else env.ecf.tasks = before;
    }
    // The task of the tests above is carried out again.
    expect(await watchTasks()).toEqual(['ecf-test-sweep']);
    await waiting();
    expect(await watchTasks()).toEqual([]);
  });
});

describe('the work of a scheduled task', () => {
  it('does not run in the queue, and one at a time in a process', async () => {
    let starts = 0;
    let release: () => void = () => {};
    let done = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tasks = (await cds.connect.to('RunTasks')) as unknown as {
      on(event: string, handler: (message: object) => Promise<void>): void;
      schedule(
        event: string,
        data: object,
      ): { every(interval: string): { as(name: string): Promise<unknown> } };
    };
    tasks.on(
      'slowWork',
      queuedTask('slowWork', async () => {
        starts += 1;
        await done;
      }),
    );
    const planned = async () =>
      (
        await sql(
          `SELECT status, timestamp FROM cds_outbox_Messages WHERE task = 'ecf-test-slow-work'`,
        )
      ).rows[0] as { status: string | null; timestamp: string } | undefined;
    try {
      await tasks.schedule('slowWork', {}).every('1s').as('ecf-test-slow-work');
      await until(async () => starts === 1, 'the work to start');
      expect(tasksAtWork()).toEqual(['slowWork']);
      // The work goes on, and the queue is done with the message: the next time is planned.
      const first = await until(async () => {
        const row = await planned();
        return row?.status === null && row;
      }, 'the task to be planned again while its work goes on');
      // The task comes again while the work goes on, and is left out.
      await until(async () => {
        const row = await planned();
        return row?.status === null && row.timestamp > first.timestamp;
      }, 'the task to come again');
      expect(starts).toBe(1);
      // The work has ended: at its next time the task starts it again.
      release();
      done = new Promise<void>((resolve) => {
        release = resolve;
      });
      await until(async () => starts === 2, 'the work to start again');
    } finally {
      await sql(`DELETE FROM cds_outbox_Messages WHERE task = 'ecf-test-slow-work'`);
      release();
    }
    await until(async () => tasksAtWork().length === 0, 'the work to end');
  });

  it('is waited for when the call does not come from the queue, or is no repeated task', async () => {
    let finished = 0;
    const task = queuedTask('test', async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      finished += 1;
    });
    await task({});
    expect(finished).toBe(1);
    // A step to dispatch comes from the queue once.
    await task({ queue: { task: 'ecf-dispatch-1' } } as object);
    expect(finished).toBe(2);
  });
});
