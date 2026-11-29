/**
 * Start-up of the backend, on top of CAP's standard server.
 */
import cds from '@sap/cds';
import { configuredConnection, createWorkItemPort } from './cloud-alm/connection.ts';
import { setWorkItemPort, workItemPort } from './ports.ts';
import { readinessHandler } from './readiness.ts';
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

/**
 * How often the work items of connected projects are read (requirement CALM-02). `false` switches
 * the scheduled reading off.
 */
function cloudAlmReadingInterval(): string | false {
  const configured = (cds.env as { ecf?: { cloudAlm?: { readEvery?: string | false } } }).ecf
    ?.cloudAlm?.readEvery;
  return configured ?? '1min';
}

// Liveness is CAP's own /health. Readiness says more: the database answers and is deployed.
cds.on('bootstrap', (app) => {
  app.get('/ready', readinessHandler);
});

cds.once('served', async () => {
  const every = auditVerificationInterval();
  if (every === false) return;
  // Every instance asks for the same named task; the queue keeps one.
  const tasks = await cds.connect.to('AuditTasks');
  await tasks.schedule('verifyRecord', {}).every(every).as('ecf-audit-verification');
  LOG.info('scheduled verification of the audit record', { every });
});

cds.once('served', async () => {
  // A port that is already there was put there on purpose, by a test.
  if (!workItemPort()) {
    const connection = configuredConnection();
    if (connection) setWorkItemPort(createWorkItemPort(connection));
  }
  const every = cloudAlmReadingInterval();
  if (!workItemPort()) {
    LOG.warn('no connection to Cloud ALM is configured: work items are not read');
    return;
  }
  if (every === false) return;
  const tasks = await cds.connect.to('ReadingTasks');
  await tasks.schedule('readCloudAlm', {}).every(every).as('ecf-cloud-alm-reading');
  LOG.info('scheduled reading of Cloud ALM', { every });
});

export default cds.server;
