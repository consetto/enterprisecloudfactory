import cds from '@sap/cds';
import { setAgentsStopped } from '../agents/settings.ts';
import { workItemPort } from '../ports.ts';
import { handleTransitions } from '../runs/transitions.ts';
import { connectProject, disconnectProject, ProjectError } from './projects.ts';
import { readAllProjects } from './reader.ts';

const LOG = cds.log('reading');

/** The overlap of reads, when the installation sets another one than the default. */
function overlapMs(): number | undefined {
  const seconds = (cds.env as { ecf?: { cloudAlm?: { overlapSeconds?: number } } }).ecf?.cloudAlm
    ?.overlapSeconds;
  return typeof seconds === 'number' && seconds >= 0 ? seconds * 1000 : undefined;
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
        const project = await connectProject(port, projectId, req.user.id);
        return cds.ql.SELECT.one.from('AdminService.Projects').where({ ID: project.ID });
      } catch (error) {
        return refuse(req, error);
      }
    });

    // Both answer whether the setting changed.
    this.on('stopAgents', (req) => setAgentsStopped(true, req.user.id));
    this.on('allowAgents', (req) => setAgentsStopped(false, req.user.id));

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
    this.on('readCloudAlm', async () => {
      const port = workItemPort();
      if (!port) return;
      const options = overlapMs();
      const results = await readAllProjects(
        port,
        options === undefined ? {} : { overlapMs: options },
      );
      const count = (outcome: string) => results.filter((r) => r.outcome === outcome).length;
      LOG.info('read connected projects', {
        reads: results.length,
        failed: count('failed'),
        gaveWay: count('gave-way'),
        changed: results.reduce((sum, r) => sum + r.changed, 0),
        transitions: results.reduce((sum, r) => sum + r.transitions, 0),
      });
      // What changed is looked at right away. A transition that is left over, because this
      // instance died in between or handling it failed, is looked at after the next read.
      try {
        const handled = await handleTransitions(port);
        if (Object.values(handled).some((count) => count > 0)) {
          LOG.info('handled transitions', handled);
        }
      } catch (error) {
        LOG.error('handling transitions failed', error);
      }
    });
    return super.init();
  }
}
