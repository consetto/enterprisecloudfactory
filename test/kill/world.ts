/**
 * Everything outside ECF, for the kill test: Cloud ALM, the git provider with its pipeline, the
 * SAP system, the model, and the people who decide. It lives in the test process, so it survives
 * what the test does to the backend, and it is the place where the test kills the backend: before
 * a call from the backend is carried out, or after it, before the backend learns the answer.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deserialize, serialize } from 'node:v8';
import { deploy, planDeployment } from '@ecf/abap-deploy';
import { changesBetween, readRepository } from '@ecf/abapgit';
import type { CodeReview, RequirementReview, WorkItem } from '@ecf/core';
import { CHECK_RESULT_SCHEMA, decodeCheckTask, decodeTask, RESULT_SCHEMA } from '@ecf/step-runner';
import { FakeSystem } from '../../packages/abap-deploy/test/fake-system.ts';
import { classXml, packageXml, settings } from '../../packages/abapgit/test/fixture.ts';
import { withoutConnections } from '../environment.ts';
import { FakeWorkItems } from '../integration/fake-work-items.ts';
import { BASE, MemoryGit, REPOSITORY } from '../integration/memory-git.ts';

export const ROOT = join(import.meta.dirname, '..', '..');

/**
 * Where the sockets of the worlds lie. The path of a socket is short (104 characters on macOS),
 * and the folder for temporary files of a user can be long.
 */
const SOCKETS = tmpdir().length <= 60 ? tmpdir() : '/tmp';

export const PROJECT = '00000000-0000-0000-0011-000000000001';
export const ITEM = '00000000-0000-0000-0011-000100000001';
const CLASS = 'src/zcl_order.clas.abap';
const source = (body: string) =>
  `CLASS zcl_order DEFINITION PUBLIC.\n  PUBLIC SECTION.\n    METHODS total RETURNING VALUE(result) TYPE i.\nENDCLASS.\nCLASS zcl_order IMPLEMENTATION.\n  METHOD total.\n${body}\n  ENDMETHOD.\nENDCLASS.\n`;
const MANIFEST = `schema: ecf/manifest/v1
abap:
  package: ZORDERS
  newPackages:
    development: { softwareComponent: HOME, transportLayer: ZDEV }
`;
export const BASE_FILES: Record<string, string> = {
  '.abapgit.xml': settings(),
  '.ecf/manifest.yaml': MANIFEST,
  'src/package.devc.xml': packageXml('Orders'),
  'src/zcl_order.clas.xml': classXml('ZCL_ORDER', 'Orders'),
  [CLASS]: source('    result = 0.'),
};
const NEW_SOURCE = source('    result = 42.');

const REVIEW: RequirementReview = {
  verdict: 'ready',
  summary: 'The requirement says what is to be built and how it is tested.',
  approach: {
    kind: 'development',
    reasons: 'No standard function totals an order this way.',
    standardFunction: null,
    toConfirm: [],
  },
  feasibility: { cleanCoreLevel: 'A', effort: 'small', affected: ['ZCL_ORDER'], risks: [] },
  findings: [],
  questions: [],
  assumptions: [],
};
const DESIGN = {
  summary: 'The order class returns its total.',
  solution: 'TOTAL returns the sum of the items.',
  objects: [{ type: 'CLAS', name: 'ZCL_ORDER', change: 'changed', purpose: 'Returns the total.' }],
  dataModel: 'None.',
  interfaces: 'TOTAL( ) returns the total as i.',
  authorisations: 'None.',
  tests: 'ABAP Unit: an order with items.',
  alternatives: [{ option: 'A CDS view.', reason: 'The items are not on the database.' }],
  openPoints: [],
  assumptions: [],
};
const CODE_REVIEW: CodeReview = {
  verdict: 'pass',
  summary: 'The change returns the total as the design says.',
  criteria: [{ criterion: 'The total is returned', state: 'met', evidence: 'Line 7.' }],
  findings: [],
  notReviewed: [],
  assumptions: [],
};
const ANSWERS: Record<string, unknown> = {
  'requirement-review': REVIEW,
  design: DESIGN,
  'code-review': CODE_REVIEW,
};

/** What ECF changes outside itself, by the place it calls. Everything else only reads. */
const WRITES: Record<string, readonly string[]> = {
  'workItems.writer': [
    'putComment',
    'createFeature',
    'assignFeature',
    'startImplementation',
    'ensureLink',
    'ensureTag',
    'ensureReference',
  ],
  repository: [
    'createBranch',
    'commit',
    'openPullRequest',
    'startPipeline',
    'reportCheck',
    'comment',
    'updateComment',
  ],
  system: [
    'create',
    'writePart',
    'writeValues',
    'writeSettings',
    'activate',
    'delete',
    'createRequest',
  ],
};

/** A moment at which the backend can be killed. */
export interface Point {
  /** `write`: ECF changes something outside. `model`: it asks the model. `commit`: its database. */
  kind: 'write' | 'model' | 'commit';
  phase: 'before' | 'after';
  /** What is called or committed, for people. */
  what: string;
  /** The how-manieth point of its kind and phase this is, from 1. */
  nth: number;
}
/** Says whether the backend dies at this point. */
export type Kill = (point: Point) => boolean;

interface Call {
  target: string;
  method: string;
  args: unknown[];
}

/** The header in which a backend process of the kill test says which one it is: see `Instance.mark`. */
export const MARK_HEADER = 'x-ecf-kill';

export interface Instance {
  id: string;
  url: string;
  /**
   * What every answer of this process carries in the header `MARK_HEADER`. A backend listens on
   * a port, and a port can be answered by another program: an answer without the mark is not
   * from this process.
   */
  mark: string;
  process: ChildProcess;
  output: string[];
  exited: Promise<void>;
}

export class World {
  readonly workItems = new FakeWorkItems();
  readonly git = new MemoryGit({ ...BASE_FILES });
  development = new FakeSystem();
  /** How often the model was asked, by what for. */
  readonly modelCalls: Record<string, number> = {};
  /** The points passed since the world was armed, in order. */
  readonly points: Point[] = [];
  /** Whether points count: not while the test sets the scene. */
  armed = false;
  kill: Kill | undefined;
  /** The point the backend was killed at. */
  killedAt: Point | undefined;
  readonly instances: Instance[] = [];
  private readonly dead = new Set<string>();
  private readonly counts = new Map<string, number>();
  private server: Server | undefined;
  /** The folder of the socket the backend processes call, and the socket in it. */
  private folder = '';
  private socket = '';
  /** Known to the backend processes of this world only: they prove with it who they are. */
  private readonly token = randomUUID();
  private tick = 0;

  readonly schema: string;

  /** @param schema The schema of the database the backend processes of this world work on. */
  constructor(schema: string) {
    this.schema = schema;
  }

  /** Opens the address the backend calls, and puts the repository into the SAP system. */
  async open(): Promise<void> {
    const read = (files: Record<string, string>) =>
      readRepository(new Map(Object.entries(files)), { rootPackage: 'ZORDERS' });
    const base = read(BASE_FILES);
    const planned = planDeployment(
      changesBetween(read({ '.abapgit.xml': settings() }), base),
      base,
    );
    if (!('plan' in planned)) throw new Error(planned.problems.join(' '));
    const report = await deploy(planned.plan, this.development);
    if (report.outcome !== 'deployed') throw new Error(report.problems.join(' '));
    this.development.calls.length = 0;
    this.development.changes.length = 0;
    // The package records its changes: a deployment needs a transport request.
    this.development.recording.add('ZORDERS');

    this.server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const instance = String(request.headers['x-instance']);
        let call: Call;
        try {
          call = deserialize(Buffer.concat(chunks)) as Call;
        } catch {
          response.destroy();
          return;
        }
        this.answer(instance, call)
          .then((answer) => {
            // A dead process gets no answer, and no error either: the call stays open until the
            // world closes. In the moment before the kill takes effect, the process must not
            // see a failure it could still act on, for example by failing its step.
            if (answer === undefined) return;
            let bytes: Buffer;
            try {
              bytes = serialize(answer);
            } catch (error) {
              // A value that cannot travel. Said to the backend, which would wait for ever.
              bytes = serialize({
                ok: false,
                message: `The world of the kill test cannot send what ${call.target}.${call.method} returned: ${(error as Error).message}`,
              });
            }
            response.end(bytes);
          })
          .catch(() => response.destroy());
      });
    });
    // A socket in a folder of its own, and no port: the system hands a port that a program
    // listens on at the loopback address alone to a second listener as well, and what the
    // backends then send to that port arrives at the other program. Nothing else can listen at
    // a path in a folder only this user reaches.
    this.folder = mkdtempSync(join(SOCKETS, 'ecf-kill-world-'));
    this.socket = join(this.folder, 'world');
    await new Promise<void>((resolve, reject) => {
      this.server?.once('error', reject);
      this.server?.listen(this.socket, resolve);
    });
  }

  async close(): Promise<void> {
    for (const instance of this.instances) await this.stop(instance);
    this.server?.closeAllConnections();
    await new Promise((resolve) => this.server?.close(resolve));
    if (this.folder !== '') rmSync(this.folder, { recursive: true, force: true });
  }

  /** A time later than every one before, as Cloud ALM stamps a change. */
  private now(): string {
    this.tick += 1;
    return `2026-12-11T10:${String(Math.floor(this.tick / 60)).padStart(2, '0')}:${String(this.tick % 60).padStart(2, '0')}.000000Z`;
  }

  /** The requirement of the test, as it is in Cloud ALM now. */
  get item(): WorkItem {
    const item = this.workItems.items.get(ITEM);
    if (!item) throw new Error('The requirement is not in Cloud ALM.');
    return item;
  }

  /** A person changes fields of the requirement in Cloud ALM. */
  change(fields: Record<string, unknown>): void {
    const before = this.workItems.items.get(ITEM);
    this.workItems.put({
      kind: 'task',
      id: ITEM,
      projectId: PROJECT,
      type: 'CALMREQU',
      displayId: '11-1',
      ...before,
      changedAt: this.now(),
      fields: {
        title: 'Total of an order',
        status: 'CIPREQUINP',
        approvalState: null,
        tags: [],
        ...before?.fields,
        ...fields,
      },
    } as WorkItem);
  }

  /** Starts a backend process on the schema of this world, and waits until it is ready. */
  async start(): Promise<Instance> {
    for (let attempt = 1; ; attempt += 1) {
      const started = await this.launch();
      if ('url' in started) return started;
      // The port it got is of no use: see `launch`. Another process gets another port.
      if (attempt === 3) throw new Error(started.unreachable);
    }
  }

  /**
   * Starts one backend process. It listens on any free port, on every address of the machine.
   * The system gives that port also when another program listens on it at the loopback address
   * alone, and what the test then sends to the port arrives there and not at the backend. So the
   * process counts as ready only when its answer carries its mark. One that cannot be reached is
   * killed again, and the caller starts another.
   */
  private async launch(): Promise<Instance | { unreachable: string }> {
    const id = `i${this.instances.length + 1}`;
    const config = {
      requires: { db: { credentials: { schema: this.schema } } },
      // The times after which an instance acts for one that died are seconds here, and minutes
      // in an installation.
      ecf: {
        tasks: { watchEvery: '1s', overdueAfterSeconds: 3 },
        publicUrl: 'https://ecf.example.com',
        audit: { verifyEvery: false },
        cloudAlm: { readEvery: '1s', markEvery: '1s' },
        git: { readEvery: '1s', readJobsEvery: '1s' },
        runs: {
          sweepEvery: '1s',
          heartbeatSeconds: 0.2,
          lostAfterSeconds: 1.5,
          untakenAfterSeconds: 2,
        },
        runner: { takingGraceSeconds: 1.5 },
      },
    };
    const child = spawn(
      process.execPath,
      ['--import', './test/kill/instance.ts', 'node_modules/@sap/cds/bin/serve.js'],
      {
        cwd: ROOT,
        env: {
          // Nothing from outside is connected, whatever the shell holds: the instance works with
          // the stand-ins of the world.
          ...withoutConnections(process.env),
          NODE_ENV: 'development',
          // Any free port. The process says which one it got.
          PORT: '0',
          CDS_CONFIG: JSON.stringify(config),
          ECF_KILL_WORLD: this.socket,
          ECF_KILL_INSTANCE: id,
          ECF_KILL_TOKEN: this.token,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    const output: string[] = [];
    child.stdout?.on('data', (chunk: Buffer) => output.push(chunk.toString()));
    child.stderr?.on('data', (chunk: Buffer) => output.push(chunk.toString()));
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    const instance: Instance = {
      id,
      url: '',
      mark: `${this.token}:${id}`,
      process: child,
      output,
      exited,
    };
    this.instances.push(instance);

    const deadline = Date.now() + 30_000;
    let listeningSince: number | undefined;
    for (;;) {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`The backend ${id} ended while it started:\n${output.join('')}`);
      }
      const port = /server listening on \{ url: 'http:\/\/localhost:(\d+)' \}/.exec(
        output.join(''),
      )?.[1];
      if (port !== undefined) {
        listeningSince ??= Date.now();
        instance.url = `http://127.0.0.1:${port}`;
        try {
          const answer = await fetch(`${instance.url}/ready`, {
            signal: AbortSignal.timeout(2000),
          });
          if (answer.status === 200 && answer.headers.get(MARK_HEADER) === instance.mark) {
            return instance;
          }
        } catch {
          // Not answering yet.
        }
        // It listens, and the test does not reach it: something else answers at this port.
        if (Date.now() - listeningSince > 5000) {
          await this.stop(instance);
          this.instances.splice(this.instances.indexOf(instance), 1);
          this.dead.delete(instance.id);
          return {
            unreachable: `The backend listened on port ${port} and could not be reached there.`,
          };
        }
      }
      if (Date.now() > deadline) {
        throw new Error(`The backend ${id} was not ready in 30 s:\n${output.join('')}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  /** The backend process that is alive, if one is. */
  get alive(): Instance | undefined {
    return this.instances.find((instance) => !this.dead.has(instance.id));
  }

  /** Kills a backend process as the platform does when it runs out of memory: at once. */
  async stop(instance: Instance): Promise<void> {
    this.dead.add(instance.id);
    instance.process.kill('SIGKILL');
    await instance.exited;
  }

  /** Counts a point, and kills the backend when the test chose this one. */
  private passes(instance: string, kind: Point['kind'], phase: Point['phase'], what: string) {
    if (!this.armed) return true;
    const key = `${kind} ${phase}`;
    const nth = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, nth);
    const point: Point = { kind, phase, what, nth };
    this.points.push(point);
    if (this.killedAt === undefined && this.kill?.(point)) {
      this.killedAt = point;
      const found = this.instances.find((each) => each.id === instance);
      if (found) {
        this.dead.add(found.id);
        found.process.kill('SIGKILL');
      }
      return false;
    }
    return true;
  }

  /** Carries out what the backend asks for. Nothing is returned to a process that is dead. */
  private async answer(
    instance: string,
    call: Call,
  ): Promise<{ ok: true; value: unknown } | { ok: false; message: string } | undefined> {
    if (this.dead.has(instance)) return undefined;
    const [place, name] = call.target.split(':') as [string, string | undefined];

    if (place === 'point') {
      const [phase, kind] = call.method.split(' ') as [Point['phase'], 'commit'];
      return this.passes(instance, kind, phase, 'a transaction of the database')
        ? { ok: true, value: null }
        : undefined;
    }

    const kind =
      place === 'agent' ? 'model' : WRITES[place]?.includes(call.method) ? 'write' : null;
    const what = place === 'agent' ? `the model, for ${call.method}` : `${place}.${call.method}`;
    if (kind && !this.passes(instance, kind, 'before', what)) return undefined;

    let answer: { ok: true; value: unknown } | { ok: false; message: string };
    try {
      answer = { ok: true, value: await this.carryOut(place, name, call) };
    } catch (error) {
      answer = { ok: false, message: (error as Error).message };
    }
    // The call was carried out. Whether the backend learns of it is the other question.
    if (this.dead.has(instance)) return undefined;
    if (kind && !this.passes(instance, kind, 'after', what)) return undefined;
    return answer;
  }

  private async carryOut(place: string, name: string | undefined, call: Call): Promise<unknown> {
    if (place === 'agent') {
      this.modelCalls[call.method] = (this.modelCalls[call.method] ?? 0) + 1;
      return {
        result: ANSWERS[call.method],
        model: 'claude-opus-5-5',
        usage: { inputTokens: 9000, outputTokens: 1500 },
        cost: 0.08,
        requestId: 'req_1',
        requests: 1,
      };
    }
    const target: unknown =
      place === 'workItems'
        ? this.workItems
        : place === 'workItems.writer'
          ? this.workItems.writer
          : place === 'repository'
            ? this.git.repository(name ?? '')
            : place === 'system'
              ? this.development
              : undefined;
    const method = (target as Record<string, unknown> | undefined)?.[call.method];
    if (typeof method !== 'function') {
      throw new Error(`The world of the kill test has no ${place}.${call.method}.`);
    }
    return (method as (...args: unknown[]) => unknown).apply(target, call.args);
  }

  // What people and the pipeline do, when ECF waits for them. Each may be asked again and again.

  /** The pipeline finishes every job ECF started, with the result the step program would write. */
  finishJobs(): void {
    for (const [id, started] of this.git.pipelines) {
      if (started.run.state !== 'running') continue;
      const head = started.inputs.head_sha;
      if (started.pipeline.includes('check')) {
        const key = decodeCheckTask(started.inputs.task as string).key;
        this.git.finish(id, {
          'result.json': JSON.stringify({
            schema: CHECK_RESULT_SCHEMA,
            key,
            head,
            tool: 'abaplint transpiler 2.14.15',
            tests: [],
            notRun: [],
            seconds: 2,
          }),
        });
      } else {
        const task = decodeTask(started.inputs.task as string);
        this.git.finish(id, {
          'result.json': JSON.stringify({
            schema: RESULT_SCHEMA,
            key: task.key,
            state: 'completed',
            reason: null,
            head,
            agent: { product: 'Claude Code', version: '2.1.337', model: task.model },
            form: {
              summary: 'TOTAL of ZCL_ORDER returns the total.',
              changedObjects: [{ type: 'CLAS', name: 'ZCL_ORDER', change: 'changed' }],
              checks: { ran: true, clean: true, remaining: [] },
              notDone: [],
              assumptions: [],
            },
            changes: [{ path: CLASS, content: NEW_SOURCE }],
            binary: [],
            patch: `diff --git a/${CLASS} b/${CLASS}\n-    result = 0.\n+    result = 42.\n`,
            patchCut: false,
            usage: { turns: 6, cost: 0.04, seconds: 22, inputTokens: 20_000, outputTokens: 2700 },
            denials: 0,
            notes: [],
          }),
        });
      }
    }
  }

  /** A person with the role approves the open pull request at its head, and merges it. */
  approveAndMerge(): boolean {
    const pull = [...this.git.pulls.values()].find((each) => each.state === 'open');
    if (!pull) return false;
    this.git.reviews.set(pull.number, [
      {
        id: `r${pull.number}`,
        by: { id: '101', login: 'architect', kind: 'person' },
        state: 'approved',
        commit: pull.head.commit,
        at: '2026-12-11T12:00:00Z',
      },
    ]);
    this.git.pulls.set(pull.number, { ...pull, state: 'merged', mergedAt: '2026-12-11T12:05:00Z' });
    // The governing branch of the stand-in is one commit for ever. After the merge of the design
    // it holds the design, which the agent that writes the code reads there. After the merge of
    // the code it stays what the branch of the code started from: the deployment asks for that.
    if (pull.head.branch.endsWith('-design')) {
      this.git.revisions.set(BASE, { ...this.git.revisions.get(pull.head.commit) });
    }
    return true;
  }
}

export { REPOSITORY };
