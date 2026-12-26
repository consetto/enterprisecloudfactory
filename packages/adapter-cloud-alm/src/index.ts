/**
 * The connection of Enterprise Cloud Factory to SAP Cloud ALM.
 *
 * It is built on the client shared with calmcp (requirements D17, NFR-15; architecture AD-12), so
 * that what is known about the behaviour of the Cloud ALM interfaces lives in one place. This
 * package is the only one that imports that client. It decides what ECF adds: its name in the
 * hints an operator reads, its share of the tenant's request limit, and that it reads only unless
 * told otherwise.
 */
import {
  CalmClients,
  type CalmClientsOptions,
  ClientCredentialsAuthProvider,
  type ClientLogger,
  ConnectionConfig,
  RequestBudget,
} from '@consetto/calm-client';

export {
  ApiError,
  AuthError,
  CalmClients,
  CalmError,
  ConfigError,
  type ODataCollection,
  odataString,
  runWithContext,
  type ServiceName,
} from '@consetto/calm-client';

/** The API service instance of the one Cloud ALM tenant of an installation (CALM-01, D14). */
export interface CloudAlmConnection {
  /** The tenant's subdomain, for example `my-company-calm`. */
  tenant: string;
  /** The tenant's region, for example `eu10`. */
  region: string;
  /** Region of the token host, when it differs from the region without its data-centre suffix. */
  authRegion?: string;
  clientId: string;
  clientSecret: string;
  /** Timeout of one request in seconds. Defaults to 30. */
  timeoutSeconds?: number;
}

/**
 * The share of the tenant's request limit ECF takes (CALM-11).
 *
 * Cloud ALM allows a tenant 500 requests per 5 seconds, counted over all its clients. The default
 * leaves four fifths to the people and tools that use the tenant besides ECF.
 */
export interface RequestShare {
  /** Requests ECF may send within one window. Defaults to 100. */
  requests?: number;
  /** Length of the window in milliseconds. Defaults to 5000, the window Cloud ALM counts in. */
  windowMs?: number;
}

export const DEFAULT_REQUEST_SHARE = { requests: 100, windowMs: 5000 } as const;

export interface CloudAlmOptions {
  share?: RequestShare;
  /** Whether this connection may create objects. Off by default. */
  create?: boolean;
  /** Whether this connection may change existing objects. Off by default. */
  update?: boolean;
  logger?: ClientLogger;
  /** The undici dispatcher requests go through: a proxy agent, or a mock in tests. */
  dispatcher?: CalmClientsOptions['dispatcher'];
}

/** The name operators know this application by; it appears in hints the client writes for them. */
const APPLICATION_NAME = 'ECF';

/**
 * Builds the clients for the tenant. Call it once per process: the request budget it creates
 * holds only if every request to the tenant passes through the same one. With several instances
 * of the backend, each takes the share it is given; they do not know of each other.
 *
 * @throws ConfigError when the connection is incomplete or names something other than a tenant
 * and a region. Both become part of the host names the client secret is sent to.
 */
export function createCloudAlmClients(
  connection: CloudAlmConnection,
  options: CloudAlmOptions = {},
): CalmClients {
  const config = new ConnectionConfig({
    sandbox: false,
    tenant: connection.tenant,
    region: connection.region,
    ...(connection.authRegion === undefined ? {} : { authRegion: connection.authRegion }),
    clientId: connection.clientId,
    clientSecret: connection.clientSecret,
    timeoutSeconds: connection.timeoutSeconds ?? 30,
    tokenRefreshBufferSeconds: 30,
  });
  config.validate();

  const transport = options.dispatcher === undefined ? {} : { dispatcher: options.dispatcher };
  const logger = options.logger === undefined ? {} : { logger: options.logger };
  const auth = new ClientCredentialsAuthProvider(config, options.logger, transport);
  return new CalmClients(auth, {
    timeoutMs: config.timeoutMs(),
    applicationName: APPLICATION_NAME,
    rateLimiter: new RequestBudget({
      requests: options.share?.requests ?? DEFAULT_REQUEST_SHARE.requests,
      windowMs: options.share?.windowMs ?? DEFAULT_REQUEST_SHARE.windowMs,
    }),
    writeEnabled: options.create ?? false,
    updateEnabled: options.update ?? false,
    ...logger,
    ...transport,
  });
}

export { cloudAlmFailure } from './failure.ts';
export {
  CloudAlmWorkItems,
  featureFromCloudAlm,
  PAGE_SIZE,
  taskFromCloudAlm,
} from './work-items.ts';
