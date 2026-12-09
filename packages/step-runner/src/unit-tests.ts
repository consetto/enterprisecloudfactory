/**
 * ABAP Unit tests without an SAP system (requirement TEC-01; architecture, section 7.15).
 *
 * The abaplint transpiler turns the classes of a revision into JavaScript, with an open-source
 * reimplementation of part of the ABAP standard library. What it produces is run here test by
 * test, so that a test that needs something only a system has does not stop the others.
 *
 * The parts in this file are pure: reading what the transpiler listed, writing the program that
 * runs the tests, and reading what that program reports. `check-main.ts` puts them to work.
 */
import type { UnitTest } from './contract.ts';

/** One local test class as the transpiler lists it. */
export interface ListedTests {
  /** The global class, as the system names it. */
  readonly object: string;
  readonly testClass: string;
  readonly methods: readonly string[];
  /** The module with the test class, relative to the output folder. */
  readonly module: string;
}

/**
 * Reads which tests the transpiler found, from the program it writes to run them. Only the
 * shape it is known to write is read; nothing of it is executed.
 */
export function listedTests(index: string): ListedTests[] {
  const listed: ListedTests[] = [];
  const entry =
    /ret\.push\(\{objectName: ("(?:[^"\\]|\\.)*"),\s*localClass: ("(?:[^"\\]|\\.)*"),\s*methods: (\[[^\n]*\]),\s*riskLevel: "[A-Z]*",\s*filename: ("(?:[^"\\]|\\.)*")\}\);/g;
  for (const match of index.matchAll(entry)) {
    try {
      const methods = JSON.parse(match[3] as string) as { name?: unknown; skip?: unknown }[];
      listed.push({
        object: String(JSON.parse(match[1] as string)),
        testClass: String(JSON.parse(match[2] as string)),
        methods: methods
          .filter((method) => typeof method.name === 'string' && method.skip !== true)
          .map((method) => method.name as string),
        module: String(JSON.parse(match[4] as string)),
      });
    } catch {
      // An entry that is not written as expected is not run, and so not reported as passed.
    }
  }
  return listed;
}

/** The file of the repository a transpiled module comes from. */
export function sourceFile(folder: string, module: string): string {
  const name = module.replace(/^.*\//, '').replace(/\.mjs$/, '.abap');
  return `${folder}/${name}`;
}

/**
 * The program that runs the tests, one by one, and writes one line for each. It runs code of
 * the change, so the caller runs it without network and without anything to write to.
 *
 * @param mark Starts every line of the report, so that what a test prints is not taken for one.
 */
export function harness(listed: readonly ListedTests[], mark: string): string {
  return `import "./init.mjs";
const listed = ${JSON.stringify(listed)};
const mark = ${JSON.stringify(mark)};
const report = (entry) => console.log(mark + JSON.stringify(entry));
const text = (value) => String(value?.get?.() ?? value ?? "").slice(0, 1500);
// How a test went, from what it threw. An assertion of ABAP Unit that did not hold carries what
// was expected; another exception of ABAP is a test that failed; an error of the runtime itself
// is something this runtime does not have, which only a system can tell.
async function outcome(error) {
  const kind = error?.constructor?.name ?? "";
  if (kind === "kernel_cx_assert") {
    return { state: "failed", message: text(error.msg) || "An assertion did not hold." };
  }
  if (typeof error?.get_text === "function") {
    let said = "";
    try { said = text(await error.get_text()); } catch { said = ""; }
    return { state: "failed", message: ("The test raised " + kind.toUpperCase() + ". " + said).trim() };
  }
  return { state: "not-run", message: text(error?.message ?? error) || "The test could not be run without an SAP system." };
}
for (const tests of listed) {
  const at = { object: tests.object, testClass: tests.testClass };
  let testClass;
  try {
    testClass = (await import(tests.module))[tests.testClass];
    if (!testClass) throw new Error("The test class was not found in what the transpiler wrote.");
    if (testClass.class_setup) await testClass.class_setup();
  } catch (error) {
    const result = await outcome(error);
    for (const method of tests.methods) report({ ...at, method, ...result });
    continue;
  }
  for (const method of tests.methods) {
    try {
      const test = await (new testClass()).constructor_();
      const own = test.FRIENDS_ACCESS_INSTANCE;
      if (test.setup) await test.setup();
      if (own.setup) await own.setup();
      if (own.SUPER && own.SUPER.setup) await own.SUPER.setup();
      await own[method]();
      if (test.teardown) await test.teardown();
      if (own.teardown) await own.teardown();
      if (own.SUPER && own.SUPER.teardown) await own.SUPER.teardown();
      report({ ...at, method, state: "passed", message: null });
    } catch (error) {
      report({ ...at, method, ...(await outcome(error)) });
    }
  }
  try { if (testClass.class_teardown) await testClass.class_teardown(); } catch { /* reported by the tests */ }
}
report({ done: true });
`;
}

/**
 * Reads what the program reported. Tests it listed and did not report did not run: the program
 * was ended, or a test took the process down.
 *
 * @returns The tests, and whether the program reached its end.
 */
export function reportedTests(
  output: string,
  mark: string,
  listed: readonly ListedTests[],
  folder: string,
): { tests: UnitTest[]; finished: boolean } {
  const reported = new Map<string, { state: UnitTest['state']; message: string | null }>();
  let finished = false;
  for (const line of output.split('\n')) {
    if (!line.startsWith(mark)) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line.slice(mark.length)) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (entry.done === true) {
      finished = true;
      continue;
    }
    const state = entry.state;
    if (state !== 'passed' && state !== 'failed' && state !== 'not-run') continue;
    const message = typeof entry.message === 'string' ? entry.message.slice(0, 1500) : null;
    reported.set(`${String(entry.object)}\n${String(entry.testClass)}\n${String(entry.method)}`, {
      state,
      message: state === 'passed' ? null : (message ?? 'No reason was given.'),
    });
  }
  const tests: UnitTest[] = [];
  for (const entry of listed) {
    for (const method of entry.methods) {
      const found = reported.get(`${entry.object}\n${entry.testClass}\n${method}`);
      tests.push({
        object: entry.object,
        file: sourceFile(folder, entry.module),
        testClass: entry.testClass,
        method,
        ...(found ?? {
          state: 'not-run' as const,
          message: 'The run of the tests ended before this test was reached.',
        }),
      });
    }
  }
  return { tests, finished };
}
