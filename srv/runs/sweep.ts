/**
 * The sweep: what makes sure that no run waits forever for something that will not come
 * (architecture, section 7.1).
 *
 * The queue delivers a step execution, but it does not notice when the instance that took a
 * message dies with it (spike SP-1). So every wait of a run has a time written next to it, and
 * this task, which runs at intervals on one instance, acts when a time has passed:
 *
 *   - a step execution that nobody took from the queue is handed to the queue again;
 *   - one whose instance gives no sign of life is given up as lost, and the engine starts it again;
 *   - one that ran past its time limit fails;
 *   - a gate past its time limit is marked as overdue.
 *
 * Everything here may run twice or on two instances: each case is checked again under the lock of
 * the run before anything is done.
 */
import cds from '@sap/cds';
import { type ExecutionRow, giveUpStep } from './steps.ts';
import { applyRunEvent, ENGINE, enqueueStep } from './store.ts';

const STEPS = 'ecf.StepExecutions';
const STAGES = 'ecf.StageInstances';

/** How often a step execution is handed to the queue before it counts as lost. */
export const MAX_DISPATCHES = 5;

const LOG = cds.log('runs');

export interface SweepOptions {
  /** The moment the sweep takes for now. For tests. */
  now?: Date;
  /** How long a step execution may lie in the queue untaken, in milliseconds. */
  pendingGraceMs?: number;
  /** How long a running step may give no sign of life, in milliseconds. */
  heartbeatGraceMs?: number;
}

export interface SweepResult {
  /** Step executions handed to the queue again. */
  redispatched: number;
  /** Step executions given up because their instance was gone. */
  lost: number;
  /** Step executions that ran past their time limit. */
  overdue: number;
  /** Gates marked as overdue. */
  gatesOverdue: number;
}

/**
 * How long a step may lie in the queue untaken, or run without a sign of life, before the sweep
 * acts. A minute each, unless the installation says otherwise under `ecf.runs`.
 */
function graceMs(setting: 'untakenAfterSeconds' | 'lostAfterSeconds'): number {
  const seconds = (cds.env as { ecf?: { runs?: Record<string, unknown> } }).ecf?.runs?.[setting];
  return typeof seconds === 'number' && seconds > 0 ? seconds * 1000 : 60_000;
}

export async function sweepRuns(options: SweepOptions = {}): Promise<SweepResult> {
  const { SELECT, UPDATE } = cds.ql;
  const now = options.now ?? new Date();
  // Times are compared as moments, not as text: the database may write more digits than ECF does.
  const moment = (time: string | Date) => new Date(time).getTime();
  const pendingSince = now.getTime() - (options.pendingGraceMs ?? graceMs('untakenAfterSeconds'));
  const silentSince = now.getTime() - (options.heartbeatGraceMs ?? graceMs('lostAfterSeconds'));
  const result: SweepResult = { redispatched: 0, lost: 0, overdue: 0, gatesOverdue: 0 };

  const open = (await cds.tx(() =>
    SELECT.from(STEPS)
      .columns('ID', 'state', 'dispatchedAt', 'dispatches', 'heartbeatAt', 'dueAt')
      .where({ state: { in: ['pending', 'running', 'waiting'] } }),
  )) as ExecutionRow[];

  for (const row of open) {
    try {
      const untaken = (r: ExecutionRow) =>
        r.state === 'pending' && moment(r.dispatchedAt) < pendingSince;
      const silent = (r: ExecutionRow) =>
        r.state === 'running' && r.heartbeatAt !== null && moment(r.heartbeatAt) < silentSince;
      const late = (r: ExecutionRow) =>
        r.state !== 'pending' && r.dueAt !== null && moment(r.dueAt) < now.getTime();

      if (untaken(row) && row.dispatches < MAX_DISPATCHES) {
        const again = await cds.tx(async () => {
          const fresh = (await SELECT.one.from(STEPS).where({ ID: row.ID }).forUpdate()) as
            | ExecutionRow
            | undefined;
          if (!fresh || !untaken(fresh)) return false;
          await UPDATE.entity(STEPS)
            .set({ dispatchedAt: now.toISOString(), dispatches: fresh.dispatches + 1 })
            .where({ ID: row.ID });
          await enqueueStep(row.ID);
          return true;
        });
        if (again) result.redispatched += 1;
      } else if (untaken(row) || silent(row)) {
        if (await giveUpStep(row.ID, 'lost', (fresh) => untaken(fresh) || silent(fresh))) {
          result.lost += 1;
        }
      } else if (late(row)) {
        if (await giveUpStep(row.ID, 'overdue', late)) result.overdue += 1;
      }
    } catch (error) {
      LOG.error('sweeping a step execution failed', { execution: row.ID, error });
    }
  }

  const gates = (await cds.tx(() =>
    SELECT.from(STAGES)
      .columns('run_ID', 'stage', 'round')
      .where({
        state: 'awaiting-decision',
        overdueAt: null,
        gateDueAt: { '<': now.toISOString() },
      }),
  )) as { run_ID: string; stage: string; round: number }[];
  for (const gate of gates) {
    try {
      const applied = await applyRunEvent(
        gate.run_ID,
        { type: 'gate-overdue', stage: gate.stage, round: gate.round },
        ENGINE,
      );
      if (applied && applied.ignored === undefined) result.gatesOverdue += 1;
    } catch (error) {
      LOG.error('marking a gate as overdue failed', { run: gate.run_ID, error });
    }
  }
  return result;
}
