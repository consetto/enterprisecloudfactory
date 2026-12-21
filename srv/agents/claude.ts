/**
 * The Claude API as this installation uses it (requirements AI-04, AI-14, NFR-03).
 *
 * The key comes from the configuration of the backend (`cds.requires.claude.credentials.apiKey`),
 * which a platform fills from its credential store, or from the environment variable
 * ANTHROPIC_API_KEY. It is a key of the organisation, never a person's, and it is never written to
 * a file of the repository, a log or a record. A key that is not tied to one workspace needs the
 * id of the workspace beside it, in ANTHROPIC_WORKSPACE_ID. Everything else is a setting under
 * `ecf.agents.claude`: the model, another address that speaks the same interface, the models a
 * declined request is passed on to, prices, and how often a request the interface did not take
 * is sent again (`retries`).
 */
import { ClaudeAgent, type ClaudeSettings } from '@ecf/adapter-claude';
import cds from '@sap/cds';

type Settings = Omit<ClaudeSettings, 'apiKey' | 'fetch' | 'wait'>;

interface Configuration {
  requires?: { claude?: { credentials?: { apiKey?: string } } };
  ecf?: { agents?: { claude?: Settings }; publicUrl?: string };
}

const configuration = () => cds.env as unknown as Configuration;

/** The agent, or nothing when no key is configured. */
export function configuredClaude(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ClaudeAgent | undefined {
  const apiKey = configuration().requires?.claude?.credentials?.apiKey ?? env.ANTHROPIC_API_KEY;
  if (!apiKey || apiKey.trim() === '') return undefined;
  const settings = configuration().ecf?.agents?.claude;
  // A key that is not tied to one workspace needs the workspace named beside it.
  const workspaceId = settings?.workspaceId ?? env.ANTHROPIC_WORKSPACE_ID;
  return new ClaudeAgent({
    ...settings,
    apiKey: apiKey.trim(),
    ...(workspaceId ? { workspaceId } : {}),
  });
}

/** The address under which people reach this installation, when one is configured. */
export function publicUrl(): string | undefined {
  const url = configuration().ecf?.publicUrl;
  return typeof url === 'string' && /^https?:\/\/[^\s]+$/.test(url) ? url : undefined;
}
