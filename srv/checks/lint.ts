/**
 * Runs abaplint for the backend: on a thread of its own, with a limit on its time and memory.
 * A run that is ended or breaks is a check that did not run, never one that passed (COD-08).
 */
import { Worker } from 'node:worker_threads';
import type { LintResult } from '@ecf/abap-checks';

/** The longest abaplint may take on one revision. */
export const LINT_TIME_MS = 120_000;

export function lintInThread(
  files: ReadonlyMap<string, string>,
  config: string | null,
  timeMs = LINT_TIME_MS,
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
    const worker = new Worker(new URL('./lint-worker.ts', import.meta.url), {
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
      if (code !== 0) resolve(failed(`abaplint ended with code ${code}.`));
    });
  });
}
