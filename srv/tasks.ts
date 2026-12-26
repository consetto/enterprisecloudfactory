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
 * times is started afresh then, with its failures forgotten; the log says so. Asking again makes
 * the task processable, and the instance that asked carries it out.
 *
 * The queue of an instance takes some messages at a time and waits for all of them before it
 * takes the next. So the work of a scheduled task does not run inside the queue (see
 * `queuedTask`): a reading that takes minutes would keep the steps waiting that were asked for
 * in the meantime, and the task itself would look overdue to the other instances.
 *
 * And the queue of an instance can stop for good: when the database fails at the wrong moment,
 * the queue keeps what it was at marked as being at work in its memory, and takes nothing any
 * more until the process is started again. The watch sees that too: a task this instance asked
 * for again and again that nobody carries out, while the database answers and the queue of this
 * instance delivers nothing. Then the instance ends, and the platform starts a new one.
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
  /**
   * Whether an instance ends when its queue carries out nothing any more, so that the platform
   * starts a new one. `false` leaves it running, with an error in the log.
   */
  restartWhenStuck?: boolean;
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

/** A queue that carried out nothing for this long, asked again and again, is taken for stuck. */
const STUCK_AFTER_MS = 10 * 60_000;
/** How many messages the queue of this instance has delivered to a task of ECF. */
let delivered = 0;
/**
 * The tasks this instance asked for again and has not seen carried out since: from when, and
 * what the queue of this instance had delivered by then.
 */
const waitedFor = new Map<string, { since: number; delivered: number }>();

/** What the watch does besides reading: a test replaces it. */
export interface Watching {
  /** Asks the queue for a task again. */
  ask?: (task: ScheduledTask) => Promise<void>;
  /** Ends the process, with the tasks nobody carried out. */
  end?: (tasks: string[]) => void;
}

/** Ends the process as an orderly stop does, and for certain. */
function endProcess(): void {
  process.exitCode = 1;
  const shutdown = (cds as unknown as { shutdown?: () => Promise<void> }).shutdown;
  // What an instance does when it is stopped comes first: it lets go of the steps it runs.
  setTimeout(() => process.exit(1), 5000).unref();
  if (typeof shutdown === 'function') void shutdown();
  else process.exit(1);
}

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
 * And ends the process when asking again has not helped for ten minutes: see `stuck`.
 *
 * @returns The names of the tasks asked for again.
 */
export async function watchTasks(now = Date.now(), watching: Watching = {}): Promise<string[]> {
  if (asked.size === 0) return [];
  const { SELECT } = cds.ql;
  let rows: {
    task: string;
    timestamp: string;
    attempts: number | null;
    lastError: string | null;
  }[];
  try {
    rows = (await cds.tx(() =>
      SELECT.from(MESSAGES)
        .columns('task', 'timestamp', 'attempts', 'lastError')
        .where({ task: { in: [...asked.keys()] } }),
    )) as typeof rows;
  } catch (error) {
    // Without the database no queue carries anything out: what was waited for starts afresh.
    waitedFor.clear();
    throw error;
  }
  const due = new Map(rows.map((row) => [row.task, new Date(row.timestamp).getTime()]));
  const failed = new Map(
    rows.filter((row) => (row.attempts ?? 0) > 0).map((row) => [row.task, row]),
  );
  const seconds = settings().overdueAfterSeconds;
  const grace = typeof seconds === 'number' && seconds > 0 ? seconds * 1000 : 120_000;
  const again: string[] = [];
  for (const task of asked.values()) {
    const at = due.get(task.name);
    // Planned for a time to come: the task was carried out, by this instance or another.
    if (at !== undefined && at > now) waitedFor.delete(task.name);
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
    // Counted before the asking: the queue may deliver the task while the asking still returns.
    const beforeAsking = delivered;
    await (watching.ask ?? ask)(task);
    again.push(task.name);
    if (!waitedFor.has(task.name)) {
      waitedFor.set(task.name, { since: now, delivered: beforeAsking });
    }
  }
  if (again.length > 0) LOG.warn('asked again for scheduled tasks that were overdue', { again });
  const given = stuck(now);
  if (given.length > 0) {
    const restart = settings().restartWhenStuck !== false;
    LOG.error(
      restart
        ? 'the queue of this instance carries out no task any more: the instance ends, so that a new one is started'
        : 'the queue of this instance carries out no task any more: start the instance again (ecf.tasks.restartWhenStuck is off)',
      { tasks: given, minutes: STUCK_AFTER_MS / 60_000 },
    );
    // Said once: what is waited for is counted from now on again.
    waitedFor.clear();
    if (restart) (watching.end ?? endProcess)(given);
  }
  return again;
}

/**
 * The tasks that show that the queue of this instance has stopped for good.
 *
 * A task this instance asked for again is carried out by it within seconds: asking is what makes
 * its queue look. One that was asked for ten minutes ago and has never been seen planned for its
 * next time since, by any instance, is not slow: its work does not run in the queue, and a queue
 * that works plans the next time at once. To be sure, the queue of this instance must also have
 * delivered nothing at all in that time, no task and no step. The database answers: the watch
 * has just read from it, and what was waited for is forgotten whenever it does not.
 */
function stuck(now: number): string[] {
  const names: string[] = [];
  for (const [name, waited] of waitedFor) {
    if (waited.delivered !== delivered) {
      // The queue of this instance works. The task is waited for from now.
      waitedFor.set(name, { since: now, delivered });
    } else if (now - waited.since >= STUCK_AFTER_MS) {
      names.push(name);
    }
  }
  return names;
}

/** What CAP offers to run code in a context of its own, as far as it is used here. */
interface Contexts {
  EventContext: new (properties: object) => object;
  User: { privileged: object };
  _with<T>(context: object, work: () => Promise<T>): Promise<T>;
}

/** What the queue says about a message it delivers, as far as it is read here. */
interface Queued {
  queue?: { task?: string; every?: unknown };
}

/** The recurring tasks whose work is going on in this process, by the name of the handler. */
const atWork = new Set<string>();

/** The names of the recurring tasks whose work is going on in this process. */
export function tasksAtWork(): string[] {
  return [...atWork];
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
 *
 * A task the queue repeats is only started here: the handler returns, and the work goes on by
 * itself. The queue takes some messages at a time and waits for all of them; work of minutes
 * would hold back every step asked for meanwhile. The queue plans the next time at once, so the
 * task comes again while its work may still go on: it is then left out, one at a time in a
 * process. Work that ends with the process is done again at the next time, as after any stop.
 * Anything else, a step to dispatch or a call that is not from the queue, is waited for.
 */
export function queuedTask<M>(
  name: string,
  work: (message: M) => Promise<void>,
): (message: M) => Promise<void> {
  const contexts = cds as unknown as Contexts;
  return async (message) => {
    const queue = (message as Queued | undefined)?.queue;
    // A message the queue delivered: the queue of this instance works (see the watch).
    if (queue !== undefined) delivered += 1;
    const tenant = (cds.context as { tenant?: string } | undefined)?.tenant;
    const own = new contexts.EventContext({
      user: contexts.User.privileged,
      ...(tenant === undefined ? {} : { tenant }),
    });
    const carryOut = async () => {
      try {
        await contexts._with(own, () => work(message));
      } catch (error) {
        LOG.error('a queued task failed', {
          task: name,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    };
    if (queue?.every === undefined) return carryOut();
    if (atWork.has(name)) {
      LOG.debug('a scheduled task is still at work and is left out this time', { task: name });
      return;
    }
    atWork.add(name);
    void carryOut().finally(() => atWork.delete(name));
  };
}
