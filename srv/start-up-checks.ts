/**
 * Checks the backend makes before it serves anything.
 */

/** Sign-in kinds that accept users from the configuration file instead of an identity provider. */
const DEVELOPMENT_SIGN_IN = new Set(['mocked', 'basic', 'dummy']);

/**
 * Refuses the development sign-in on a platform.
 *
 * CAP falls back to its development profile, and with it to users from the configuration file,
 * whenever the production profile is not set. On a developer's machine that is wanted. On a
 * platform it would open the backend to anyone who knows a user name, so the backend does not start
 * there. Returns the reason, or nothing when the configuration is safe.
 */
export function unsafeSignIn(
  authKind: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  if (authKind !== undefined && !DEVELOPMENT_SIGN_IN.has(authKind)) return undefined;
  const platform =
    env.VCAP_APPLICATION !== undefined
      ? 'Cloud Foundry'
      : env.KUBERNETES_SERVICE_HOST !== undefined
        ? 'Kubernetes'
        : undefined;
  if (platform === undefined) return undefined;
  return (
    `Sign-in is "${authKind ?? 'not configured'}", which is for development only, but the backend runs on ${platform}. ` +
    'Set NODE_ENV=production and bind an identity service.'
  );
}

/** Whether the sign-in takes its users from the configuration file. */
export function isDevelopmentSignIn(authKind: string | undefined): boolean {
  return authKind === undefined || DEVELOPMENT_SIGN_IN.has(authKind);
}

/**
 * The address of the application router that ends a session (`logout` in
 * `deploy/router/xs-app.json`).
 */
export const SIGN_OUT = '/sign-out';

/**
 * Where a person ends their session: at the router that keeps it. Under the development sign-in
 * there is no router and no session, so there is nothing to offer.
 */
export function signOutAddress(authKind: string | undefined): string | null {
  return isDevelopmentSignIn(authKind) ? null : SIGN_OUT;
}

/** What says that a request came through a proxy, and so from another machine. */
const FORWARDED = ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-real-ip'] as const;

/**
 * Whether a request under the development sign-in is answered.
 *
 * A platform is refused at the start (above). Everywhere else, a virtual machine or a container
 * that somebody started without the production profile, the backend would accept the users of
 * the configuration file from the whole network, the system admin among them, without a
 * password. So with that sign-in it answers only requests that come from the machine it runs
 * on and that no proxy passed on. `ECF_DEVELOPMENT_SIGN_IN=network` opens it for those who
 * mean it, as for a development container.
 *
 * @param remoteAddress The address the connection comes from.
 * @param headers The headers of the request, names in lower case.
 * @returns Why the request is refused, or nothing when it is answered.
 */
export function refusedUnderDevelopmentSignIn(
  remoteAddress: string | undefined,
  headers: Readonly<Record<string, unknown>>,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  if (env.ECF_DEVELOPMENT_SIGN_IN === 'network') return undefined;
  const address = (remoteAddress ?? '').replace(/^::ffff:/i, '');
  const here = address === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(address);
  if (here && !FORWARDED.some((name) => headers[name] !== undefined)) return undefined;
  return (
    'This backend signs in the test users of its configuration file, which is for development: ' +
    'it answers only requests from the machine it runs on. Set NODE_ENV=production and bind an ' +
    'identity service, or set ECF_DEVELOPMENT_SIGN_IN=network to open it knowingly.'
  );
}
