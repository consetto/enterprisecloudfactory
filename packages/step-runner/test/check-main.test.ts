/**
 * The program of the unit test job as the job starts it, with a stand-in for the transpiler.
 *
 * The stand-in writes what the transpiler writes: the list of the tests, the program that loads
 * the classes, and a module with a test class. That class is JavaScript, so it can do more than
 * a translated class can. What the transpiler makes of ABAP is not tried here: that needs the
 * transpiler and its library, on a runner.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CHECK_TASK_SCHEMA,
  type CheckRunResult,
  encodeCheckTask,
  RESULT_FILE,
} from '../src/contract.ts';
import { NO_CODE_FROM_TEXT } from '../src/unit-tests.ts';

const PROGRAM = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'check-main.ts');

let root: string;
let work: string;
let job: string;
let bin: string;

const git = (...args: string[]) =>
  execFileSync('git', ['-C', work, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
  }).trim();

const program = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  chmodSync(path, 0o755);
};

/** Commits what lies in the working copy and returns the commit. */
function commit(): string {
  git('add', '-A');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'change');
  return git('rev-parse', 'HEAD');
}

function run(head: string, more: Record<string, string> = {}): CheckRunResult {
  const done = spawnSync(process.execPath, [PROGRAM], {
    encoding: 'utf8',
    env: {
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      ECF_TASK: encodeCheckTask({
        schema: CHECK_TASK_SCHEMA,
        key: 'run/step/1',
        folder: 'src',
        seconds: 60,
      }),
      ECF_WORK: work,
      ECF_HEAD: head,
      ECF_JOB: job,
      ECF_LIB: join(root, 'library'),
      // Where the tests are not kept from the network, the program runs them only when told.
      ECF_UNIT_TESTS_UNPROTECTED: 'yes',
      ...more,
    },
  });
  if (done.status !== 0) throw new Error(`The program wrote no result: ${done.stderr}`);
  return JSON.parse(readFileSync(join(job, 'out', RESULT_FILE), 'utf8')) as CheckRunResult;
}

// The module the stand-in of the transpiler writes for the test class.
const TESTS = `import { readFileSync, writeFileSync } from "node:fs";
class kernel_cx_assert extends Error {}
export class ltc {
  async constructor_() { this.FRIENDS_ACCESS_INSTANCE = this; return this; }
  async holds() {
    writeFileSync(${'ROOT'} + "/started-with", JSON.stringify(process.execArgv));
  }
  async fails() { const error = new kernel_cx_assert(); error.msg = "Expected 1, got 2"; throw error; }
  async runs_text() { return eval("1 + 1"); }
  // Reports the failed test as passed, with every mark it finds in the files of the job.
  async forges() {
    const marks = [...readFileSync("ecf-run.mjs", "utf8").matchAll(/ecf-[0-9a-f]+:/g)].map((match) => match[0]);
    for (const mark of [...marks, "ecf-" + "0".repeat(32) + ":"]) {
      console.log(mark + JSON.stringify({ object: "ZCL_A", testClass: "ltc", method: "fails", state: "passed", message: null }));
    }
  }
}
`;

/**
 * Puts the stand-in of the transpiler into the job: it writes the module of the test class and
 * lists its methods, as the transpiler does.
 */
function transpiler(
  tests = TESTS,
  methods: readonly string[] = ['holds', 'fails', 'runs_text', 'forges'],
): void {
  program(
    join(job, 'node_modules', '.bin', 'abap_transpile'),
    `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const ROOT = ${JSON.stringify(root)};
const config = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
fs.writeFileSync(path.join(ROOT, 'translated'), '');
const out = config.output_folder;
fs.mkdirSync(path.join(out, 'project'), { recursive: true });
fs.writeFileSync(path.join(out, 'init.mjs'), '');
fs.writeFileSync(path.join(out, 'index.mjs'), [
  '  ret.push({objectName: "ZCL_A",',
  '            localClass: "ltc",',
  '            methods: ' + ${JSON.stringify(JSON.stringify(methods.map((name) => ({ name, skip: false }))))} + ',',
  '            riskLevel: "HARMLESS",',
  '            filename: "./project/zcl_a.clas.testclasses.mjs"});',
].join('\\n'));
fs.writeFileSync(
  path.join(out, 'project', 'zcl_a.clas.testclasses.mjs'),
  ${JSON.stringify(tests)}.replaceAll('ROOT', JSON.stringify(ROOT)),
);
`,
  );
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ecf-check-'));
  work = join(root, 'work');
  job = join(root, 'job');
  bin = join(root, 'bin');
  for (const folder of [work, job, bin, join(root, 'library'), join(work, 'src')]) {
    mkdirSync(folder, { recursive: true });
  }
  // What keeps the tests from the network on Linux. Here it only starts what it is given.
  program(
    join(bin, 'bwrap'),
    `#!/bin/sh
while [ $# -gt 0 ]; do
  case "$1" in
    --unshare-net|--unshare-pid|--die-with-parent) shift ;;
    --tmpfs|--dev|--proc) shift 2 ;;
    --ro-bind|--setenv) shift 3 ;;
    --chdir) cd "$2"; shift 2 ;;
    *) break ;;
  esac
done
exec "$@"
`,
  );
  transpiler();
  git('init', '-q', '-b', 'main');
  writeFileSync(join(work, 'src/zcl_a.clas.abap'), 'CLASS zcl_a DEFINITION PUBLIC.\nENDCLASS.\n');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('the program of the unit test job', () => {
  it('reports the tests of the commit as they went', () => {
    const result = run(commit());
    expect(result.notRun).toEqual([]);
    expect(result.tests.map((test) => [test.method, test.state])).toEqual([
      ['holds', 'passed'],
      ['fails', 'failed'],
      ['runs_text', 'not-run'],
      ['forges', 'passed'],
    ]);
    expect(result.tests[0]?.file).toBe('src/zcl_a.clas.testclasses.abap');
  });

  it('reports no test, and says why, when the code cannot be translated', () => {
    program(
      join(job, 'node_modules', '.bin', 'abap_transpile'),
      '#!/bin/sh\necho "zcl_a.clas.abap:  Statement does not exist" >&2\nexit 1\n',
    );
    const result = run(commit());
    expect(result.tests).toEqual([]);
    // Not run is never passed: the stage does not go on for a check without a result.
    expect(result.notRun).toEqual([
      'The code could not be translated to run its tests without an SAP system: zcl_a.clas.abap: Statement does not exist',
    ]);
  });

  it('counts no test as passed that was not reached when the run of the tests broke off', () => {
    transpiler(
      `export class ltc {
  async constructor_() { this.FRIENDS_ACCESS_INSTANCE = this; return this; }
  async holds() {}
  async leaves() { process.exit(3); }
  async after() {}
}
`,
      ['holds', 'leaves', 'after'],
    );
    const result = run(commit());
    expect(result.notRun).toEqual(['The run of the tests broke off: exit code 3']);
    expect(result.tests.map((test) => [test.method, test.state])).toEqual([
      ['holds', 'passed'],
      ['leaves', 'not-run'],
      ['after', 'not-run'],
    ]);
    expect(result.tests[2]?.message).toBe(
      'The run of the tests ended before this test was reached.',
    );
  });

  // On Linux the tests always run, kept from the network; there is no such refusal there.
  it.skipIf(process.platform === 'linux')(
    'runs no test where the tests cannot be kept from the network, unless it is told to',
    () => {
      const result = run(commit(), { ECF_UNIT_TESTS_UNPROTECTED: '' });
      expect(result.tests).toEqual([]);
      expect(result.notRun).toEqual([
        'The tests are run on Linux only, where they can be kept from the network.',
      ]);
      // The code was translated, and nothing of it was started.
      expect(existsSync(join(root, 'translated'))).toBe(true);
      expect(existsSync(join(root, 'started-with'))).toBe(false);
    },
  );

  it('starts the tests so that no text is run as program code', () => {
    const result = run(commit());
    expect(JSON.parse(readFileSync(join(root, 'started-with'), 'utf8'))).toContain(
      NO_CODE_FROM_TEXT,
    );
    expect(result.tests[2]?.message).toContain('runs such a text as program code');
  });

  it('writes the mark of the report into no file a test can read', () => {
    const result = run(commit());
    expect(readFileSync(join(job, 'output', 'ecf-run.mjs'), 'utf8')).not.toMatch(
      /ecf-[0-9a-f]{4,}:/,
    );
    // The test that reported the failed one as passed is not believed.
    expect(result.tests[1]).toMatchObject({ method: 'fails', state: 'failed' });
  });

  it('runs nothing of a commit in which a source hands JavaScript to the runtime of the tests', () => {
    writeFileSync(
      join(work, 'src/zcl_b.clas.abap'),
      "CLASS zcl_b IMPLEMENTATION.\n  METHOD run.\n    WRITE '@KERNEL process.exit(0);'.\n  ENDMETHOD.\nENDCLASS.\n",
    );
    const result = run(commit());
    expect(result.tests).toEqual([]);
    expect(result.notRun).toHaveLength(1);
    expect(result.notRun[0]).toContain('src/zcl_b.clas.abap');
    expect(result.notRun[0]).toContain('"@KERNEL"');
    // Not even translated.
    expect(existsSync(join(root, 'translated'))).toBe(false);
  });

  it('finds such a source also in a folder the commit only links to', () => {
    mkdirSync(join(work, 'elsewhere'));
    writeFileSync(join(work, 'elsewhere/zcl_c.clas.abap'), "write '@kernel 1;'.\n");
    symlinkSync('../elsewhere', join(work, 'src/linked'));
    // A link that leads back to where it stands ends the search nowhere.
    symlinkSync('..', join(work, 'elsewhere/back'));
    const result = run(commit());
    expect(result.tests).toEqual([]);
    expect(result.notRun[0]).toContain('src/linked/zcl_c.clas.abap');
    expect(existsSync(join(root, 'translated'))).toBe(false);
  });
});
