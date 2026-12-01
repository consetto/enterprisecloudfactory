/**
 * The SAP systems of this installation that agents may read, each through an ARC-1 of its own
 * (requirements D44, NFR-03).
 *
 * ECF holds no credential of an SAP system. It holds, per system, the address of ARC-1 and a key
 * for it; ARC-1 holds the rest. Both come from the configuration of the backend
 * (`cds.requires.sapSystems.<name>.credentials` with `url` and `apiKey`), which a platform fills
 * from its credential store, or from the environment: ECF_ARC1_URL_<NAME> and ECF_ARC1_KEY_<NAME>.
 * The name is what people call the system, for example its system id.
 */
import { Arc1System } from '@ecf/adapter-arc1';
import type { SystemPort } from '@ecf/core';
import cds from '@sap/cds';

interface Configuration {
  requires?: {
    sapSystems?: Record<string, { credentials?: { url?: string; apiKey?: string } }>;
  };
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
  const bound = (cds.env as unknown as Configuration).requires?.sapSystems ?? {};
  for (const [name, system] of Object.entries(bound)) {
    found.set(name, { ...found.get(name), ...system.credentials });
  }
  const systems = new Map<string, SystemPort>();
  for (const [name, { url, apiKey }] of found) {
    if (url && apiKey) systems.set(name, new Arc1System({ url, apiKey, label: name }));
  }
  return systems;
}
