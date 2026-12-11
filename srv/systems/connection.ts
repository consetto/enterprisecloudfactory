/**
 * The SAP systems of this installation, each through ARC-1 (requirements D44, NFR-03;
 * architecture, section 7.5).
 *
 * ECF holds no credential of an SAP system. It holds, per system, the address of ARC-1 and keys
 * for it; ARC-1 holds the rest. There are two keys, for two uses that never meet:
 *
 *   - the key agents read with. Its profile at ARC-1 reads only.
 *   - the key deployments write with. Its profile at ARC-1 may write to the packages of the
 *     project. A system has it only when ECF is to deploy there, and then the system also has a
 *     role: `sandbox` or `development`. Which revisions may go to a system of which role is
 *     decided by the template (requirements D34).
 *
 * All of it comes from the configuration of the backend
 * (`cds.requires.sapSystems.<name>.credentials` with `url`, `apiKey`, `deployKey`, `deployUrl`
 * and `role`), which a platform fills from its credential store, or from the environment:
 * ECF_ARC1_URL_<NAME>, ECF_ARC1_KEY_<NAME>, ECF_ARC1_DEPLOY_KEY_<NAME>, ECF_ARC1_DEPLOY_URL_<NAME>
 * where deployments use another address of ARC-1 than reading, and ECF_SYSTEM_ROLE_<NAME>. The
 * name is what people call the system, for example its system id.
 *
 * On Cloud Foundry an installation has as many systems as it binds: every bound service with
 * the tag `ecf-sap-system` is one, with `name` beside the other values in its credentials. So a
 * system is added by creating and binding a service, without a change to ECF's configuration.
 */
import type { AbapSystemPort } from '@ecf/abap-deploy';
import { Arc1Deployment, Arc1System } from '@ecf/adapter-arc1';
import type { SystemPort } from '@ecf/core';
import cds from '@sap/cds';

interface Credentials {
  url?: string;
  apiKey?: string;
  deployKey?: string;
  deployUrl?: string;
  role?: string;
}

interface Configuration {
  requires?: {
    sapSystems?: Record<string, { credentials?: Credentials }>;
  };
}

/** The tag of a bound service that holds the connection to one SAP system. */
export const SYSTEM_TAG = 'ecf-sap-system';

/** The systems among the services the platform bound to the backend, by name. */
function boundSystems(env: Readonly<Record<string, string | undefined>>): Map<string, Credentials> {
  const systems = new Map<string, Credentials>();
  let services: Record<
    string,
    { tags?: string[]; credentials?: Credentials & { name?: string } }[]
  >;
  try {
    services = JSON.parse(env.VCAP_SERVICES ?? '{}');
  } catch {
    return systems;
  }
  for (const instance of Object.values(services).flat()) {
    const name = instance.credentials?.name;
    if (!instance.tags?.includes(SYSTEM_TAG) || typeof name !== 'string') continue;
    if (!/^[A-Z0-9_]{1,40}$/.test(name)) continue;
    const { url, apiKey, deployKey, deployUrl, role } = instance.credentials ?? {};
    systems.set(name, { url, apiKey, deployKey, deployUrl, role } as Credentials);
  }
  return systems;
}

/** What the configuration and the bound services say of each system; the bound ones win. */
function configured(env: Readonly<Record<string, string | undefined>>): Map<string, Credentials> {
  const found = new Map<string, Credentials>();
  const bound = (cds.env as unknown as Configuration).requires?.sapSystems ?? {};
  for (const [name, system] of Object.entries(bound)) found.set(name, { ...system.credentials });
  for (const [name, system] of boundSystems(env)) {
    const given = Object.fromEntries(Object.entries(system).filter(([, value]) => value));
    found.set(name, { ...found.get(name), ...given });
  }
  return found;
}

/** The systems that are configured completely, by name. */
export function configuredSystems(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Map<string, SystemPort> {
  const found = new Map<string, { url?: string; apiKey?: string }>();
  for (const [name, value] of Object.entries(env)) {
    const match = /^ECF_ARC1_(URL|KEY)_([A-Z0-9_]{1,40})$/.exec(name);
    if (!match || !value) continue;
    const entry = found.get(match[2] as string) ?? {};
    if (match[1] === 'URL') entry.url = value;
    else entry.apiKey = value;
    found.set(match[2] as string, entry);
  }
  for (const [name, system] of configured(env)) found.set(name, { ...found.get(name), ...system });
  const systems = new Map<string, SystemPort>();
  for (const [name, { url, apiKey }] of found) {
    if (url && apiKey) systems.set(name, new Arc1System({ url, apiKey, label: name }));
  }
  return systems;
}

export type SystemRole = 'sandbox' | 'development';

/** A system ECF may deploy to. */
export interface DeploymentTarget {
  readonly role: SystemRole;
  readonly system: AbapSystemPort;
}

/**
 * The systems ECF may deploy to, by name, and what is wrong with the configuration of the others.
 *
 * A system with a key for deployment and without a role is no target: ECF does not guess whether
 * a system is a sandbox.
 */
export function configuredDeploymentTargets(
  env: Readonly<Record<string, string | undefined>> = process.env,
): { targets: Map<string, DeploymentTarget>; problems: string[] } {
  const found = new Map<string, Credentials>();
  const entry = (name: string) => {
    const existing = found.get(name) ?? {};
    found.set(name, existing);
    return existing;
  };
  for (const [name, value] of Object.entries(env)) {
    if (!value) continue;
    const arc1 = /^ECF_ARC1_(URL|DEPLOY_URL|DEPLOY_KEY)_([A-Z0-9_]{1,40})$/.exec(name);
    if (arc1) {
      const key = arc1[1] === 'URL' ? 'url' : arc1[1] === 'DEPLOY_URL' ? 'deployUrl' : 'deployKey';
      entry(arc1[2] as string)[key] = value;
      continue;
    }
    const role = /^ECF_SYSTEM_ROLE_([A-Z0-9_]{1,40})$/.exec(name);
    if (role) entry(role[1] as string).role = value;
  }
  for (const [name, system] of configured(env)) found.set(name, { ...found.get(name), ...system });
  const targets = new Map<string, DeploymentTarget>();
  const problems: string[] = [];
  for (const [name, { url, deployUrl, deployKey, role }] of [...found].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    if (!deployKey) continue;
    const address = deployUrl ?? url;
    if (!address) {
      problems.push(`The SAP system ${name} has a key for deployment and no address of ARC-1.`);
      continue;
    }
    if (role !== 'sandbox' && role !== 'development') {
      problems.push(
        `The SAP system ${name} has a key for deployment and ${role ? `the role "${role}"` : 'no role'}; the role is "sandbox" or "development". ECF does not deploy to it.`,
      );
      continue;
    }
    try {
      targets.set(name, {
        role,
        system: new Arc1Deployment({ url: address, apiKey: deployKey, label: name }),
      });
    } catch (error) {
      problems.push(`The SAP system ${name}: ${(error as Error).message}`);
    }
  }
  return { targets, problems };
}
