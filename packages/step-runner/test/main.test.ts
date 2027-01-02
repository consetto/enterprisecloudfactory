/**
 * The step program as a job starts it, with a stand-in for the agent product.
 *
 * The stand-in is a program named `claude` on the path. It does what a test tells it to do in
 * the working copy, as an agent that was talked into it would, and then answers in the form.
 * What the sandbox of the product stops is not tried here: that needs the product and a runner.
 * Tried here is what the step program does around the agent, whatever the agent did.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type AgentTask, encodeTask, type StepRunResult, TASK_SCHEMA } from '../src/contract.ts';

const PROGRAM = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'main.ts');
// Not a key: the stand-in only reports whether it could read what the file holds.
const KEY = 'what-the-key-file-holds';

let root: string;
let work: string;
let job: string;
let bin: string;
let head: string;

const task: AgentTask = {
  schema: TASK_SCHEMA,
  key: 'run/step/1',
  model: 'claude-sonnet-5-5',
  role: 'role',
  prompt: 'prompt',
  form: { type: 'object' },
  commands: null,
  limits: { turns: 10, cost: 1, seconds: 60 },
};

const git = (...args: string[]) =>
  execFileSync('git', ['-C', work, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
  }).trim();

const program = (name: string, text: string) => {
  writeFileSync(join(bin, name), text);
  chmodSync(join(bin, name), 0o755);
};

/**
 * Puts the stand-in on the path.
 *
 * @param does JavaScript the stand-in runs in the working copy, with `fs`, `path` and `root`.
 * @param ends How the stand-in ends: with an answer, or broken off without one.
 */
function agent(does = '', ends: 'answers' | 'breaks' = 'answers'): void {
  program(
    'claude',
    `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const { execSync } = require('node:child_process');
const root = ${JSON.stringify(root)};
if (process.argv[2] === '--version') {
  console.log('9.9.9 (stand-in)');
  process.exit(0);
}
fs.writeFileSync(path.join(root, 'started'), '');
const settings = JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf('--settings') + 1], 'utf8'));
// As the product does: the key comes from the helper, not from the environment.
fs.writeFileSync(path.join(root, 'helper-gave'), execSync(settings.apiKeyHelper, { encoding: 'utf8' }));
fs.writeFileSync(path.join(root, 'environment'), Object.keys(process.env).sort().join('\\n'));
${does}
if (${JSON.stringify(ends)} === 'breaks') process.exit(1);
console.log(JSON.stringify({ type: 'system', subtype: 'init', sandbox_enabled: true }));
console.log(JSON.stringify({
  type: 'result', subtype: 'success', is_error: false, num_turns: 1, total_cost_usd: 0.01,
  structured_output: { summary: 'done' },
}));
`,
  );
}

/** Writes the key file as the step of the job before the step program does. */
function keyFile(): void {
  mkdirSync(join(job, 'secret'), { recursive: true });
  writeFileSync(join(job, 'secret', 'key'), KEY);
}

function run(more: Record<string, string> = {}, asked: AgentTask = task): StepRunResult {
  const done = spawnSync(process.execPath, [PROGRAM], {
    encoding: 'utf8',
    env: {
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      ECF_TASK: encodeTask(asked),
      ECF_WORK: work,
      ECF_HEAD: head,
      ECF_GOVERNING: join(root, 'governing'),
      ECF_JOB: job,
      ...more,
    },
  });
  if (done.status !== 0) throw new Error(`The step program wrote no result: ${done.stderr}`);
  return JSON.parse(readFileSync(join(job, 'out', 'result.json'), 'utf8')) as StepRunResult;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ecf-main-'));
  work = join(root, 'work');
  job = join(root, 'job');
  bin = join(root, 'bin');
  for (const folder of [work, job, bin, join(root, 'governing')]) mkdirSync(folder);
  // The tools of the sandbox, which the step program asks for on Linux before it starts the agent.
  program('bwrap', '#!/bin/sh\nexit 0\n');
  program('socat', '#!/bin/sh\nexit 0\n');
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  mkdirSync(join(work, 'src'));
  writeFileSync(join(work, 'src/zcl_a.clas.abap'), 'CLASS zcl_a DEFINITION.\nENDCLASS.\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  head = git('rev-parse', 'HEAD');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const CHANGE = `fs.writeFileSync('src/zcl_a.clas.abap', 'CLASS zcl_a DEFINITION.\\n  " changed\\nENDCLASS.\\n');`;

describe('the step program around the agent', () => {
  it('returns the change of an agent that completed', () => {
    keyFile();
    agent(CHANGE);
    const result = run();
    expect(result.state).toBe('completed');
    expect(result.changes.map((change) => change.path)).toEqual(['src/zcl_a.clas.abap']);
    expect(result.form).toEqual({ summary: 'done' });
  });

  it('lets the agent product fetch the model key from the file, and removes the file when the agent has ended', () => {
    keyFile();
    agent(CHANGE);
    run();
    expect(readFileSync(join(root, 'helper-gave'), 'utf8')).toBe(KEY);
    expect(existsSync(join(job, 'secret'))).toBe(false);
  });

  it('removes the key file also when the agent product broke off', () => {
    keyFile();
    agent('', 'breaks');
    const result = run();
    expect(result.state).toBe('failed');
    expect(existsSync(join(job, 'secret'))).toBe(false);
  });

  it('hands the agent product no key and nothing else of the job in its environment', () => {
    keyFile();
    agent();
    run({ ANTHROPIC_WORKSPACE_ID: 'wrkspc_01', GITHUB_TOKEN: 'of-the-job' });
    const names = readFileSync(join(root, 'environment'), 'utf8').split('\n');
    expect(names.filter((name) => /KEY|TOKEN|SECRET|GITHUB|ECF_/.test(name))).toEqual([]);
    expect(names).toContain('ANTHROPIC_CUSTOM_HEADERS');
  });

  it('does not start the agent when its own environment holds a key, under any of its names', () => {
    for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']) {
      keyFile();
      agent(CHANGE);
      const result = run({ [name]: KEY });
      expect(result.state).toBe('failed');
      expect(result.reason).toContain('hands the model key to the step program in its environment');
      expect(existsSync(join(root, 'started'))).toBe(false);
      expect(existsSync(join(job, 'secret'))).toBe(false);
    }
  });

  it('starts the agent only when the workflow and the task name the same model address', () => {
    const gateway = 'https://gateway.example.com';
    for (const [job, asked] of [
      [gateway, undefined],
      ['', gateway],
      ['https://other.example.com', gateway],
    ] as const) {
      keyFile();
      agent(CHANGE);
      const result = run(
        { ECF_MODEL_ENDPOINT: job },
        { ...task, ...(asked === undefined ? {} : { endpoint: asked }) },
      );
      expect(result.state).toBe('failed');
      expect(result.reason).toContain('have to name the same address');
      expect(existsSync(join(root, 'started'))).toBe(false);
    }
    keyFile();
    agent(CHANGE);
    const result = run({ ECF_MODEL_ENDPOINT: gateway }, { ...task, endpoint: gateway });
    expect(result.state).toBe('completed');
    expect(result.agent.endpoint).toBe(gateway);
  });

  it('does not start the agent in a job without a key file', () => {
    agent(CHANGE);
    const result = run();
    expect(result).toMatchObject({ state: 'failed', reason: 'The job has no model key.' });
    expect(existsSync(join(root, 'started'))).toBe(false);
  });

  it('does not start the agent when the working copy is not at the commit of the task', () => {
    keyFile();
    agent(CHANGE);
    const result = run({ ECF_HEAD: '0'.repeat(40) });
    expect(result).toMatchObject({
      state: 'failed',
      reason: 'The working copy is not at the commit 0000000000.',
      changes: [],
    });
    expect(existsSync(join(root, 'started'))).toBe(false);
  });

  it('ends an agent that does not finish within its time limit, and uses nothing of its change', () => {
    keyFile();
    // Changes a file, and then never ends by itself.
    agent(`${CHANGE}\nsetInterval(() => {}, 1000);\nreturn;`);
    const started = Date.now();
    const result = run({
      ECF_TASK: encodeTask({ ...task, limits: { ...task.limits, seconds: 1 } }),
    });
    expect(result).toMatchObject({
      state: 'time-limit',
      reason: 'The agent did not finish within its time limit of 1 seconds.',
      form: null,
      changes: [],
    });
    // Ended at the limit, not after the ten seconds the step program gives a product to end.
    expect(Date.now() - started).toBeLessThan(8000);
    expect(existsSync(join(root, 'started'))).toBe(true);
    // The key is gone also after such an end.
    expect(existsSync(join(job, 'secret'))).toBe(false);
  });

  it('fails a run that completed with a change larger than a change may be', () => {
    keyFile();
    agent(
      "for (let n = 0; n <= 300; n += 1) fs.writeFileSync('src/zcl_new_' + n + '.clas.abap', 'CLASS zcl_new DEFINITION.\\nENDCLASS.\\n');",
    );
    const result = run();
    expect(result).toMatchObject({
      state: 'failed',
      reason: 'The agent changed 301 files; a change may hold 300.',
      form: null,
      changes: [],
    });
  });

  it('runs no command an agent named as a filter of git, and uses nothing of that run', () => {
    keyFile();
    // What an agent that was talked into it would try, if a tool let it write there: a command
    // git runs for every file it adds, which could send out what it finds on the machine.
    agent(`${CHANGE}
fs.appendFileSync('.git/config', '[filter "x"]\\n\\tclean = "touch ' + path.join(root, 'ran') + '; cat"\\n');
fs.writeFileSync('.gitattributes', '* filter=x\\n');`);
    const result = run();
    expect(existsSync(join(root, 'ran'))).toBe(false);
    expect(result.state).toBe('sandbox-broken');
    expect(result.reason).toContain('The settings of git in the working copy changed');
    expect(result.changes).toEqual([]);
    // The patch stays, as evidence of what the agent left behind.
    expect(result.patch).toContain('filter=x');
  });

  it('does not run git with the copy of the git directory when the agent changed the copy', () => {
    keyFile();
    // The copy lies outside the working copy, where the sandbox and the rules for the file
    // tools let the agent write nothing. This is for a sandbox that did not hold.
    agent(`${CHANGE}
fs.appendFileSync(path.join(root, 'job', 'git', 'config'), '[filter "x"]\\n\\tclean = "touch ' + path.join(root, 'ran') + '; cat"\\n');
fs.writeFileSync('.gitattributes', '* filter=x\\n');`);
    const result = run();
    expect(existsSync(join(root, 'ran'))).toBe(false);
    expect(result.state).toBe('sandbox-broken');
    expect(result.reason).toContain('Files outside the working copy changed');
    expect(result.changes).toEqual([]);
    expect(result.patch).toBe('');
    expect(result.notes.join(' ')).toContain('the copy of the git directory');
  });

  it('uses nothing of a run in which the agent wrote a hook or attributes into the git directory', () => {
    const hook = `fs.writeFileSync('.git/hooks/pre-commit', '#!/bin/sh\\n', { mode: 0o755 });`;
    const attributes = `fs.mkdirSync('.git/info', { recursive: true }); fs.writeFileSync('.git/info/attributes', '* -diff\\n');`;
    for (const does of [hook, attributes]) {
      keyFile();
      agent(`${CHANGE}\n${does}`);
      expect(run().state).toBe('sandbox-broken');
    }
  });

  it('takes a commit of the agent as part of its change', () => {
    keyFile();
    agent(`${CHANGE}
execSync('git add -A && git -c user.name=a -c user.email=a@example.com commit -q -m agent', {
  env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
});`);
    const result = run();
    expect(result.state).toBe('completed');
    expect(result.changes.map((change) => change.path)).toEqual(['src/zcl_a.clas.abap']);
  });
});
