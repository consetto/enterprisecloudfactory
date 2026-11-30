/**
 * The switch that stops all agent activity (requirement AI-11). An administrator sets it; every
 * agent step asks it before it starts.
 */
import cds from '@sap/cds';
import { recordAuditEvent } from '../audit/audit-store.ts';

const SETTINGS = 'ecf.Settings';
const AGENTS_STOPPED = 'agents.stopped';

/** Whether an administrator has stopped all agent steps. */
export async function agentsStopped(): Promise<boolean> {
  const row = (await cds.tx(() =>
    cds.ql.SELECT.one.from(SETTINGS).columns('value').where({ name: AGENTS_STOPPED }),
  )) as { value: string } | undefined;
  return row?.value === 'true';
}

/**
 * Stops or allows agent steps, and records who did it. Running steps finish; no new one starts.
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
