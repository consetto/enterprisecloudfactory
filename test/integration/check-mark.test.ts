/**
 * The marking of checked features in Cloud ALM as work of its own (architecture, sections 7.1
 * and 7.19): Cloud ALM is asked outside any transaction, what it refuses is tried again with a
 * pause that grows, and the runs it refuses do not keep the others out.
 *
 * What the mark says is tested with the check itself (transport-check.test.ts). Here the runs
 * are rows that have ended, and Cloud ALM is a stand-in that can refuse.
 */
import cds from '@sap/cds';
import { beforeEach, describe, expect, it } from 'vitest';
import { setWorkItemPort } from '../../srv/ports.ts';
import { markCheckedFeatures, pauseAfterRefusals } from '../../srv/workitems/check-mark.ts';
import { FakeWorkItems } from './fake-work-items.ts';
import { backend } from './support.ts';

const port = new FakeWorkItems();
setWorkItemPort(port);
const { sql } = backend();

const ECF = 'https://ecf.example.com';
const PROJECT = '00000000-0000-0000-0005-000000000001';
const REVISION = '00000000-0000-4000-a000-000000000001';
/** A template as the run engine reads it, as far as the mark looks at it. */
const TEMPLATE = {
  name: 'feature-check',
  stages: [
    {
      id: 'check',
      steps: [{ id: 'system', type: 'check', target: 'transports', checks: ['atc'], mark: 'link' }],
    },
  ],
};

let number = 0;
/** A check of a feature that has ended, as its run is stored. */
async function endedCheck(minutesAgo = 5): Promise<{ run: string; feature: string }> {
  number += 1;
  const run = `00000000-0000-4000-b000-${String(number).padStart(12, '0')}`;
  const feature = `00000000-0000-4000-c000-${String(number).padStart(12, '0')}`;
  await sql(
    `INSERT INTO ecf_Runs (ID, project_ID, kind, workItem, displayId, template, revision_ID, status, stage, round, state, startedBy, startedAt, endedAt, endReason)
     VALUES ('${run}', '${PROJECT}', 'feature', '${feature}', '6-${number}', 'feature-check', '${REVISION}', 'completed', 'check', 1, '{}', 'developer',
             now() - interval '1 hour', now() - interval '${minutesAgo} minutes', 'completed')`,
  );
  return { run, feature };
}

const linksOf = (feature: string) => port.links.get(feature) ?? [];
const marksOf = async (run: string) =>
  (await sql(`SELECT ID FROM ecf_Artifacts WHERE run_ID = '${run}' AND kind = 'transport-mark'`))
    .rows.length;

/** Makes Cloud ALM refuse the links of some features, and says how often it was asked for each. */
function refusing(features: ReadonlySet<string>): { asked: Map<string, number>; restore(): void } {
  const writer = port.writer;
  if (!writer) throw new Error('The stand-in for Cloud ALM cannot write.');
  const ensureLink = writer.ensureLink;
  const asked = new Map<string, number>();
  writer.ensureLink = async (ref, link) => {
    asked.set(ref.id, (asked.get(ref.id) ?? 0) + 1);
    if (features.has(ref.id)) throw new Error('Cloud ALM answered with status 503');
    return ensureLink(ref, link);
  };
  return {
    asked,
    restore: () => {
      writer.ensureLink = ensureLink;
    },
  };
}

beforeEach(async () => {
  await sql(
    `INSERT INTO ecf_TemplateRevisions (ID, template, name, source, location, revision, schemaVersion, content, parsed, notices, loadedAt, loadedBy)
     VALUES ('${REVISION}', 'feature-check', 'Feature check', 'test', 'memory', 'r1', '1', '', '${JSON.stringify(TEMPLATE)}', '[]', now(), 'test')
     ON CONFLICT DO NOTHING`,
  );
  // Every test has its own runs: those of the tests before are out of the time for a mark.
  await sql(`UPDATE ecf_Runs SET endedAt = now() - interval '30 days'`);
});

describe('the marking of checked features in Cloud ALM', () => {
  it('asks Cloud ALM while no transaction is open, and records the mark after the link', async () => {
    const { run, feature } = await endedCheck();
    const writer = port.writer;
    if (!writer) throw new Error('The stand-in for Cloud ALM cannot write.');
    const ensureLink = writer.ensureLink;
    let transaction: unknown = 'not asked';
    let recorded = -1;
    writer.ensureLink = async (ref, link) => {
      transaction = (cds.context as { tx?: unknown } | undefined)?.tx;
      // Seen from another connection: nothing of the mark is written yet, and the run is free.
      recorded = await marksOf(run);
      await sql(`SELECT ID FROM ecf_Runs WHERE ID = '${run}' FOR UPDATE NOWAIT`);
      return ensureLink(ref, link);
    };
    try {
      expect(await markCheckedFeatures(ECF)).toBe(1);
    } finally {
      writer.ensureLink = ensureLink;
    }
    expect(transaction).toBeUndefined();
    expect(recorded).toBe(0);
    expect(linksOf(feature)).toMatchObject([{ url: `${ECF}/runs/${run}` }]);
    expect(await marksOf(run)).toBe(1);
    // Once: the next pass asks Cloud ALM for nothing.
    const written = port.written.length;
    expect(await markCheckedFeatures(ECF)).toBe(0);
    expect(port.written.length).toBe(written);
  });

  it('makes up for a pass that ended between the link and its record, with one link', async () => {
    const { run, feature } = await endedCheck();
    // As the pass left it: the link is in Cloud ALM, and ECF has no record of it.
    await port.writer?.ensureLink(
      { kind: 'feature', id: feature },
      { name: 'ECF check: passed', url: `${ECF}/runs/${run}` },
    );
    expect(await markCheckedFeatures(ECF)).toBe(1);
    expect(linksOf(feature)).toHaveLength(1);
    expect(await marksOf(run)).toBe(1);
  });

  it('lets the features Cloud ALM refuses wait longer each time, and tries the first refusal again at once', async () => {
    const { run, feature } = await endedCheck();
    const { asked, restore } = refusing(new Set([feature]));
    const start = Date.now();
    const minute = 60_000;
    try {
      // The first refusal is tried again at the next pass.
      expect(await markCheckedFeatures(ECF, start)).toBe(0);
      expect(await markCheckedFeatures(ECF, start)).toBe(0);
      expect(asked.get(feature)).toBe(2);
      // After the second it waits a minute, after the third two, after the fourth four.
      await markCheckedFeatures(ECF, start + minute - 1);
      expect(asked.get(feature)).toBe(2);
      await markCheckedFeatures(ECF, start + minute);
      expect(asked.get(feature)).toBe(3);
      await markCheckedFeatures(ECF, start + 3 * minute - 1);
      expect(asked.get(feature)).toBe(3);
      await markCheckedFeatures(ECF, start + 3 * minute);
      expect(asked.get(feature)).toBe(4);
      await markCheckedFeatures(ECF, start + 7 * minute - 1);
      expect(asked.get(feature)).toBe(4);
    } finally {
      restore();
    }
    // Cloud ALM takes it again: marked at the next time, and nothing waits any more.
    expect(await markCheckedFeatures(ECF, start + 7 * minute)).toBe(1);
    expect(linksOf(feature)).toHaveLength(1);
    expect(await marksOf(run)).toBe(1);
    expect(pauseAfterRefusals(1)).toBe(0);
    expect(pauseAfterRefusals(2)).toBe(minute);
    expect(pauseAfterRefusals(5)).toBe(8 * minute);
    // And never longer than six hours.
    expect(pauseAfterRefusals(40)).toBe(6 * 60 * minute);
    expect(pauseAfterRefusals(4000)).toBe(6 * 60 * minute);
  });

  it('does not let the features Cloud ALM refuses keep the others out', async () => {
    // More refused features than one pass asks for, all older than the one that can be marked.
    const refusedFeatures = new Set<string>();
    for (let index = 0; index < 22; index += 1) {
      refusedFeatures.add((await endedCheck(60 - index)).feature);
    }
    const fine = await endedCheck(1);
    const { asked, restore } = refusing(refusedFeatures);
    const start = Date.now();
    try {
      // One pass asks for twenty at most, whatever comes of it.
      expect(await markCheckedFeatures(ECF, start)).toBe(0);
      expect([...asked.values()].reduce((sum, times) => sum + times, 0)).toBe(20);
      expect(asked.has(fine.feature)).toBe(false);
      // The second pass has the first refusals again, the third reaches the rest: by then the
      // refused ones wait, and the one Cloud ALM takes is marked.
      await markCheckedFeatures(ECF, start);
      expect(await markCheckedFeatures(ECF, start)).toBe(1);
      expect(linksOf(fine.feature)).toHaveLength(1);
      expect(await marksOf(fine.run)).toBe(1);
      // The two that were refused once are tried again at once; then all of them wait, and a
      // further pass in the same minute asks Cloud ALM for nothing.
      const total = () => [...asked.values()].reduce((sum, times) => sum + times, 0);
      expect(total()).toBe(43);
      expect(await markCheckedFeatures(ECF, start)).toBe(0);
      expect(total()).toBe(45);
      expect(await markCheckedFeatures(ECF, start)).toBe(0);
      expect(total()).toBe(45);
    } finally {
      restore();
    }
  });
});
