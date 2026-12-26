/**
 * The kill test (architecture, sections 7.1 and 10.5): killing a backend instance at any point of
 * a run changes nothing in the outcome.
 *
 * A run of the delivered template `abap-feature` is carried out once without a kill. It passes a
 * number of points at which a kill leaves a different state behind: before and after every change
 * ECF makes outside itself (Cloud ALM, the repository, the SAP system), before and after every
 * answer of the model, and before and after every transaction of the database that wrote
 * something. Then the run is carried out once for each of these points, with the backend process
 * killed there and a new one started, and what the run left behind is compared with the first.
 * For a part of the points it is carried out once more with two backend processes, of which the
 * one that is killed is not replaced: the other finishes the run.
 *
 * Needs the local PostgreSQL (`npm run db:up`). Takes about a quarter of an hour:
 *
 *     npm run test:kill
 *     ECF_KILL_ONLY="after write 11" npm run test:kill    one point, to look at it again
 *     ECF_KILL_EVERY=10 npm run test:kill                 every tenth transaction, for a quick look
 *     ECF_KILL_PARALLEL=6 npm run test:kill               more runs at a time (default 4)
 *
 * The points around transactions are counted, and how many transactions a run makes depends on
 * timing. So "before commit 44" is not the same transaction in every run. The message of a
 * failure names the point; the file it names holds what the backend processes wrote.
 */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { dropLeftOver, describe as say, scenario, type Told } from './scenario.ts';
import type { Point } from './world.ts';

type At = Pick<Point, 'kind' | 'phase' | 'nth'>;
const nameOf = (at: At) => `${at.phase} ${at.kind} ${at.nth}`;

const only = (process.env.ECF_KILL_ONLY ?? '')
  .split(',')
  .map((name) => name.trim())
  .filter((name) => name !== '');
const every = Math.max(1, Number(process.env.ECF_KILL_EVERY ?? 1));
const parallel = Math.max(1, Number(process.env.ECF_KILL_PARALLEL ?? 4));

/**
 * What a kill may repeat. A step whose instance died is carried out again, as a new attempt, and
 * the attempt before it may have done part of the work already. Most of it is found and not done
 * again. What cannot be found is listed here, each with its reason. Whatever is not listed must
 * be exactly as often as without a kill: a comment, a feature, a pull request, a commit.
 */
const MAY_REPEAT: { what: RegExp; more: number; fewer?: number; because: string }[] = [
  { what: /^backends$/, more: 1, because: 'the platform starts a new one for the one that died' },
  { what: /^attempts of /, more: 1, because: 'the step of the instance that died runs again' },
  {
    what: /^model calls for /,
    more: 1,
    because: 'an answer that arrived as the instance died is lost, and the model is asked again',
  },
  {
    what: /^pipelines$/,
    more: 1,
    because:
      'a job that was started as the instance died is not known to ECF; the new attempt starts its own, and the first runs to its end unread',
  },
  {
    what: /^records of (offline-check|system-check)$/,
    more: 1,
    because: 'a check that is made again keeps the record of each time',
  },
  {
    what: /^empty transport requests$/,
    more: 1,
    because:
      'a request that was created as the instance died is not known to ECF; the new attempt creates its own, and the first stays empty in the system',
  },
  {
    what: /^notes that ECF set the feature to in implementation$/,
    more: 0,
    fewer: 1,
    because:
      'when the instance dies after Cloud ALM took the status and before ECF noted it, the new attempt finds the feature in implementation and cannot tell who set it',
  },
];

function repeatedBeyond(reference: Told, told: Told): string[] {
  const problems: string[] = [];
  for (const key of new Set([...Object.keys(reference.repeated), ...Object.keys(told.repeated)])) {
    const before = reference.repeated[key] ?? 0;
    const now = told.repeated[key] ?? 0;
    const rule = MAY_REPEAT.find((each) => each.what.test(key));
    if (now > before + (rule?.more ?? 0) || now < before - (rule?.fewer ?? 0)) {
      problems.push(`${key}: ${now}, and ${before} without a kill`);
    }
  }
  return problems;
}

/** Where two outcomes differ, each place in a line: a failure then says what, not only that. */
function differences(before: unknown, now: unknown, path = 'outcome'): string[] {
  const text = (value: unknown) => JSON.stringify(value)?.slice(0, 300) ?? 'nothing';
  if (Array.isArray(before) && Array.isArray(now)) {
    const found: string[] = [];
    for (let index = 0; index < Math.max(before.length, now.length); index += 1) {
      found.push(...differences(before[index], now[index], `${path}[${index}]`));
    }
    return found;
  }
  if (before !== null && now !== null && typeof before === 'object' && typeof now === 'object') {
    const found: string[] = [];
    for (const key of new Set([...Object.keys(before), ...Object.keys(now)])) {
      found.push(
        ...differences(
          (before as Record<string, unknown>)[key],
          (now as Record<string, unknown>)[key],
          `${path}.${key}`,
        ),
      );
    }
    return found;
  }
  return before === now ? [] : [`${path}: ${text(now)}, and ${text(before)} without a kill`];
}

let reference: Told;
const failures: string[] = [];
const repeated = new Map<string, number>();

/**
 * Carries the run out once for each point, killed there, and collects what differs.
 *
 * @returns In how many of the runs the backend was killed.
 */
async function killAt(points: At[], standby = false): Promise<number> {
  let kills = 0;
  let next = 0;
  const notReached: string[] = [];
  const worker = async () => {
    for (;;) {
      const at = points[next];
      next += 1;
      if (!at) return;
      let told: Told | undefined;
      try {
        told = await scenario({
          standby,
          kill: (point) =>
            point.kind === at.kind && point.phase === at.phase && point.nth === at.nth,
        });
        // A run that made fewer transactions than the first never comes to its last ones.
        if (!told.killedAt) {
          notReached.push(nameOf(at));
          continue;
        }
        kills += 1;
        const differing = [
          ...differences(reference.outcome, told.outcome),
          ...repeatedBeyond(reference, told),
        ];
        if (differing.length > 0) throw new Error(`It differs.\n  ${differing.join('\n  ')}`);
        for (const [key, count] of Object.entries(told.repeated)) {
          if (count > (reference.repeated[key] ?? 0))
            repeated.set(key, (repeated.get(key) ?? 0) + 1);
        }
      } catch (error) {
        const file = join(tmpdir(), `ecf-kill-${nameOf(at).replaceAll(' ', '-')}.log`);
        writeFileSync(
          file,
          `${(error as Error).message}\n\n${told?.happened.join('\n') ?? ''}\n\n${told?.output ?? ''}`,
        );
        failures.push(
          `${told?.killedAt ? say(told.killedAt) : nameOf(at)}: ${(error as Error).message.split('\n--- backend')[0]?.slice(0, 1500)}\n  (${file})`,
        );
      }
    }
  };
  await Promise.all(Array.from({ length: parallel }, worker));
  // Said by name: a point that is never reached in any run of the test is never tried.
  if (notReached.length > 0) {
    console.info(
      `Not reached, so not killed there (${notReached.length} of ${points.length}): ${notReached.join(', ')}`,
    );
  }
  return kills;
}

const pointsOf = (kinds: Point['kind'][], step = 1): At[] => {
  const points: At[] = [];
  for (const kind of kinds) {
    for (const phase of ['before', 'after'] as const) {
      const count = reference.points.filter(
        (point) => point.kind === kind && point.phase === phase,
      ).length;
      for (let nth = 1; nth <= count; nth += step) points.push({ kind, phase, nth });
    }
  }
  return only.length === 0 ? points : points.filter((at) => only.includes(nameOf(at)));
};

describe('a run of the delivered template, from the requirement to the code in the system', () => {
  beforeAll(async () => {
    const dropped = await dropLeftOver();
    if (dropped > 0)
      console.info(`Dropped ${dropped} schemas that earlier kill tests left behind.`);
    reference = await scenario();
  });

  it('completes without a kill, and passes points of every kind', () => {
    expect(reference.outcome.run).toMatchObject({ status: 'completed', stage: 'delivery' });
    expect(reference.outcome.failures).toEqual([]);
    expect(reference.outcome.audit).toEqual({ intact: true });
    const writes = reference.points.filter((p) => p.kind === 'write' && p.phase === 'before');
    // Cloud ALM, the repository and the SAP system are all written to.
    for (const place of ['workItems.writer.', 'repository.', 'system.']) {
      expect(
        writes.some((point) => point.what.startsWith(place)),
        place,
      ).toBe(true);
    }
    expect(reference.points.filter((p) => p.kind === 'model' && p.phase === 'after')).toHaveLength(
      3,
    );
    expect(reference.points.filter((p) => p.kind === 'commit').length).toBeGreaterThan(100);
  });

  it('ends the same when the backend is killed before or after a change it makes outside, or an answer of the model', async () => {
    failures.length = 0;
    const points = pointsOf(['write', 'model']);
    const kills = await killAt(points);
    expect(failures).toEqual([]);
    // Every one of these points is reached in every run.
    expect(kills).toBe(points.length);
    console.info(`Killed around changes outside and answers of the model: ${kills} runs.`);
  });

  it('ends the same when the backend is killed before or after a transaction of its database', async () => {
    failures.length = 0;
    const points = pointsOf(['commit'], every);
    const kills = await killAt(points);
    expect(failures).toEqual([]);
    // A run that makes fewer transactions than the first does not come to the last points.
    expect(kills).toBeGreaterThanOrEqual(Math.floor(points.length * 0.9));
    console.info(`Killed around transactions: ${kills} runs.`);
  });

  it('ends the same when one of two backends is killed and the other goes on alone', async () => {
    // Every seventh point of each kind, unless the test was asked for others.
    failures.length = 0;
    const points = pointsOf(['write', 'model', 'commit'], only.length > 0 ? 1 : 7 * every);
    const kills = await killAt(points, true);
    expect(failures).toEqual([]);
    expect(kills).toBeGreaterThanOrEqual(Math.floor(points.length * 0.9));
    console.info(`Killed one of two backends: ${kills} runs.`);
    // What the kills repeated, and in how many of the runs: all of it is allowed above.
    console.info('Repeated after a kill, in so many runs:', Object.fromEntries(repeated));
  });
});
