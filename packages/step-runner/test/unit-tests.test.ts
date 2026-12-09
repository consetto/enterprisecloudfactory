import { describe, expect, it } from 'vitest';
import {
  CHECK_RESULT_SCHEMA,
  CHECK_TASK_SCHEMA,
  decodeCheckTask,
  encodeCheckTask,
  readCheckRunResult,
} from '../src/contract.ts';
import { harness, listedTests, reportedTests, sourceFile } from '../src/unit-tests.ts';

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
    const program = harness(listed, MARK);
    expect(program.startsWith('import "./init.mjs";')).toBe(true);
    expect(program).toContain(JSON.stringify(MARK));
    expect(program).toContain('"ltc_total"');
    // One test at a time, each inside its own try: a test that cannot run stops no other.
    expect(program).toContain('for (const method of tests.methods) {\n    try {');
    expect(program).toContain('kernel_cx_assert');
    expect(program).toContain('state: "not-run"');
    expect(program).toContain('report({ done: true });');
  });

  it('holds the names of the tests as data, not as code', () => {
    const odd = harness(
      [
        {
          object: 'Z"; process.exit(1); //',
          testClass: 'l`c',
          methods: ['m}{x'],
          module: './a.mjs',
        },
      ],
      MARK,
    );
    expect(odd).toContain('"Z\\"; process.exit(1); //"');
    expect(odd).not.toContain('Z"; process.exit(1)');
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
