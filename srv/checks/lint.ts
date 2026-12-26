/**
 * Runs abaplint for the backend: on a thread of its own, with a limit on its time and memory.
 * A run that is ended or breaks is a check that did not run, never one that passed (COD-08).
 */
import { Worker } from 'node:worker_threads';
import type { LintResult } from '@ecf/abap-checks';
import cds from '@sap/cds';

/** The longest abaplint may take on one revision. */
export const LINT_TIME_MS = 120_000;

/**
 * How many threads lint at the same time. Each may take a gigabyte of memory, and an instance
 * carries out several steps at once: without a limit, a handful of checks that start together
 * take the memory of the instance. A check that finds all threads at work waits for one.
 */
export function lintThreads(): number {
  const limit = (cds.env as { ecf?: { checks?: { lintThreads?: number } } }).ecf?.checks
    ?.lintThreads;
  return typeof limit === 'number' && limit >= 1 ? Math.floor(limit) : 2;
}

// On the global object, like the ports: a test and the backend it starts load this file
// separately and must still count the same threads.
const AT_WORK = Symbol.for('ecf.checks.lint-threads');
const holder = globalThis as { [AT_WORK]?: { busy: number; waiting: (() => void)[] } };
const threads = () => {
  holder[AT_WORK] ??= { busy: 0, waiting: [] };
  return holder[AT_WORK];
};

/** Waits until a thread is free and takes it. */
async function takeThread(): Promise<void> {
  const state = threads();
  if (state.busy < lintThreads()) {
    state.busy += 1;
    return;
  }
  // The thread is handed over by the one that ends: the count stays as it is.
  await new Promise<void>((resolve) => state.waiting.push(resolve));
}

function freeThread(): void {
  const state = threads();
  const next = state.waiting.shift();
  if (next) next();
  else state.busy -= 1;
}

/** How many lint threads are at work and how many checks wait for one, for tests. */
export const lintLoad = () => ({ busy: threads().busy, waiting: threads().waiting.length });

/** The program a lint thread runs. */
const LINT_PROGRAM = new URL('./lint-worker.ts', import.meta.url);

/**
 * @param program For tests: another program for the thread than the one that lints.
 */
export async function lintInThread(
  files: ReadonlyMap<string, string>,
  config: string | null,
  timeMs = LINT_TIME_MS,
  program: URL = LINT_PROGRAM,
): Promise<LintResult> {
  await takeThread();
  try {
    // The time of abaplint starts when its thread does, not while it waits for one.
    return await lintNow(files, config, timeMs, program);
  } finally {
    freeThread();
  }
}

function lintNow(
  files: ReadonlyMap<string, string>,
  config: string | null,
  timeMs: number,
  program: URL,
): Promise<LintResult> {
  const failed = (reason: string): LintResult => ({
    ran: false,
    reason,
    findings: [],
    files: files.size,
    version: '',
    configuration: config ? 'repository' : 'default',
  });
  return new Promise((resolve) => {
    const worker = new Worker(program, {
      workerData: { files: [...files], config },
      resourceLimits: { maxOldGenerationSizeMb: 1024 },
    });
    const timer = setTimeout(() => {
      void worker.terminate();
      resolve(failed(`abaplint did not finish within ${Math.round(timeMs / 1000)} seconds.`));
    }, timeMs);
    worker.once('message', (result: LintResult) => {
      clearTimeout(timer);
      resolve(result);
    });
    worker.once('error', (error) => {
      clearTimeout(timer);
      resolve(failed(`abaplint broke off: ${(error as Error).message.slice(0, 300)}`));
    });
    worker.once('exit', (code) => {
      clearTimeout(timer);
      // A thread that ended has nothing more to say. Where it said nothing before, this is
      // the answer, also when it ended in good order: otherwise the check would wait for
      // ever and never give its thread back. After a result this changes nothing.
      resolve(
        failed(
          code === 0 ? 'abaplint ended without a result.' : `abaplint ended with code ${code}.`,
        ),
      );
    });
  });
}
