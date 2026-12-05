import {
  isRole,
  type RunEvent,
  type RunState,
  stageOf,
  WORK_ITEM_KINDS,
  type WorkItemKind,
} from '@ecf/core';
import cds from '@sap/cds';
import { attachPullRequest, readPullRequests } from '../git/pull-requests.ts';
import { GitError } from '../git/repositories.ts';
import { gitProvider, workItemPort } from '../ports.ts';
import { templateOfRevision } from '../templates/templates.ts';
import { runStep } from './steps.ts';
import { applyRunEvent, type RunRow } from './store.ts';
import { sweepRuns } from './sweep.ts';
import { RunError, startRunFor } from './transitions.ts';

const LOG = cds.log('runs');

export class RunService extends cds.ApplicationService {
  override init() {
    const answer = (ID: string) => cds.ql.SELECT.one.from('RunService.Runs').where({ ID });

    /** Applies what a person asked for, and says why when it changes nothing. */
    const steer = async (req: cds.Request, event: RunEvent) => {
      const [{ ID }] = req.params as [{ ID: string }];
      const applied = await applyRunEvent(ID, event, { kind: 'person', id: req.user.id });
      if (!applied) return req.reject(404, 'There is no such run.');
      if (applied.ignored !== undefined) return req.reject(409, applied.ignored);
      return answer(ID);
    };

    this.on('pause', 'Runs', (req) => steer(req, { type: 'pause' }));
    this.on('resume', 'Runs', (req) => steer(req, { type: 'resume' }));
    this.on('cancel', 'Runs', (req) => steer(req, { type: 'cancel' }));
    this.on('retry', 'Runs', (req) => steer(req, { type: 'retry' }));

    this.on('startStage', 'Runs', async (req) => {
      const [{ ID }] = req.params as [{ ID: string }];
      const run = (await cds.ql.SELECT.one.from('ecf.Runs').where({ ID })) as RunRow | undefined;
      if (!run) return req.reject(404, 'There is no such run.');
      const state = JSON.parse(run.state) as RunState;
      const template = await templateOfRevision(run.revision_ID);
      const role = state.end ? undefined : stageOf(template, state.stage).accountable?.role;
      if (state.waiting !== 'starter' || role === undefined) {
        return req.reject(409, 'The run does not wait for someone to start a stage.');
      }
      // The template names the role; the name of a role that does not exist grants nothing.
      if (!isRole(role) || !req.user.is(role)) {
        return req.reject(403, `Starting this stage needs the role ${role}.`);
      }
      return steer(req, {
        type: 'stage-started',
        stage: state.stage,
        round: state.rounds[state.stage] ?? 0,
        person: req.user.id,
      });
    });

    this.on('attachPullRequest', 'Runs', async (req) => {
      const provider = gitProvider();
      if (!provider) return req.reject(503, 'No connection to a git provider is configured.');
      const [{ ID }] = req.params as [{ ID: string }];
      try {
        await attachPullRequest(provider, ID, (req.data as { number: number }).number, req.user.id);
        return answer(ID);
      } catch (error) {
        if (error instanceof GitError) return req.reject(error.status, error.message);
        throw error;
      }
    });

    this.on('start', async (req) => {
      const port = workItemPort();
      if (!port) return req.reject(503, 'No connection to Cloud ALM is configured.');
      const { kind, workItem } = req.data as { kind: string; workItem: string };
      if (!WORK_ITEM_KINDS.includes(kind as WorkItemKind)) {
        return req.reject(400, `A work item is a ${WORK_ITEM_KINDS.join(' or a ')}.`);
      }
      try {
        const id = await startRunFor(port, kind as WorkItemKind, workItem, {
          kind: 'person',
          id: req.user.id,
        });
        return answer(id);
      } catch (error) {
        if (error instanceof RunError) return req.reject(error.status, error.message);
        throw error;
      }
    });

    return super.init();
  }
}

export class RunTasks extends cds.ApplicationService {
  override init() {
    // Both return nothing: the queue stores what a handler returns, and the outcome is in the
    // tables of the runs.
    this.on('dispatchStep', async (msg) => {
      await runStep((msg.data as { execution: string }).execution);
    });

    this.on('sweep', async () => {
      try {
        const result = await sweepRuns();
        if (Object.values(result).some((count) => count > 0)) LOG.info('swept runs', result);
      } catch (error) {
        // Nothing is thrown at the queue: the next sweep tries again.
        LOG.error('the sweep failed', error);
      }
    });

    this.on('readPullRequests', async () => {
      const provider = gitProvider();
      if (!provider) return;
      try {
        const result = await readPullRequests(provider);
        if (result.decided > 0 || result.returned > 0 || result.failed > 0) {
          LOG.info('read pull requests', result);
        }
      } catch (error) {
        // Nothing is thrown at the queue: the next reading tries again.
        LOG.error('reading pull requests failed', error);
      }
    });
    return super.init();
  }
}
