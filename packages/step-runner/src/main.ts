/**
 * The agent step of a CI job (architecture, sections 5.3 and 7.4).
 *
 * Started by the pinned workflow after it checked out three things into folders of their own:
 * this program, the commit to work on, and the governing files of the protected branch. It
 * starts the agent product on the working copy and writes two files for ECF to fetch: the result
 * and the transcript. It writes nothing to the repository and talks to nobody but the model
 * endpoint, through the agent product.
 *
 * Environment:
 *   ECF_TASK       the task, as ECF packed it
 *   ECF_WORK       the working copy, checked out at ECF_HEAD
 *   ECF_HEAD       the commit the agent works on
 *   ECF_GOVERNING  the folder with the governing files; may hold abaplint.json
 *   ECF_JOB        a folder of this job outside the working copy
 *   ANTHROPIC_WORKSPACE_ID  for a key that names no workspace
 *   ECF_MODEL_ENDPOINT      another address of the model, such as a gateway
 *
 * The model key is not in the environment. An earlier step of the job wrote it to the file
 * `secret/key` in ECF_JOB, which only the agent product reads, through its helper. This program
 * never reads the key, refuses to run with a key in its environment, and removes the file as
 * soon as the agent has ended: before it reads the change with git, and before any later step.
 *
 * The program ends with 0 whenever it wrote a result, also for a run that failed: how the run
 * ended is in the result. It ends with 1 when it could not write one.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  agentArguments,
  agentEnvironment,
  agentSettings,
  type JobPaths,
  modelEndpoint,
} from './agent.ts';
import { type ChangeSet, GIT_STEERING, keepGitDirectory, readChangeSet } from './changes.ts';
import {
  type AgentTask,
  decodeTask,
  RESULT_FILE,
  RESULT_SCHEMA,
  type RunState,
  type StepRunResult,
  TRANSCRIPT_FILE,
} from './contract.ts';
import { judgeEnding, readTranscript, usageOf } from './outcome.ts';

const PRODUCT = 'Claude Code';
/** The names a model key has in an environment. None of them may be set for this program. */
const KEY_NAMES = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'] as const;

function need(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set.`);
  return value;
}

/** Whether a sandbox can create a user namespace inside the sandbox tool's own, as the product's does. */
function sandboxFault(): string | null {
  if (process.platform !== 'linux') return null;
  for (const tool of ['bwrap', 'socat']) {
    if (spawnSync('sh', ['-c', `command -v ${tool}`]).status !== 0) {
      return `The sandbox of the agent product needs ${tool}, which is not installed on the runner.`;
    }
  }
  const probe = spawnSync(
    'bwrap',
    [
      '--unshare-user',
      '--ro-bind',
      '/',
      '/',
      '--dev',
      '/dev',
      '--proc',
      '/proc',
      'unshare',
      '--user',
      '--map-root-user',
      'true',
    ],
    { encoding: 'utf8' },
  );
  return probe.status === 0
    ? null
    : `The machine of the runner does not let a sandbox create its inner user namespace (${(probe.stderr ?? '').trim().slice(0, 200)}). The job has to allow it before the agent starts.`;
}

/** The hashes of the files the agent must not have changed. */
function fingerprint(paths: readonly string[]): string {
  const hash = createHash('sha256');
  const visit = (path: string) => {
    if (!existsSync(path)) {
      hash.update(`${path}\0missing\0`);
    } else if (statSync(path).isDirectory()) {
      for (const entry of readdirSync(path).sort()) {
        if (entry !== '.git') visit(join(path, entry));
      }
    } else {
      hash.update(`${path}\0`).update(readFileSync(path)).update('\0');
    }
  };
  for (const path of paths) visit(path);
  return hash.digest('hex');
}

/**
 * The offline check the agent may call, as the command `ecf-check`: abaplint with the
 * configuration of the protected branch. abaplint finds files relative to its configuration, so
 * the configuration is written beside the working copy, where the agent cannot write.
 *
 * @returns The files written, to watch them.
 */
function offerCheck(paths: JobPaths, governing: string): string[] {
  const command = join(paths.bin, 'ecf-check');
  const source = join(governing, 'abaplint.json');
  const installed = spawnSync('sh', ['-c', 'command -v abaplint']).status === 0;
  if (!existsSync(source) || !installed) {
    const why = existsSync(source)
      ? 'abaplint is not installed on the runner'
      : 'the protected branch has no abaplint.json';
    writeFileSync(command, `#!/bin/sh\necho "No offline check is available here: ${why}."\n`);
    chmodSync(command, 0o755);
    return [command];
  }
  const beside = dirname(paths.work);
  const config = JSON.parse(readFileSync(source, 'utf8')) as { global?: { files?: string } };
  config.global = {
    ...config.global,
    files: `/${basename(paths.work)}${config.global?.files ?? '/src/**/*.*'}`,
  };
  const configFile = join(beside, 'ecf-abaplint.json');
  writeFileSync(configFile, JSON.stringify(config));
  writeFileSync(command, `#!/bin/sh\ncd '${beside}' && exec abaplint ecf-abaplint.json "$@"\n`);
  chmodSync(command, 0o755);
  return [command, configFile];
}

interface Ended {
  readonly output: string;
  readonly errors: string;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
}

function runAgent(task: AgentTask, paths: JobPaths): Promise<Ended> {
  return new Promise((resolve) => {
    const child = spawn('claude', agentArguments(task, paths), {
      cwd: paths.work,
      env: agentEnvironment(paths, process.env),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let output = '';
    let errors = '';
    let timedOut = false;
    child.stdout.on('data', (chunk) => {
      output += chunk;
    });
    child.stderr.on('data', (chunk) => {
      errors += chunk;
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 10_000).unref();
    }, task.limits.seconds * 1000);
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ output, errors: `${errors}\n${error.message}`, exitCode: null, timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ output, errors, exitCode: code, timedOut });
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(task.prompt);
  });
}

async function main(): Promise<number> {
  const task = decodeTask(need('ECF_TASK'));
  const work = need('ECF_WORK');
  const head = need('ECF_HEAD');
  const governing = need('ECF_GOVERNING');
  const job = need('ECF_JOB');
  const out = join(job, 'out');
  const paths: JobPaths = {
    work,
    secret: join(job, 'secret'),
    keyFile: join(job, 'secret', 'key'),
    settingsFile: join(job, 'settings.json'),
    roleFile: join(job, 'role.md'),
    home: join(job, 'home'),
    bin: join(job, 'bin'),
  };
  for (const folder of [out, paths.home, paths.bin]) {
    mkdirSync(folder, { recursive: true });
  }
  /** The model key is on the machine only while the agent needs it. */
  const removeKey = () => rmSync(paths.secret, { recursive: true, force: true });
  const gitDirectory = join(job, 'git');

  const version =
    spawnSync('claude', ['--version'], { encoding: 'utf8' }).stdout?.trim().split(' ')[0] ?? '';
  const endpoint = modelEndpoint(process.env);
  const notes: string[] = [];
  const started = Date.now();
  const write = (
    state: RunState,
    reason: string | null,
    more: Partial<StepRunResult> = {},
  ): number => {
    const result: StepRunResult = {
      schema: RESULT_SCHEMA,
      key: task.key,
      state,
      reason,
      head,
      agent: {
        product: PRODUCT,
        version,
        model: task.model,
        ...(endpoint === undefined ? {} : { endpoint }),
      },
      form: null,
      changes: [],
      binary: [],
      patch: '',
      patchCut: false,
      usage: {
        turns: 0,
        cost: 0,
        seconds: Math.round((Date.now() - started) / 1000),
        inputTokens: 0,
        outputTokens: 0,
      },
      denials: 0,
      notes,
      ...more,
    };
    writeFileSync(join(out, RESULT_FILE), JSON.stringify(result));
    console.log(
      JSON.stringify(
        {
          ...result,
          changes: result.changes.map((change) => change.path),
          patch: `${result.patch.length} characters`,
        },
        null,
        1,
      ),
    );
    return 0;
  };

  try {
    const at = spawnSync('git', ['-C', work, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
    if (at.stdout?.trim() !== head) {
      return write('failed', `The working copy is not at the commit ${head.slice(0, 10)}.`);
    }
    if (endpoint !== task.endpoint) {
      const named = (address: string | undefined) => address ?? 'the address of the agent product';
      return write(
        'failed',
        `The workflow sends the requests of the agent to ${named(endpoint)}, and ECF expects ${named(task.endpoint)}. The input model_endpoint in ecf-agent-dispatch.yml and the setting ecf.runner.endpoint have to name the same address.`,
      );
    }
    if (version === '') return write('failed', 'The agent product is not installed on the runner.');
    if (KEY_NAMES.some((name) => (process.env[name] ?? '') !== '')) {
      return write(
        'failed',
        'The job hands the model key to the step program in its environment. The key belongs in the file only the agent product reads; the workflow of the job has to be the one ECF delivers.',
      );
    }
    if (!existsSync(paths.keyFile) || statSync(paths.keyFile).size === 0) {
      return write('failed', 'The job has no model key.');
    }
    chmodSync(paths.secret, 0o700);
    chmodSync(paths.keyFile, 0o600);
    const fault = sandboxFault();
    if (fault !== null) return write('no-sandbox', fault);

    // The change is read later with this copy, not with what the agent leaves in `.git`.
    keepGitDirectory(work, gitDirectory);
    const steering = GIT_STEERING.map((name) => join(work, '.git', name));
    const steeredBy = fingerprint(steering);
    // The copy lies outside the working copy, where the agent can write nothing. It is what
    // git is run with afterwards, so it is not used when it changed all the same.
    const keptAs = fingerprint([gitDirectory]);
    writeFileSync(paths.roleFile, task.role);
    writeFileSync(paths.settingsFile, JSON.stringify(agentSettings(task, paths), null, 1));
    const watched = [
      paths.settingsFile,
      paths.roleFile,
      governing,
      ...offerCheck(paths, governing),
    ];
    const before = fingerprint(watched);

    let ended: Ended;
    try {
      ended = await runAgent(task, paths);
    } finally {
      removeKey();
    }
    writeFileSync(join(out, TRANSCRIPT_FILE), ended.output);
    const transcript = readTranscript(ended.output);
    const seconds = Math.round((Date.now() - started) / 1000);
    let { state, reason } = judgeEnding({ ...ended, transcript, limits: task.limits });
    if (ended.errors.trim() !== '')
      notes.push(ended.errors.replace(/\s+/g, ' ').trim().slice(0, 500));

    // The agent's commands write into the working copy only. If something beside it changed,
    // the sandbox did not hold, and nothing of the run is used.
    const keptHeld = fingerprint([gitDirectory]) === keptAs;
    if (fingerprint(watched) !== before || !keptHeld) {
      state = 'sandbox-broken';
      reason =
        'Files outside the working copy changed while the agent ran. The sandbox did not hold; nothing of the run is used.';
    } else if (fingerprint(steering) !== steeredBy) {
      // Neither the agent's commands nor its file tools may write what tells git which programs
      // to run. This program does not read the change with it, so nothing ran; the run is not
      // used all the same.
      state = 'sandbox-broken';
      reason =
        'The settings of git in the working copy changed while the agent ran (its configuration, hooks or attributes under .git). Nothing of the run is used.';
    }

    let change: ChangeSet | undefined;
    try {
      if (!keptHeld) {
        throw new Error(
          'the copy of the git directory it is read with changed while the agent ran',
        );
      }
      change = readChangeSet(work, head, gitDirectory);
    } catch (error) {
      notes.push(`The change could not be read: ${(error as Error).message}`);
      if (state === 'completed') {
        state = 'failed';
        reason = 'The change of the agent could not be read from the working copy.';
      }
    }
    if (state === 'completed' && change?.refused) {
      state = 'failed';
      reason = change.refused;
    }
    const denials = transcript.last?.permission_denials;
    return write(state, reason, {
      form: state === 'completed' ? transcript.last?.structured_output : null,
      // A change is returned only by a run that completed. What another run left behind is in
      // the patch, as evidence.
      changes: state === 'completed' ? (change?.changes ?? []) : [],
      binary: change?.binary ?? [],
      patch: change?.patch ?? '',
      patchCut: change?.patchCut ?? false,
      usage: usageOf(transcript, seconds),
      denials: Array.isArray(denials) ? denials.length : 0,
    });
  } catch (error) {
    return write('failed', `The step program failed: ${(error as Error).message.slice(0, 300)}`);
  } finally {
    removeKey();
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    console.error(`No result was written: ${(error as Error).message}`);
    process.exitCode = 1;
  },
);
