/**
 * The mark of a check on the feature in Cloud ALM (requirements COD-18, D65; architecture,
 * section 7.19).
 *
 * People move a feature forward in Cloud ALM, so that is where they should see how its check
 * went. Cloud ALM takes neither a tag nor a comment for a feature through its interface, and a
 * link can be added but not changed. So ECF adds one link per check, when the run has ended,
 * named after the result and the time, leading to the run in ECF. The links of a feature are
 * then the history of its checks, and the newest date tells which result holds.
 *
 * A run ends where a step blocks, so no step can write the mark: a scheduled task of its own
 * does, for every run that has ended and has none yet. It is not part of the sweep of runs: the
 * sweep is what restarts steps and must not wait for Cloud ALM. What Cloud ALM refuses now is
 * tried again later, for some days, with a pause that grows.
 *
 * A check that a later deployment made outdated (systems/outdated-checks.ts) gets a second link
 * that says so, by the same task and under the same rules: a link cannot be renamed, so the
 * first one goes on saying "passed", and the second one beside it says since when that no
 * longer holds.
 */
import { createHash } from 'node:crypto';
import {
  type CheckStep,
  canonicalJson,
  GIT_CHECK,
  type JsonValue,
  NOT_REVIEWED_BY_AI,
  type ReviewOutcome,
  type Template,
} from '@ecf/core';
import cds from '@sap/cds';
import { runUrl } from '../agents/requirement-review.ts';
import { reviewByPersonOf } from '../agents/review-by-person.ts';
import { TRANSPORT_REVIEW } from '../agents/transport-review.ts';
import { recordAuditEvent } from '../audit/audit-store.ts';
import { workItemPort } from '../ports.ts';
import { inTransaction, lockRun } from '../runs/store.ts';
import { TRANSPORT_CHECK } from '../systems/transport-check.ts';
import { TRANSPORT_GIT } from '../systems/transport-git.ts';
import { templateOfRevision } from '../templates/templates.ts';

const RUNS = 'ecf.Runs';
const ARTIFACTS = 'ecf.Artifacts';
const CHECKS = 'ecf.FeatureChecks';

/** The kind of the record of a mark ECF wrote. */
export const TRANSPORT_MARK = 'transport-mark';

/** A run that ended longer ago than this gets no mark any more. */
const MARK_WITHIN_MS = 7 * 24 * 3_600_000;
/** For how many runs one pass asks Cloud ALM at most, whatever comes of it. */
const MAX_MARKS = 20;
/** One pass works this long at most; the next one goes on where it stopped. */
const MARK_FOR_MS = 60_000;
/**
 * How long a run waits after Cloud ALM refused its mark twice in a row, and at most. After each
 * further refusal it waits twice as long. The first refusal is tried again at the next pass.
 */
const FIRST_PAUSE_MS = 60_000;
const LONGEST_PAUSE_MS = 6 * 3_600_000;
/** A name of a link in Cloud ALM is this long at most. */
const MAX_NAME = 255;

const LOG = cds.log('workitems');
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

export interface TransportMarkRecord {
  readonly feature: string;
  /** How the check went, as the link says it. */
  readonly result: 'passed' | 'failed' | 'incomplete';
  readonly name: string;
  readonly url: string;
  /** Set when a person continued the check without the AI review: the name says so. */
  readonly unreviewed?: true;
}

/** The steps of a check in their order: the checks of the system, the review, the comparison with git. */
export const CHECK_STEPS = ['system', 'review', 'git'] as const;
export type CheckStepName = (typeof CHECK_STEPS)[number];

/**
 * How a check that has ended went as a whole, and which step decided it.
 *
 * @param completed Whether the run completed: then every step passed.
 * @param outcomes What each step that ran recorded, in the order of `CHECK_STEPS`.
 */
export function resultOfCheck(
  completed: boolean,
  outcomes: readonly (ReviewOutcome | undefined)[],
): { result: TransportMarkRecord['result']; by: CheckStepName | null } {
  if (completed) return { result: 'passed', by: null };
  const blocked = outcomes.indexOf('blocked');
  if (blocked >= 0) return { result: 'failed', by: CHECK_STEPS[blocked] ?? null };
  const incomplete = outcomes.indexOf('incomplete');
  if (incomplete >= 0) return { result: 'incomplete', by: CHECK_STEPS[incomplete] ?? null };
  // Ended without a pass and without a record that says why: not a pass.
  return { result: 'failed', by: null };
}

/** The step of a template that says the feature is marked, if one does. */
export function markingStep(template: Template): CheckStep | undefined {
  for (const stage of template.stages) {
    for (const step of stage.steps ?? []) {
      if (
        step.type === 'check' &&
        step.target === 'transports' &&
        !step.checks.includes(GIT_CHECK) &&
        step.mark === 'link'
      ) {
        return step;
      }
    }
  }
  return undefined;
}

/**
 * The name of the link: the time first, so that the links of a feature sort by it, then the
 * result in a word, then what stood against a pass.
 *
 * @param unreviewed Whether a person continued the check without the AI review, which every
 *   model had declined: the name says so, whatever the result.
 */
export function markName(
  endedAt: string,
  result: TransportMarkRecord['result'],
  errors: number,
  unreviewed = false,
): string {
  const at = `${endedAt.slice(0, 10)} ${endedAt.slice(11, 16)} UTC`;
  const said =
    result === 'passed'
      ? 'passed'
      : result === 'failed'
        ? `failed${errors > 0 ? `, ${errors} error${errors === 1 ? '' : 's'}` : ''}`
        : 'incomplete, not everything could be checked';
  return `ECF check ${at}: ${said}${unreviewed ? `, ${NOT_REVIEWED_BY_AI}` : ''}`.slice(
    0,
    MAX_NAME,
  );
}

/** Runs of which this process knows that their template asks for no mark. */
const unmarked = new Set<string>();

/**
 * Runs whose mark could not be written: how often in a row, and from when it is tried again. In
 * the memory of this process: after a start, every run is tried at once.
 */
const refused = new Map<string, { times: number; notBefore: number }>();

/** Checks whose link "outdated" could not be written, as `refused` has it for the marks. */
const refusedOutdated = new Map<string, { times: number; notBefore: number }>();

/** How long a run waits after its mark was refused so many times in a row. */
export function pauseAfterRefusals(times: number): number {
  if (times < 2) return 0;
  return Math.min(FIRST_PAUSE_MS * 2 ** Math.min(times - 2, 30), LONGEST_PAUSE_MS);
}

interface Ended {
  ID: string;
  workItem: string;
  displayId: string;
  revision_ID: string;
  endedAt: string;
  endReason: string;
}

/** What the run ended with, as the link says it, and where the record of the mark belongs. */
async function markOf(
  run: Ended,
  publicUrl: string,
): Promise<{ mark: TransportMarkRecord; place?: { stage: string; round: number } } | undefined> {
  const { SELECT } = cds.ql;
  const already = await SELECT.one
    .from(ARTIFACTS)
    .columns('ID')
    .where({ kind: TRANSPORT_MARK, run_ID: run.ID });
  if (already) return undefined;
  const kept = (await SELECT.from(ARTIFACTS)
    .columns('kind', 'content', 'stage', 'round')
    .where({
      run_ID: run.ID,
      kind: { in: [TRANSPORT_CHECK, TRANSPORT_REVIEW, TRANSPORT_GIT] },
    })
    .orderBy('createdAt')) as {
    kind: string;
    content: string;
    stage: string;
    round: number;
  }[];
  // The last record of each kind is what the run ended with.
  const last = new Map<string, { outcome: ReviewOutcome; errors: number }>();
  for (const row of kept) {
    const record = JSON.parse(row.content) as {
      outcome: ReviewOutcome;
      findings?: { severity: string }[];
      review?: { findings?: { severity: string }[] } | null;
    };
    const findings = [...(record.findings ?? []), ...(record.review?.findings ?? [])];
    last.set(row.kind, {
      outcome: record.outcome,
      errors: findings.filter((finding) => finding.severity === 'error').length,
    });
  }
  // A person in place of the AI review: the run ended with no review of an agent, whatever one
  // of an earlier round said.
  const byPerson = await reviewByPersonOf(run.ID, [TRANSPORT_REVIEW]);
  if (byPerson) last.delete(TRANSPORT_REVIEW);
  const records = [...last.values()];
  const { result } = resultOfCheck(
    run.endReason === 'completed',
    [TRANSPORT_CHECK, TRANSPORT_REVIEW, TRANSPORT_GIT].map((kind) => last.get(kind)?.outcome),
  );
  const errors = records.reduce((sum, record) => sum + record.errors, 0);
  const place = kept.at(-1);
  return {
    mark: {
      feature: run.workItem,
      result,
      name: markName(run.endedAt, result, errors, byPerson !== undefined),
      url: runUrl(publicUrl, run.ID),
      ...(byPerson ? { unreviewed: true as const } : {}),
    },
    ...(place ? { place: { stage: place.stage, round: place.round } } : {}),
  };
}

/**
 * Marks the features whose check has ended and has no mark yet.
 *
 * Cloud ALM is asked outside any transaction: no connection to the database and no lock on a
 * run is held while it answers, or does not. The link is written first and the record of it
 * second. Writing the link again changes nothing, so a pass that ended between the two is made
 * up for by the next. Two passes at the same moment for the same run could both add the link;
 * the task runs one at a time in a process, and a pass is short enough not to be taken for dead
 * by another instance.
 *
 * @param publicUrl The address of ECF for people. Without it there is nothing to link to.
 * @returns How many features were marked.
 */
export async function markCheckedFeatures(
  publicUrl: string | undefined,
  now = Date.now(),
): Promise<number> {
  const writer = workItemPort()?.writer;
  if (!writer || publicUrl === undefined) return 0;
  const { SELECT, INSERT } = cds.ql;
  const began = Date.now();

  const ended = (await cds.tx(async () => {
    const runs = (await SELECT.from(RUNS)
      .columns('ID', 'workItem', 'displayId', 'revision_ID', 'endedAt', 'endReason')
      .where({
        kind: 'feature',
        // A run a person cancelled was not carried to a result.
        endReason: { in: ['completed', 'rejected', 'rework-limit'] },
        endedAt: { '>=': new Date(now - MARK_WITHIN_MS).toISOString() },
      })
      .orderBy('endedAt')) as Ended[];
    if (runs.length === 0) return [];
    const marked = (await SELECT.from(ARTIFACTS)
      .columns('run_ID')
      .where({ kind: TRANSPORT_MARK, run_ID: { in: runs.map((run) => run.ID) } })) as {
      run_ID: string;
    }[];
    const done = new Set(marked.map((row) => row.run_ID));
    // A run that is marked, or too old for a mark, waits for nothing any more.
    const open = new Set(runs.filter((run) => !done.has(run.ID)).map((run) => run.ID));
    for (const id of refused.keys()) if (!open.has(id)) refused.delete(id);
    return runs.filter((run) => open.has(run.ID) && !unmarked.has(run.ID));
  })) as Ended[];

  let count = 0;
  let asked = 0;
  for (const run of ended) {
    // What counts is how often Cloud ALM is asked: runs it refuses do not keep the others out.
    if (asked >= MAX_MARKS || Date.now() - began >= MARK_FOR_MS) break;
    if ((refused.get(run.ID)?.notBefore ?? 0) > now) continue;
    try {
      const template = await cds.tx(() => templateOfRevision(run.revision_ID));
      const step = markingStep(template);
      if (!step) {
        unmarked.add(run.ID);
        continue;
      }
      const found = await cds.tx(() => markOf(run, publicUrl));
      if (!found) continue;
      const { mark, place } = found;
      asked += 1;
      await writer.ensureLink(
        { kind: 'feature', id: run.workItem },
        { name: mark.name, url: mark.url },
      );
      const written = await inTransaction(async () => {
        // The lock keeps two instances from recording the mark of the same run twice.
        if (!(await lockRun(run.ID))) return false;
        const already = await SELECT.one
          .from(ARTIFACTS)
          .columns('ID')
          .where({ kind: TRANSPORT_MARK, run_ID: run.ID });
        if (already) return false;
        const content = canonicalJson(mark as unknown as JsonValue);
        await INSERT.into(ARTIFACTS).entries({
          ID: cds.utils.uuid(),
          run_ID: run.ID,
          stage: place?.stage ?? step.id,
          round: place?.round ?? 1,
          step: step.id,
          kind: TRANSPORT_MARK,
          content,
          hash: sha256(content),
          aiGenerated: false,
          createdAt: new Date().toISOString(),
        });
        await recordAuditEvent({
          actor: { kind: 'system', id: 'run-engine' },
          action: 'run.feature-marked',
          subject: { type: 'run', id: run.ID },
          details: { feature: run.displayId, result: mark.result, name: mark.name },
        });
        return true;
      });
      refused.delete(run.ID);
      if (written) count += 1;
    } catch (error) {
      // Cloud ALM did not take it now: it is tried again, after a pause when it happens again.
      const times = (refused.get(run.ID)?.times ?? 0) + 1;
      const pause = pauseAfterRefusals(times);
      refused.set(run.ID, { times, notBefore: now + pause });
      LOG.warn('the check of a feature could not be marked in Cloud ALM', {
        run: run.ID,
        feature: run.displayId,
        times,
        againInMinutes: Math.round(pause / 60_000),
        reason: (error as Error).message.replace(/\s+/g, ' ').slice(0, 300),
      });
    }
  }
  return count;
}

/** The permanent address of the page of a feature, told apart by the check it is written for. */
export function featureUrl(publicUrl: string, feature: string, check: string): string {
  return `${publicUrl.replace(/\/+$/, '')}/features/${encodeURIComponent(feature)}?check=${check}`;
}

/**
 * The name of the link that says a check is outdated. It begins as the link of the check does,
 * so that the two stand together where the links of the feature are sorted.
 */
export function outdatedName(checkedAt: string, outdatedAt: string, request: string): string {
  const moment = (time: string) => `${time.slice(0, 10)} ${time.slice(11, 16)} UTC`;
  return `ECF check ${moment(checkedAt)}: outdated since ${moment(outdatedAt)}, a later change was written into ${request}`.slice(
    0,
    MAX_NAME,
  );
}

interface Outdated {
  ID: string;
  run_ID: string;
  feature: string;
  checkedAt: string;
  outdatedAt: string;
  outdatedBy: string;
  outdatedRequest: string;
}

/**
 * Says on the feature in Cloud ALM that its check is outdated: one link for each check a
 * deployment made outdated, to the page of the feature in ECF, where it can be checked again.
 *
 * As the marks: Cloud ALM is asked outside any transaction, the link is written first and that
 * it was written second, and what Cloud ALM refuses is tried again with a pause that grows. Not
 * for a check whose run has not ended, whose template asks for no mark, or that a later check
 * of the feature has replaced.
 *
 * @returns How many checks were marked as outdated.
 */
export async function markOutdatedChecks(
  publicUrl: string | undefined,
  now = Date.now(),
): Promise<number> {
  const writer = workItemPort()?.writer;
  if (!writer || publicUrl === undefined) return 0;
  const { SELECT, UPDATE } = cds.ql;
  const began = Date.now();

  const open = (await cds.tx(async () => {
    const rows = (await SELECT.from(CHECKS)
      .columns(
        'ID',
        'run_ID',
        'feature',
        'checkedAt',
        'outdatedAt',
        'outdatedBy',
        'outdatedRequest',
      )
      .where({
        outdatedAt: { '>=': new Date(now - MARK_WITHIN_MS).toISOString() },
        outdatedLinkedAt: null,
        checkedAt: { '!=': null },
      })
      .orderBy('outdatedAt')) as Outdated[];
    for (const id of refusedOutdated.keys()) {
      if (!rows.some((row) => row.ID === id)) refusedOutdated.delete(id);
    }
    if (rows.length === 0) return [];
    // The check that holds for a feature is its latest one: an older one needs no notice.
    const latest = (await SELECT.from('ecf.LatestFeatureChecks')
      .columns('feature', 'checkedAt')
      .where({ feature: { in: [...new Set(rows.map((row) => row.feature))] } })) as {
      feature: string;
      checkedAt: string;
    }[];
    const holds = new Map(latest.map((row) => [row.feature, Date.parse(row.checkedAt)]));
    return rows.filter((row) => Date.parse(row.checkedAt) >= (holds.get(row.feature) ?? 0));
  })) as Outdated[];

  let count = 0;
  let asked = 0;
  for (const check of open) {
    if (asked >= MAX_MARKS || Date.now() - began >= MARK_FOR_MS) break;
    if ((refusedOutdated.get(check.ID)?.notBefore ?? 0) > now) continue;
    try {
      const run = (await cds.tx(() =>
        SELECT.one
          .from(RUNS)
          .columns('ID', 'displayId', 'revision_ID', 'endedAt')
          .where({ ID: check.run_ID }),
      )) as Pick<Ended, 'ID' | 'displayId' | 'revision_ID'> & { endedAt: string | null };
      // The link of the check names the time its run ended, and this one is named after it.
      if (!run?.endedAt || unmarked.has(run.ID)) continue;
      if (!markingStep(await cds.tx(() => templateOfRevision(run.revision_ID)))) {
        unmarked.add(run.ID);
        continue;
      }
      const name = outdatedName(run.endedAt, check.outdatedAt, check.outdatedRequest);
      asked += 1;
      await writer.ensureLink(
        { kind: 'feature', id: check.feature },
        { name, url: featureUrl(publicUrl, check.feature, check.ID) },
      );
      const written = await inTransaction(async () => {
        const changed = await UPDATE.entity(CHECKS)
          .set({ outdatedLinkedAt: new Date().toISOString() })
          .where({ ID: check.ID, outdatedLinkedAt: null });
        if (Number(changed) !== 1) return false;
        await recordAuditEvent({
          actor: { kind: 'system', id: 'run-engine' },
          action: 'run.feature-marked',
          subject: { type: 'run', id: run.ID },
          details: {
            feature: run.displayId,
            result: 'outdated',
            name,
            request: check.outdatedRequest,
            by: check.outdatedBy,
          },
        });
        return true;
      });
      refusedOutdated.delete(check.ID);
      if (written) count += 1;
    } catch (error) {
      const times = (refusedOutdated.get(check.ID)?.times ?? 0) + 1;
      const pause = pauseAfterRefusals(times);
      refusedOutdated.set(check.ID, { times, notBefore: now + pause });
      LOG.warn('that the check of a feature is outdated could not be said in Cloud ALM', {
        run: check.run_ID,
        feature: check.feature,
        times,
        againInMinutes: Math.round(pause / 60_000),
        reason: (error as Error).message.replace(/\s+/g, ' ').slice(0, 300),
      });
    }
  }
  return count;
}
