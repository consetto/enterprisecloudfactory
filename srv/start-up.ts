/**
 * What the backend puts in place at its start, and the work it schedules then (architecture,
 * section 7.1).
 *
 * The order matters. A scheduled task is carried out at once when it is due, and after the death
 * of an instance it is: the sweep then takes a step that waits, and looks for what carries it
 * out. So everything a task may need is in place before the first task is asked for: the
 * connections to the outside, the source of the templates, and what carries out the steps.
 * `install` does that without waiting for anything, `schedule` asks for the tasks.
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
import { GenerationExecutor } from './runner/generation.ts';
import { runnerSettings } from './runner/settings.ts';
import { configuredDeploymentTargets, configuredSystems } from './systems/connection.ts';
import { SystemCheckExecutor } from './systems/system-check.ts';
import { TransportCheckExecutor } from './systems/transport-check.ts';
import { TransportGitExecutor } from './systems/transport-git.ts';
import { type ScheduledTask, scheduleTask } from './tasks.ts';
import { FolderTemplates } from './templates/source.ts';
import { FeatureExecutor } from './workitems/feature.ts';

const LOG = cds.log('ecf');

interface Settings {
  audit?: { verifyEvery?: string | false };
  cloudAlm?: {
    readEvery?: string | false;
    readTeamsEvery?: string | false;
    markEvery?: string | false;
    compareEvery?: string | false;
  };
  git?: { readEvery?: string | false; readJobsEvery?: string | false };
  runs?: { sweepEvery?: string | false };
  keys?: { checkEvery?: string | false };
  templates?: { folder?: string };
}
const settings = (): Settings => (cds.env as { ecf?: Settings }).ecf ?? {};

/**
 * Reads one part of the configuration and builds what it describes. A part that cannot be read,
 * a key file that is missing or an address that is none, is said in the log as an error, and the
 * backend starts without that connection: what does not need it goes on, and the pages of the
 * installation say what is missing. One behaviour for every connection.
 */
function connected<T>(what: string, build: () => T): T | undefined {
  try {
    return build();
  } catch (error) {
    LOG.error(`${what} cannot be used as configured: the backend starts without it`, {
      reason: (error as Error).message,
    });
    return undefined;
  }
}

/**
 * Puts in place what the work of the backend needs. Nothing here waits: when it returns,
 * everything is there. What is already there stays: a test put it there on purpose.
 */
export function install(): void {
  if (!workItemPort()) {
    const port = connected('the connection to Cloud ALM', () => {
      const connection = configuredConnection();
      return connection ? createWorkItemPort(connection) : undefined;
    });
    if (port) setWorkItemPort(port);
  }
  if (!workItemPort()) {
    LOG.warn('no connection to Cloud ALM is configured: work items are not read');
  }
  // The SAP systems agents may read.
  for (const [name, system] of connected('the SAP systems agents may read', configuredSystems) ??
    []) {
    if (!systemPort(name)) setSystemPort(name, system);
  }
  if (systemNames().length > 0) {
    LOG.info('agents may read SAP systems through ARC-1', { systems: systemNames() });
  }
  // The SAP systems ECF may deploy to, each with the role the installation gave it.
  const deployment = connected(
    'the SAP systems ECF may deploy to',
    configuredDeploymentTargets,
  ) ?? { targets: new Map(), problems: [] };
  for (const problem of deployment.problems) LOG.warn(problem);
  for (const [name, target] of deployment.targets) {
    if (!deploymentTarget(name)) setDeploymentTarget(name, target);
  }
  if (deploymentTargetNames().length > 0) {
    LOG.info('ECF may deploy to SAP systems through ARC-1', {
      systems: deploymentTargetNames().map((name) => `${name} (${deploymentTarget(name)?.role})`),
    });
  }
  // Process templates come from a folder of the installation until they are loaded from git.
  if (!templateSource()) {
    const folder = path.resolve(cds.root, settings().templates?.folder ?? 'templates');
    setTemplateSource(new FolderTemplates(folder));
    LOG.info('process templates are loaded from a folder', { folder });
  }
  if (!gitProvider()) {
    const provider = connected('the GitHub App', () => {
      const connection = configuredGitHub();
      return connection ? createGitProvider(connection) : undefined;
    });
    if (provider) setGitProvider(provider);
  }

  const url = publicUrl();
  const address = url === undefined ? {} : { publicUrl: url };
  // The feature of a run in Cloud ALM (SOL-06). Whether ECF may write there, the step says
  // when a template with it is checked.
  if (!stepExecutor('cloud-alm')) setStepExecutor('cloud-alm', new FeatureExecutor(address));
  // Deployment and system checks run in the backend, without an agent (D45).
  if (!stepExecutor('check')) {
    setStepExecutor(
      'check',
      new CheckSteps(
        new OfflineCheckExecutor(address),
        new SystemCheckExecutor(address),
        new TransportCheckExecutor(address),
        new TransportGitExecutor(address),
      ),
    );
  }
  // Agent steps in the backend need a key for the model. Without one they cannot run, and a
  // template that has one is refused when it is activated.
  if (!stepExecutor('agent:backend')) {
    const claude = connected('the key for the model', configuredClaude);
    if (claude) {
      setStepExecutor(
        'agent:backend',
        new BackendAgents(
          new RequirementReviewExecutor(claude, address),
          new CodeReviewExecutor(claude, address),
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
  const provider = gitProvider();
  if (!provider) {
    LOG.warn('no GitHub App is configured: ECF reads no repository and no pull request');
    return;
  }
  LOG.info('ECF works with repositories as an App', {
    provider: provider.label,
    readEvery: settings().git?.readEvery ?? '1min',
  });
  // Agents that generate work in jobs of the provider's pipeline (architecture, section 7.4).
  if (!stepExecutor('agent:runner')) setStepExecutor('agent:runner', new GenerationExecutor());
  const runner = runnerSettings();
  if (!runner.commit || !runner.checkCommit) {
    LOG.warn(
      'the commit of the pipeline of a job is not named (ecf.runner.commit, ecf.runner.checkCommit): ECF takes a result from any commit the caller on the default branch pins',
    );
  }
}

/**
 * Asks the queue for the scheduled work of the backend. Every instance asks for the same named
 * tasks; the queue keeps one of each. An interval of `false` switches a task off.
 *
 * @param ask How a task is asked for: the queue, or a test that looks at what is asked.
 */
export async function schedule(
  ask: (task: ScheduledTask) => Promise<void> = scheduleTask,
): Promise<void> {
  // How often the audit record is verified.
  const audit = settings().audit?.verifyEvery ?? '24h';
  if (audit !== false) {
    await ask({
      service: 'AuditTasks',
      event: 'verifyRecord',
      every: audit,
      name: 'ecf-audit-verification',
    });
    LOG.info('scheduled verification of the audit record', { every: audit });
  }
  if (workItemPort()) {
    // How often the work items of connected projects are read (requirement CALM-02).
    const reading = settings().cloudAlm?.readEvery ?? '1min';
    if (reading !== false) {
      await ask({
        service: 'ReadingTasks',
        event: 'readCloudAlm',
        every: reading,
        name: 'ecf-cloud-alm-reading',
      });
      LOG.info('scheduled reading of Cloud ALM', { every: reading });
    }
    // How often everything is read and compared with what is stored: a tag moves no change time,
    // and a deletion shows in no read by change time (CALM-04, RUN-14).
    const comparing = settings().cloudAlm?.compareEvery ?? '1h';
    if (comparing !== false) {
      await ask({
        service: 'ReadingTasks',
        event: 'compareCloudAlm',
        every: comparing,
        name: 'ecf-cloud-alm-comparison',
      });
      LOG.info('scheduled the complete comparison with Cloud ALM', { every: comparing });
    }
    // How often the teams of the connected projects are read: who is in a team reaches the
    // project in ECF (NFR-01 asks for once an hour at least). Switched off, access stays as
    // it was read last and as system admins decide.
    const teams = settings().cloudAlm?.readTeamsEvery ?? '1h';
    if (teams !== false) {
      await ask({
        service: 'ReadingTasks',
        event: 'readTeams',
        every: teams,
        name: 'ecf-cloud-alm-teams',
      });
      LOG.info('scheduled reading of the teams of Cloud ALM', { every: teams });
    }
    // How often the features whose check has ended are marked in Cloud ALM (COD-18). Only an
    // installation that may write there and knows its own address has something to write.
    const marks = settings().cloudAlm?.markEvery ?? '1min';
    if (marks !== false && workItemPort()?.writer && publicUrl() !== undefined) {
      await ask({
        service: 'RunTasks',
        event: 'markFeatures',
        every: marks,
        name: 'ecf-feature-marking',
      });
      LOG.info('scheduled the marking of checked features in Cloud ALM', { every: marks });
    }
  }
  // How often the sweep looks at what runs wait for.
  const sweep = settings().runs?.sweepEvery ?? '30s';
  if (sweep !== false) {
    await ask({ service: 'RunTasks', event: 'sweep', every: sweep, name: 'ecf-run-sweep' });
    LOG.info('scheduled the sweep of runs', { every: sweep });
  }
  // How often every connection is asked whether it takes the key of ECF (RUN-16).
  const keys = settings().keys?.checkEvery ?? '5min';
  if (keys !== false) {
    await ask({ service: 'RunTasks', event: 'checkKeys', every: keys, name: 'ecf-key-check' });
    LOG.info('scheduled the check of the keys', { every: keys });
  }
  if (!gitProvider()) return;
  // How often the pull requests are read that runs wait for (GIT-07).
  const pulls = settings().git?.readEvery ?? '1min';
  if (pulls !== false) {
    await ask({
      service: 'RunTasks',
      event: 'readPullRequests',
      every: pulls,
      name: 'ecf-pull-request-reading',
    });
  }
  // How often the jobs of agents are read. A job takes minutes; its result is not urgent.
  const jobs = settings().git?.readJobsEvery ?? '20s';
  if (jobs !== false) {
    await ask({
      service: 'RunTasks',
      event: 'readRunnerJobs',
      every: jobs,
      name: 'ecf-runner-job-reading',
    });
  }
}
