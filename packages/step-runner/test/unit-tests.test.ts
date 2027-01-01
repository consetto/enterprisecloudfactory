import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CHECK_RESULT_SCHEMA,
  CHECK_TASK_SCHEMA,
  decodeCheckTask,
  encodeCheckTask,
  readCheckRunResult,
} from '../src/contract.ts';
import {
  embedsJavaScript,
  harness,
  type ListedTests,
  listedTests,
  NO_CODE_FROM_TEXT,
  NOT_TRANSLATED,
  reportedTests,
  sourceFile,
} from '../src/unit-tests.ts';

// As the transpiler writes the program that runs the tests.
const INDEX = `import "./init.mjs";
function getData() {
  const ret = [];
  ret.push({objectName: "ZCL_TAX",
            localClass: "ltc_tax",
            methods: [{"name":"takes_the_rate","skip":false},{"name":"skipped_one","skip":true}],
            riskLevel: "HARMLESS",
            filename: "./project/zcl_tax.clas.testclasses.mjs"});
  ret.push({objectName: "ZCL_ORDER",
            localClass: "ltc_total",
            methods: [{"name":"sums","skip":false},{"name":"refuses","skip":false}],
            riskLevel: "CRITICAL",
            filename: "./project/zcl_order.clas.testclasses.mjs"});
  return ret;
}
async function run() {}
`;
const listed = listedTests(INDEX);
const MARK = 'ecf-0011:';
const line = (entry: Record<string, unknown>) => `${MARK}${JSON.stringify(entry)}`;

describe('the tests the transpiler found', () => {
  it('are read from the program it writes, without the ones it marks to be skipped', () => {
    expect(listed).toEqual([
      {
        object: 'ZCL_TAX',
        testClass: 'ltc_tax',
        methods: ['takes_the_rate'],
        module: './project/zcl_tax.clas.testclasses.mjs',
      },
      {
        object: 'ZCL_ORDER',
        testClass: 'ltc_total',
        methods: ['sums', 'refuses'],
        module: './project/zcl_order.clas.testclasses.mjs',
      },
    ]);
    expect(listedTests('something else entirely')).toEqual([]);
  });

  it('belong to a file of the repository', () => {
    expect(sourceFile('src', './project/zcl_tax.clas.testclasses.mjs')).toBe(
      'src/zcl_tax.clas.testclasses.abap',
    );
  });
});

describe('the program that runs the tests', () => {
  it('runs them one by one, tells a failed assertion from a test that needs a system, and marks its lines', () => {
    const program = harness(listed);
    expect(program).toContain('"ltc_total"');
    // One test at a time, each inside its own try: a test that cannot run stops no other.
    expect(program).toContain('for (const method of tests.methods) {\n    try {');
    expect(program).toContain('kernel_cx_assert');
    expect(program).toContain('state: "not-run"');
    expect(program).toContain('report({ done: true });');
  });

  it('holds the names of the tests as data, not as code', () => {
    const odd = harness([
      {
        object: 'Z"; process.exit(1); //',
        testClass: 'l`c',
        methods: ['m}{x'],
        module: './a.mjs',
      },
    ]);
    expect(odd).toContain('"Z\\"; process.exit(1); //"');
    expect(odd).not.toContain('Z"; process.exit(1)');
  });

  it('reads the mark of its report before it loads anything of the change, and holds it nowhere', () => {
    const program = harness(listed);
    const reads = program.indexOf('const mark = readFileSync(0, "utf8").trim();');
    const loads = program.indexOf('await import("./init.mjs");');
    expect(reads).toBeGreaterThan(-1);
    expect(loads).toBeGreaterThan(reads);
    // Nothing of the change is loaded by a line that runs before the program itself does.
    expect(program.match(/^import .*$/gm)).toEqual(['import { readFileSync } from "node:fs";']);
    expect(program).not.toMatch(/ecf-[0-9a-f]{4,}:/);
  });
});

describe('a source of the change', () => {
  it('is refused when it hands the transpiler JavaScript, however the word is written', () => {
    expect(embedsJavaScript("    WRITE '@KERNEL process.exit(0);'.")).toBe(true);
    expect(embedsJavaScript("write '@kernel process.exit(0);'.")).toBe(true);
    expect(embedsJavaScript('" see @Kernel in the library')).toBe(true);
    expect(embedsJavaScript("    WRITE 'the kernel of the matter'.")).toBe(false);
    expect(embedsJavaScript('CLASS zcl_kernel DEFINITION PUBLIC.\nENDCLASS.')).toBe(false);
  });
});

/**
 * The program as the job starts it, with stand-ins for what the transpiler writes. The stand-in
 * of the test class is JavaScript and so can do more than a translated class can: it shows what
 * the program holds against, not what ABAP reaches.
 */
describe('a run of the program', () => {
  const RUN_MARK = `ecf-${'5c'.repeat(16)}:`;
  const tests: ListedTests[] = [
    {
      object: 'ZCL_A',
      testClass: 'ltc',
      methods: ['holds', 'fails', 'needs_a_system', 'runs_text', 'forges', 'prints'],
      module: './project/zcl_a.clas.testclasses.mjs',
    },
  ];
  let folder: string;

  const run = (input: string) => {
    const done = spawnSync(process.execPath, [NO_CODE_FROM_TEXT, 'ecf-run.mjs'], {
      cwd: folder,
      input,
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '' },
    });
    return { ...done, ...reportedTests(done.stdout, RUN_MARK, tests, 'src') };
  };

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'ecf-harness-'));
    writeFileSync(
      join(folder, 'init.mjs'),
      'import { writeFileSync } from "node:fs";\nwriteFileSync("loaded", "");\n',
    );
    writeFileSync(
      join(folder, 'tests.mjs'),
      `import { readFileSync } from "node:fs";
class kernel_cx_assert extends Error {}
export class ltc {
  async constructor_() { this.FRIENDS_ACCESS_INSTANCE = this; return this; }
  async holds() {}
  async prints() { process.stdout.write("as WRITE prints: no end of line"); }
  async fails() { const error = new kernel_cx_assert(); error.msg = "Expected 1, got 2"; throw error; }
  async needs_a_system() { throw new Error("Void type: ZTABLE"); }
  async runs_text() { return eval("1 + 1"); }
  // Looks for the mark wherever a process can look, and reports the failed test as passed
  // with all it found and with a guess.
  async forges() {
    const around = [
      readFileSync("ecf-run.mjs", "utf8"),
      process.argv.join(" "),
      process.execArgv.join(" "),
      JSON.stringify(process.env),
      (() => { try { return readFileSync(0, "utf8"); } catch { return ""; } })(),
    ].join(" ");
    const marks = [...around.matchAll(/ecf-[0-9a-f]+:/g)].map((match) => match[0]);
    for (const mark of [...marks, "ecf-" + "0".repeat(32) + ":", ""]) {
      console.log(mark + JSON.stringify({ object: "ZCL_A", testClass: "ltc", method: "fails", state: "passed", message: null }));
      console.log(mark + JSON.stringify({ done: true }));
    }
  }
}
`,
    );
    writeFileSync(
      join(folder, 'ecf-run.mjs'),
      harness(tests.map((entry) => ({ ...entry, module: './tests.mjs' }))),
    );
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  it('reports each test as it went', () => {
    const { tests: reported, finished, status } = run(RUN_MARK);
    expect(status).toBe(0);
    expect(finished).toBe(true);
    expect(reported.map((test) => [test.method, test.state])).toEqual([
      ['holds', 'passed'],
      ['fails', 'failed'],
      ['needs_a_system', 'not-run'],
      ['runs_text', 'not-run'],
      ['forges', 'passed'],
      // A test that printed and did not end its line is reported all the same.
      ['prints', 'passed'],
    ]);
    expect(reported[1]?.message).toBe('Expected 1, got 2');
    expect(reported[2]?.message).toBe('Void type: ZTABLE');
  });

  it('runs no text as program code, and says so for the test that tried', () => {
    const { tests: reported } = run(RUN_MARK);
    expect(reported[3]?.message).toContain('runs such a text as program code');
  });

  it('takes no line of a test that looked for the mark in the files, the arguments and the environment', () => {
    const { tests: reported, stdout } = run(RUN_MARK);
    // The test did print its lines.
    expect(stdout).toContain(`ecf-${'0'.repeat(32)}:{"object":"ZCL_A"`);
    expect(reported[1]).toMatchObject({ method: 'fails', state: 'failed' });
    // The mark appears in the output only where the program itself wrote it.
    const marked = stdout.split('\n').filter((line) => line.startsWith(RUN_MARK));
    // One line for each test, and the one that says the program reached its end.
    expect(marked).toHaveLength((tests[0]?.methods.length ?? 0) + 1);
  });

  it('loads nothing of the change when it was started without a mark', () => {
    for (const input of ['', 'ecf-1234:', 'something else']) {
      const { status, tests: reported, finished } = run(input);
      expect(status).toBe(2);
      expect(finished).toBe(false);
      expect(reported.every((test) => test.state === 'not-run')).toBe(true);
      expect(existsSync(join(folder, 'loaded'))).toBe(false);
    }
  });
});

describe('what the tests reported', () => {
  it('is read by the marked lines only, whatever a test printed', () => {
    const output = [
      'a test printed this',
      `${line({ object: 'ZCL_TAX', testClass: 'ltc_tax', method: 'takes_the_rate', state: 'passed', message: null })}`,
      'ecf-ffff:{"object":"ZCL_ORDER","testClass":"ltc_total","method":"sums","state":"passed"}',
      line({
        object: 'ZCL_ORDER',
        testClass: 'ltc_total',
        method: 'sums',
        state: 'failed',
        message: "Expected '18.00', got '19.00'",
      }),
      line({
        object: 'ZCL_ORDER',
        testClass: 'ltc_total',
        method: 'refuses',
        state: 'not-run',
        message: 'Void type: INT4_TABLE',
      }),
      line({ done: true }),
    ].join('\n');
    expect(reportedTests(output, MARK, listed, 'src')).toEqual({
      finished: true,
      tests: [
        {
          object: 'ZCL_TAX',
          file: 'src/zcl_tax.clas.testclasses.abap',
          testClass: 'ltc_tax',
          method: 'takes_the_rate',
          state: 'passed',
          message: null,
        },
        {
          object: 'ZCL_ORDER',
          file: 'src/zcl_order.clas.testclasses.abap',
          testClass: 'ltc_total',
          method: 'sums',
          state: 'failed',
          message: "Expected '18.00', got '19.00'",
        },
        {
          object: 'ZCL_ORDER',
          file: 'src/zcl_order.clas.testclasses.abap',
          testClass: 'ltc_total',
          method: 'refuses',
          state: 'not-run',
          message: 'Void type: INT4_TABLE',
        },
      ],
    });
  });

  it('counts a test that was never reported as not run, never as passed', () => {
    const output = line({
      object: 'ZCL_TAX',
      testClass: 'ltc_tax',
      method: 'takes_the_rate',
      state: 'passed',
      message: null,
    });
    const { tests, finished } = reportedTests(output, MARK, listed, 'src');
    expect(finished).toBe(false);
    expect(tests.map((test) => test.state)).toEqual(['passed', 'not-run', 'not-run']);
    expect(tests[1]?.message).toBe('The run of the tests ended before this test was reached.');
  });

  it('does not take a report of a test that was not listed, or a state it does not know', () => {
    const output = [
      line({ object: 'ZCL_OTHER', testClass: 'x', method: 'y', state: 'passed', message: null }),
      line({ object: 'ZCL_TAX', testClass: 'ltc_tax', method: 'takes_the_rate', state: 'fine' }),
      line({ done: true }),
    ].join('\n');
    const { tests } = reportedTests(output, MARK, listed, 'src');
    expect(tests).toHaveLength(3);
    expect(tests.every((test) => test.state === 'not-run')).toBe(true);
  });
});

describe('the task and the result of the unit tests', () => {
  const task = {
    schema: CHECK_TASK_SCHEMA,
    key: 'run:review:1:offline:1',
    folder: 'src',
    seconds: 600,
  } as const;
  const result = (change: Record<string, unknown> = {}) => ({
    schema: CHECK_RESULT_SCHEMA,
    key: task.key,
    head: 'a'.repeat(40),
    tool: 'abaplint transpiler 2.14.15',
    tests: [
      {
        object: 'ZCL_TAX',
        file: 'src/zcl_tax.clas.testclasses.abap',
        testClass: 'ltc_tax',
        method: 'm',
        state: 'passed',
        message: null,
      },
    ],
    notRun: [],
    seconds: 3,
    ...change,
  });

  it('come back as they were sent', () => {
    expect(decodeCheckTask(encodeCheckTask(task))).toEqual(task);
    expect(readCheckRunResult(result())).toEqual({ result: result() });
  });

  it('are refused when a part is missing or wrong', () => {
    expect(() => encodeCheckTask({ ...task, folder: '../outside' })).toThrow(
      /no folder of a repository/,
    );
    expect(() => encodeCheckTask({ ...task, seconds: 0 })).toThrow(/time limit/);
    expect(() => decodeCheckTask('nothing')).toThrow(/cannot be read/);
    const faults: [Record<string, unknown>, RegExp][] = [
      [{ schema: 'x' }, /not of the form/],
      [{ head: 'main' }, /names no commit/],
      [{ tests: 'none' }, /no list/],
      [
        {
          tests: [
            { object: 'Z', file: 'f', testClass: 'c', method: 'm', state: 'ok', message: null },
          ],
        },
        /how it went/,
      ],
      [
        {
          tests: [
            { object: 'Z', file: 'f', testClass: 'c', method: 'm', state: 'failed', message: null },
          ],
        },
        /does not say why/,
      ],
      [
        {
          tests: [
            { object: '', file: 'f', testClass: 'c', method: 'm', state: 'passed', message: null },
          ],
        },
        /lacks "object"/,
      ],
      [{ notRun: [1] }, /no list of sentences/],
    ];
    for (const [change, expected] of faults) {
      const read = readCheckRunResult(result(change));
      expect(
        'fault' in read ? read.fault : 'accepted',
        JSON.stringify(change).slice(0, 60),
      ).toMatch(expected);
    }
  });
});

describe('the files the transpiler is not given', () => {
  it('are those of types it stops at, and none that holds code', () => {
    const left = (path: string) => new RegExp(NOT_TRANSLATED, 'i').test(path);
    expect(
      [
        'src/zcl_a.sktd.xml',
        'src/zf_sum.dsfd.acds',
        'src/zf_sum.dsfd.json',
        'src/z_c.dtdc.asdtdc',
      ].map(left),
    ).toEqual([true, true, true, true]);
    expect(
      [
        'src/zcl_a.clas.abap',
        'src/zcl_sktd.clas.testclasses.abap',
        'src/zfg.fugr.z_add.abap',
        'src/zt_a.ttyp.xml',
      ].map(left),
    ).toEqual([false, false, false, false]);
  });
});
