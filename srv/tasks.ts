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
 * asks again for one that is long overdue. Asking again makes the task processable, and the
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
      .columns('task', 'timestamp')
      .where({ task: { in: [...asked.keys()] } }),
  )) as { task: string; timestamp: string }[];
  const due = new Map(rows.map((row) => [row.task, new Date(row.timestamp).getTime()]));
  const seconds = settings().overdueAfterSeconds;
  const grace = typeof seconds === 'number' && seconds > 0 ? seconds * 1000 : 120_000;
  const again: string[] = [];
  for (const task of asked.values()) {
    const at = due.get(task.name);
    // A task the queue no longer has is asked for as well.
    if (at !== undefined && at >= now - grace) continue;
    await ask(task);
    again.push(task.name);
  }
  if (again.length > 0) LOG.warn('asked again for scheduled tasks that were overdue', { again });
  return again;
}
