/**
 * The switch that stops all agent activity (requirement AI-11). A system admin sets it; every
 * agent step asks it before it starts.
 */
import cds from '@sap/cds';
import { recordAuditEvent } from '../audit/audit-store.ts';

const SETTINGS = 'ecf.Settings';
const AGENTS_STOPPED = 'agents.stopped';

/** How the reason begins with which an agent step fails that the switch kept from starting. */
const STOPPED = 'A system admin has stopped all agent steps.';

/**
 * Why an agent step did not start while the switch is set, as the run shows it. The step is
 * started again when agent steps are allowed (`retryStoppedSteps` in `srv/runs/steps.ts`).
 */
export const AGENTS_STOPPED_REASON = `${STOPPED} The step starts again by itself when a system admin allows agent steps.`;

/** The same for a step whose agent was at work in a job when the switch was set. */
export const AGENT_ENDED_REASON = `${STOPPED} The job the agent worked in was ended without a result. The step starts again by itself when a system admin allows agent steps.`;

/**
 * Whether a step failed because the switch was set: one that was kept from starting, or one
 * whose job was ended.
 */
export function stoppedForAgents(reason: string | undefined): boolean {
  return reason?.startsWith(STOPPED) === true;
}

/** Whether a system admin has stopped all agent steps. */
export async function agentsStopped(): Promise<boolean> {
  const row = (await cds.tx(() =>
    cds.ql.SELECT.one.from(SETTINGS).columns('value').where({ name: AGENTS_STOPPED }),
  )) as { value: string } | undefined;
  return row?.value === 'true';
}

/**
 * Stops or allows agent steps, and records who did it. No new step starts; the jobs in which
 * agents work are ended by `cancelAgentJobs` in `srv/runner/generation.ts`.
 *
 * @returns Whether the setting changed.
 */
export async function setAgentsStopped(stopped: boolean, person: string): Promise<boolean> {
  return cds.tx(async () => {
    const { SELECT, UPSERT } = cds.ql;
    const row = (await SELECT.one.from(SETTINGS).where({ name: AGENTS_STOPPED }).forUpdate()) as
      | { value: string }
      | undefined;
    if ((row?.value === 'true') === stopped) return false;
    await UPSERT.into(SETTINGS).entries({
      name: AGENTS_STOPPED,
      value: String(stopped),
      changedAt: new Date().toISOString(),
      changedBy: person,
    });
    await recordAuditEvent({
      actor: { kind: 'person', id: person },
      action: stopped ? 'agents.stopped' : 'agents.allowed',
      subject: { type: 'installation', id: 'agents' },
      details: {},
    });
    return true;
  });
}
