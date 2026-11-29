/**
 * The connection of this installation to its Cloud ALM tenant (requirements CALM-01, D14).
 *
 * The credentials of the API service instance come from the configuration of the backend
 * (`cds.requires.cloudAlm.credentials`), which a platform fills from a service binding, or from the
 * environment variables CALM_TENANT, CALM_REGION, CALM_CLIENT_ID and CALM_CLIENT_SECRET, the same
 * names calmcp uses. They are never written to a file of the repository.
 */
import {
  type CloudAlmConnection,
  CloudAlmWorkItems,
  createCloudAlmClients,
  type RequestShare,
} from '@ecf/adapter-cloud-alm';
import type { WorkItemPort } from '@ecf/core';
import cds from '@sap/cds';

interface CloudAlmSettings {
  requires?: { cloudAlm?: { credentials?: Partial<CloudAlmConnection> } };
  ecf?: { cloudAlm?: { share?: RequestShare } };
}

/** The configured connection, or nothing when none is configured. */
export function configuredConnection(
  env: Readonly<Record<string, string | undefined>> = process.env,
): CloudAlmConnection | undefined {
  const bound = (cds.env as unknown as CloudAlmSettings).requires?.cloudAlm?.credentials ?? {};
  const tenant = bound.tenant ?? env.CALM_TENANT;
  const region = bound.region ?? env.CALM_REGION;
  const clientId = bound.clientId ?? env.CALM_CLIENT_ID;
  const clientSecret = bound.clientSecret ?? env.CALM_CLIENT_SECRET;
  const authRegion = bound.authRegion ?? env.CALM_AUTH_REGION;
  if (!tenant || !region || !clientId || !clientSecret) return undefined;
  return { tenant, region, clientId, clientSecret, ...(authRegion ? { authRegion } : {}) };
}

/**
 * Builds the port to Cloud ALM for this process: one connection with one request budget.
 * It reads only; nothing in ECF writes to Cloud ALM yet.
 */
export function createWorkItemPort(connection: CloudAlmConnection): WorkItemPort {
  const share = (cds.env as unknown as CloudAlmSettings).ecf?.cloudAlm?.share;
  const clients = createCloudAlmClients(connection, share === undefined ? {} : { share });
  return new CloudAlmWorkItems(clients);
}
