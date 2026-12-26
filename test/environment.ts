/**
 * What the shell of a developer may hold that a test backend must not see.
 *
 * The variables of the environment by which start-up connects the backend to Cloud ALM, to the
 * git provider, to the model and to SAP systems, and opens the sign-in of test users to the
 * network. With one of them set in the shell, a test would work with a real service, or fail for
 * what the shell holds.
 */
export const CONNECTS = (name: string): boolean =>
  name === 'ANTHROPIC_API_KEY' ||
  name === 'ANTHROPIC_WORKSPACE_ID' ||
  name === 'ECF_DEVELOPMENT_SIGN_IN' ||
  name === 'VCAP_SERVICES' ||
  /^(CALM|ECF_GITHUB|ECF_ARC1|ECF_SYSTEM_ROLE)_/.test(name);

/** The environment without those variables, for a backend that a test starts as a process. */
export function withoutConnections(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !CONNECTS(name)));
}
