/**
 * Whether the connections of this installation still take the key ECF has for them, and when a
 * key ends (requirement RUN-16).
 *
 * A key that is refused is nothing a run can help. So when a step fails, the connections it used
 * are asked whether they take their key; when one does not, the run is held instead of failed,
 * and goes on by itself once the key is taken again. All connections are asked at intervals as
 * well, so that a system admin knows of a refused key before a run needs it.
 *
 * Only a clear refusal counts. A system that does not answer says nothing about its key.
 */
import type { RunState, StepResult } from '@ecf/core';
import cds from '@sap/cds';
import { configuredClaude } from '../agents/claude.ts';
import {
  deploymentTarget,
  deploymentTargetNames,
  gitProvider,
  systemNames,
  systemPort,
  workItemPort,
} from '../ports.ts';
import { applyRunEvent, ENGINE } from '../runs/store.ts';

const LOG = cds.log('ecf');
const CHECKS = 'ecf.KeyChecks';
const RUNS = 'ecf.Runs';

/** How long a connection has for its answer. */
const ANSWER_MS = 10_000;
/** How long before its end a key is warned about, unless the installation says otherwise. */
const WARN_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

/** The name of the key the jobs of agents use. ECF never sees that key and cannot ask about it. */
export const PIPELINE_KEY = 'pipeline';

export interface KeyOwner {
  /** What the key is called in the configuration: `cloudAlm`, `git`, `model`, `A4H`. */
  readonly name: string;
  /** For people, in the middle of a sentence. */
  readonly label: string;
  /**
   * Why the connection does not take the key, or nothing when it does.
   *
   * @throws When it could not be told.
   */
  refused(signal: AbortSignal): Promise<string | undefined>;
}

/** The connections of this installation that have a key. */
export function keyOwners(): KeyOwner[] {
  const owners: KeyOwner[] = [];
  const add = (
    name: string,
    label: string,
    ask: ((signal: AbortSignal) => Promise<string | undefined>) | undefined,
  ) => {
    if (ask) owners.push({ name, label, refused: ask });
  };
  const workItems = workItemPort();
  add('cloudAlm', 'SAP Cloud ALM', workItems?.keyRefused?.bind(workItems));
  const git = gitProvider();
  add('git', git?.label ?? 'the git provider', git?.keyRefused?.bind(git));
  let model: ReturnType<typeof configuredClaude>;
  try {
    model = configuredClaude();
  } catch {
    // A configuration that cannot be read: start-up has said so.
  }
  add('model', 'the model', model?.keyRefused.bind(model));
  for (const name of systemNames()) {
    const system = systemPort(name);
    add(name, `the SAP system ${name}`, system?.keyRefused?.bind(system));
  }
  for (const name of deploymentTargetNames()) {
    const system = deploymentTarget(name)?.system;
    add(`${name}-deploy`, `deployments to ${name}`, system?.keyRefused?.bind(system));
  }
  return owners;
}

/** Asks one connection. `unknown` when it gave no clear answer. */
async function ask(
  owner: KeyOwner,
): Promise<{ refused: string | undefined } | { unknown: string }> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('no answer in time')), ANSWER_MS);
  });
  try {
    return { refused: await Promise.race([owner.refused(AbortSignal.timeout(ANSWER_MS)), late]) };
  } catch (error) {
    return { unknown: error instanceof Error ? error.message : String(error) };
  } finally {
    clearTimeout(timer);
  }
}

/** The connections a step can have used: its project's systems, and the model for an agent. */
async function usedBy(projectId: string, executor: string): Promise<KeyOwner[]> {
  const project = (await cds.tx(() =>
    cds.ql.SELECT.one
      .from('ecf.Projects')
      .columns('sapSystem', 'sandboxSystem')
      .where({ ID: projectId }),
  )) as { sapSystem: string | null; sandboxSystem: string | null } | undefined;
  const names = new Set(['cloudAlm', 'git']);
  if (executor === 'agent:backend') names.add('model');
  for (const system of [project?.sapSystem, project?.sandboxSystem]) {
    if (system) names.add(system).add(`${system}-deploy`);
  }
  return keyOwners().filter((owner) => names.has(owner.name));
}

/**
 * The result of a step that failed: held where a connection it used refuses the key of ECF,
 * otherwise as it is.
 */
export async function heldForKey(
  result: StepResult,
  projectId: string,
  executor: string,
  /** Whether the work of the step began. One that was not allowed to start used no key. */
  started = true,
): Promise<StepResult> {
  if (!started || result.outcome !== 'failed' || result.heldBy !== undefined) return result;
  const owners = await usedBy(projectId, executor);
  const answers = await Promise.all(owners.map(ask));
  for (const [index, answer] of answers.entries()) {
    const owner = owners[index];
    if (!owner || !('refused' in answer) || answer.refused === undefined) continue;
    return {
      outcome: 'failed',
      heldBy: owner.name,
      reason:
        `The key of ECF for ${owner.label} is refused. A system admin replaces it; the run then goes on by itself. ${answer.refused}`.slice(
          0,
          1000,
        ),
    };
  }
  return result;
}

interface KeySettings {
  /** When a key ends, as `2027-06-30`, by the name of the connection or `pipeline`. */
  expires?: Record<string, unknown>;
  warnDays?: unknown;
}
const settings = (): KeySettings => (cds.env as { ecf?: { keys?: KeySettings } }).ecf?.keys ?? {};

export interface KeyWarning {
  readonly name: string;
  readonly label: string;
  /** `refused`: the key is not taken. `ends`: it ends soon or has ended, by what was configured. */
  readonly kind: 'refused' | 'ends';
  readonly text: string;
  /** Since when it is refused, or when it ends. */
  readonly since: string;
}

/** The label of a key by its name, also of one no connection is configured for. */
function labelOf(name: string): string {
  if (name === PIPELINE_KEY) return 'agents in the pipeline';
  return keyOwners().find((owner) => owner.name === name)?.label ?? name;
}

/** The keys that end soon or have ended, as the installation was told. */
export function endingKeys(now = Date.now()): KeyWarning[] {
  const { expires, warnDays } = settings();
  const days = typeof warnDays === 'number' && warnDays > 0 ? warnDays : WARN_DAYS;
  const warnings: KeyWarning[] = [];
  for (const [name, value] of Object.entries(expires ?? {})) {
    const day = typeof value === 'string' ? value.trim() : '';
    const end = /^\d{4}-\d{2}-\d{2}$/.test(day) ? Date.parse(`${day}T00:00:00Z`) : Number.NaN;
    if (Number.isNaN(end)) {
      LOG.warn('the end of a key is no date of the form 2027-06-30', { key: name });
      continue;
    }
    if (end - now > days * DAY_MS) continue;
    const label = labelOf(name);
    warnings.push({
      name,
      label,
      kind: 'ends',
      text:
        end <= now
          ? `The key for ${label} ended on ${day}, as configured.`
          : `The key for ${label} ends on ${day}. Replace it before that.`,
      since: new Date(end).toISOString(),
    });
  }
  return warnings;
}

/** What a system admin should know about the keys now: as last checked, and as configured. */
export async function keyWarnings(now = Date.now()): Promise<KeyWarning[]> {
  const rows = (await cds.tx(() =>
    cds.ql.SELECT.from(CHECKS).where({ problem: { '!=': null } }),
  )) as { name: string; problem: string; since: string }[];
  const known = new Set(keyOwners().map((owner) => owner.name));
  return [
    ...rows
      // A connection that is no longer configured is no longer asked.
      .filter((row) => known.has(row.name))
      .map(
        (row): KeyWarning => ({
          name: row.name,
          label: labelOf(row.name),
          kind: 'refused',
          text: `The key for ${labelOf(row.name)} is refused. ${row.problem}`,
          since: row.since,
        }),
      ),
    ...endingKeys(now),
  ];
}

/**
 * Asks every connection whether it takes its key, keeps the answers, and lets the runs go on
 * that were held for a key that is taken again.
 */
export async function checkKeys(): Promise<{ refused: number; resumed: number }> {
  const owners = keyOwners();
  const answers = await Promise.all(owners.map(ask));
  const taken = new Set<string>();
  let refused = 0;
  for (const [index, answer] of answers.entries()) {
    const owner = owners[index];
    if (!owner) continue;
    if ('unknown' in answer) {
      LOG.debug('a connection did not say whether it takes its key', { key: owner.name });
      continue;
    }
    const problem = answer.refused?.slice(0, 500) ?? null;
    if (problem === null) taken.add(owner.name);
    else refused += 1;
    await cds.tx(async () => {
      const { SELECT, UPSERT } = cds.ql;
      const before = (await SELECT.one.from(CHECKS).where({ name: owner.name })) as
        | { problem: string | null; since: string }
        | undefined;
      const now = new Date().toISOString();
      const same = before !== undefined && (before.problem === null) === (problem === null);
      if (!same && problem !== null) {
        LOG.warn('a connection refuses the key of ECF', { key: owner.name, reason: problem });
      } else if (!same && before) {
        LOG.info('a connection takes the key of ECF again', { key: owner.name });
      }
      await UPSERT.into(CHECKS).entries({
        name: owner.name,
        problem,
        since: same ? before.since : now,
        checkedAt: now,
      });
    });
  }
  return { refused, resumed: await resumeHeld(taken) };
}

/** Lets the runs go on that are held for one of these keys, unless a person paused them. */
async function resumeHeld(taken: ReadonlySet<string>): Promise<number> {
  const paused = (await cds.tx(() =>
    cds.ql.SELECT.from(RUNS).columns('ID', 'state').where({ status: 'paused' }),
  )) as { ID: string; state: string }[];
  let resumed = 0;
  for (const { ID, state } of paused) {
    const { paused: byPerson, failure } = JSON.parse(state) as RunState;
    if (byPerson || failure?.heldBy === undefined || !taken.has(failure.heldBy)) continue;
    try {
      // Looked at again under the lock of the run: one a person resumed meanwhile is left alone.
      const applied = await applyRunEvent(ID, { type: 'key-taken', key: failure.heldBy }, ENGINE);
      if (applied && applied.ignored === undefined) resumed += 1;
    } catch (error) {
      LOG.error('a run that was held for a key could not go on', {
        run: ID,
        reason: (error as Error).message,
      });
    }
  }
  return resumed;
}
