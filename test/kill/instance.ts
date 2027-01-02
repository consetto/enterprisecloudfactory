/**
 * What a backend process of the kill test loads before the backend itself: `node --import`.
 *
 * The process is the real backend with its real executors of steps. Only what lies outside ECF
 * is replaced: Cloud ALM, the git provider, the SAP system and the model are in the test process
 * (`world.ts`), and every call to them goes there over HTTP, through a socket in a folder of the
 * test process. So the outside survives when this process is killed, and the test process decides
 * at which call that happens.
 *
 * The process also tells the test process before and after every database transaction that wrote
 * something: those are the other moments at which a kill leaves a different state behind.
 */
import { type IncomingHttpHeaders, request } from 'node:http';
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
const TOKEN = process.env.ECF_KILL_TOKEN ?? '';
if (!WORLD) throw new Error('ECF_KILL_WORLD is not set: this file is for the kill test only.');

// A backend of the kill test lives for its test process only. When that one is gone, by a time
// limit or by a person, nobody kills this process: it ends by itself, and does not go on working
// on a schema nobody drops.
const PARENT = process.ppid;
setInterval(() => {
  if (process.ppid !== PARENT) process.exit(1);
}, 1000).unref();

// Every answer of this process says which process it is from, in the header that `world.ts`
// names `MARK_HEADER`. The test reaches it at a port, and at a port another program of the
// machine can answer (`world.ts`, `launch`).
cds.on('bootstrap', (app) => {
  app.use((_request, response, next) => {
    response.setHeader('x-ecf-kill', `${TOKEN}:${INSTANCE}`);
    next();
  });
});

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

/** Posts to the socket of the test process, and waits for the answer as long as it takes. */
function post(
  body: Uint8Array,
): Promise<{ status: number; headers: IncomingHttpHeaders; bytes: Buffer }> {
  return new Promise((resolve, reject) => {
    const call = request(
      {
        socketPath: WORLD,
        path: '/call',
        method: 'POST',
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': body.length,
          'x-instance': INSTANCE,
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('error', reject);
        response.on('end', () =>
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            bytes: Buffer.concat(chunks),
          }),
        );
      },
    );
    call.on('error', reject);
    call.end(body);
  });
}

/** Asks the test process, and waits for its answer. A killed process never gets one. */
async function ask(target: string, method: string, args: unknown[]): Promise<unknown> {
  const response = await post(serialize({ target, method, args: args.map(plain) }));
  const { bytes } = response;
  let answer: { ok: true; value: unknown } | { ok: false; message: string };
  try {
    answer = deserialize(bytes) as typeof answer;
  } catch {
    // Not what the test process answers: something else answered at its socket. Said with what
    // came, so that a failure names who that was.
    const came = bytes.subarray(0, 300).toString('utf8').replace(/\s+/g, ' ');
    throw new Error(
      `The test process at ${WORLD} did not answer the call ${target}.${method}: status ${response.status}, server "${String(response.headers.server ?? '')}", ${response.headers['content-type'] ?? 'no content type'}, ${bytes.length} bytes: ${came}`,
    );
  }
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
  // Answered here, and not by the test process: this method gives its answer at once, and the
  // promise of a call to the other process would read as a reason to end the run.
  withdrawn: (_kind, fields) => (fields.obsolete === true ? 'it is marked as obsolete' : undefined),
  keyRefused: async () => undefined,
  // What is no method is said here: the stand-in in the test process answers calls only, and a
  // property it does not know would be taken for a method.
  writer: remote<WorkItemWriter>('workItems.writer', { implementationStatus: 'IN_REALIZATION' }),
});

const git: GitProviderPort = {
  label: 'Git for tests',
  capabilities: { checkRuns: true, protection: true, appIdentity: true },
  repository: (name) => remote<GitRepository>(`repository:${name}`, { name }),
  repositories: async () => ({ repositories: [], complete: true }),
  // The one account the test maps to a person: the reviewer of the world.
  account: async (id) => (id === '101' ? { id, login: 'architect', kind: 'person' } : null),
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
