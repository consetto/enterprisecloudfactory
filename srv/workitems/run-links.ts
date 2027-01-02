/**
 * The link to its run on every work item a run works on, and the id of the run on its feature
 * (requirements VIS-02, VIS-03). Written soon after the run started, by the task that also
 * marks checked features, and noted, so that Cloud ALM is asked once for each.
 *
 * A run for a feature itself, the check of a tested feature, adds no link when it starts: its
 * link carries the result in its name and is written at the end (check-mark.ts). Cloud ALM can
 * add a link and not rename one, and ECF adds no address twice.
 */
import cds from '@sap/cds';
import { RUN_LINK_NAME, runUrl } from '../agents/requirement-review.ts';
import { workItemPort } from '../ports.ts';

const RUNS = 'ecf.Runs';
const FEATURES = 'ecf.RunFeatures';

/** How many runs one pass writes for, and how long one that was refused is left alone. */
const AT_ONCE = 25;
const AGAIN_AFTER_MS = 15 * 60_000;
const refusedAt = new Map<string, number>();

const LOG = cds.log('work-items');

/** The external reference that names a run on a feature. */
export const runReference = (runId: string) => `ecf:run:${runId}`;

/** @returns How many links and references were written or found there. */
export async function linkRuns(publicUrl: string | undefined, now = Date.now()): Promise<number> {
  const writer = workItemPort()?.writer;
  if (!writer || publicUrl === undefined) return 0;
  const { SELECT, UPDATE } = cds.ql;
  const noted = { linkedAt: new Date(now).toISOString() };
  const runs = (await cds.tx(() =>
    SELECT.from(RUNS)
      .columns('ID', 'workItem')
      .where({ activeKey: { '!=': null }, kind: 'task', linkedAt: null })
      .orderBy('startedAt')
      .limit(AT_ONCE * 4),
  )) as { ID: string; workItem: string }[];
  const features = (await cds.tx(() =>
    SELECT.from(FEATURES)
      .columns('run_ID', 'feature', 'origin')
      .where({ linkedAt: null, 'run.activeKey': { '!=': null } })
      .orderBy('setAt')
      .limit(AT_ONCE * 4),
  )) as { run_ID: string; feature: string; origin: string }[];

  let done = 0;
  let asked = 0;
  const write = async (
    key: string,
    work: () => Promise<void>,
    note: () => PromiseLike<unknown>,
  ) => {
    if (asked >= AT_ONCE || now - (refusedAt.get(key) ?? 0) < AGAIN_AFTER_MS) return;
    asked += 1;
    try {
      await work();
      await cds.tx(async () => {
        await note();
      });
      refusedAt.delete(key);
      done += 1;
    } catch (error) {
      refusedAt.set(key, now);
      LOG.warn('the link to a run could not be added in Cloud ALM and is tried again later', {
        run: key,
        reason: (error as Error).message.slice(0, 300),
      });
    }
  };
  for (const run of runs) {
    await write(
      run.ID,
      () =>
        writer.ensureLink(
          { kind: 'task', id: run.workItem },
          { name: RUN_LINK_NAME, url: runUrl(publicUrl, run.ID) },
        ),
      () => UPDATE.entity(RUNS).set(noted).where({ ID: run.ID }),
    );
  }
  for (const { run_ID, feature, origin } of features) {
    await write(
      `${run_ID}:feature`,
      async () => {
        const ref = { kind: 'feature', id: feature } as const;
        if (origin !== 'itself') {
          await writer.ensureLink(ref, { name: RUN_LINK_NAME, url: runUrl(publicUrl, run_ID) });
        }
        await writer.ensureReference(feature, runReference(run_ID));
      },
      // The feature may have been named anew in the meantime.
      () => UPDATE.entity(FEATURES).set(noted).where({ run_ID, feature }),
    );
  }
  return done;
}
