/**
 * What a backend process of the kill test loads before the backend itself: `node --import`.
 *
 * The process is the real backend with its real executors of steps. Only what lies outside ECF
 * is replaced: Cloud ALM, the git provider, the SAP system and the model are in the test process
 * (`world.ts`), and every call to them goes there over HTTP. So the outside survives when this
 * process is killed, and the test process decides at which call that happens.
 *
 * The process also tells the test process before and after every database transaction that wrote
 * something: those are the other moments at which a kill leaves a different state behind.
 */
import { deserialize, serialize } from 'node:v8';
import type { AbapSession, AbapSystemPort } from '@ecf/abap-deploy';
import type {
  AgentAnswer,
  AgentPort,
  GitProviderPort,
  GitRepository,
  SystemPort,
  WorkItemPort,
  WorkItemWriter,
} from '@ecf/core';
import cds from '@sap/cds';
import { BackendAgents } from '../../srv/agents/backend.ts';
import { CodeReviewExecutor } from '../../srv/agents/code-review.ts';
import { DesignExecutor } from '../../srv/agents/design.ts';
import { RequirementReviewExecutor } from '../../srv/agents/requirement-review.ts';
import {
  setDeploymentTarget,
  setGitProvider,
  setStepExecutor,
  setSystemPort,
  setWorkItemPort,
} from '../../srv/ports.ts';

const WORLD = process.env.ECF_KILL_WORLD;
const INSTANCE = process.env.ECF_KILL_INSTANCE ?? '';
if (!WORLD) throw new Error('ECF_KILL_WORLD is not set: this file is for the kill test only.');

/** What cannot travel: a function, or the signal of a time limit. */
const plain = (value: unknown): unknown => {
  if (typeof value === 'function' || value instanceof AbortSignal) return undefined;
  if (Array.isArray(value)) return value.map(plain);
  if (
    value !== null &&
    typeof value === 'object' &&
    Object.getPrototypeOf(value) === Object.prototype
  ) {
    return Object.fromEntries(Object.entries(value).map(([key, each]) => [key, plain(each)]));
  }
  return value;
};

/** Asks the test process, and waits for its answer. A killed process never gets one. */
async function ask(target: string, method: string, args: unknown[]): Promise<unknown> {
  const response = await fetch(`${WORLD}/call`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream', 'x-instance': INSTANCE },
    body: new Uint8Array(serialize({ target, method, args: args.map(plain) })),
  });
  const answer = deserialize(new Uint8Array(await response.arrayBuffer())) as
    | { ok: true; value: unknown }
    | { ok: false; message: string };
  if (!answer.ok) throw new Error(answer.message);
  return answer.value;
}

/** An object whose every method is carried out in the test process. */
function remote<T extends object>(target: string, local: Partial<T> = {}): T {
  return new Proxy(local as T, {
    get(here, property) {
      if (typeof property !== 'string' || property === 'then') return undefined;
      if (property in here) return here[property as keyof T];
      return (...args: unknown[]) => ask(target, property, args);
    },
  });
}

const workItems = remote<WorkItemPort>('workItems', {
  // As Cloud ALM: every task ECF reads is a requirement.
  objectOf: (kind, type) =>
    kind === 'feature' ? 'feature' : type === 'CALMREQU' ? 'requirement' : undefined,
  writer: remote<WorkItemWriter>('workItems.writer'),
});

const git: GitProviderPort = {
  label: 'Git for tests',
  capabilities: { checkRuns: true, protection: true, appIdentity: true },
  repository: (name) => remote<GitRepository>(`repository:${name}`, { name }),
  delivery: () => ({ accepted: false, reason: 'The git stand-in takes no deliveries.' }),
};

/** The development system as ECF deploys to it. One session at a time; closing ends nothing. */
const development: AbapSystemPort = {
  label: 'DEV',
  open: async () => remote<AbapSession>('system', { close: async () => undefined }),
};

/** The same system as agents and the comparison with git read it. */
const readable: SystemPort = {
  label: 'DEV',
  open: async () => ({
    tools: [{ name: 'SAPRead', description: 'Reads source.', inputSchema: { type: 'object' } }],
    call: async (tool, input) => ({ text: `${tool} of ${String(input.name)}`, failed: false }),
    source: async (object, part) =>
      (await ask('system', 'source', [object, part])) as string | null,
    close: async () => undefined,
  }),
};

/** The model: its answer comes from the test process, so that a kill can fall before or after. */
const agent = (kind: string): AgentPort => ({
  product: 'Claude',
  model: 'claude-opus-5-5',
  endpoint: 'https://api.anthropic.com',
  problems: () => [],
  run: async () => (await ask('agent', kind, [])) as AgentAnswer,
});

setWorkItemPort(workItems);
setGitProvider(git);
setSystemPort('DEV', readable);
setDeploymentTarget('DEV', { role: 'development', system: development });
const address = { publicUrl: 'https://ecf.example.com' };
setStepExecutor(
  'agent:backend',
  new BackendAgents(
    new RequirementReviewExecutor(agent('requirement-review'), address),
    new CodeReviewExecutor(agent('code-review'), address),
    new DesignExecutor(agent('design')),
  ),
);

/** A transaction of the database, as far as this file looks into it. */
interface Transaction {
  dbc?: { query(sql: string): Promise<{ rows: { id: string | null }[] }> };
}
const wrote = new WeakSet<object>();

cds.once('served', () => {
  const db = cds.db as unknown as {
    before(event: string, handler: (this: Transaction) => Promise<void>): void;
    after(event: string, handler: (this: Transaction) => Promise<void>): void;
  };
  db.before('COMMIT', async function () {
    // PostgreSQL gives a transaction a number with its first write: one without wrote nothing.
    const found = await this.dbc?.query('SELECT txid_current_if_assigned() AS id');
    if (found?.rows[0]?.id == null) return;
    wrote.add(this);
    await ask('point', 'before commit', []);
  });
  db.after('COMMIT', async function () {
    if (wrote.has(this)) await ask('point', 'after commit', []);
  });
});
