/**
 * Readiness of one backend instance: can it do its work right now?
 *
 * The platform asks without sign-in, so the answer carries no detail. The detail goes to the log.
 */
import cds from '@sap/cds';
import { auditStoreReady } from './audit/audit-store.ts';

const LOG = cds.log('ecf');
const TIMEOUT_MS = 3000;

/** The reasons this instance is not ready; none when it is. */
export async function readinessProblems(): Promise<string[]> {
  const checks = async (): Promise<string[]> => {
    const problems: string[] = [];
    if (!(await auditStoreReady())) problems.push('the audit chain lock is missing');
    // The queue that carries scheduled tasks and, later, the steps of runs.
    await cds.ql.SELECT.one.from('cds.outbox.Messages').columns('ID');
    return problems;
  };
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<string[]>((resolve) => {
    timer = setTimeout(
      () => resolve([`no answer from the database within ${TIMEOUT_MS} ms`]),
      TIMEOUT_MS,
    );
  });
  try {
    return await Promise.race([checks(), timeout]);
  } catch (error) {
    return [`database: ${error instanceof Error ? error.message : String(error)}`];
  } finally {
    clearTimeout(timer);
  }
}

interface Response {
  status(code: number): { json(body: unknown): void };
}

export async function readinessHandler(_request: unknown, response: Response): Promise<void> {
  const problems = await readinessProblems();
  if (problems.length === 0) {
    response.status(200).json({ status: 'UP' });
    return;
  }
  LOG.error('instance not ready', { problems });
  response.status(503).json({ status: 'DOWN' });
}
