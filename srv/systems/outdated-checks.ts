/**
 * Checks of tested features that a later deployment made outdated (requirements COD-18, D65;
 * architecture, section 7.19).
 *
 * A feature that was set to "Successfully Tested" was checked as its transport requests held
 * it then. An SAP system keeps an object locked to the open request that holds it, so a later
 * change to the same object goes into the same request: a developer names that request for
 * the new run, and ECF deploys into it. The request of the tested feature then carries code
 * that was never checked or tested for it.
 *
 * ECF does not refuse such a deployment. It marks the check as outdated from that moment, says
 * so on the feature and to the people the check concerns, and warns where the request is
 * named. Checking the feature again is one click on its page.
 *
 * Every time a run checks a feature, a row says which requests the check covers and when it
 * began to read the system. A deployment that wrote into one of these requests makes outdated,
 * for each feature, the check that holds, which is its latest one with a record, and every
 * check of it that began after that one and before the deployment ended: such a check may
 * have read an object before it was written. A check that begins afterwards sees everything
 * and is current.
 */
import cds from '@sap/cds';
import { recordAuditEvent } from '../audit/audit-store.ts';

const CHECKS = 'ecf.FeatureChecks';
const COVERED = 'ecf.FeatureCheckTransports';
const RUNS = 'ecf.Runs';

const LOG = cds.log('systems');

/** A moment as people read it in a sentence: the day and the minute, in UTC. */
export const momentOf = (time: string): string => `${time.slice(0, 10)} ${time.slice(11, 16)} UTC`;

/**
 * Notes that a run begins to check a feature, and which transport requests the check covers.
 * Before the first read of the system: what a deployment writes from now on, the check may
 * have missed.
 *
 * @returns The id of the check, for `endFeatureCheck`.
 */
export async function beginFeatureCheck(check: {
  run: string;
  feature: string;
  system: string;
  requests: readonly string[];
}): Promise<string> {
  const { INSERT, DELETE, SELECT } = cds.ql;
  const id = cds.utils.uuid();
  await cds.tx(async () => {
    // An attempt of the same run that did not get to a record is replaced by this one.
    const given = (await SELECT.from(CHECKS)
      .columns('ID')
      .where({ run_ID: check.run, checkedAt: null })) as { ID: string }[];
    if (given.length > 0) {
      const ids = given.map((row) => row.ID);
      await DELETE.from(COVERED).where({ check_ID: { in: ids } });
      await DELETE.from(CHECKS).where({ ID: { in: ids } });
    }
    await INSERT.into(CHECKS).entries({
      ID: id,
      run_ID: check.run,
      feature: check.feature,
      system: check.system,
      startedAt: new Date().toISOString(),
    });
    const requests = [...new Set(check.requests.map((request) => request.toUpperCase()))];
    if (requests.length > 0) {
      await INSERT.into(COVERED).entries(
        requests.map((request) => ({ check_ID: id, request, system: check.system })),
      );
    }
  });
  return id;
}

/** Notes that a check kept its record: from now on it is a result people go by. */
export async function endFeatureCheck(id: string, record: string, at: string): Promise<void> {
  await cds.tx(() => cds.ql.UPDATE.entity(CHECKS).set({ checkedAt: at, record }).where({ ID: id }));
}

/**
 * Notes the checks that were made before ECF kept which requests a check covers: each from its
 * record, as begun and ended when the record was kept. A check that is noted is left alone, so
 * this does nothing the second time.
 *
 * @returns How many checks were noted.
 */
export async function noteEarlierChecks(): Promise<number> {
  const { SELECT, INSERT } = cds.ql;
  // The kind of the record of a check, as systems/transport-check.ts names it.
  const records = (await cds.tx(() =>
    SELECT.from('ecf.Artifacts as a')
      .columns('a.ID', 'a.run_ID', 'a.content', 'a.createdAt')
      .where(
        "a.kind = 'transport-check' and not exists (select 1 from ecf.FeatureChecks as c where c.record = a.ID)",
      ),
  )) as { ID: string; run_ID: string; content: string; createdAt: string }[];
  let noted = 0;
  for (const row of records) {
    let record: { system?: unknown; feature?: unknown; transports?: unknown };
    try {
      record = JSON.parse(row.content) as typeof record;
    } catch {
      continue;
    }
    const feature = record.feature;
    if (typeof record.system !== 'string' || typeof feature !== 'string') continue;
    const system = record.system;
    const requests = [
      ...new Set(
        (Array.isArray(record.transports) ? record.transports : [])
          .map((transport) => (transport as { id?: unknown }).id)
          .filter((id): id is string => typeof id === 'string' && id.length <= 20)
          .map((id) => id.toUpperCase()),
      ),
    ];
    const id = cds.utils.uuid();
    await cds.tx(async () => {
      if (await SELECT.one.from(CHECKS).columns('ID').where({ record: row.ID })) return;
      await INSERT.into(CHECKS).entries({
        ID: id,
        run_ID: row.run_ID,
        feature,
        system,
        startedAt: row.createdAt,
        checkedAt: row.createdAt,
        record: row.ID,
      });
      if (requests.length > 0) {
        await INSERT.into(COVERED).entries(
          requests.map((request) => ({ check_ID: id, request, system })),
        );
      }
      noted += 1;
    });
  }
  return noted;
}

/** A check that covers a request, with the feature it is of. */
export interface CoveringCheck {
  readonly id: string;
  readonly run: string;
  readonly feature: string;
  /** The display id of the feature, such as `6-12`. */
  readonly displayId: string;
  readonly startedAt: string;
  /** When it kept its record, or nothing for a check that still runs. */
  readonly checkedAt: string | null;
  /** Whether its run has ended. A check without a record whose run has ended will never have one. */
  readonly runEnded: boolean;
}

/**
 * The checks a deployment into this request makes outdated, in the current transaction: for
 * each feature its latest check with a record, and the checks of it that began after that one.
 * None that is outdated already, and none that began after `before`.
 */
async function coveringChecks(
  system: string,
  request: string,
  before: string,
  lock = false,
): Promise<CoveringCheck[]> {
  const { SELECT } = cds.ql;
  const covered = (await SELECT.from(COVERED)
    .columns('check_ID')
    .where({ system, request: request.toUpperCase() })) as { check_ID: string }[];
  if (covered.length === 0) return [];
  const query = SELECT.from(CHECKS)
    .columns('ID', 'run_ID', 'feature', 'startedAt', 'checkedAt', 'outdatedAt')
    .where({ ID: { in: covered.map((row) => row.check_ID) }, startedAt: { '<=': before } })
    .orderBy('startedAt desc');
  const rows = (await (lock ? query.forUpdate() : query)) as {
    ID: string;
    run_ID: string;
    feature: string;
    startedAt: string;
    checkedAt: string | null;
    outdatedAt: string | null;
  }[];
  // Newest first: up to and with the first that has a record. What is older was replaced by
  // that one, and nobody goes by it any more.
  const taken: typeof rows = [];
  const settled = new Set<string>();
  for (const row of rows) {
    if (settled.has(row.feature)) continue;
    if (row.checkedAt !== null) settled.add(row.feature);
    if (row.outdatedAt === null) taken.push(row);
  }
  if (taken.length === 0) return [];
  const runs = (await SELECT.from(RUNS)
    .columns('ID', 'displayId', 'endedAt')
    .where({ ID: { in: [...new Set(taken.map((row) => row.run_ID))] } })) as {
    ID: string;
    displayId: string;
    endedAt: string | null;
  }[];
  const made = new Map(runs.map((run) => [run.ID, run]));
  return taken.map((row) => ({
    id: row.ID,
    run: row.run_ID,
    feature: row.feature,
    displayId: made.get(row.run_ID)?.displayId ?? row.feature,
    startedAt: row.startedAt,
    checkedAt: row.checkedAt,
    runEnded: Boolean(made.get(row.run_ID)?.endedAt),
  }));
}

/**
 * What to tell a person who names a request, or a step that deploys into it: the request
 * belongs to a feature whose check a deployment into it makes outdated.
 *
 * @returns One sentence for each such feature, or nothing when no check with a record covers
 *   the request.
 */
export async function coveredWarning(system: string, request: string): Promise<string | undefined> {
  const checks = (
    await cds.tx(() => coveringChecks(system, request, new Date().toISOString()))
  ).filter((check) => check.checkedAt !== null);
  if (checks.length === 0) return undefined;
  return checks
    .map(
      (check) =>
        `The request ${request.toUpperCase()} belongs to the feature ${check.displayId}, whose check ended on ${momentOf(check.checkedAt as string)}. A deployment into it makes that check outdated.`,
    )
    .join(' ');
}

/**
 * Marks as outdated the checks that cover a request a deployment has written into.
 *
 * Called when the deployment has ended and the system holds what it wrote. Never throws: the
 * deployment is done, and its record must be kept whatever happens here.
 *
 * @param by The run whose deployment wrote, and the stage it did so in.
 * @param objects What it wrote, each as `TYPE NAME`.
 * @returns The checks that went outdated now, those that still run as well.
 */
export async function outdateChecks(write: {
  system: string;
  request: string;
  by: { run: string; stage: string };
  objects: readonly string[];
}): Promise<CoveringCheck[]> {
  if (write.objects.length === 0) return [];
  const request = write.request.toUpperCase();
  try {
    return await cds.tx(async () => {
      const now = new Date().toISOString();
      const checks = await coveringChecks(write.system, request, now, true);
      for (const check of checks) {
        await cds.ql.UPDATE.entity(CHECKS)
          .set({
            outdatedAt: now,
            outdatedBy: write.by.run,
            outdatedRequest: request,
            outdatedObjects: JSON.stringify(write.objects),
          })
          .where({ ID: check.id, outdatedAt: null });
        // An attempt that never got to a record is nothing anybody goes by: nothing to record.
        if (check.checkedAt === null && check.runEnded) continue;
        await recordAuditEvent({
          actor: { kind: 'system', id: 'run-engine' },
          action: 'run.check-outdated',
          subject: { type: 'run', id: check.run },
          details: {
            feature: check.displayId,
            system: write.system,
            request,
            by: write.by.run,
            stage: write.by.stage,
            objects: write.objects.length,
          },
        });
      }
      return checks;
    });
  } catch (error) {
    LOG.error('the checks a deployment made outdated could not be marked', {
      system: write.system,
      request,
      run: write.by.run,
      reason: (error as Error).message.replace(/\s+/g, ' ').slice(0, 300),
    });
    return [];
  }
}

/** What the record and the summary of a deployment say of the checks it made outdated. */
export function outdatedNote(request: string, checks: readonly CoveringCheck[]): string[] {
  return checks
    .filter((check) => check.checkedAt !== null)
    .map(
      (check) =>
        `The request ${request.toUpperCase()} belongs to the feature ${check.displayId}, whose check ended on ${momentOf(check.checkedAt as string)}. This deployment wrote into it: that check is outdated, and the feature is to be checked again.`,
    );
}

/** How a check stands that a deployment made outdated, as the page of its feature shows it. */
export interface OutdatedCheck {
  readonly at: string;
  /** The run whose deployment wrote, with the display id of its work item. */
  readonly run: string;
  readonly runDisplayId: string;
  readonly request: string;
  readonly objects: readonly string[];
}

/** Whether the check with this record is outdated, and by what. */
export async function outdatedOf(record: string): Promise<OutdatedCheck | null> {
  const { SELECT } = cds.ql;
  return cds.tx(async () => {
    const row = (await SELECT.one
      .from(CHECKS)
      .columns('outdatedAt', 'outdatedBy', 'outdatedRequest', 'outdatedObjects')
      .where({ record })) as
      | {
          outdatedAt: string | null;
          outdatedBy: string | null;
          outdatedRequest: string | null;
          outdatedObjects: string | null;
        }
      | undefined;
    if (!row?.outdatedAt || !row.outdatedBy) return null;
    const by = (await SELECT.one.from(RUNS).columns('displayId').where({ ID: row.outdatedBy })) as
      | { displayId: string }
      | undefined;
    let objects: string[] = [];
    try {
      objects = JSON.parse(row.outdatedObjects ?? '[]') as string[];
    } catch {
      // A list that cannot be read is no list: the check is outdated all the same.
    }
    return {
      at: row.outdatedAt,
      run: row.outdatedBy,
      runDisplayId: by?.displayId ?? '',
      request: row.outdatedRequest ?? '',
      objects,
    };
  });
}
