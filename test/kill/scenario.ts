/**
 * One run of the delivered template `abap-feature`, from the requirement in Cloud ALM to the code
 * in the development system, with the backend as a real process and everything outside ECF in
 * this process (`world.ts`). The test plays the people and the pipeline; the backend is driven by
 * its own schedules only, as in an installation.
 *
 * With a `kill`, the backend process is killed at the point that function chooses, and a new one
 * is started, as the platform does. What the run left behind is returned in a form that two runs
 * can be compared by.
 */
import { spawn } from 'node:child_process';
import pg from 'pg';
import { dropLeftOverSchemas, schemaName } from '../schemas.ts';
import {
  type Instance,
  ITEM,
  type Kill,
  MARK_HEADER,
  type Point,
  PROJECT,
  REPOSITORY,
  ROOT,
  World,
} from './world.ts';

const DATABASE = {
  host: '127.0.0.1',
  port: 5433,
  user: 'postgres',
  password: 'postgres',
  database: 'postgres',
};

/** Runs a program of the repository to its end. */
function program(args: string[], env: Record<string, string>): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: ROOT, env: { ...process.env, ...env } });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk));
    child.once('exit', (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`${args.join(' ')} ended with ${code}:\n${output}`)),
    );
  });
}

async function call(
  instance: Instance,
  method: 'GET' | 'POST',
  path: string,
  user: string,
  body?: unknown,
): Promise<{ status: number; data: unknown }> {
  const response = await fetch(`${instance.url}${path}`, {
    method,
    headers: {
      authorization: `Basic ${Buffer.from(`${user}:`).toString('base64')}`,
      'content-type': 'application/json',
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  if (response.headers.get(MARK_HEADER) !== instance.mark) {
    // Not the backend: another program of this machine answers at its port.
    throw new Error(
      `The backend ${instance.id} at ${instance.url} did not answer ${method} ${path}: status ${response.status}, server "${response.headers.get('server') ?? ''}", ${response.headers.get('content-type') ?? 'no content type'}: ${text.slice(0, 300).replace(/\s+/g, ' ')}`,
    );
  }
  let data: unknown = text;
  try {
    data = JSON.parse(text);
  } catch {
    // Not JSON: the text says it.
  }
  return { status: response.status, data };
}

async function must(instance: Instance, path: string, user: string, body: unknown): Promise<void> {
  const answer = await call(instance, 'POST', path, user, body);
  if (answer.status >= 300) {
    throw new Error(
      `POST ${path} was answered with ${answer.status}: ${JSON.stringify(answer.data)}`,
    );
  }
}

interface RunRow {
  id: string;
  status: string;
  stage: string;
  round: number;
  endreason: string | null;
  enddetail: string | null;
}

export interface Told {
  /** What the run left behind, comparable between two runs. */
  outcome: Record<string, unknown>;
  /** The points the run passed, in order. */
  points: Point[];
  killedAt: Point | undefined;
  /** How often things happened. Not part of the outcome: the test says what may be repeated. */
  repeated: Record<string, number>;
  /** What happened outside, in order, for a run that went wrong. */
  happened: string[];
  /** How long the run took, in milliseconds. */
  took: number;
  /** What the backend processes wrote to their output, for a run that went wrong. */
  output: string;
}

export interface ScenarioOptions {
  kill?: Kill;
  /**
   * A second backend process runs from the start, and the one that is killed is not replaced:
   * the other finishes the run alone. Without it, one process runs, and a new one is started for
   * the one that is killed.
   */
  standby?: boolean;
  /** How long the run may take, in milliseconds. */
  timeoutMs?: number;
}

/** The schemas of the kill test: one for every run of the scenario. */
const SCHEMA = 'ecf_kill_';

/**
 * Drops the schemas that earlier kill tests left behind: a test process that is ended from
 * outside does not come to drop its own.
 *
 * @returns How many schemas were dropped.
 */
export async function dropLeftOver(): Promise<number> {
  const admin = new pg.Client(DATABASE);
  await admin.connect();
  try {
    return (await dropLeftOverSchemas(admin, SCHEMA)).length;
  } finally {
    await admin.end();
  }
}

export async function scenario(options: ScenarioOptions = {}): Promise<Told> {
  const schema = schemaName(SCHEMA);
  const admin = new pg.Client(DATABASE);
  await admin.connect();
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const world = new World(schema);
  const began = Date.now();
  try {
    await program(['db/deploy.ts'], {
      NODE_ENV: 'development',
      CDS_CONFIG: JSON.stringify({ requires: { db: { credentials: { schema } } } }),
    });
    await admin.query(`SET search_path TO "${schema}"`);
    const rows = async <T>(sql: string) => (await admin.query(sql)).rows as T[];
    await world.open();
    let backend = await world.start();
    if (options.standby) await world.start();

    // The scene: a project with its repository, its system and the template, and a requirement
    // that ECF has seen before anyone asks for its review.
    world.workItems.projects.set(PROJECT, { id: PROJECT, name: 'Orders' });
    world.change({});
    await must(backend, '/odata/v4/admin/connectProject', 'system-admin', { projectId: PROJECT });
    await must(
      backend,
      `/odata/v4/admin/Projects('${PROJECT}')/connectRepository`,
      'system-admin',
      {
        repository: REPOSITORY,
      },
    );
    await must(backend, `/odata/v4/admin/Projects('${PROJECT}')/nameSapSystem`, 'system-admin', {
      system: 'DEV',
      role: 'development',
    });
    await must(backend, '/odata/v4/admin/mapGitAccount', 'system-admin', {
      accountId: '101',
      login: 'architect',
      person: 'architect',
      roles: ['Reviewer'],
    });
    await until(
      async () => (await rows(`SELECT 1 FROM ecf_WorkItemStates WHERE ID = '${ITEM}'`)).length > 0,
      'the first reading of the requirement',
      world,
    );
    await must(backend, '/odata/v4/template/activate', 'process-admin', {
      project: PROJECT,
      template: 'abap-feature',
    });

    // From here on the backend can be killed. A person asks for the review.
    world.kill = options.kill;
    world.armed = true;
    world.change({ approvalState: 'READY_4_APPR' });

    const deadline = Date.now() + (options.timeoutMs ?? 120_000);
    let run: RunRow | undefined;
    for (;;) {
      // The platform starts a new process when one died. With a standby, that one goes on.
      backend = world.alive ?? (await world.start());
      [run] = await rows<RunRow>(
        `SELECT id, status, stage, round, endReason, endDetail FROM ecf_Runs WHERE workItem = '${ITEM}'`,
      );
      if (run && ['completed', 'stopped', 'cancelled', 'failed'].includes(run.status)) break;
      if (Date.now() > deadline) {
        throw new Error(
          `The run did not end in time. It is ${run?.status ?? 'not started'} in ${run?.stage ?? '-'}.` +
            `${world.killedAt ? ` Killed ${describe(world.killedAt)}.` : ''}\n${outputOf(world)}`,
        );
      }
      world.finishJobs();
      // ECF adds the links to the run in Cloud ALM in a task of its own. People go on when they are
      // there, so that every run ends with them, and a kill can fall around them.
      const unlinked = await rows(
        `SELECT 1 FROM ecf_Runs WHERE workItem = '${ITEM}' AND linkedAt IS NULL
         UNION ALL SELECT 1 FROM ecf_RunFeatures WHERE linkedAt IS NULL`,
      );
      if (unlinked.length > 0) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        continue;
      }
      if (run?.status === 'awaiting-start') {
        // A developer starts the stage. A process that dies meanwhile is asked again.
        await call(
          backend,
          'POST',
          `/odata/v4/run/Runs(${run.id})/startStage`,
          'developer',
          {},
        ).catch(() => undefined);
      } else if (run?.status === 'awaiting-decision' && run.stage === 'requirement-review') {
        if (world.item.fields.approvalState !== 'APPROVED')
          world.change({ approvalState: 'APPROVED' });
      } else if (run?.status === 'awaiting-decision') {
        world.approveAndMerge();
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    // What the backend still has to write after the run ended is written before it is compared.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    backend = world.alive ?? (await world.start());
    world.armed = false;
    const verified = await call(backend, 'POST', '/odata/v4/audit/verify', 'auditor', {});
    const outcome = await outcomeOf(world, run, rows, verified.data);
    const steps = await rows<{ step: string; n: string }>(
      `SELECT step, count(*) AS n FROM ecf_StepExecutions WHERE run_ID = '${run.id}' GROUP BY step`,
    );
    return {
      outcome,
      points: world.points,
      killedAt: world.killedAt,
      repeated: {
        ...Object.fromEntries(
          (
            await rows<{ kind: string; n: number }>(
              `SELECT kind, count(*)::int AS n FROM ecf_Artifacts WHERE run_ID = '${run.id}' GROUP BY kind`,
            )
          ).map((each) => [`records of ${each.kind}`, each.n]),
        ),
        ...Object.fromEntries(steps.map((each) => [`attempts of ${each.step}`, Number(each.n)])),
        ...Object.fromEntries(
          Object.entries(world.modelCalls).map(([kind, n]) => [`model calls for ${kind}`, n]),
        ),
        pipelines: world.git.pipelines.size,
        'notes that ECF set the feature to in implementation': (
          await rows(
            `SELECT 1 FROM ecf_RunFeatures WHERE run_ID = '${run.id}' AND implementationAt IS NOT NULL`,
          )
        ).length,
        'empty transport requests': [...world.development.requests.keys()].filter(
          (id) => ![...world.development.held.values()].includes(id),
        ).length,
        'comments on the pull request': world.git.comments.size,
        'comments in Cloud ALM': world.workItems.comments.size,
        'features in Cloud ALM': world.workItems.features.size,
        'pull requests': world.git.pulls.size,
        commits: world.git.commits.length,
        backends: world.instances.length,
      },
      happened: [
        ...(
          await rows<{
            what: string;
            stage: string;
            step: string;
            attempt: number;
            details: string;
          }>(
            `SELECT what, stage, step, attempt, details FROM ecf_RunEvents WHERE run_ID = '${run.id}' ORDER BY sequence`,
          )
        ).map(
          (event) =>
            `run: ${event.what} ${event.stage ?? ''} ${event.step ?? ''} ${event.attempt ?? ''} ${event.details}`,
        ),
        ...world.git.commits.map(
          (commit) =>
            `commit ${commit.commit.slice(-4)} on ${commit.branch}, after ${commit.expectedHead.slice(-4)}: ${commit.message.split('\n')[0]}`,
        ),
        ...[...world.git.pipelines.entries()].map(
          ([id, started]) =>
            `pipeline ${id} ${started.pipeline} at ${String(started.inputs.head_sha).slice(-4)} for ${started.inputs.key}`,
        ),
        ...world.workItems.written.map(
          (written) => `Cloud ALM: ${written.what} ${written.value.slice(0, 60)}`,
        ),
        ...world.development.changes.map((change) => `SAP system: ${change}`),
      ],
      took: Date.now() - began,
      output: outputOf(world),
    };
  } finally {
    await world.close();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  }
}

export const describe = (point: Point) =>
  `${point.phase} ${point.kind} ${point.nth} (${point.what})`;

const outputOf = (world: World) =>
  world.instances.map((each) => `--- backend ${each.id}\n${each.output.join('')}`).join('\n');

async function until(probe: () => Promise<boolean>, what: string, world: World): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!(await probe())) {
    if (Date.now() > deadline) throw new Error(`Waited in vain for ${what}.\n${outputOf(world)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/**
 * What the run left behind: in ECF, in Cloud ALM, in the repository and in the SAP system. Names
 * that differ from run to run by chance (the id of the run, commits) are replaced.
 */
async function outcomeOf(
  world: World,
  run: RunRow,
  rows: <T>(sql: string) => Promise<T[]>,
  verified: unknown,
): Promise<Record<string, unknown>> {
  const commits = new Map<string, string>();
  const neutral = (text: string) =>
    text
      .replaceAll(run.id, 'RUN')
      // The system numbers its transport requests; an attempt that died may have used a number.
      .replace(/\bREQ\d+\b/g, 'REQ')
      .replace(/\b[0-9a-f]{40}\b/g, (commit) => {
        if (!commits.has(commit)) commits.set(commit, `commit-${commits.size + 1}`);
        return commits.get(commit) as string;
      })
      .replace(/\b[0-9a-f]{7,12}\b(?=[^0-9a-f]|$)/g, (short) =>
        [...commits.keys()].some((commit) => commit.startsWith(short)) ? 'commit' : short,
      );
  const clean = <T>(value: T): T => JSON.parse(neutral(JSON.stringify(value))) as T;

  const stages = await rows(
    `SELECT stage, round, state FROM ecf_StageInstances WHERE run_ID = '${run.id}' ORDER BY stage, round`,
  );
  const steps = await rows(
    `SELECT DISTINCT stage, round, step, state FROM ecf_StepExecutions
     WHERE run_ID = '${run.id}' AND state = 'succeeded' ORDER BY stage, round, step`,
  );
  const decisions = await rows(
    `SELECT stage, round, outcome, channel FROM ecf_Decisions WHERE run_ID = '${run.id}' ORDER BY stage, round`,
  );
  // Which records the run keeps. How many of a kind is not compared: a step that is carried
  // out again keeps the record of each time, and `repeated` says how often that was.
  const artifacts = (
    await rows<{ kind: string }>(
      `SELECT DISTINCT kind FROM ecf_Artifacts WHERE run_ID = '${run.id}' ORDER BY kind`,
    )
  ).map((row) => row.kind);
  const failures = (
    await rows<{ step: string; reason: string }>(
      `SELECT step, reason FROM ecf_StepExecutions WHERE run_ID = '${run.id}' AND state = 'failed' ORDER BY dispatchedAt`,
    )
  )
    // The attempt that died with its instance is kept as lost. That is the kill, not a failure.
    .filter((row) => !row.reason.startsWith('The execution was lost'))
    .map((row) => `${row.step}: ${row.reason}`);
  const deployed = await rows(
    `SELECT type, name FROM ecf_DeployedObjects WHERE run_ID = '${run.id}' ORDER BY type, name`,
  );
  const features = await rows(
    `SELECT displayId, origin FROM ecf_RunFeatures WHERE run_ID = '${run.id}'`,
  );
  const git = world.git;
  const system = world.development;
  return clean({
    run: { status: run.status, stage: run.stage, reason: run.endreason, detail: run.enddetail },
    stages,
    steps,
    decisions,
    artifacts,
    failures,
    deployed,
    features,
    audit: { intact: (verified as { intact?: boolean }).intact },
    cloudAlm: {
      requirement: world.item.fields,
      comments: [...world.workItems.comments.values()].map((comment) => comment.text).sort(),
      // Two tasks of ECF add links to a feature, and either may be first.
      links: [...world.workItems.links.entries()]
        .map(([id, links]) => [id, links.map((link) => `${link.name} ${link.url}`).sort()])
        .sort(),
      references: [...world.workItems.references.entries()].sort(),
      features: [...world.workItems.features.values()].map((feature) => ({
        title: feature.title,
        status: feature.status,
        tasks: feature.tasks,
        links: feature.links,
        marker: feature.marker,
      })),
    },
    git: {
      branches: [...git.branches.entries()]
        .map(([branch, head]) => [branch, git.revisions.get(head)])
        .sort(),
      governing: git.revisions.get('b'.repeat(40)),
      pulls: [...git.pulls.values()].map((pull) => ({
        title: pull.title,
        state: pull.state,
        head: pull.head.branch,
        base: pull.base.branch,
      })),
      opened: git.opened.map((each) => each.body),
      comments: [...git.comments.values()].map((comment) => comment.body).sort(),
      // The last report of each check at each commit is what the pull request shows. Its text
      // is not compared: it says what the attempt did that wrote it, and an attempt that found
      // the work done says so.
      checks: [
        ...new Map(
          git.checks.map((check) => [
            `${check.name} ${check.commit}`,
            { name: check.name, commit: check.commit, state: check.state },
          ]),
        ).values(),
      ],
    },
    system: {
      objects: [...system.objects.entries()]
        .map(([key, object]) => [
          key,
          object.package,
          object.activated,
          [...(object.active ?? [])],
          [...(object.draft ?? [])],
        ])
        .sort(),
      // The requests that hold something, with what they hold.
      requests: [...system.requests.entries()]
        .map(([id, request]) => ({
          description: request.description,
          released: request.released,
          holds: [...system.held.entries()]
            .filter(([, holder]) => holder === id)
            .map(([object]) => object)
            .sort(),
        }))
        .filter((request) => request.holds.length > 0),
    },
  });
}
