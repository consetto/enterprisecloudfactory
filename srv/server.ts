/**
 * Start-up of the backend, on top of CAP's standard server.
 */
import path from 'node:path';
import cds from '@sap/cds';
import { configuredConnection, createWorkItemPort } from './cloud-alm/connection.ts';
import { setTemplateSource, setWorkItemPort, templateSource, workItemPort } from './ports.ts';
import { readinessHandler } from './readiness.ts';
import { unsafeSignIn } from './start-up-checks.ts';
import { FolderTemplates } from './templates/source.ts';

const LOG = cds.log('ecf');

const refusal = unsafeSignIn(cds.env.requires.auth?.kind, process.env);
if (refusal !== undefined) throw new Error(refusal);

interface Settings {
  audit?: { verifyEvery?: string | false };
  cloudAlm?: { readEvery?: string | false };
  runs?: { sweepEvery?: string | false };
  templates?: { folder?: string };
}
const settings = (): Settings => (cds.env as { ecf?: Settings }).ecf ?? {};

// Liveness is CAP's own /health. Readiness says more: the database answers and is deployed.
cds.on('bootstrap', (app) => {
  app.get('/ready', readinessHandler);
});

cds.once('served', async () => {
  // How often the audit record is verified. `false` switches the scheduled verification off.
  const every = settings().audit?.verifyEvery ?? '24h';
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
  // How often the work items of connected projects are read (requirement CALM-02). `false`
  // switches the scheduled reading off.
  const every = settings().cloudAlm?.readEvery ?? '1min';
  if (!workItemPort()) {
    LOG.warn('no connection to Cloud ALM is configured: work items are not read');
    return;
  }
  if (every === false) return;
  const tasks = await cds.connect.to('ReadingTasks');
  await tasks.schedule('readCloudAlm', {}).every(every).as('ecf-cloud-alm-reading');
  LOG.info('scheduled reading of Cloud ALM', { every });
});

cds.once('served', async () => {
  // Process templates come from a folder of the installation until they are loaded from git.
  if (!templateSource()) {
    const folder = path.resolve(cds.root, settings().templates?.folder ?? 'templates');
    setTemplateSource(new FolderTemplates(folder));
    LOG.info('process templates are loaded from a folder', { folder });
  }
  // How often the sweep looks at what runs wait for. `false` switches it off.
  const every = settings().runs?.sweepEvery ?? '30s';
  if (every === false) return;
  const tasks = await cds.connect.to('RunTasks');
  await tasks.schedule('sweep', {}).every(every).as('ecf-run-sweep');
  LOG.info('scheduled the sweep of runs', { every });
});

export default cds.server;
