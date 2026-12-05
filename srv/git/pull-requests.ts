/**
 * Pull requests as the place where people decide a gate (requirements GOV-11, GOV-12, GIT-07).
 *
 * A run that waits at a gate with the channel `pull-request` waits for the pull request attached
 * to that stage. ECF reads it and its reviews at intervals, and at once when the provider says
 * that something happened to it. What ECF read decides, never what a delivery said.
 */
import {
  type GitProviderPort,
  judgePullRequest,
  openGate,
  type RunState,
  stageOf,
} from '@ecf/core';
import cds from '@sap/cds';
import { recordAuditEvent } from '../audit/audit-store.ts';
import { applyRunEvent, ENGINE, type RunRow } from '../runs/store.ts';
import { templateOfRevision } from '../templates/templates.ts';
import { GitError, mappedAccounts } from './repositories.ts';

const RUNS = 'ecf.Runs';
const PROJECTS = 'ecf.Projects';
const LINKS = 'ecf.RunPullRequests';

const LOG = cds.log('git');

interface LinkRow {
  run_ID: string;
  stage: string;
  repository: string;
  number: number;
}

/**
 * Attaches a pull request to the stage a run is in, so that it decides the gate of that stage.
 * This is how a pull request a person wrote passes the same gate as one ECF opened (COD-03).
 */
export async function attachPullRequest(
  provider: GitProviderPort,
  runId: string,
  number: number,
  person: string,
): Promise<void> {
  const { SELECT, UPSERT } = cds.ql;
  const run = (await cds.tx(() => SELECT.one.from(RUNS).where({ ID: runId }))) as
    | RunRow
    | undefined;
  if (!run) throw new GitError(404, 'There is no such run.');
  const state = JSON.parse(run.state) as RunState;
  const template = await templateOfRevision(run.revision_ID);
  if (state.end || stageOf(template, state.stage).gate?.approval?.channel !== 'pull-request') {
    throw new GitError(409, 'The run is in no stage that a pull request decides.');
  }
  const project = (await cds.tx(() => SELECT.one.from(PROJECTS).where({ ID: run.project_ID }))) as
    | { repository: string | null; branch: string | null }
    | undefined;
  if (!project?.repository) {
    throw new GitError(409, 'The project of the run has no repository connected.');
  }
  const pull = await provider.repository(project.repository).pullRequest(number);
  if (!pull) throw new GitError(404, `${project.repository} has no pull request ${number}.`);
  if (pull.state !== 'open') throw new GitError(409, `The pull request ${number} is not open.`);
  if (project.branch && pull.base.branch !== project.branch) {
    throw new GitError(
      409,
      `The pull request ${number} goes to ${pull.base.branch}, not to ${project.branch}.`,
    );
  }
  await cds.tx(async () => {
    await UPSERT.into(LINKS).entries({
      run_ID: runId,
      stage: state.stage,
      repository: project.repository,
      number,
      branch: pull.head.branch,
      url: pull.url,
      state: pull.state,
      headCommit: pull.head.commit,
      attachedAt: new Date().toISOString(),
      attachedBy: person,
      readAt: null,
      note: null,
    });
    await recordAuditEvent({
      actor: { kind: 'person', id: person },
      action: 'run.pull-request-attached',
      subject: { type: 'run', id: runId },
      details: {
        stage: state.stage,
        repository: project.repository,
        number,
        commit: pull.head.commit,
      },
    });
  });
}

export interface PullRequestsRead {
  /** Pull requests that were read. */
  read: number;
  /** Gates that were decided by what was read. */
  decided: number;
  failed: number;
}

/**
 * Reads the pull requests that runs wait for at a gate, and decides the gates they decide.
 *
 * @param only Just this pull request: after a delivery about it.
 */
export async function readPullRequests(
  provider: GitProviderPort,
  only?: { readonly repository: string; readonly number: number },
): Promise<PullRequestsRead> {
  const { SELECT, UPDATE } = cds.ql;
  const result: PullRequestsRead = { read: 0, decided: 0, failed: 0 };
  const links = (await cds.tx(() =>
    SELECT.from(LINKS)
      .columns('run_ID', 'stage', 'repository', 'number')
      .where(only ? { repository: only.repository, number: only.number } : {}),
  )) as LinkRow[];
  if (links.length === 0) return result;
  const accounts = await mappedAccounts();

  for (const link of links) {
    try {
      const run = (await cds.tx(() => SELECT.one.from(RUNS).where({ ID: link.run_ID }))) as
        | RunRow
        | undefined;
      if (run?.status !== 'awaiting-decision' || run.stage !== link.stage) continue;
      const state = JSON.parse(run.state) as RunState;
      const template = await templateOfRevision(run.revision_ID);
      const approval = openGate(template, state)?.approval;
      if (approval?.channel !== 'pull-request') continue;

      const repository = provider.repository(link.repository);
      const pull = await repository.pullRequest(link.number);
      if (!pull) continue;
      const verdict = judgePullRequest({
        pull,
        reviews: await repository.reviews(link.number),
        accounts,
        role: approval.by,
        count: approval.count ?? 1,
      });
      result.read += 1;
      await cds.tx(() =>
        UPDATE.entity(LINKS)
          .set({
            state: pull.state,
            headCommit: pull.head.commit,
            readAt: new Date().toISOString(),
            note: verdict.outcome === 'waiting' ? verdict.reason : null,
          })
          .where({ run_ID: link.run_ID, stage: link.stage }),
      );
      if (verdict.outcome === 'waiting') continue;
      const applied = await applyRunEvent(
        run.ID,
        {
          type: 'decision',
          stage: state.stage,
          round: state.rounds[state.stage] ?? 0,
          outcome: verdict.outcome,
          by: verdict.outcome === 'approved' ? verdict.by.join(', ') : verdict.by,
          channel: 'pull-request',
        },
        ENGINE,
        {
          revision: verdict.revision,
          comment:
            verdict.outcome === 'approved'
              ? `Merged pull request ${link.number} of ${link.repository}.`
              : `${verdict.reason} Pull request ${link.number} of ${link.repository}.`,
        },
      );
      if (applied && applied.ignored === undefined) result.decided += 1;
    } catch (error) {
      result.failed += 1;
      // The next reading tries again. The message of a provider holds no token.
      LOG.error('reading a pull request failed', {
        run: link.run_ID,
        repository: link.repository,
        number: link.number,
        error: (error as Error).message,
      });
    }
  }
  return result;
}
