/**
 * The scheduled work of the backend, and the watch that keeps it going when an instance dies
 * (architecture, section 7.1).
 *
 * Every instance asks the queue for the same named tasks; the queue keeps one of each and runs it
 * on one instance. Which one is in the memory of that instance: the others look for due tasks at
 * start-up and once an hour. And a task that was being carried out when its instance died stays
 * marked as being carried out; the queue takes such a task again only when someone asks for it
 * again. So after the death of the instance that ran the tasks, the others would read nothing
 * and sweep nothing until an instance is started.
 *
 * The watch makes up for that. Every instance looks at intervals at the tasks ECF asked for, and
 * asks again for one that is long overdue. One that the queue gave up after it had failed some
 * times is started afresh then, with its failures forgotten; the log says so. Asking again makes the task processable, and the
 * instance that asked carries it out. A task that is only slow is then carried out twice at the
 * same time: every task of ECF is written for that.
 */
import cds from '@sap/cds';

const LOG = cds.log('ecf');
const MESSAGES = 'cds.outbox.Messages';

export interface ScheduledTask {
  /** The service that carries the task out, and its event there. */
  service: string;
  event: string;
  /** How often, as the queue reads it: `30s`, `1min`, `24h`. */
  every: string;
  /** The name under which the queue keeps one task for all instances. */
  name: string;
}

interface Settings {
  /** How often an instance looks at the tasks. `false` switches the watch off. */
  watchEvery?: string | false;
  /** How long after its time a task may not have been carried out, in seconds. */
  overdueAfterSeconds?: number;
}
const settings = (): Settings => (cds.env as { ecf?: { tasks?: Settings } }).ecf?.tasks ?? {};

/** A service of the backend as far as its tasks are scheduled. */
interface Scheduling {
  schedule(
    event: string,
    data: object,
  ): { every(interval: string): { as(name: string): Promise<unknown> } };
}

const asked = new Map<string, ScheduledTask>();
let watch: NodeJS.Timeout | undefined;

async function ask(task: ScheduledTask): Promise<void> {
  const service = (await cds.connect.to(task.service)) as unknown as Scheduling;
  await service.schedule(task.event, {}).every(task.every).as(task.name);
}

/** Asks the queue for a task, and has it watched from now on. */
export async function scheduleTask(task: ScheduledTask): Promise<void> {
  await ask(task);
  asked.set(task.name, task);
  const every = settings().watchEvery ?? '30s';
  if (watch !== undefined || every === false) return;
  watch = setInterval(() => {
    watchTasks().catch((error) =>
      LOG.warn('the scheduled tasks could not be watched', { reason: (error as Error).message }),
    );
  }, cds.utils.ms4(every));
  watch.unref();
  cds.once('shutdown', () => clearInterval(watch));
}

/**
 * Asks again for every task of this instance that is overdue: not carried out although its time
 * has long passed, because the instance that ran it is gone.
 *
 * @returns The names of the tasks asked for again.
 */
export async function watchTasks(now = Date.now()): Promise<string[]> {
  if (asked.size === 0) return [];
  const { SELECT } = cds.ql;
  const rows = (await cds.tx(() =>
    SELECT.from(MESSAGES)
      .columns('task', 'timestamp', 'attempts', 'lastError')
      .where({ task: { in: [...asked.keys()] } }),
  )) as { task: string; timestamp: string; attempts: number | null; lastError: string | null }[];
  const due = new Map(rows.map((row) => [row.task, new Date(row.timestamp).getTime()]));
  const failed = new Map(
    rows.filter((row) => (row.attempts ?? 0) > 0).map((row) => [row.task, row]),
  );
  const seconds = settings().overdueAfterSeconds;
  const grace = typeof seconds === 'number' && seconds > 0 ? seconds * 1000 : 120_000;
  const again: string[] = [];
  for (const task of asked.values()) {
    const at = due.get(task.name);
    // A task the queue no longer has is asked for as well.
    if (at !== undefined && at >= now - grace) continue;
    // The queue counts the failures of a task and takes it no more after some of them; asking
    // again does not change that count. A scheduled task that was given up would never be
    // carried out again, whatever the watch asks. So an overdue task starts afresh: first the
    // count, then the asking, which is what makes the queue look at the task.
    const before = failed.get(task.name);
    if (before) {
      await cds.tx(() =>
        cds.ql.UPDATE.entity(MESSAGES)
          .set({ attempts: 0, lastError: null, lastAttemptTimestamp: null })
          .where({ task: task.name }),
      );
      LOG.error('a scheduled task had failed and is started afresh', {
        task: task.name,
        failures: before.attempts,
        lastError: (before.lastError ?? '').replace(/\s+/g, ' ').slice(0, 300),
      });
    }
    await ask(task);
    again.push(task.name);
  }
  if (again.length > 0) LOG.warn('asked again for scheduled tasks that were overdue', { again });
  return again;
}

/** What CAP offers to run code in a context of its own, as far as it is used here. */
interface Contexts {
  EventContext: new (properties: object) => object;
  User: { privileged: object };
  _with<T>(context: object, work: () => Promise<T>): Promise<T>;
}

/**
 * The handler of a queued task of ECF.
 *
 * The queue carries out a handler inside the transaction of its message. Whatever joins the
 * transaction it finds, a change of a run or an entry of the audit record, would then be held
 * until the whole task is done: the locks on runs and on the audit record for as long as a
 * reading of all pull requests takes, with every decision of that minute rolled back by the
 * first statement that fails. So the work runs in a context without a transaction, and each
 * change commits in one of its own, as it does when a test calls the work directly.
 *
 * Nothing is thrown at the queue either. It counts failures and gives a task up after some; a
 * scheduled task that was given up is not carried out again (see the watch above). Every task
 * of ECF runs again at its next time, or is found by the sweep.
 */
export function queuedTask<M>(
  name: string,
  work: (message: M) => Promise<void>,
): (message: M) => Promise<void> {
  const contexts = cds as unknown as Contexts;
  return async (message) => {
    const tenant = (cds.context as { tenant?: string } | undefined)?.tenant;
    const own = new contexts.EventContext({
      user: contexts.User.privileged,
      ...(tenant === undefined ? {} : { tenant }),
    });
    try {
      await contexts._with(own, () => work(message));
    } catch (error) {
      LOG.error('a queued task failed', {
        task: name,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  };
}
