/**
 * Notifications in the UI (requirements D58, RUN-06; architecture, section 7.17 and section
 * 11, point 103): what a person should know of without looking for it. They are not kept as
 * records: each is read from the state of a run when it is asked for, and is gone when the run
 * has moved on. ECF only keeps what a person has seen, so that the bell counts what is new.
 */
import cds from '@sap/cds';
import { forPerson } from './run-views.ts';
import type { Token } from './settings.ts';
import { readApart, settingsOf } from './settings.ts';

const SEEN = 'ecf.NotificationsSeen';

/** `waiting`: something is asked of me. `failed`: a run I answer for failed. `due`: a time limit is close. */
export const NOTIFICATION_KINDS = ['waiting', 'failed', 'due'] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

/** A time limit counts as close this long before it ends. */
const DUE_SOON_MS = 48 * 60 * 60 * 1000;
/** The most runs the bell is told of at once. */
const MOST = 100;

export interface Notification {
  run: string;
  kind: NotificationKind;
  displayId: string;
  title: string | null;
  /** What is asked, or what happened, in the words of the lists of runs. */
  text: string | null;
  detail: string | null;
  /** Since when: when the run last moved, or for a time limit, when it ends. */
  since: string | null;
  dueAt: string | null;
  /** Whether the time limit has passed. */
  overdue: boolean;
  seen: boolean;
}

/** The notifications of a person now, the newest first, without those they switched off. */
export async function notificationsOf(
  service: cds.ApplicationService,
  user: cds.User,
  now = Date.now(),
): Promise<Notification[]> {
  const { SELECT } = cds.ql;
  const settings = await settingsOf(user.id);
  const wanted = NOTIFICATION_KINDS.filter((kind) => settings.notify[kind]);
  if (wanted.length === 0) return [];
  // The runs that wait for this person, read as the lists show them.
  const query = SELECT.from('RunService.Runs');
  (query as unknown as { SELECT: { where: Token[] } }).SELECT.where = [
    { ref: ['waiting'] },
    '=',
    { val: true },
    'and',
    forPerson(user),
  ];
  // The longest waiting first cut off: a person with more than this has a work list to go to.
  query.orderBy('since desc').limit(MOST);
  const runs = await readApart<Record<string, unknown>[]>(service, query);
  if (runs.length === 0) return [];
  const seen = (await cds.tx(() =>
    SELECT.from(SEEN).where({ user: user.id, run: { in: runs.map((run) => run.ID as string) } }),
  )) as { run: string; kind: string; since: string | null }[];
  const seenAt = new Map(seen.map((row) => [`${row.run}:${row.kind}`, row.since]));

  const out: Notification[] = [];
  const text = (value: unknown) => (typeof value === 'string' ? value : null);
  for (const run of runs) {
    const base = {
      run: run.ID as string,
      displayId: run.displayId as string,
      title: text(run.title),
      detail: text(run.detail),
      dueAt: text(run.dueAt),
    };
    const add = (kind: NotificationKind, since: string | null, more: Partial<Notification>) => {
      if (!wanted.includes(kind)) return;
      out.push({
        ...base,
        kind,
        text: text(run.asked),
        since,
        overdue: false,
        // Seen is what was seen in this state: a run that comes back to it is new again.
        seen: seenAt.has(`${base.run}:${kind}`) && seenAt.get(`${base.run}:${kind}`) === since,
        ...more,
      });
    };
    add(run.status === 'failed' ? 'failed' : 'waiting', text(run.since), {});
    const due = base.dueAt === null ? Number.NaN : Date.parse(base.dueAt);
    if (run.status !== 'failed' && (run.overdue === true || due - now < DUE_SOON_MS)) {
      add('due', base.dueAt, { overdue: run.overdue === true || due <= now });
    }
  }
  return out.sort((a, b) => (b.since ?? '').localeCompare(a.since ?? ''));
}

/** Notes that the person has seen what is there now. */
export async function markNotificationsSeen(
  service: cds.ApplicationService,
  user: cds.User,
): Promise<number> {
  const open = (await notificationsOf(service, user)).filter((entry) => !entry.seen);
  if (open.length === 0) return 0;
  const at = new Date().toISOString();
  await cds.tx(() =>
    cds.ql.UPSERT.into(SEEN).entries(
      open.map((entry) => ({
        user: user.id,
        run: entry.run,
        kind: entry.kind,
        since: entry.since,
        seenAt: at,
      })),
    ),
  );
  return open.length;
}
