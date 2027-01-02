import {
  findStep,
  isRole,
  ROLE_NAMES,
  type RunEvent,
  type RunState,
  stageOf,
  steeredBy,
  WORK_ITEM_KINDS,
  type WorkItemKind,
} from '@ecf/core';
import cds from '@sap/cds';
import { guardProjects, projectsOf, reaches, reachOf } from '../access/project-access.ts';
import { publicUrl } from '../agents/claude.ts';
import { recordAuditEvent } from '../audit/audit-store.ts';
import {
  attachNamedPullRequests,
  attachPullRequest,
  readOpenPullRequests,
  readPullRequests,
  readSettledPullRequests,
} from '../git/pull-requests.ts';
import { GitError } from '../git/repositories.ts';
import { checkKeys } from '../operations/keys.ts';
import { gitProvider, workItemPort } from '../ports.ts';
import { readRunnerJobs } from '../runner/generation.ts';
import { signOutAddress } from '../start-up-checks.ts';
import { namedTransportProblem, namedTransportWarning } from '../systems/named-transport.ts';
import { queuedTask } from '../tasks.ts';
import { templateOfRevision } from '../templates/templates.ts';
import { changeOfRun } from '../ui/change.ts';
import {
  featureFile,
  featureNumbers,
  featurePage,
  featureVersion,
  registerFeatureViews,
} from '../ui/features.ts';
import { markNotificationsSeen, notificationsOf } from '../ui/notifications.ts';
import {
  registerRequirementViews,
  requirementNumbers,
  requirementPage,
} from '../ui/requirements.ts';
import { overviewFor, registerRunViews } from '../ui/run-views.ts';
import { projectScope, saveSettings, settingsOf, type UserSettings } from '../ui/settings.ts';
import { markCheckedFeatures, markOutdatedChecks } from '../workitems/check-mark.ts';
import { nameFeatureOfRun, SEVERAL_FEATURES } from '../workitems/feature.ts';
import { linkRuns } from '../workitems/run-links.ts';
import { CostError, raiseCostLimit } from './cost.ts';
import { startRefused, takeStep } from './steps.ts';
import { applyRunEvent, type RunRow } from './store.ts';
import { sweepRuns } from './sweep.ts';
import { RunError, startRunFor } from './transitions.ts';
import { continueWithoutReview, noteProblem, reviewToContinue } from './without-review.ts';

const LOG = cds.log('runs');

type Token = string | { ref?: string[]; val?: unknown; xpr?: Token[] };

/** The project a read of the open pull requests names: `project eq '…'` in its filter or its key. */
function projectAskedFor(query: unknown): string | undefined {
  const select = (query as { SELECT?: { where?: Token[]; from?: { ref?: unknown[] } } }).SELECT;
  const inTokens = (tokens: Token[] | undefined): string | undefined => {
    for (const [index, token] of (tokens ?? []).entries()) {
      if (typeof token === 'string') continue;
      if (token.xpr) {
        const nested = inTokens(token.xpr);
        if (nested !== undefined) return nested;
      }
      const value = tokens?.[index + 2];
      if (
        token.ref?.length === 1 &&
        token.ref[0] === 'project' &&
        tokens?.[index + 1] === '=' &&
        typeof value === 'object' &&
        typeof value.val === 'string'
      ) {
        return value.val;
      }
    }
    return undefined;
  };
  const key = (select?.from?.ref?.[0] as { where?: Token[] } | undefined)?.where;
  return inTokens(key) ?? inTokens(select?.where);
}

export class RunService extends cds.ApplicationService {
  override init() {
    // Before anything else: nobody reads or does anything in a project they do not reach.
    guardProjects(this);

    // Read through the service, so that the answer holds what the views need of a run.
    const answer = (ID: string) =>
      this.run(cds.ql.SELECT.one.from('RunService.Runs').where({ ID }));
    registerRunViews(this);

    /** The settings as the interface names them. */
    const flat = (settings: UserSettings) => ({
      theme: settings.theme,
      project: settings.project,
      notifyWaiting: settings.notify.waiting,
      notifyFailed: settings.notify.failed,
      notifyDue: settings.notify.due,
    });
    this.on('me', async (req) => {
      const settings = flat(await settingsOf(req.user.id));
      // A project the person chose and no longer reaches counts as none.
      const reach = await reachOf(req.user);
      return {
        id: req.user.id,
        roles: ROLE_NAMES.filter((role) => req.user.is(role)),
        ...settings,
        project: reaches(reach, settings.project) ? settings.project : null,
        signOut: signOutAddress(cds.env.requires.auth?.kind),
      };
    });

    this.on('saveSettings', async (req) => {
      const wanted = req.data as { theme: unknown; project: unknown };
      if (typeof wanted.project === 'string' && wanted.project !== '') {
        // Said as for a project that is not there: which projects exist is not for everybody.
        if (!reaches(await reachOf(req.user), wanted.project)) {
          return req.reject(400, 'There is no such project connected to this installation.');
        }
      }
      const kept = await saveSettings(req.user.id, wanted);
      if ('problem' in kept) return req.reject(400, kept.problem);
      return flat(kept);
    });

    this.on('notifications', (req) => notificationsOf(this, req.user));
    this.on('notificationsSeen', (req) => markNotificationsSeen(this, req.user));

    this.on('overview', async (req) => {
      const projects = projectsOf(await reachOf(req.user), projectScope(req));
      // One after the other, in the transaction of this request: the numbers of the home page
      // take one connection of the database together, not one each at the same moment.
      const runs = await overviewFor(req.user, projects);
      const requirements = await requirementNumbers(projects);
      const features = await featureNumbers(projects);
      return { ...runs, ...requirements, ...features };
    });

    registerFeatureViews(this);
    this.on('page', 'Features', async (req) => {
      const [{ ID }] = req.params as [{ ID: string }];
      const page = await featurePage(this, workItemPort(), gitProvider(), ID, req.user);
      if (!page) return req.reject(404, 'ECF has read no such feature.');
      return JSON.stringify(page);
    });
    this.on('file', 'Features', async (req) => {
      const [{ ID }] = req.params as [{ ID: string }];
      const file = await featureFile(gitProvider(), ID, (req.data as { path: string }).path);
      if ('problem' in file) return req.reject(file.status, file.problem);
      return JSON.stringify(file);
    });
    this.on('version', 'Features', async (req) => {
      const [{ ID }] = req.params as [{ ID: string }];
      const { path, commit } = req.data as { path: string; commit: string };
      const version = await featureVersion(gitProvider(), ID, path, commit);
      if ('problem' in version) return req.reject(version.status, version.problem);
      return JSON.stringify(version);
    });

    registerRequirementViews(this);
    this.on('page', 'Requirements', async (req) => {
      const [{ ID }] = req.params as [{ ID: string }];
      const page = await requirementPage(this, workItemPort(), ID, req.user);
      if (!page) return req.reject(404, 'ECF has read no such requirement.');
      return JSON.stringify(page);
    });

    this.on('change', 'Runs', async (req) => {
      const [{ ID }] = req.params as [{ ID: string }];
      try {
        return JSON.stringify(await changeOfRun(gitProvider(), ID));
      } catch (error) {
        // What the git provider refused or could not do is said as it is, not as a failure
        // of ECF.
        if (error instanceof GitError) return req.reject(error.status, error.message);
        throw error;
      }
    });

    /** Applies what a person asked for, and says why when it changes nothing. */
    const apply = async (req: cds.Request, event: RunEvent) => {
      const [{ ID }] = req.params as [{ ID: string }];
      const applied = await applyRunEvent(ID, event, { kind: 'person', id: req.user.id });
      if (!applied) return req.reject(404, 'There is no such run.');
      if (applied.ignored !== undefined) return req.reject(409, applied.ignored);
      return answer(ID);
    };

    /**
     * Pauses, resumes, cancels or repairs a run, for the role whose turn it is where the run
     * is: requirement engineers while it works on the requirement alone, developers from the
     * first stage that leaves it (D61).
     */
    const steer = async (req: cds.Request, type: 'pause' | 'resume' | 'cancel' | 'retry') => {
      const [{ ID }] = req.params as [{ ID: string }];
      const run = (await cds.ql.SELECT.one.from('ecf.Runs').where({ ID })) as RunRow | undefined;
      if (!run) return req.reject(404, 'There is no such run.');
      const state = JSON.parse(run.state) as RunState;
      const template = await templateOfRevision(run.revision_ID);
      const role = steeredBy(template, state.stage);
      if (!req.user.is(role)) {
        return req.reject(403, `In the stage "${state.stage}" this needs the role ${role}.`);
      }
      // A step that would fail again at once is not started: agents are stopped, the run has
      // cost what it may, or nothing is installed that runs it. The retry would use up an
      // attempt and tell the person nothing new. A paused run says so itself.
      const starts = type === 'retry' || (type === 'resume' && state.failure?.heldBy !== undefined);
      if (starts && state.failure && !(type === 'retry' && state.paused) && !state.end) {
        const failed = findStep(template, state.failure.step)?.step;
        const refused = failed ? await startRefused(run, template, failed) : undefined;
        if (refused !== undefined) return req.reject(409, refused);
      }
      return apply(req, { type });
    };

    this.on('pause', 'Runs', (req) => steer(req, 'pause'));
    this.on('resume', 'Runs', (req) => steer(req, 'resume'));
    this.on('cancel', 'Runs', (req) => steer(req, 'cancel'));
    this.on('retry', 'Runs', (req) => steer(req, 'retry'));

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
      return apply(req, {
        type: 'stage-started',
        stage: state.stage,
        round: state.rounds[state.stage] ?? 0,
        person: req.user.id,
      });
    });

    // The actions below take what a person typed or chose. Every refusal names that parameter:
    // the dialog of the UI then stays open with what was typed, and shows the reason at the
    // field. A refusal that names none closes it, and the text is lost.
    this.on('attachPullRequest', 'Runs', async (req) => {
      const provider = gitProvider();
      if (!provider)
        return req.reject(503, 'No connection to a git provider is configured.', 'number');
      const [{ ID }] = req.params as [{ ID: string }];
      try {
        await attachPullRequest(provider, ID, (req.data as { number: number }).number, {
          kind: 'person',
          id: req.user.id,
        });
        return answer(ID);
      } catch (error) {
        if (error instanceof GitError) return req.reject(error.status, error.message, 'number');
        throw error;
      }
    });

    // The list a person chooses a pull request from: read from the provider for the project asked for.
    this.before('READ', 'OpenPullRequests', async (req) => {
      const project = projectAskedFor(req.query);
      if (project === undefined) {
        return req.reject(400, 'The open pull requests are read for one project: filter by it.');
      }
      // Nothing is asked of the git provider for a project the person does not reach; the
      // read then finds no row.
      if (!reaches(await reachOf(req.user), project)) return;
      const provider = gitProvider();
      if (!provider) return req.reject(503, 'No connection to a git provider is configured.');
      try {
        await readOpenPullRequests(provider, project);
      } catch (error) {
        if (error instanceof GitError) return req.reject(error.status, error.message);
        throw error;
      }
    });

    this.on('nameTransport', 'Runs', async (req) => {
      const [{ ID }] = req.params as [{ ID: string }];
      const data = req.data as { request: string; role?: string | null };
      const request = data.request.trim().toUpperCase();
      const role = (data.role ?? '').trim() || 'development';
      if (!/^[A-Z0-9]{3}K\d{6}$/.test(request)) {
        return req.reject(400, 'A transport request is named like A4HK900123.', 'request');
      }
      if (role !== 'development' && role !== 'sandbox') {
        return req.reject(400, 'The role of a system is "development" or "sandbox".', 'role');
      }
      // The system is asked before the name is kept, and outside the transaction: a request
      // it does not have, or one that is released, would fail a deployment of the run later.
      const unusable = await namedTransportProblem(ID, role, request);
      if (unusable) return req.reject(unusable.status, unusable.message, 'request');
      const done = await cds.tx(async () => {
        const { SELECT, UPSERT } = cds.ql;
        const run = (await SELECT.one.from('ecf.Runs').where({ ID })) as RunRow | undefined;
        if (!run) return 'There is no such run.';
        // A run that has ended deploys nothing any more: a request named now would be kept for
        // the work item and taken by its next run, unseen.
        if ((JSON.parse(run.state) as RunState).end) return 'The run has ended.';
        const project = (await SELECT.one.from('ecf.Projects').where({ ID: run.project_ID })) as
          | { sapSystem: string | null; sandboxSystem: string | null }
          | undefined;
        const system = role === 'sandbox' ? project?.sandboxSystem : project?.sapSystem;
        if (!system) return `The project names no system with the role ${role}.`;
        await UPSERT.into('ecf.WorkItemTransports').entries({
          kind: run.kind,
          workItem: run.workItem,
          system,
          request,
          source: 'named',
          setAt: new Date().toISOString(),
          setBy: req.user.id,
        });
        await recordAuditEvent({
          actor: { kind: 'person', id: req.user.id },
          action: 'work-item.transport-named',
          subject: { type: 'run', id: ID },
          details: { system, request, workItem: run.workItem },
        });
        return undefined;
      });
      if (done !== undefined)
        return req.reject(done === 'There is no such run.' ? 404 : 409, done, 'request');
      // Said to who named it: a deployment into the request of a feature that was checked
      // makes that check outdated. The name is kept all the same.
      const covered = await namedTransportWarning(ID, role, request);
      if (covered !== undefined) req.warn(covered);
      return answer(ID);
    });

    this.on('raiseCostLimit', 'Runs', async (req) => {
      const [{ ID }] = req.params as [{ ID: string }];
      try {
        await raiseCostLimit(ID, Number((req.data as { limit: unknown }).limit), req.user.id);
        return answer(ID);
      } catch (error) {
        if (error instanceof CostError) return req.reject(error.status, error.message, 'limit');
        throw error;
      }
    });

    /**
     * A person in place of an AI review every model declined. The role is asked first, as for
     * every way to steer a run; then whether the run stands at such a review; then the note.
     */
    this.on('continueWithoutReview', 'Runs', async (req) => {
      const [{ ID }] = req.params as [{ ID: string }];
      const found = await reviewToContinue(ID);
      if (!found) return req.reject(404, 'There is no such run.', 'note');
      if (!isRole(found.role) || !req.user.is(found.role)) {
        return req.reject(
          403,
          `Continuing without the AI review in the stage "${found.stage}" needs the role ${found.role}.`,
          'note',
        );
      }
      if ('refused' in found) return req.reject(409, found.refused, 'note');
      const note = String((req.data as { note?: unknown }).note ?? '').trim();
      const problem = noteProblem(note);
      if (problem !== undefined) return req.reject(400, problem, 'note');
      const done = await continueWithoutReview(found.review, req.user.id, note);
      if ('refused' in done) return req.reject(done.elsewhere ? 502 : 409, done.refused, 'note');
      return answer(ID);
    });

    this.on('nameFeature', 'Runs', async (req) => {
      const [{ ID }] = req.params as [{ ID: string }];
      const named = String((req.data as { feature: string }).feature).trim();
      const run = (await cds.tx(() => cds.ql.SELECT.one.from('ecf.Runs').where({ ID }))) as
        | RunRow
        | undefined;
      if (!run) return req.reject(404, 'There is no such run.', 'feature');
      const state = JSON.parse(run.state) as RunState;
      if (state.end) return req.reject(409, 'The run has ended.', 'feature');
      const refused = await nameFeatureOfRun(run, named, req.user.id);
      if (refused !== undefined) return req.reject(409, refused, 'feature');
      // A step that failed because it could not choose runs now.
      if (state.failure?.reason.startsWith(SEVERAL_FEATURES)) {
        await applyRunEvent(ID, { type: 'retry' }, { kind: 'person', id: req.user.id });
      }
      return answer(ID);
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
    // All return nothing: the queue stores what a handler returns, and the outcome is in the
    // tables of the runs. All run outside the transaction of their message (tasks.ts).
    this.on(
      'dispatchStep',
      queuedTask('dispatchStep', async (msg: { data: unknown }) => {
        await takeStep((msg.data as { execution: string }).execution);
      }),
    );

    this.on(
      'sweep',
      queuedTask('sweep', async () => {
        const result = await sweepRuns();
        if (Object.values(result).some((count) => count > 0)) LOG.info('swept runs', result);
      }),
    );

    this.on(
      'checkKeys',
      queuedTask('checkKeys', async () => {
        const result = await checkKeys();
        if (result.refused > 0 || result.resumed > 0) LOG.info('checked the keys', result);
      }),
    );

    // The check of a feature that has ended is shown on the feature in Cloud ALM. A task of its
    // own: the sweep restarts steps, and does not wait for Cloud ALM.
    this.on(
      'markFeatures',
      queuedTask('markFeatures', async () => {
        const marked = await markCheckedFeatures(publicUrl());
        if (marked > 0) LOG.info('marked checked features in Cloud ALM', { marked });
        const linked = await linkRuns(publicUrl());
        if (linked > 0) LOG.info('added the links to runs in Cloud ALM', { linked });
        const outdated = await markOutdatedChecks(publicUrl());
        if (outdated > 0) LOG.info('marked outdated checks in Cloud ALM', { outdated });
      }),
    );

    this.on(
      'readPullRequests',
      queuedTask('readPullRequests', async () => {
        const provider = gitProvider();
        if (!provider) return;
        const result = await readPullRequests(provider);
        if (result.decided > 0 || result.returned > 0 || result.failed > 0) {
          LOG.info('read pull requests', result);
        }
        // A run that failed for lack of a pull request takes the one opened for its work item.
        await attachNamedPullRequests(provider);
        // What became of the pull requests of runs that ended, for the list of pull requests.
        await readSettledPullRequests(provider);
      }),
    );

    this.on(
      'readRunnerJobs',
      queuedTask('readRunnerJobs', async () => {
        const provider = gitProvider();
        if (!provider) return;
        const result = await readRunnerJobs(provider);
        if (result.taken > 0 || result.failed > 0 || result.abandoned > 0) {
          LOG.info('read agent jobs', result);
        }
      }),
    );
    return super.init();
  }
}
