/**
 * The unit tests of a revision, run in a CI job without an SAP system (architecture, section
 * 7.15).
 *
 * Started by the pinned check workflow after it checked out this program, the commit to check
 * as data, and the library of the transpiler at a pinned commit. It translates the classes of
 * the revision, runs their tests one by one, and writes the result for ECF to fetch.
 *
 * The tests are code of the change. They run without network, with nothing to write to but a
 * temporary folder, and for a limited time; the job holds no secret.
 *
 * Environment:
 *   ECF_TASK   the task, as ECF packed it
 *   ECF_WORK   the working copy, checked out at ECF_HEAD
 *   ECF_HEAD   the commit to check
 *   ECF_JOB    a folder of this job outside the working copy, with the transpiler installed
 *              under node_modules
 *   ECF_LIB    the folder with the library of the transpiler (open-abap-core)
 *
 * The program ends with 0 whenever it wrote a result, and with 1 when it could not write one.
 */
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import {
  CHECK_RESULT_SCHEMA,
  type CheckRunResult,
  decodeCheckTask,
  RESULT_FILE,
  type UnitTest,
} from './contract.ts';
import { harness, listedTests, reportedTests } from './unit-tests.ts';

function need(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set.`);
  return value;
}

const oneLine = (text: string, length = 400): string =>
  text.replace(/\s+/g, ' ').trim().slice(0, length);

function main(): number {
  const task = decodeCheckTask(need('ECF_TASK'));
  const work = need('ECF_WORK');
  const head = need('ECF_HEAD');
  const job = need('ECF_JOB');
  const library = need('ECF_LIB');
  const out = join(job, 'out');
  const output = join(job, 'output');
  mkdirSync(out, { recursive: true });
  const started = Date.now();
  const bin = join(job, 'node_modules', '.bin', 'abap_transpile');
  const version = (() => {
    try {
      const packed = JSON.parse(
        readFileSync(
          join(job, 'node_modules', '@abaplint', 'transpiler-cli', 'package.json'),
          'utf8',
        ),
      ) as { version?: string };
      return packed.version ?? '';
    } catch {
      return '';
    }
  })();

  const write = (tests: UnitTest[], notRun: string[]): number => {
    const result: CheckRunResult = {
      schema: CHECK_RESULT_SCHEMA,
      key: task.key,
      head,
      tool: `abaplint transpiler ${version}`.trim(),
      tests,
      notRun,
      seconds: Math.round((Date.now() - started) / 1000),
    };
    writeFileSync(join(out, RESULT_FILE), JSON.stringify(result));
    const count = (state: string) => tests.filter((test) => test.state === state).length;
    console.log(
      `unit tests: ${count('passed')} passed, ${count('failed')} failed, ${count('not-run')} not run${notRun.length > 0 ? `; ${notRun.join(' ')}` : ''}`,
    );
    for (const test of tests.filter((entry) => entry.state !== 'passed')) {
      console.log(
        `  ${test.state} ${test.object} ${test.testClass}->${test.method}: ${test.message}`,
      );
    }
    return 0;
  };

  const at = spawnSync('git', ['-C', work, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
  if (at.stdout?.trim() !== head) {
    return write([], [`The working copy is not at the commit ${head.slice(0, 10)}.`]);
  }
  if (!existsSync(bin)) return write([], ['The transpiler is not installed on the runner.']);
  if (!existsSync(join(work, task.folder))) {
    return write([], [`The commit has no folder ${task.folder}.`]);
  }

  // Translate. The configuration is this program's own: nothing of the working copy steers it.
  const config = join(job, 'abap_transpile.json');
  writeFileSync(
    config,
    JSON.stringify({
      input_folder: join(work, task.folder),
      input_filter: [],
      output_folder: output,
      write_unit_tests: true,
      write_source_map: false,
      options: {
        ignoreSyntaxCheck: false,
        addFilenames: true,
        addCommonJS: true,
        unknownTypes: 'runtimeError',
      },
      // The transpiler reads a library folder relative to where it is started.
      libs: [{ folder: relative(job, library) }],
    }),
  );
  const translated = spawnSync(bin, [config], {
    cwd: job,
    encoding: 'utf8',
    timeout: task.seconds * 1000,
    env: { PATH: process.env.PATH ?? '', HOME: join(job, 'home') },
    maxBuffer: 64 * 1024 * 1024,
  });
  const index = join(output, 'index.mjs');
  if (translated.status !== 0 || !existsSync(index)) {
    const said = oneLine(`${translated.stdout ?? ''} ${translated.stderr ?? ''}`.slice(-1200));
    return write(
      [],
      [
        `The code could not be translated to run its tests without an SAP system: ${said || 'the transpiler gave no reason'}`,
      ],
    );
  }
  const listed = listedTests(readFileSync(index, 'utf8'));
  if (listed.length === 0) return write([], []);

  // Run, test by test, where the tests can reach nothing: no network, no folder to write to.
  const mark = `ecf-${randomBytes(8).toString('hex')}:`;
  writeFileSync(join(output, 'ecf-run.mjs'), harness(listed, mark));
  const remaining = Math.max(10, task.seconds - Math.round((Date.now() - started) / 1000));
  const node = process.execPath;
  const inSandbox =
    process.platform === 'linux'
      ? spawnSync(
          'bwrap',
          [
            '--unshare-net',
            '--unshare-pid',
            '--ro-bind',
            '/',
            '/',
            '--tmpfs',
            '/tmp',
            '--dev',
            '/dev',
            '--proc',
            '/proc',
            '--chdir',
            output,
            '--setenv',
            'HOME',
            '/tmp',
            '--die-with-parent',
            node,
            'ecf-run.mjs',
          ],
          {
            encoding: 'utf8',
            timeout: remaining * 1000,
            maxBuffer: 64 * 1024 * 1024,
            env: { PATH: process.env.PATH ?? '' },
          },
        )
      : // Not Linux: a developer's machine. The tests run only when the developer says so.
        process.env.ECF_UNIT_TESTS_UNPROTECTED === 'yes'
        ? spawnSync(node, ['ecf-run.mjs'], {
            cwd: output,
            encoding: 'utf8',
            timeout: remaining * 1000,
            maxBuffer: 64 * 1024 * 1024,
            env: { PATH: process.env.PATH ?? '' },
          })
        : undefined;
  if (!inSandbox) {
    return write([], ['The tests are run on Linux only, where they can be kept from the network.']);
  }
  if (inSandbox.error && (inSandbox.error as NodeJS.ErrnoException).code === 'ENOENT') {
    return write([], ['The tool that keeps the tests from the network (bwrap) is not installed.']);
  }
  const { tests, finished } = reportedTests(inSandbox.stdout ?? '', mark, listed, task.folder);
  const notRun: string[] = [];
  if (!finished) {
    notRun.push(
      inSandbox.signal
        ? `The run of the tests was ended after ${remaining} seconds.`
        : `The run of the tests broke off: ${oneLine(inSandbox.stderr ?? '') || `exit code ${inSandbox.status}`}`,
    );
  }
  return write(tests, notRun);
}

try {
  process.exitCode = main();
} catch (error) {
  console.error(`No result was written: ${(error as Error).message}`);
  process.exitCode = 1;
}
