/**
 * Start-up of the backend, on top of CAP's standard server.
 */
import path from 'node:path';
import cds from '@sap/cds';
import { configuredClaude, publicUrl } from './agents/claude.ts';
import { RequirementReviewExecutor } from './agents/requirement-review.ts';
import { configuredConnection, createWorkItemPort } from './cloud-alm/connection.ts';
import {
  deploymentTarget,
  deploymentTargetNames,
  setDeploymentTarget,
  setStepExecutor,
  setSystemPort,
  setTemplateSource,
  setWorkItemPort,
  stepExecutor,
  systemNames,
  systemPort,
  templateSource,
  workItemPort,
} from './ports.ts';
import { readinessHandler } from './readiness.ts';
import { unsafeSignIn } from './start-up-checks.ts';
import { configuredDeploymentTargets, configuredSystems } from './systems/connection.ts';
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
  // The permanent address of a run (VIS-18), which ECF writes to work items. Until the UI
  // exists it leads to the run as the run service returns it; sign-in is asked for there.
  app.get('/runs/:id', (req, res) => {
    const id = String(req.params.id);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      res.sendStatus(404);
      return;
    }
    res.redirect(302, `/odata/v4/run/Runs(${id})?$expand=stages,steps,history,decisions`);
  });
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
  // The SAP systems agents may read. A system a test put there stays.
  for (const [name, system] of configuredSystems()) {
    if (!systemPort(name)) setSystemPort(name, system);
  }
  if (systemNames().length > 0) {
    LOG.info('agents may read SAP systems through ARC-1', { systems: systemNames() });
  }
  // The SAP systems ECF may deploy to, each with the role the installation gave it.
  const deployment = configuredDeploymentTargets();
  for (const problem of deployment.problems) LOG.warn(problem);
  for (const [name, target] of deployment.targets) {
    if (!deploymentTarget(name)) setDeploymentTarget(name, target);
  }
  if (deploymentTargetNames().length > 0) {
    LOG.info('ECF may deploy to SAP systems through ARC-1', {
      systems: deploymentTargetNames().map((name) => `${name} (${deploymentTarget(name)?.role})`),
    });
  }
  // Agent steps in the backend need a key for the model. Without one they cannot run, and a
  // template that has one is refused when it is activated.
  if (!stepExecutor('agent:backend')) {
    const claude = configuredClaude();
    if (claude) {
      const url = publicUrl();
      setStepExecutor(
        'agent:backend',
        new RequirementReviewExecutor(claude, url === undefined ? {} : { publicUrl: url }),
      );
      LOG.info('agent steps in the backend use the Claude API', {
        model: claude.model,
        endpoint: claude.endpoint,
        writesToCloudAlm: workItemPort()?.writer !== undefined,
      });
    } else {
      LOG.warn('no key for a model is configured: agent steps in the backend cannot run');
    }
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
