/**
 * Which agent products, models and endpoints the steps of a run may use (requirements AI-10 and
 * NFR-06), under `ecf.agents.allow` in the configuration: for the installation, and narrower for
 * a project. A list that is not there allows everything, but the one of the endpoints: without
 * it only the address of the Claude API is allowed, so that nothing of a project is sent to
 * another address that nobody allowed.
 *
 * Asked before an agent step starts, whatever carries it out. A step that is refused fails with
 * the reason, and sends nothing.
 */
import type { AgentUse } from '@ecf/core';
import cds from '@sap/cds';

export const CLAUDE_API = 'https://api.anthropic.com';

interface Lists {
  readonly products?: unknown;
  readonly models?: unknown;
  readonly endpoints?: unknown;
}
interface Allowed extends Lists {
  /** By the id of the project in Cloud ALM. */
  readonly projects?: Readonly<Record<string, Lists>>;
}

const configured = (): Allowed =>
  (cds.env as unknown as { ecf?: { agents?: { allow?: Allowed } } }).ecf?.agents?.allow ?? {};

/** An address as it is compared: the same one with and without a slash at its end. */
function address(text: string): string {
  try {
    return new URL(text).href.replace(/\/+$/, '');
  } catch {
    return text;
  }
}

/** Whether a list allows a value. Something else than a list allows nothing. */
function holds(list: unknown, value: string, same: (text: string) => string): boolean {
  if (list === undefined || list === null) return true;
  return (
    Array.isArray(list) &&
    list.some((entry) => typeof entry === 'string' && same(entry) === same(value))
  );
}

const asWritten = (text: string) => text;

/** What of a use the lists do not allow, in words, or nothing. */
function outside(lists: Lists, use: AgentUse): string | undefined {
  if (!holds(lists.products, use.product, asWritten)) return `the agent product "${use.product}"`;
  const model = use.models.find((name) => !holds(lists.models, name, asWritten));
  if (model !== undefined) return `the model "${model}"`;
  if (!holds(lists.endpoints, use.endpoint, address)) return `the address ${use.endpoint}`;
  return undefined;
}

/**
 * Why an agent may not be used, or nothing when it may.
 *
 * @param project The project whose data it would get. Without one only the installation counts.
 */
export function useRefused(use: AgentUse, project?: string): string | undefined {
  const { projects, ...installation } = configured();
  const advice = 'A system admin decides on it with the setting ecf.agents.allow.';
  const everywhere = outside(
    { ...installation, endpoints: installation.endpoints ?? [CLAUDE_API] },
    use,
  );
  if (everywhere !== undefined) return `This installation does not allow ${everywhere}. ${advice}`;
  const own = project === undefined ? undefined : projects?.[project];
  const here = own ? outside(own, use) : undefined;
  return here === undefined ? undefined : `This project does not allow ${here}. ${advice}`;
}
