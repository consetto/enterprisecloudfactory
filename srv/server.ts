/**
 * Start-up of the backend, on top of CAP's standard server.
 */
import path from 'node:path';
import cds from '@sap/cds';
import { BackendAgents } from './agents/backend.ts';
import { claudeProblem, configuredClaude, publicUrl } from './agents/claude.ts';
import { CodeReviewExecutor } from './agents/code-review.ts';
import { DesignExecutor } from './agents/design.ts';
import { RequirementReviewExecutor } from './agents/requirement-review.ts';
import { TransportReviewExecutor } from './agents/transport-review.ts';
import { CheckSteps } from './checks/checks.ts';
import { OfflineCheckExecutor } from './checks/offline-check.ts';
import { configuredConnection, createWorkItemPort } from './cloud-alm/connection.ts';
import { configuredGitHub, createGitProvider } from './git/connection.ts';
import { deliveryHandler } from './git/deliveries.ts';
import {
  deploymentTarget,
  deploymentTargetNames,
  gitProvider,
  setDeploymentTarget,
  setGitProvider,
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
import { fillListColumns } from './reading/reader.ts';
import { GenerationExecutor } from './runner/generation.ts';
import { runnerSettings } from './runner/settings.ts';
import {
  isDevelopmentSignIn,
  refusedUnderDevelopmentSignIn,
  unsafeSignIn,
} from './start-up-checks.ts';
import { configuredDeploymentTargets, configuredSystems } from './systems/connection.ts';
import { SystemCheckExecutor } from './systems/system-check.ts';
import { TransportCheckExecutor } from './systems/transport-check.ts';
import { TransportGitExecutor } from './systems/transport-git.ts';
import { scheduleTask } from './tasks.ts';
import { FolderTemplates } from './templates/source.ts';
import { runAddress, serveUi } from './ui/static.ts';
import { FeatureExecutor } from './workitems/feature.ts';

const LOG = cds.log('ecf');

const refusal = unsafeSignIn(cds.env.requires.auth?.kind, process.env);
if (refusal !== undefined) throw new Error(refusal);

interface Settings {
  audit?: { verifyEvery?: string | false };
  cloudAlm?: { readEvery?: string | false; readTeamsEvery?: string | false };
  git?: { readEvery?: string | false; readJobsEvery?: string | false };
  runs?: { sweepEvery?: string | false };
  templates?: { folder?: string };
}
const settings = (): Settings => (cds.env as { ecf?: Settings }).ecf ?? {};

// Liveness is CAP's own /health. Readiness says more: the database answers and is deployed.
cds.on('bootstrap', (app) => {
  app.get('/ready', readinessHandler);
  // Where the git provider delivers its events. No sign-in: a delivery carries a signature.
  app.post('/webhooks/github', deliveryHandler);
  // Everything below signs a person in. With the test users of the configuration file that is
  // done only for requests from this machine (start-up-checks.ts).
  if (isDevelopmentSignIn(cds.env.requires.auth?.kind)) {
    app.use((req, res, next) => {
      // CAP's liveness check signs nobody in and tells nothing.
      if (req.path === '/health') return next();
      const why = refusedUnderDevelopmentSignIn(req.socket.remoteAddress, req.headers, process.env);
      if (why === undefined) return next();
      res.status(403).type('text/plain').send(why);
    });
  }
  // The permanent address of a run (VIS-18, UI-17), which ECF writes to work items and to pull
  // requests. It leads to the page of the run in the UI; with `path`, and `line`, to that place
  // in the change of the run.
  app.get('/runs/:id', (req, res) => {
    const id = String(req.params.id);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      res.sendStatus(404);
      return;
    }
    res.redirect(302, runAddress(id, req.query.path, req.query.line));
  });
  serveUi(app);
});

cds.once('served', async () => {
  // How often the audit record is verified. `false` switches the scheduled verification off.
  const every = settings().audit?.verifyEvery ?? '24h';
  if (every === false) return;
  // Every instance asks for the same named task; the queue keeps one.
  await scheduleTask({
    service: 'AuditTasks',
    event: 'verifyRecord',
    every,
    name: 'ecf-audit-verification',
  });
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
  // The feature of a run in Cloud ALM (SOL-06). Whether ECF may write there, the step says
  // when a template with it is checked.
  if (!stepExecutor('cloud-alm')) {
    const url = publicUrl();
    setStepExecutor('cloud-alm', new FeatureExecutor(url === undefined ? {} : { publicUrl: url }));
  }
  // Deployment and system checks run in the backend, without an agent (D45).
  if (!stepExecutor('check')) {
    const url = publicUrl();
    const settings = url === undefined ? {} : { publicUrl: url };
    setStepExecutor(
      'check',
      new CheckSteps(
        new OfflineCheckExecutor(settings),
        new SystemCheckExecutor(settings),
        new TransportCheckExecutor(settings),
        new TransportGitExecutor(settings),
      ),
    );
  }
  // Agent steps in the backend need a key for the model. Without one they cannot run, and a
  // template that has one is refused when it is activated.
  if (!stepExecutor('agent:backend')) {
    const claude = configuredClaude();
    if (claude) {
      const url = publicUrl();
      const settings = url === undefined ? {} : { publicUrl: url };
      setStepExecutor(
        'agent:backend',
        new BackendAgents(
          new RequirementReviewExecutor(claude, settings),
          new CodeReviewExecutor(claude, settings),
          new DesignExecutor(claude),
          new TransportReviewExecutor(claude),
        ),
      );
      LOG.info('agent steps in the backend use the Claude API', {
        model: claude.model,
        endpoint: claude.endpoint,
        writesToCloudAlm: workItemPort()?.writer !== undefined,
      });
      // A key that the interface refuses is said at the start, not by the first step that fails.
      void claudeProblem(claude).then((problem) => {
        if (problem) LOG.warn('the key for the model cannot be used now', { reason: problem });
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
  if (every !== false) {
    await scheduleTask({
      service: 'ReadingTasks',
      event: 'readCloudAlm',
      every,
      name: 'ecf-cloud-alm-reading',
    });
    LOG.info('scheduled reading of Cloud ALM', { every });
  }
  // How often the teams of the connected projects are read: who is in a team reaches the
  // project in ECF (NFR-01 asks for once an hour at least). `false` switches it off; access
  // then stays as it was read last and as system admins decide.
  const teamsEvery = settings().cloudAlm?.readTeamsEvery ?? '1h';
  if (teamsEvery === false) return;
  await scheduleTask({
    service: 'ReadingTasks',
    event: 'readTeams',
    every: teamsEvery,
    name: 'ecf-cloud-alm-teams',
  });
  LOG.info('scheduled reading of the teams of Cloud ALM', { every: teamsEvery });
});

cds.once('served', async () => {
  // States stored before the lists of the UI had their columns get them now.
  try {
    const filled = await fillListColumns();
    if (filled > 0) LOG.info('filled the list columns of stored work items', { filled });
  } catch (error) {
    LOG.warn('the list columns of stored work items could not be filled', error);
  }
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
  await scheduleTask({ service: 'RunTasks', event: 'sweep', every, name: 'ecf-run-sweep' });
  LOG.info('scheduled the sweep of runs', { every });
});

cds.once('served', async () => {
  // A port that is already there was put there on purpose, by a test.
  if (!gitProvider()) {
    try {
      const connection = configuredGitHub();
      if (connection) setGitProvider(createGitProvider(connection));
    } catch (error) {
      LOG.error((error as Error).message);
    }
  }
  const provider = gitProvider();
  if (!provider) {
    LOG.warn('no GitHub App is configured: ECF reads no repository and no pull request');
    return;
  }
  // How often the pull requests are read that runs wait for (GIT-07). `false` switches it off.
  const every = settings().git?.readEvery ?? '1min';
  LOG.info('ECF works with repositories as an App', { provider: provider.label, readEvery: every });
  // Agents that generate work in jobs of the provider's pipeline (architecture, section 7.4).
  if (!stepExecutor('agent:runner')) setStepExecutor('agent:runner', new GenerationExecutor());
  const runner = runnerSettings();
  if (!runner.commit || !runner.checkCommit) {
    LOG.warn(
      'the commit of the pipeline of a job is not named (ecf.runner.commit, ecf.runner.checkCommit): ECF takes a result from any commit the caller on the default branch pins',
    );
  }
  if (every !== false) {
    await scheduleTask({
      service: 'RunTasks',
      event: 'readPullRequests',
      every,
      name: 'ecf-pull-request-reading',
    });
  }
  // How often the jobs of agents are read. A job takes minutes; its result is not urgent.
  const jobsEvery = settings().git?.readJobsEvery ?? '20s';
  if (jobsEvery !== false) {
    await scheduleTask({
      service: 'RunTasks',
      event: 'readRunnerJobs',
      every: jobsEvery,
      name: 'ecf-runner-job-reading',
    });
  }
});

export default cds.server;
