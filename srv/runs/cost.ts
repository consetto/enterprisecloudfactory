/**
 * What a whole run may cost (requirement AI-11; architecture, section 7.3 and section 11,
 * point 135).
 *
 * Every agent step has a limit of its own, which its executor keeps. A run has many steps, and
 * rounds, and retries by hand: without a limit for the run their sum is open. The limit of a run
 * is the one its template names, or the one of the installation (`ecf.runs.costLimit`) where the
 * template names none, or what a process admin set for this one run. An agent step starts only
 * while what the run has cost so far, with the limit of that step, stays within it.
 *
 * What a run has cost is the sum of what its calls of agents cost, in the backend and in jobs
 * of the pipeline, also of those that failed. A job that is still running is not in it.
 */
import type { Step, Template } from '@ecf/core';
import cds from '@sap/cds';
import { recordAuditEvent } from '../audit/audit-store.ts';
import { templateOfRevision } from '../templates/templates.ts';

const RUNS = 'ecf.Runs';
const INVOCATIONS = 'ecf.AgentInvocations';

/** The most a limit can be set to, in US dollars. */
export const HIGHEST_COST_LIMIT = 100_000;

interface CostSettings {
  ecf?: { runs?: { costLimit?: number } };
}

/** The limit of the installation for a run whose template names none, or nothing. */
export function installationCostLimit(): number | undefined {
  const limit = (cds.env as unknown as CostSettings).ecf?.runs?.costLimit;
  return typeof limit === 'number' && limit > 0 ? limit : undefined;
}

/**
 * What a run may cost, or nothing when nothing limits it.
 *
 * @param set What a process admin set for this run, or nothing.
 */
export function costLimitOf(
  set: number | string | null | undefined,
  template: Pick<Template, 'limits'>,
): number | undefined {
  const own = set === null || set === undefined ? Number.NaN : Number(set);
  if (Number.isFinite(own) && own > 0) return own;
  return template.limits?.cost ?? installationCostLimit();
}

/** What the calls of agents of some runs have cost so far, by run. */
export async function costOfRuns(runs: readonly string[]): Promise<Map<string, number>> {
  const spent = new Map<string, number>(runs.map((run) => [run, 0]));
  if (runs.length === 0) return spent;
  const rows = (await cds.ql.SELECT.from(INVOCATIONS)
    .columns('run_ID', 'sum(cost) as cost')
    .where({ run_ID: { in: [...runs] } })
    .groupBy('run_ID')) as { run_ID: string; cost: number | string | null }[];
  for (const row of rows) spent.set(row.run_ID, Number(row.cost ?? 0));
  return spent;
}

const dollars = (amount: number) => amount.toFixed(2);

/**
 * Why an agent step of a run does not start for what it may cost, or nothing when it starts.
 */
export async function refusedForCost(
  run: { ID: string; costLimit?: number | string | null },
  template: Pick<Template, 'limits'>,
  step: Step,
): Promise<string | undefined> {
  if (step.type !== 'agent') return undefined;
  const limit = costLimitOf(run.costLimit, template);
  if (limit === undefined) return undefined;
  const spent = (await cds.tx(() => costOfRuns([run.ID]))).get(run.ID) ?? 0;
  const next = step.limits?.cost ?? 0;
  // A hundredth of a cent of room: sums of decimals are not compared to the last digit.
  if (spent + next <= limit + 0.0001) return undefined;
  return `The run has cost ${dollars(spent)} US dollars and may cost ${dollars(limit)}. Step "${step.id}" may cost ${dollars(next)} more, which does not fit. A process admin can raise the limit of this run; the step can be retried then.`;
}

/** A request that cannot be carried out as asked; `status` is the HTTP status it deserves. */
export class CostError extends Error {
  override readonly name = 'CostError';
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * Raises what one run may cost, and records who did it. The limit of a run only ever goes up
 * this way: to let a run cost less, cancel it.
 */
export async function raiseCostLimit(runId: string, limit: number, by: string): Promise<void> {
  if (!Number.isFinite(limit) || limit <= 0 || limit > HIGHEST_COST_LIMIT) {
    throw new CostError(
      400,
      `A cost limit is an amount in US dollars, up to ${HIGHEST_COST_LIMIT}.`,
    );
  }
  await cds.tx(async () => {
    const { SELECT, UPDATE } = cds.ql;
    const run = (await SELECT.one
      .from(RUNS)
      .columns('ID', 'revision_ID', 'costLimit', 'status')
      .where({ ID: runId })
      .forUpdate()) as
      | { ID: string; revision_ID: string; costLimit: number | string | null; status: string }
      | undefined;
    if (!run) throw new CostError(404, 'There is no such run.');
    if (run.status === 'completed' || run.status === 'stopped') {
      throw new CostError(409, 'The run has ended.');
    }
    const before = costLimitOf(run.costLimit, await templateOfRevision(run.revision_ID));
    if (before !== undefined && limit <= before) {
      throw new CostError(
        409,
        `The run may cost ${dollars(before)} US dollars already. A limit is raised, not lowered.`,
      );
    }
    const spent = (await costOfRuns([runId])).get(runId) ?? 0;
    await UPDATE.entity(RUNS)
      .set({ costLimit: Math.round(limit * 100) / 100 })
      .where({ ID: runId });
    await recordAuditEvent({
      actor: { kind: 'person', id: by },
      action: 'run.cost-limit-raised',
      subject: { type: 'run', id: runId },
      details: { before: before ?? null, after: Math.round(limit * 100) / 100, spent },
    });
  });
}
