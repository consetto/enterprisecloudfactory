/**
 * The watch over the scheduled tasks (architecture, section 7.1): a task that was being carried
 * out when its instance died, or whose instance is gone, is asked for again by another instance.
 */
import { describe, expect, it } from 'vitest';
import { scheduleTask, watchTasks } from '../../srv/tasks.ts';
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

describe('the watch over the scheduled tasks', () => {
  it('leaves a task alone that is carried out in time', async () => {
    await scheduleTask({
      service: 'RunTasks',
      event: 'sweep',
      every: '1h',
      name: 'ecf-test-sweep',
    });
    await waiting();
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
