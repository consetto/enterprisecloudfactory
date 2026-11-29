/**
 * Start-up of the backend, on top of CAP's standard server.
 */
import cds from '@sap/cds';
import { unsafeSignIn } from './start-up-checks.ts';

const LOG = cds.log('ecf');

const refusal = unsafeSignIn(cds.env.requires.auth?.kind, process.env);
if (refusal !== undefined) throw new Error(refusal);

/** How often the audit record is verified. `false` switches the scheduled verification off. */
function auditVerificationInterval(): string | false {
  const configured = (cds.env as { ecf?: { audit?: { verifyEvery?: string | false } } }).ecf?.audit
    ?.verifyEvery;
  return configured ?? '24h';
}

cds.once('served', async () => {
  const every = auditVerificationInterval();
  if (every === false) return;
  // Every instance asks for the same named task; the queue keeps one.
  const tasks = await cds.connect.to('AuditTasks');
  await tasks.schedule('verifyRecord', {}).every(every).as('ecf-audit-verification');
  LOG.info('scheduled verification of the audit record', { every });
});

export default cds.server;
