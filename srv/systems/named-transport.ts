/**
 * The transport request a person names for a run, asked of the system before the name is kept.
 *
 * A request the system does not have, or one that is released, takes no change. Noted
 * unasked, it fails the deployment of the run later, at a step, and the person who named it
 * learns of a slip of the keyboard by a failed run.
 */
import cds from '@sap/cds';
import { deploymentTarget } from '../ports.ts';
import { coveredWarning } from './outdated-checks.ts';

/** How long the system may take to say what it knows of a request. */
const ASK_LIMIT_MS = 20_000;

const reasonOf = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').slice(0, 300);

/** The system of this role in the project of a run that has not ended, or nothing. */
async function systemOf(
  runId: string,
  role: 'development' | 'sandbox',
): Promise<string | undefined> {
  return await cds.tx(async () => {
    const { SELECT } = cds.ql;
    const run = (await SELECT.one
      .from('ecf.Runs')
      .columns('project_ID', 'state')
      .where({ ID: runId })) as { project_ID: string; state: string } | undefined;
    // A run that has ended takes no request, whatever the system says of it.
    if (!run || (JSON.parse(run.state) as { end?: unknown }).end) return undefined;
    const project = (await SELECT.one.from('ecf.Projects').where({ ID: run.project_ID })) as
      | { sapSystem: string | null; sandboxSystem: string | null }
      | undefined;
    return (role === 'sandbox' ? project?.sandboxSystem : project?.sapSystem) ?? undefined;
  });
}

/**
 * What a person who names a request for a run should know before a step deploys into it: the
 * request belongs to a feature that was checked, and writing into it makes that check outdated
 * (COD-18, D65). Naming it is accepted all the same.
 *
 * @returns The warning, or nothing when no check covers the request, and for a sandbox, whose
 *   requests move nothing on.
 */
export async function namedTransportWarning(
  runId: string,
  role: 'development' | 'sandbox',
  request: string,
): Promise<string | undefined> {
  if (role !== 'development') return undefined;
  const system = await systemOf(runId, role);
  return system === undefined ? undefined : coveredWarning(system, request);
}

/**
 * Why a transport request cannot be the one of a run, with the HTTP status the refusal
 * deserves, or nothing when it can be.
 *
 * Nothing as well where the run is not found or has ended, or its project names no system:
 * the caller checks these in the transaction in which it notes the request, and words those
 * refusals.
 *
 * @param request The number of the request, in capitals.
 */
export async function namedTransportProblem(
  runId: string,
  role: 'development' | 'sandbox',
  request: string,
): Promise<{ status: number; message: string } | undefined> {
  const system = await systemOf(runId, role);
  if (!system) return undefined;
  const target = deploymentTarget(system);
  if (!target) {
    return {
      status: 409,
      message: `ECF may not deploy to the SAP system ${system}, so it can use no transport request there: the installation has no key for deployments to it. A system admin sets it.`,
    };
  }
  let session: Awaited<ReturnType<typeof target.system.open>>;
  try {
    session = await target.system.open(AbortSignal.timeout(ASK_LIMIT_MS));
  } catch (error) {
    return {
      status: 502,
      message: `${system} could not be asked for the transport request ${request}, and the request was not noted: ${reasonOf(error)}`,
    };
  }
  try {
    const found = await session.request(request);
    if (!found) {
      return { status: 409, message: `${system} has no transport request ${request}.` };
    }
    if (!found.modifiable) {
      return {
        status: 409,
        message: `The transport request ${request} of ${system} is released: it takes no more changes. Name one that is open.`,
      };
    }
    return undefined;
  } catch (error) {
    return {
      status: 502,
      message: `${system} could not be asked for the transport request ${request}, and the request was not noted: ${reasonOf(error)}`,
    };
  } finally {
    await session.close().catch(() => undefined);
  }
}
