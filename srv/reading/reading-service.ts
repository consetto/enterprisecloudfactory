import { agentUse } from '@ecf/core';
import cds from '@sap/cds';
import {
  type Access,
  AccessError,
  accessOf,
  readTeam,
  readTeams,
  setAccess,
} from '../access/project-access.ts';
import { useRefused } from '../agents/allowed.ts';
import { claudeProblem, configuredClaude, publicUrl } from '../agents/claude.ts';
import { agentsStopped, setAgentsStopped } from '../agents/settings.ts';
import { recordAuditEvent } from '../audit/audit-store.ts';
import { configuredGitHub } from '../git/connection.ts';
import { connectRepository, GitError, mapAccount, unmapAccount } from '../git/repositories.ts';
import { keyWarnings } from '../operations/keys.ts';
import {
  deploymentTarget,
  deploymentTargetNames,
  gitProvider,
  stepExecutor,
  systemNames,
  workItemPort,
} from '../ports.ts';
import { cancelAgentJobs } from '../runner/generation.ts';
import { retryStoppedSteps } from '../runs/steps.ts';
import { handleTransitions } from '../runs/transitions.ts';
import { followWorkItems } from '../runs/work-item-changes.ts';
import { queuedTask } from '../tasks.ts';
import { connectProject, disconnectProject, NEW_BASELINE_NOTE, ProjectError } from './projects.ts';
import { readAllProjects } from './reader.ts';

const LOG = cds.log('reading');

/**
 * The least overlap of reads, in seconds. A read asks for what changed after the newest change
 * it has seen, a little further back: Cloud ALM shows a change some time after the moment it
 * is stamped with, and without the step back such a change is never read.
 */
export const MIN_OVERLAP_SECONDS = 30;
let warnedOfOverlap = false;

/**
 * The overlap of reads, when the installation sets another one than the default
 * (`ecf.cloudAlm.overlapSeconds`). Less than the least is the least, with a warning.
 */
export function overlapMs(): number | undefined {
  const seconds = (cds.env as { ecf?: { cloudAlm?: { overlapSeconds?: number } } }).ecf?.cloudAlm
    ?.overlapSeconds;
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return undefined;
  if (seconds >= MIN_OVERLAP_SECONDS) return seconds * 1000;
  if (!warnedOfOverlap) {
    warnedOfOverlap = true;
    LOG.warn(
      `ecf.cloudAlm.overlapSeconds is ${seconds}: with less than ${MIN_OVERLAP_SECONDS} seconds a change that Cloud ALM shows late is missed. ECF reads with ${MIN_OVERLAP_SECONDS} seconds.`,
    );
  }
  return MIN_OVERLAP_SECONDS * 1000;
}

export class AdminService extends cds.ApplicationService {
  override init() {
    const refuse = (req: cds.Request, error: unknown) => {
      if (error instanceof ProjectError) return req.reject(error.status, error.message);
      throw error;
    };

    this.on('connectProject', async (req) => {
      const port = workItemPort();
      if (!port) return req.reject(503, 'No connection to Cloud ALM is configured.');
      try {
        const { projectId } = req.data as { projectId: string };
        // In a transaction of its own, which ends here: the entry in the audit record holds the
        // lock of the record, and nothing else could be recorded while Cloud ALM is asked for
        // the team below.
        const project = await cds.tx(() => connectProject(port, projectId, req.user.id));
        // Said to who connects it: what changed while the project was not read starts no run.
        if (project.newBaseline) req.info(NEW_BASELINE_NOTE);
        // Its team at once: until it is read, only system admins see the project.
        const team = await readTeam(port, project.ID);
        if ('problem' in team) {
          LOG.warn('the team of a project could not be read', {
            project: project.ID,
            reason: team.problem,
          });
        }
        return cds.ql.SELECT.one.from('AdminService.Projects').where({ ID: project.ID });
      } catch (error) {
        return refuse(req, error);
      }
    });

    // What a person chooses from. A list that cannot be read is refused with the reason: the
    // page lets the person type the name then.
    this.on('cloudAlmProjects', async (req) => {
      const port = workItemPort();
      if (!port) return req.reject(503, 'No connection to Cloud ALM is configured.');
      let projects: Awaited<ReturnType<typeof port.listProjects>>;
      try {
        projects = await port.listProjects();
      } catch (error) {
        LOG.warn('the projects of Cloud ALM could not be listed', {
          reason: (error as Error).message,
        });
        return req.reject(502, `Cloud ALM did not give its projects: ${(error as Error).message}`);
      }
      const connected = new Set(
        (
          (await cds.ql.SELECT.from('ecf.Projects').columns('ID').where({ active: true })) as {
            ID: string;
          }[]
        ).map((project) => project.ID),
      );
      return projects.map((project) => ({
        id: project.id,
        name: project.name,
        connected: connected.has(project.id),
      }));
    });

    this.on('repositories', async (req) => {
      const provider = gitProvider();
      if (!provider) return req.reject(503, 'No connection to a git provider is configured.');
      try {
        const { repositories, complete } = await provider.repositories();
        return {
          repositories: repositories
            .map((repository) => ({
              name: repository.name,
              defaultBranch: repository.defaultBranch,
              private: repository.private,
            }))
            .sort((a, b) => a.name.localeCompare(b.name, 'en')),
          complete,
        };
      } catch (error) {
        LOG.warn('the repositories of the git provider could not be listed', {
          reason: (error as Error).message,
        });
        return req.reject(
          502,
          `${provider.label} did not give its repositories: ${(error as Error).message}`,
        );
      }
    });

    this.on('branches', async (req) => {
      const provider = gitProvider();
      if (!provider) return req.reject(503, 'No connection to a git provider is configured.');
      const name = String((req.data as { repository?: string }).repository ?? '').trim();
      if (name === '')
        return req.reject(400, 'The repository whose branches are asked for is missing.');
      try {
        const { branches, complete } = await provider.repository(name).branches();
        return {
          branches: branches
            .map((branch) => ({ name: branch.name, protected: branch.protected }))
            .sort((a, b) => a.name.localeCompare(b.name, 'en')),
          complete,
        };
      } catch (error) {
        return req.reject(
          502,
          `${provider.label} did not give the branches of "${name}": ${(error as Error).message}`,
        );
      }
    });

    this.on('sapSystems', () => systemNames());

    this.on('installation', async () => {
      const port = workItemPort();
      const git = gitProvider();
      const model = configuredClaude();
      // Whether deliveries of the git provider are taken: only with the secret they are signed with.
      let deliveries = false;
      try {
        deliveries = configuredGitHub()?.webhookSecret !== undefined;
      } catch {
        // A key file that cannot be read: start-up has said so.
      }
      const names = [...new Set([...systemNames(), ...deploymentTargetNames()])].sort();
      // A key that is configured is not yet a key that can be used: the interface is asked.
      const modelProblem = model
        ? (useRefused(agentUse(model)) ?? (await claudeProblem()))
        : undefined;
      return JSON.stringify({
        cloudAlm: { connected: port !== undefined, writes: port?.writer !== undefined },
        git: { connected: git !== undefined, provider: git?.label ?? null, deliveries },
        model: {
          // Agent steps in the backend can run: something is installed that carries them out.
          connected: stepExecutor('agent:backend') !== undefined,
          product: model?.product ?? null,
          model: model?.model ?? null,
          endpoint: model?.endpoint ?? null,
          // Why the interface refuses the key now, in its own words; nothing of the key.
          problem: modelProblem ?? null,
        },
        systems: names.map((name) => ({
          name,
          reads: systemNames().includes(name),
          deploysAs: deploymentTarget(name)?.role ?? null,
        })),
        address: publicUrl() ?? null,
        agentsStopped: await agentsStopped(),
        // What is wrong with the keys now, or will be soon (RUN-16).
        keys: await keyWarnings(),
      });
    });

    this.on('nameSapSystem', 'Projects', async (req) => {
      const [{ ID }] = req.params as [{ ID: string }];
      const asked = req.data as { system?: string | null; role?: string | null };
      const name = (asked.system ?? '').trim();
      const role = (asked.role ?? '').trim() || 'development';
      if (role !== 'development' && role !== 'sandbox') {
        return req.reject(400, 'The role of a system is "development" or "sandbox".');
      }
      const field = role === 'sandbox' ? 'sandboxSystem' : 'sapSystem';
      const known = [...new Set([...systemNames(), ...deploymentTargetNames()])].sort();
      if (name !== '' && !known.includes(name)) {
        return req.reject(
          400,
          `This installation is connected to no SAP system called "${name}". Connected: ${known.join(', ') || 'none'}.`,
        );
      }
      const done = await cds.tx(async () => {
        const { SELECT, UPDATE } = cds.ql;
        const project = (await SELECT.one.from('ecf.Projects').where({ ID }).forUpdate()) as
          | { sapSystem: string | null; sandboxSystem: string | null }
          | undefined;
        if (!project) return false;
        await UPDATE.entity('ecf.Projects')
          .set({ [field]: name === '' ? null : name })
          .where({ ID });
        await recordAuditEvent({
          actor: { kind: 'person', id: req.user.id },
          action: 'project.sap-system-named',
          subject: { type: 'project', id: ID },
          details: {
            system: name === '' ? null : name,
            before: project[field],
            ...(role === 'sandbox' ? { role } : {}),
          },
        });
        return true;
      });
      if (!done) return req.reject(404, 'This project is not connected.');
      return cds.ql.SELECT.one.from('AdminService.Projects').where({ ID });
    });

    this.on('connectRepository', 'Projects', async (req) => {
      const provider = gitProvider();
      if (!provider) return req.reject(503, 'No connection to a git provider is configured.');
      const [{ ID }] = req.params as [{ ID: string }];
      const data = req.data as { repository?: string | null; branch?: string | null };
      const name = (data.repository ?? '').trim();
      const branch = (data.branch ?? '').trim();
      try {
        const connected = await connectRepository(
          provider,
          ID,
          name === '' ? null : name,
          req.user.id,
          branch === '' ? undefined : branch,
        );
        if (!connected) return { repository: null, protectionKnown: false, requiredChecks: [] };
        const { info, protection } = connected;
        return {
          repository: info.name,
          branch: connected.branch,
          private: info.private,
          protectionKnown: protection.known,
          ...(protection.known
            ? {
                pullRequestRequired: protection.pullRequestRequired,
                approvals: protection.approvals,
                dismissesStaleApprovals: protection.dismissesStaleApprovals,
                requiredChecks: protection.requiredChecks,
              }
            : { protectionNote: protection.reason, requiredChecks: [] }),
        };
      } catch (error) {
        if (error instanceof GitError) return req.reject(error.status, error.message);
        throw error;
      }
    });

    this.on('mapGitAccount', async (req) => {
      const account = req.data as {
        accountId: string;
        login: string;
        person: string;
        roles: string[];
      };
      try {
        await mapAccount(account, req.user.id);
        return cds.ql.SELECT.one
          .from('AdminService.GitAccounts')
          .where({ accountId: account.accountId.trim() });
      } catch (error) {
        if (error instanceof GitError) return req.reject(error.status, error.message);
        throw error;
      }
    });

    this.on('unmapGitAccount', async (req) => {
      try {
        await unmapAccount((req.data as { accountId: string }).accountId.trim(), req.user.id);
        return true;
      } catch (error) {
        if (error instanceof GitError) return req.reject(error.status, error.message);
        throw error;
      }
    });

    // Both answer whether the setting changed.
    this.on('stopAgents', async (req) => {
      const changed = await setAgentsStopped(true, req.user.id);
      // The jobs in which agents work now are ended as well, also when the switch was set
      // before: a job may have slipped through. The switch holds whatever the provider says.
      const provider = gitProvider();
      if (provider) {
        try {
          const ended = await cancelAgentJobs(provider);
          if (ended.asked > 0 || ended.failed > 0) LOG.info('ended the jobs of agents', ended);
        } catch (error) {
          LOG.warn('the jobs of agents could not be ended', { reason: (error as Error).message });
        }
      }
      return changed;
    });
    this.on('allowAgents', async (req) => {
      const changed = await setAgentsStopped(false, req.user.id);
      // The steps the switch kept from starting are started again, also when the switch was
      // lifted before: a step may have failed for it a moment after.
      try {
        const retried = await retryStoppedSteps();
        if (retried > 0)
          LOG.info('started the steps again that agents were stopped for', { retried });
      } catch (error) {
        LOG.warn('the steps that agents were stopped for could not be started again', {
          reason: (error as Error).message,
        });
      }
      return changed;
    });

    this.on('access', 'Projects', (req) => accessOf((req.params as [{ ID: string }])[0].ID));

    /** Keeps a decision of the system admin and answers with who reaches the project now. */
    const decide = (access: Access | null) => async (req: cds.Request) => {
      const [{ ID }] = req.params as [{ ID: string }];
      try {
        await setAccess(ID, String((req.data as { person: string }).person), access, req.user.id);
        return accessOf(ID);
      } catch (error) {
        if (error instanceof AccessError) return req.reject(error.status, error.message);
        throw error;
      }
    };
    this.on('grantAccess', 'Projects', decide('granted'));
    this.on('refuseAccess', 'Projects', decide('refused'));
    this.on('leaveAccessToTeam', 'Projects', decide(null));

    this.on('readTeam', 'Projects', async (req) => {
      const port = workItemPort();
      if (!port) return req.reject(503, 'No connection to Cloud ALM is configured.');
      const [{ ID }] = req.params as [{ ID: string }];
      const known = await cds.ql.SELECT.one.from('ecf.Projects').columns('ID').where({ ID });
      if (!known) return req.reject(404, 'This project is not connected.');
      const team = await readTeam(port, ID);
      if ('problem' in team) {
        return req.reject(502, `Cloud ALM did not give the team of the project: ${team.problem}`);
      }
      return cds.ql.SELECT.one.from('AdminService.Projects').where({ ID });
    });

    this.on('disconnect', 'Projects', async (req) => {
      try {
        const [{ ID }] = req.params as [{ ID: string }];
        await disconnectProject(ID, req.user.id);
        return cds.ql.SELECT.one.from('AdminService.Projects').where({ ID });
      } catch (error) {
        return refuse(req, error);
      }
    });

    return super.init();
  }
}

export class ReadingTasks extends cds.ApplicationService {
  override init() {
    // Returns nothing: the queue stores what a task returns, and the outcome is on the cursors.
    const read = async (whole: boolean) => {
      const port = workItemPort();
      if (!port) return;
      const overlap = overlapMs();
      const results = await readAllProjects(port, {
        ...(overlap === undefined ? {} : { overlapMs: overlap }),
        ...(whole ? { whole } : {}),
      });
      const count = (outcome: string) => results.filter((r) => r.outcome === outcome).length;
      LOG.info(whole ? 'compared connected projects completely' : 'read connected projects', {
        reads: results.length,
        failed: count('failed'),
        gaveWay: count('gave-way'),
        changed: results.reduce((sum, r) => sum + r.changed, 0),
        transitions: results.reduce((sum, r) => sum + r.transitions, 0),
        ...(whole ? { gone: results.reduce((sum, r) => sum + (r.gone ?? 0), 0) } : {}),
      });
      // What changed is looked at right away. A transition that is left over, because this
      // instance died in between or handling it failed, is looked at after the next read.
      try {
        const handled = await handleTransitions(port);
        if (Object.values(handled).some((count) => count > 0)) {
          LOG.info('handled transitions', handled);
        }
        const followed = await followWorkItems(port);
        if (Object.values(followed).some((count) => count > 0)) {
          LOG.info('runs followed a change of their work items', followed);
        }
      } catch (error) {
        LOG.error('handling transitions failed', error);
      }
    };
    this.on(
      'readCloudAlm',
      queuedTask('readCloudAlm', () => read(false)),
    );
    this.on(
      'compareCloudAlm',
      queuedTask('compareCloudAlm', () => read(true)),
    );

    this.on(
      'readTeams',
      queuedTask('readTeams', async () => {
        const port = workItemPort();
        if (!port) return;
        const result = await readTeams(port);
        if (result.failed > 0) LOG.warn('read the teams of the connected projects', result);
      }),
    );
    return super.init();
  }
}
