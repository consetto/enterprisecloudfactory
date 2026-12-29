/**
 * The pull request of a run (requirements GOV-11, GOV-12, GIT-07, D48).
 *
 * A run has one pull request. The code review of the run reviews it, and where the template lets
 * a pull request decide a gate, it decides that gate. ECF reads it and its reviews at intervals
 * while the run lives, and at once when the provider says that something happened to it. What ECF
 * read decides, never what a delivery said.
 *
 * A review of ECF holds for one commit. When ECF reads that the pull request points to another
 * commit than the one reviewed, the run returns to the stage that reviews, and an approval of a
 * commit that was not reviewed passes no gate.
 */
import {
  type GitProviderPort,
  type GitRepository,
  judgePullRequest,
  type MappedAccount,
  openGate,
  type PullRequest,
  personKey,
  pullRequestNaming,
  type RunState,
} from '@ecf/core';
import cds from '@sap/cds';
import { recordAuditEvent } from '../audit/audit-store.ts';
import { type Actor, applyRunEvent, ENGINE, inTransaction, type RunRow } from '../runs/store.ts';
import { lacksPullRequest } from '../systems/system-check.ts';
import { templateOfRevision } from '../templates/templates.ts';
import { behindNote, reportBehind, saysBehind } from './behind.ts';
import { baseOf } from './own-changes.ts';
import { asksToWait, GitError, mappedAccounts } from './repositories.ts';

const RUNS = 'ecf.Runs';
const PROJECTS = 'ecf.Projects';
const LINKS = 'ecf.RunPullRequests';

const OPEN = 'ecf.OpenPullRequests';

const LOG = cds.log('git');

/** How long a reading of the open pull requests of a project serves the next reads. */
const OPEN_FRESH_MS = 15_000;
// On the global object, like the ports: a test and the backend it starts load this file
// separately and must still see the same readings.
const OPEN_KEY = Symbol.for('ecf.git.open-pull-requests');
const openHolder = globalThis as { [OPEN_KEY]?: Map<string, number> };
const openReadings = () => {
  openHolder[OPEN_KEY] ??= new Map<string, number>();
  return openHolder[OPEN_KEY];
};

/** For tests: the next read of the open pull requests asks the provider again. */
export function forgetOpenPullRequests(): void {
  delete openHolder[OPEN_KEY];
}

/**
 * Reads the open pull requests of the repository of a project that go into its branch, and keeps
 * them for the list a person chooses from (COD-03). A list that fills while a person types asks
 * many times: one reading serves them for some seconds.
 */
export async function readOpenPullRequests(
  provider: GitProviderPort,
  projectId: string,
  now = Date.now(),
): Promise<void> {
  if (now - (openReadings().get(projectId) ?? 0) < OPEN_FRESH_MS) return;
  const { SELECT, DELETE, UPSERT } = cds.ql;
  const project = (await cds.tx(() => SELECT.one.from(PROJECTS).where({ ID: projectId }))) as
    | { repository: string | null; branch: string | null }
    | undefined;
  if (!project) throw new GitError(404, 'There is no such project.');
  if (!project.repository) {
    throw new GitError(409, 'The project of the run has no repository connected.');
  }
  const repository = provider.repository(project.repository);
  const branch = project.branch ?? (await repository.info()).defaultBranch;
  // Not those from a fork: a run cannot take one (see `attachPullRequest`), so none is offered.
  const pulls = (await repository.openPullRequests(branch)).pulls.filter((pull) => !pull.fromFork);
  const readAt = new Date(now).toISOString();
  await cds.tx(async () => {
    // Written over what is there, so that two readings at the same time do not collide.
    const numbers = pulls.map((pull) => pull.number);
    await DELETE.from(OPEN).where(
      numbers.length === 0
        ? { project_ID: projectId }
        : { project_ID: projectId, number: { 'not in': numbers } },
    );
    if (pulls.length > 0) {
      await UPSERT.into(OPEN).entries(
        pulls.map((pull) => ({
          project_ID: projectId,
          number: pull.number,
          title: pull.title.slice(0, 600),
          branch: pull.head.branch.slice(0, 200),
          author: pull.author.login.slice(0, 100),
          draft: pull.draft,
          readAt,
        })),
      );
    }
  });
  openReadings().set(projectId, now);
}

/**
 * Whether a pull request has ended without reaching the branch of the project: closed without a
 * merge, or merged into another branch. Nothing more will be decided in it.
 */
export function hasEnded(pull: PullRequest, target: string): boolean {
  return pull.state === 'closed' || (pull.state === 'merged' && pull.base.branch !== target);
}

interface LinkRow {
  run_ID: string;
  repository: string;
  number: number;
  reviewedCommit: string | null;
  reviewStage: string | null;
  /** What the last reading noted. */
  note: string | null;
}

/**
 * Attaches a pull request to a run: the one its code review reviews and its gates wait for. This
 * is how a pull request a person wrote passes the same gates as one ECF opened (COD-03).
 */
export async function attachPullRequest(
  provider: GitProviderPort,
  runId: string,
  number: number,
  by: Actor,
  named?: string,
): Promise<void> {
  const { SELECT, UPSERT } = cds.ql;
  const run = (await cds.tx(() => SELECT.one.from(RUNS).where({ ID: runId }))) as
    | RunRow
    | undefined;
  if (!run) throw new GitError(404, 'There is no such run.');
  const state = JSON.parse(run.state) as RunState;
  if (state.end) throw new GitError(409, 'The run has ended.');
  const existing = (await cds.tx(() =>
    SELECT.one.from(LINKS).columns('number', 'repository').where({ run_ID: runId }),
  )) as { number: number; repository: string } | undefined;
  const project = (await cds.tx(() => SELECT.one.from(PROJECTS).where({ ID: run.project_ID }))) as
    | { repository: string | null; branch: string | null }
    | undefined;
  if (!project?.repository) {
    throw new GitError(409, 'The project of the run has no repository connected.');
  }
  const repository = provider.repository(project.repository);
  const target = project.branch ?? (await repository.info()).defaultBranch;
  // A run has one pull request. One that has ended without reaching the branch of the project
  // decides nothing any more: another may take its place.
  let replaces: number | undefined;
  if (existing && existing.number !== number) {
    const before = await provider.repository(existing.repository).pullRequest(existing.number);
    if (before && !hasEnded(before, target)) {
      throw new GitError(
        409,
        `The run already has the pull request ${existing.number}. A run has one pull request.`,
      );
    }
    replaces = existing.number;
  }
  const pull = await repository.pullRequest(number);
  if (!pull) throw new GitError(404, `${project.repository} has no pull request ${number}.`);
  if (pull.state !== 'open') throw new GitError(409, `The pull request ${number} is not open.`);
  if (pull.base.branch !== target) {
    throw new GitError(
      409,
      `The pull request ${number} goes to ${pull.base.branch}, not to ${target}.`,
    );
  }
  // ECF writes to the branch of the run's pull request, and cannot write to a fork: it would
  // write to a branch of the same name in this repository, which is another branch.
  if (pull.fromFork) {
    throw new GitError(
      409,
      `The pull request ${number} comes from a fork. A run takes a pull request from a branch of ${project.repository} itself.`,
    );
  }
  if (existing && replaces === undefined) return;
  const base = await baseOf(repository, pull.base.branch, pull.head.commit);
  await cds.tx(async () => {
    await UPSERT.into(LINKS).entries({
      run_ID: runId,
      repository: project.repository,
      number,
      branch: pull.head.branch,
      url: pull.url,
      state: pull.state,
      headCommit: pull.head.commit,
      baseCommit: base,
      attachedAt: new Date().toISOString(),
      attachedBy: by.id,
      readAt: null,
      note: null,
      waitsFor: null,
      // The comment ECF keeps up to date was in the pull request before this one.
      ...(replaces === undefined ? {} : { commentId: null }),
    });
    await recordAuditEvent({
      actor: by,
      action: 'run.pull-request-attached',
      subject: { type: 'run', id: runId },
      details: {
        stage: state.stage,
        repository: project.repository,
        number,
        commit: pull.head.commit,
        // ECF chose it because it names the work item; a person chose it otherwise.
        ...(named === undefined ? {} : { named }),
        ...(replaces === undefined ? {} : { replaces }),
      },
    });
  });
  // A step that failed because the run had no pull request runs now.
  if (lacksPullRequest(state.failure?.reason)) {
    await applyRunEvent(runId, { type: 'retry' }, by);
  }
}

/**
 * Attaches to a run without a pull request the open one that names its work item (point 126):
 * the display id in its branch or its title, from a branch of the repository itself, going into
 * the branch of the project. Only when exactly one does; otherwise a person says which.
 *
 * @param open The open pull requests of projects asked for before, in a pass over several runs.
 * @returns The number of the pull request, or nothing when none was attached.
 */
export async function attachNamedPullRequest(
  provider: GitProviderPort,
  runId: string,
  open = new Map<string, readonly PullRequest[]>(),
): Promise<number | undefined> {
  const { SELECT } = cds.ql;
  const run = (await cds.tx(() => SELECT.one.from(RUNS).where({ ID: runId }))) as
    | RunRow
    | undefined;
  if (!run || run.status === 'completed' || run.status === 'stopped') return undefined;
  const linked = await cds.tx(() =>
    SELECT.one.from(LINKS).columns('number').where({ run_ID: runId }),
  );
  if (linked) return undefined;
  let pulls = open.get(run.project_ID);
  if (!pulls) {
    const project = (await cds.tx(() => SELECT.one.from(PROJECTS).where({ ID: run.project_ID }))) as
      | { repository: string | null; branch: string | null }
      | undefined;
    if (!project?.repository) return undefined;
    const repository = provider.repository(project.repository);
    const branch = project.branch ?? (await repository.info()).defaultBranch;
    // One from a fork is not taken for a run, whatever it names.
    pulls = (await repository.openPullRequests(branch)).pulls.filter((pull) => !pull.fromFork);
    open.set(run.project_ID, pulls);
  }
  const found = pullRequestNaming(pulls, run.displayId);
  if (!found) return undefined;
  await attachPullRequest(provider, runId, found.number, ENGINE, run.displayId);
  LOG.info('attached the pull request that names the work item', {
    run: runId,
    workItem: run.displayId,
    number: found.number,
  });
  return found.number;
}

/**
 * The same for a step that finds its run without a pull request. A provider that does not answer
 * leaves the run without one: the step fails for it, and the next reading looks again.
 */
export async function namedPullRequest(provider: GitProviderPort, runId: string): Promise<boolean> {
  try {
    return (await attachNamedPullRequest(provider, runId)) !== undefined;
  } catch (error) {
    LOG.warn('looking for the pull request of a run failed', {
      run: runId,
      error: (error as Error).message,
    });
    return false;
  }
}

/**
 * Looks for the pull requests of the runs that failed for lack of one: a person started the run
 * first and opened the pull request then. Each such run takes the one that names its work item
 * and runs its step again.
 *
 * @param only Just the runs of projects with this repository: after a delivery about it.
 * @returns How many pull requests were attached.
 */
export async function attachNamedPullRequests(
  provider: GitProviderPort,
  only?: { readonly repository: string },
): Promise<number> {
  const { SELECT } = cds.ql;
  const failed = (await cds.tx(() =>
    SELECT.from(RUNS)
      .columns('ID', 'state')
      .where(
        only ? { status: 'failed', 'project.repository': only.repository } : { status: 'failed' },
      ),
  )) as { ID: string; state: string }[];
  const open = new Map<string, readonly PullRequest[]>();
  let attached = 0;
  for (const run of failed) {
    if (!lacksPullRequest((JSON.parse(run.state) as RunState).failure?.reason)) continue;
    try {
      if ((await attachNamedPullRequest(provider, run.ID, open)) !== undefined) attached += 1;
    } catch (error) {
      // The provider did not answer, or the pull request changed meanwhile: the next pass asks again.
      LOG.warn('looking for the pull request of a run failed', {
        run: run.ID,
        error: (error as Error).message,
      });
      // Asked to wait: the runs after this one would be told the same.
      if (asksToWait(error)) break;
    }
  }
  return attached;
}

export interface PullRequestsRead {
  /** Pull requests that were read. */
  read: number;
  /** Gates that were decided by what was read. */
  decided: number;
  /** Runs that went back to their review because a commit followed the reviewed one. */
  returned: number;
  failed: number;
}

/**
 * Reads the pull requests of the runs that live, sends a run back to its review when a commit
 * followed the reviewed one, and decides the gates that pull requests decide.
 *
 * @param only Just this pull request: after a delivery about it.
 */
/**
 * Reads what became of the pull requests of runs that have ended and that were open when the
 * run ended: nothing waits for them any more, and the list of pull requests would call them
 * open for ever (requirements D58). A pull request that is merged or closed is not read again.
 *
 * @param limit The most pull requests to ask the provider for in one pass.
 * @returns How many were read.
 */
export async function readSettledPullRequests(
  provider: GitProviderPort,
  limit = 20,
): Promise<number> {
  const { SELECT, UPDATE } = cds.ql;
  const open = (await cds.tx(() =>
    SELECT.from(LINKS)
      .columns('run_ID', 'repository', 'number')
      .where({ state: 'open', 'run.status': { in: ['completed', 'stopped'] } })
      .orderBy('readAt asc')
      .limit(limit),
  )) as { run_ID: string; repository: string; number: number }[];
  let read = 0;
  for (const link of open) {
    try {
      const pull = await provider.repository(link.repository).pullRequest(link.number);
      // Asked now, whatever came back: the next pass starts with those not asked for longest.
      await cds.tx(() =>
        UPDATE.entity(LINKS)
          .set({
            ...(pull ? { state: pull.state, headCommit: pull.head.commit } : {}),
            readAt: new Date().toISOString(),
          })
          .where({ run_ID: link.run_ID }),
      );
      read += 1;
    } catch (error) {
      // The provider did not answer for this one; the next pass asks again. Asked to wait, it
      // would answer the others the same.
      if (asksToWait(error)) break;
    }
  }
  return read;
}

/**
 * The persons whose own work the change of a run is, each with what they did (GOV-02, D61): who
 * wrote a commit of the pull request, who started a stage of the run or answers for one, and
 * who started the run. Their approval of it does not count where the template is strict.
 */
async function ownWork(
  repository: GitRepository,
  number: number,
  run: RunRow,
  accounts: ReadonlyMap<string, MappedAccount>,
): Promise<{ persons: Map<string, string>; complete: boolean; unattributed: number }> {
  const { SELECT } = cds.ql;
  // By person as ECF compares persons: a mapping is typed by hand, a sign-in has its own case.
  const persons = new Map<string, string>();
  const add = (person: string | null | undefined, did: string) => {
    if (person && !persons.has(personKey(person))) persons.set(personKey(person), did);
  };
  const writers = await repository.writers(number);
  for (const account of writers.accounts) {
    add(accounts.get(account.id)?.person, 'wrote a commit of the pull request');
  }
  const started = (await cds.tx(() =>
    SELECT.from('ecf.RunEvents')
      .columns('actorId', 'stage')
      .where({ run_ID: run.ID, what: 'stage.started', actorKind: 'person' }),
  )) as { actorId: string; stage: string | null }[];
  for (const event of started)
    add(event.actorId, `started the stage "${event.stage ?? ''}" of the run`);
  const answering = (await cds.tx(() =>
    SELECT.from('ecf.StageInstances')
      .columns('accountable', 'stage')
      .where({ run_ID: run.ID, accountable: { '!=': null } }),
  )) as { accountable: string; stage: string }[];
  for (const stage of answering) {
    add(stage.accountable, `answers for the stage "${stage.stage}" of the run`);
  }
  const { startedBy } = run as RunRow & { startedBy?: string };
  if (startedBy && startedBy !== 'transition') add(startedBy, 'started the run');
  return { persons, complete: writers.complete, unattributed: writers.unattributed ?? 0 };
}

export async function readPullRequests(
  provider: GitProviderPort,
  only?: { readonly repository: string; readonly number: number },
): Promise<PullRequestsRead> {
  const { SELECT, UPDATE, INSERT, DELETE } = cds.ql;
  const result: PullRequestsRead = { read: 0, decided: 0, returned: 0, failed: 0 };
  const links = (await cds.tx(() =>
    SELECT.from(LINKS)
      .columns('run_ID', 'repository', 'number', 'reviewedCommit', 'reviewStage', 'note')
      // Only of runs that live: what is read here every minute must not grow with the runs
      // that ever were.
      .where({
        'run.status': { 'not in': ['completed', 'stopped'] },
        ...(only ? { repository: only.repository, number: only.number } : {}),
      }),
  )) as LinkRow[];
  if (links.length === 0) return result;
  const accounts = await mappedAccounts();

  for (const link of links) {
    try {
      const run = (await cds.tx(() => SELECT.one.from(RUNS).where({ ID: link.run_ID }))) as
        | RunRow
        | undefined;
      if (!run || run.status === 'completed' || run.status === 'stopped') continue;
      const state = JSON.parse(run.state) as RunState;
      const template = await templateOfRevision(run.revision_ID);
      const gate = openGate(template, state);
      const approval = gate?.approval;
      const decides = approval?.channel === 'pull-request' ? approval : undefined;
      // A run that neither has a review to keep valid nor waits for the pull request needs no call.
      if (link.reviewedCommit === null && !decides) continue;

      const repository = provider.repository(link.repository);
      const pull = await repository.pullRequest(link.number);
      if (!pull) continue;
      result.read += 1;
      const note = async (text: string | null, waitsFor: 'approval' | 'merge' | null = null) =>
        cds.tx(() =>
          UPDATE.entity(LINKS)
            .set({
              state: pull.state,
              headCommit: pull.head.commit,
              readAt: new Date().toISOString(),
              note: text?.slice(0, 500) ?? null,
              waitsFor,
            })
            .where({ run_ID: link.run_ID }),
        );

      // A review holds for its commit. A commit after it sends the run back to the review.
      const unreviewed = link.reviewedCommit !== null && pull.head.commit !== link.reviewedCommit;
      if (unreviewed && link.reviewStage !== null) {
        const applied = await applyRunEvent(
          run.ID,
          { type: 'revision-changed', stage: link.reviewStage, commit: pull.head.commit },
          ENGINE,
        );
        if (applied && applied.ignored === undefined) {
          await note(null);
          result.returned += 1;
          continue;
        }
      }
      if (!gate || !decides) {
        await note(null);
        continue;
      }

      const read = await repository.reviewsOf(link.number);
      const { reviews } = read;
      // Whose own work the change is matters once somebody approved it; until then it is not asked.
      const strict = decides.separation !== 'author';
      const own =
        strict && reviews.some((review) => review.state === 'approved')
          ? await ownWork(repository, link.number, run, accounts)
          : undefined;
      const project = (await cds.tx(() =>
        SELECT.one.from(PROJECTS).columns('branch').where({ ID: run.project_ID }),
      )) as { branch: string | null } | undefined;
      const verdict = judgePullRequest({
        pull,
        reviews,
        accounts,
        role: decides.by,
        count: decides.count ?? 1,
        // Always said: a pull request that goes elsewhere decides nothing, whoever approved it.
        target: project?.branch ?? (await repository.info()).defaultBranch,
        ...(own ? { own: own.persons } : {}),
      });
      // A pull request that has ended is judged by that alone. Everything else is judged by
      // its reviews, and decides nothing while ECF does not know them all.
      const ended = verdict.outcome === 'rejected' && verdict.asks === undefined;
      if (!read.complete && !ended) {
        await note(
          'The pull request has more reviews than ECF reads, so ECF cannot tell what every reviewer said last, and decides nothing. A new pull request for the branch starts afresh.',
        );
        continue;
      }
      // Whether an approval counts depends on who wrote the change. A request for changes does not.
      if (own && verdict.outcome !== 'rejected') {
        if (!own.complete) {
          await note(
            'The pull request has more commits than the provider lists, so ECF cannot tell who wrote them all. An approval does not count until it can.',
            'approval',
          );
          continue;
        }
        if (own.unattributed > 0) {
          await note(
            `${own.unattributed} ${own.unattributed === 1 ? 'commit of the pull request names' : 'commits of the pull request name'} no account of ${provider.label}, so ECF cannot tell who wrote ${own.unattributed === 1 ? 'it' : 'them'}. An approval does not count until every commit names an account, or the template says "separation: author" for this approval.`,
            'approval',
          );
          continue;
        }
      }
      if (verdict.outcome === 'waiting') {
        const behind = pull.state === 'open' ? await behindNote(repository, pull) : undefined;
        if (behind !== undefined && !saysBehind(link.note)) {
          await reportBehind(repository, pull, behind);
        }
        await note([verdict.reason, behind].filter(Boolean).join(' '), verdict.awaits ?? null);
        continue;
      }
      if (verdict.outcome === 'rejected') {
        // A rejection that sends the run back is acted on once for its commit. A run that came
        // back to the gate with the same commit, because nothing was changed, waits for
        // people: taking the rejection again would send it round until its rounds are used up.
        const way =
          (verdict.asks === 'changes' ? gate.onChangeRequest : undefined) ??
          gate.onReject ??
          'stop';
        const taken =
          way === 'stop'
            ? undefined
            : ((await cds.tx(() =>
                SELECT.one.from('ecf.Decisions').columns('ID').where({
                  run_ID: run.ID,
                  stage: state.stage,
                  channel: 'pull-request',
                  outcome: 'rejected',
                  revision: verdict.revision,
                }),
              )) as { ID: string } | undefined);
        if (taken) {
          const commit = verdict.revision.slice(0, 10);
          await note(
            verdict.asks === 'changes'
              ? `Changes were requested for the commit ${commit}, and the run went back for them once. It waits for another commit, for an approval by the reviewer who asked, for the request to be dismissed, or for the merge.`
              : `${verdict.reason} The run went back for that once, with the commit ${commit}. It waits for a pull request that is open: this one opened again, or another one attached.`,
          );
          continue;
        }
      }
      if (verdict.outcome === 'approved' && unreviewed) {
        await note(
          `The commit ${pull.head.commit.slice(0, 10)} was approved, but ECF has not reviewed it.`,
        );
        continue;
      }
      await note(null);
      // The decision, and what follows from it for the pull request, are one transaction: an
      // instance that dies leaves both or neither. A run whose pull request was set aside
      // without the decision would wait for a pull request it no longer knows.
      const applied = await inTransaction(async () => {
        const applied = await applyRunEvent(
          run.ID,
          {
            type: 'decision',
            stage: state.stage,
            round: state.rounds[state.stage] ?? 0,
            outcome: verdict.outcome,
            ...(verdict.outcome === 'rejected' && verdict.asks ? { asks: verdict.asks } : {}),
            by: verdict.outcome === 'approved' ? verdict.by.join(', ') : verdict.by,
            ...(verdict.outcome === 'rejected' && verdict.unnamed ? { why: verdict.reason } : {}),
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
        // One pull request at a time: one that is merged while the run goes on has done its
        // part, and the run is free for the next, as after the design (point 70).
        if (
          applied &&
          applied.ignored === undefined &&
          verdict.outcome === 'approved' &&
          applied.status !== 'completed' &&
          applied.status !== 'stopped'
        ) {
          const kept = (await SELECT.one.from(LINKS).where({ run_ID: link.run_ID })) as
            | {
                attachedAt: string;
                attachedBy: string;
                branch: string;
                url: string;
                baseCommit: string | null;
              }
            | undefined;
          if (kept) {
            await INSERT.into('ecf.RunPullRequestsPast').entries({
              ID: cds.utils.uuid(),
              run_ID: link.run_ID,
              repository: link.repository,
              number: link.number,
              branch: kept.branch,
              url: kept.url,
              stage: state.stage,
              commit: verdict.revision,
              baseCommit: kept.baseCommit,
              attachedAt: kept.attachedAt,
              attachedBy: kept.attachedBy,
              retiredAt: new Date().toISOString(),
            });
            await DELETE.from(LINKS).where({ run_ID: link.run_ID });
          }
        }
        return applied;
      });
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
      // The provider asks to wait: it would answer the same for every pull request after
      // this one, and counts each call against ECF. The next reading goes on.
      if (asksToWait(error)) break;
    }
  }
  return result;
}
