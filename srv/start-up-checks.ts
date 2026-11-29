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
