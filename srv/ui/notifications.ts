/**
 * Notifications in the UI (requirements D58, RUN-06; architecture, section 7.17 and section
 * 11, point 103): what a person should know of without looking for it. They are not kept as
 * records: each is read from the state of a run when it is asked for, and is gone when the run
 * has moved on. ECF only keeps what a person has seen, so that the bell counts what is new.
 *
 * One kind is read from a check instead: the check of a tested feature that a later deployment
 * made outdated (COD-18; systems/outdated-checks.ts). It is gone when the feature was checked
 * again, and after some days.
 */
import { createHash } from 'node:crypto';
import { ROLE_NAMES } from '@ecf/core';
import cds from '@sap/cds';
import { type KeyWarning, keyWarnings } from '../operations/keys.ts';
import { momentOf } from '../systems/outdated-checks.ts';
import { forPerson } from './run-views.ts';
import type { Token } from './settings.ts';
import { readApart, settingsOf } from './settings.ts';

const SEEN = 'ecf.NotificationsSeen';

/** `waiting`: something is asked of me. `failed`: a run I answer for failed. `due`: a time limit is close. */
export const NOTIFICATION_KINDS = ['waiting', 'failed', 'due'] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];
/**
 * `outdated`: a deployment wrote into a transport request of a check I answer for, and the
 * feature is to be checked again. Something is asked of the person, so it goes by the switch
 * of `waiting`.
 */
export const OUTDATED = 'outdated';
/** `key`: a connection refuses the key of ECF, or a key ends soon. For system admins (RUN-16). */
export const KEY = 'key';

/** A check that went outdated is told of for this long, unless the feature is checked again. */
const OUTDATED_FOR_MS = 14 * 24 * 60 * 60 * 1000;

/** A time limit counts as close this long before it ends. */
const DUE_SOON_MS = 48 * 60 * 60 * 1000;
/** The most runs the bell is told of at once. */
const MOST = 100;

export interface Notification {
  /** The run the notification is about; for `outdated`, the run that made the check. */
  run: string;
  kind: NotificationKind | typeof OUTDATED | typeof KEY;
  /** For `outdated`: the feature, whose page says more and offers the check. */
  feature?: string;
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

/**
 * The checks of tested features that went outdated and that this person answers for: they are
 * accountable for the run that made the check, or hold the role that steers it. That is who a
 * check that waits would ask. One for each check; none for a check that a later check of the
 * feature has replaced.
 */
async function outdatedFor(
  service: cds.ApplicationService,
  user: cds.User,
  now: number,
): Promise<Omit<Notification, 'seen'>[]> {
  const { SELECT } = cds.ql;
  const checks = (await cds.tx(async () => {
    const rows = (await SELECT.from('ecf.FeatureChecks')
      .columns(
        'run_ID',
        'feature',
        'checkedAt',
        'outdatedAt',
        'outdatedBy',
        'outdatedRequest',
        'outdatedObjects',
      )
      .where({
        outdatedAt: { '>=': new Date(now - OUTDATED_FOR_MS).toISOString() },
        checkedAt: { '!=': null },
      })
      .orderBy('outdatedAt desc')
      .limit(MOST)) as {
      run_ID: string;
      feature: string;
      checkedAt: string;
      outdatedAt: string;
      outdatedBy: string;
      outdatedRequest: string;
      outdatedObjects: string | null;
    }[];
    if (rows.length === 0) return [];
    const latest = (await SELECT.from('ecf.LatestFeatureChecks')
      .columns('feature', 'checkedAt')
      .where({ feature: { in: [...new Set(rows.map((row) => row.feature))] } })) as {
      feature: string;
      checkedAt: string;
    }[];
    const holds = new Map(latest.map((row) => [row.feature, Date.parse(row.checkedAt)]));
    return rows.filter((row) => Date.parse(row.checkedAt) >= (holds.get(row.feature) ?? 0));
  })) as {
    run_ID: string;
    feature: string;
    checkedAt: string;
    outdatedAt: string;
    outdatedBy: string;
    outdatedRequest: string;
    outdatedObjects: string | null;
  }[];
  if (checks.length === 0) return [];

  // Read as the lists show the runs: a person is told only of projects they reach.
  const read = (where: Token[]) => {
    const query = SELECT.from('RunService.Runs').columns(
      'ID',
      'displayId',
      'title',
      'accountable',
      'steeredBy',
    );
    (query as unknown as { SELECT: { where: Token[] } }).SELECT.where = where;
    return readApart<Record<string, unknown>[]>(service, query);
  };
  const among = (ids: string[]): Token[] => [
    { ref: ['ID'] },
    'in',
    { list: ids.map((id) => ({ val: id })) },
  ];
  const roles = ROLE_NAMES.filter((role) => user.is(role));
  const mine: Token[] = [
    { func: 'coalesce', args: [{ ref: ['accountable'] }, { val: '' }] },
    '=',
    { val: user.id },
  ];
  if (roles.length > 0) {
    mine.push('or', { ref: ['steeredBy'] }, 'in', { list: roles.map((role) => ({ val: role })) });
  }
  const made = new Map(
    (await read([...among(checks.map((check) => check.run_ID)), 'and', { xpr: mine }])).map(
      (run) => [run.ID as string, run],
    ),
  );
  const mineOnly = checks.filter((check) => made.has(check.run_ID));
  if (mineOnly.length === 0) return [];
  const wrote = new Map(
    (await read(among([...new Set(mineOnly.map((check) => check.outdatedBy))]))).map((run) => [
      run.ID as string,
      run.displayId as string,
    ]),
  );
  return mineOnly.map((check) => {
    const run = made.get(check.run_ID) as Record<string, unknown>;
    let objects = 0;
    try {
      objects = (JSON.parse(check.outdatedObjects ?? '[]') as unknown[]).length;
    } catch {
      // Without the list the notification still says what happened.
    }
    // The run that wrote is named when the person reaches its project.
    const by = wrote.has(check.outdatedBy)
      ? `The run of ${wrote.get(check.outdatedBy)}`
      : 'A run of another project';
    return {
      run: check.run_ID,
      kind: OUTDATED,
      feature: check.feature,
      displayId: run.displayId as string,
      title: typeof run.title === 'string' ? run.title : null,
      text: 'Check the feature again',
      detail: `${by} wrote ${objects} object(s) into the transport request ${check.outdatedRequest}. The check of ${momentOf(check.checkedAt)} is outdated.`,
      since: check.outdatedAt,
      dueAt: null,
      overdue: false,
    };
  });
}

/** An id for what is told of a key: the notes of what was seen are kept by the id of a run. */
function keyId(warning: KeyWarning): string {
  const hash = createHash('sha256').update(`${warning.name}:${warning.kind}`).digest('hex');
  return hash.slice(0, 32).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

/**
 * What a system admin is told of the keys. It cannot be switched off: while a key is refused,
 * runs are held, and nobody else can help.
 */
async function keysFor(user: cds.User, now: number): Promise<Omit<Notification, 'seen'>[]> {
  if (!user.is('SystemAdmin')) return [];
  return (await keyWarnings(now)).map((warning) => ({
    run: keyId(warning),
    kind: KEY,
    displayId: 'Key',
    title: warning.label,
    text: warning.kind === 'refused' ? 'Replace the key' : 'Key ends soon',
    detail: warning.text,
    since: warning.since,
    dueAt: null,
    overdue: false,
  }));
}

/**
 * The runs that ended without a result, for the people who answered for them: one that gave up
 * after too many rounds (TPL-12), and one whose work item went away or changed (RUN-05,
 * RUN-14). Nobody looks at a run that has ended by themselves. Told of for some days, and only
 * while no later run works on the same work item.
 */
async function endedFor(
  service: cds.ApplicationService,
  user: cds.User,
  now: number,
): Promise<Omit<Notification, 'seen'>[]> {
  const { SELECT } = cds.ql;
  const ended = (await cds.tx(() =>
    SELECT.from('ecf.Runs')
      .columns(
        'ID',
        'kind',
        'workItem',
        'accountable',
        'steeredBy',
        'endedAt',
        'endDetail',
        'startedAt',
      )
      .where({
        endReason: { in: ['rework-limit', 'work-item'] },
        endedAt: { '>': new Date(now - OUTDATED_FOR_MS).toISOString() },
      })
      .orderBy('endedAt desc')
      .limit(MOST),
  )) as {
    ID: string;
    kind: string;
    workItem: string;
    accountable: string | null;
    steeredBy: string;
    endedAt: string;
    endDetail: string | null;
    startedAt: string;
  }[];
  const mine = ended.filter((run) => run.accountable === user.id || user.is(run.steeredBy));
  if (mine.length === 0) return [];
  const later = (await cds.tx(() =>
    SELECT.from('ecf.Runs')
      .columns('kind', 'workItem', 'startedAt')
      .where({ workItem: { in: mine.map((run) => run.workItem) } }),
  )) as { kind: string; workItem: string; startedAt: string }[];
  const last = mine.filter(
    (run) =>
      !later.some(
        (other) =>
          other.kind === run.kind &&
          other.workItem === run.workItem &&
          other.startedAt > run.startedAt,
      ),
  );
  if (last.length === 0) return [];
  // Read through the service: who does not reach the project of a run is not told of it.
  const shown = await readApart<{ ID: string; displayId: string; title: string | null }[]>(
    service,
    SELECT.from('RunService.Runs')
      .columns('ID', 'displayId', 'title')
      .where({ ID: { in: last.map((run) => run.ID) } }),
  );
  const names = new Map(shown.map((run) => [run.ID, run]));
  return last.flatMap((run) => {
    const name = names.get(run.ID);
    if (!name) return [];
    return [
      {
        run: run.ID,
        kind: 'failed' as const,
        displayId: name.displayId,
        title: name.title,
        text: 'The run has ended',
        detail: run.endDetail,
        since: run.endedAt,
        dueAt: null,
        overdue: false,
      },
    ];
  });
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
  const keys = await keysFor(user, now);
  const outdated = [
    ...keys,
    ...(settings.notify.waiting ? await outdatedFor(service, user, now) : []),
    ...(settings.notify.failed ? await endedFor(service, user, now) : []),
  ];
  if (wanted.length === 0 && outdated.length === 0) return [];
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
  if (runs.length === 0 && outdated.length === 0) return [];
  const seen = (await cds.tx(() =>
    SELECT.from(SEEN).where({
      user: user.id,
      run: { in: [...runs.map((run) => run.ID as string), ...outdated.map((note) => note.run)] },
    }),
  )) as { run: string; kind: string; since: string | null }[];
  const seenAt = new Map(seen.map((row) => [`${row.run}:${row.kind}`, row.since]));
  // Seen is what was seen in this state: a run that comes back to it is new again.
  const wasSeen = (run: string, kind: string, since: string | null) =>
    seenAt.has(`${run}:${kind}`) && seenAt.get(`${run}:${kind}`) === since;

  const out: Notification[] = outdated.map((note) => ({
    ...note,
    seen: wasSeen(note.run, note.kind, note.since),
  }));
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
        seen: wasSeen(base.run, kind, since),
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
