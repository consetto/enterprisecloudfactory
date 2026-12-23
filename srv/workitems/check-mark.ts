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
 * A run ends where a step blocks, so no step can write the mark: the sweep of runs does, for
 * every run that has ended and has none yet. What Cloud ALM refuses now is tried again at the
 * next sweep, for some days.
 */
import { createHash } from 'node:crypto';
import {
  type CheckStep,
  canonicalJson,
  GIT_CHECK,
  type JsonValue,
  type ReviewOutcome,
  type Template,
} from '@ecf/core';
import cds from '@sap/cds';
import { runUrl } from '../agents/requirement-review.ts';
import { TRANSPORT_REVIEW } from '../agents/transport-review.ts';
import { recordAuditEvent } from '../audit/audit-store.ts';
import { workItemPort } from '../ports.ts';
import { inTransaction, lockRun } from '../runs/store.ts';
import { TRANSPORT_CHECK } from '../systems/transport-check.ts';
import { TRANSPORT_GIT } from '../systems/transport-git.ts';
import { templateOfRevision } from '../templates/templates.ts';

const RUNS = 'ecf.Runs';
const ARTIFACTS = 'ecf.Artifacts';

/** The kind of the record of a mark ECF wrote. */
export const TRANSPORT_MARK = 'transport-mark';

/** A run that ended longer ago than this gets no mark any more. */
const MARK_WITHIN_MS = 7 * 24 * 3_600_000;
/** How many runs one sweep marks at most. */
const MAX_MARKS = 20;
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
 */
export function markName(
  endedAt: string,
  result: TransportMarkRecord['result'],
  errors: number,
): string {
  const at = `${endedAt.slice(0, 10)} ${endedAt.slice(11, 16)} UTC`;
  const said =
    result === 'passed'
      ? 'passed'
      : result === 'failed'
        ? `failed${errors > 0 ? `, ${errors} error${errors === 1 ? '' : 's'}` : ''}`
        : 'incomplete, not everything could be checked';
  return `ECF check ${at}: ${said}`.slice(0, MAX_NAME);
}

/** Runs of which this process knows that their template asks for no mark. */
const unmarked = new Set<string>();

interface Ended {
  ID: string;
  workItem: string;
  displayId: string;
  revision_ID: string;
  endedAt: string;
  endReason: string;
}

/**
 * Marks the features whose check has ended and has no mark yet.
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
    return runs.filter((run) => !done.has(run.ID) && !unmarked.has(run.ID));
  })) as Ended[];

  let count = 0;
  for (const run of ended) {
    if (count >= MAX_MARKS) break;
    try {
      const template = await cds.tx(() => templateOfRevision(run.revision_ID));
      const step = markingStep(template);
      if (!step) {
        unmarked.add(run.ID);
        continue;
      }
      const written = await inTransaction(async () => {
        // The lock keeps two instances from marking the same run at the same time.
        if (!(await lockRun(run.ID))) return false;
        const already = await SELECT.one
          .from(ARTIFACTS)
          .columns('ID')
          .where({ kind: TRANSPORT_MARK, run_ID: run.ID });
        if (already) return false;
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
        const records = [...last.values()];
        const { result } = resultOfCheck(
          run.endReason === 'completed',
          [TRANSPORT_CHECK, TRANSPORT_REVIEW, TRANSPORT_GIT].map((kind) => last.get(kind)?.outcome),
        );
        const errors = records.reduce((sum, record) => sum + record.errors, 0);
        const mark: TransportMarkRecord = {
          feature: run.workItem,
          result,
          name: markName(run.endedAt, result, errors),
          url: runUrl(publicUrl, run.ID),
        };
        await writer.ensureLink(
          { kind: 'feature', id: run.workItem },
          { name: mark.name, url: mark.url },
        );
        const content = canonicalJson(mark as unknown as JsonValue);
        const place = kept.at(-1);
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
          details: { feature: run.displayId, result, name: mark.name },
        });
        return true;
      });
      if (written) count += 1;
    } catch (error) {
      // Cloud ALM did not take it now: the next sweep tries again.
      LOG.warn('the check of a feature could not be marked in Cloud ALM', {
        run: run.ID,
        feature: run.displayId,
        reason: (error as Error).message.replace(/\s+/g, ' ').slice(0, 300),
      });
    }
  }
  return count;
}
