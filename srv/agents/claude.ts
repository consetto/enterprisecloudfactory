/**
 * The Claude API as this installation uses it (requirements AI-04, AI-14, NFR-03).
 *
 * The key comes from the configuration of the backend (`cds.requires.claude.credentials.apiKey`),
 * which a platform fills from its credential store, or from the environment variable
 * ANTHROPIC_API_KEY. It is a key of the organisation, never a person's, and it is never written to
 * a file of the repository, a log or a record. A key that is not tied to one workspace needs the
 * id of the workspace beside it: `workspaceId` where the key is, or the environment variable
 * ANTHROPIC_WORKSPACE_ID. Everything else is a setting under `ecf.agents.claude`: the model,
 * another address that speaks the same interface, the models a declined request is passed on
 * to, prices, and how often a request the interface did not take is sent again (`retries`).
 *
 * That a key is configured does not say that it can be used: `claudeProblem` asks the interface.
 */
import { ClaudeAgent, type ClaudeSettings } from '@ecf/adapter-claude';
import cds from '@sap/cds';

type Settings = Omit<ClaudeSettings, 'apiKey' | 'fetch' | 'wait'>;

interface Configuration {
  requires?: { claude?: { credentials?: { apiKey?: string; workspaceId?: string } } };
  ecf?: { agents?: { claude?: Settings }; publicUrl?: string };
}

const configuration = () => cds.env as unknown as Configuration;

/** The agent, or nothing when no key is configured. */
export function configuredClaude(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ClaudeAgent | undefined {
  const credentials = configuration().requires?.claude?.credentials;
  const apiKey = credentials?.apiKey ?? env.ANTHROPIC_API_KEY;
  if (!apiKey || apiKey.trim() === '') return undefined;
  const settings = configuration().ecf?.agents?.claude;
  // A key that is not tied to one workspace needs the workspace named beside it: first where
  // the key is, as the two belong together.
  const workspaceId = [credentials?.workspaceId, settings?.workspaceId, env.ANTHROPIC_WORKSPACE_ID]
    .map((id) => (typeof id === 'string' ? id.trim() : ''))
    .find((id) => id !== '');
  return new ClaudeAgent({
    ...settings,
    apiKey: apiKey.trim(),
    ...(workspaceId ? { workspaceId } : {}),
  });
}

/** How long an answer of the interface about the key is believed: a good one, and a bad one. */
const BELIEVED_MS = { fine: 5 * 60_000, problem: 30_000 } as const;
/** How long the interface has for its answer before that counts as none. */
const CHECK_TIMEOUT_MS = 8000;

let checked: { at: number; problem: string | undefined } | undefined;
let checking: Promise<string | undefined> | undefined;

/**
 * Why the configured key cannot be used now, or nothing: also nothing when no key is configured,
 * which is said elsewhere.
 *
 * The interface is asked with one request that costs nothing. Its answer is kept for some
 * minutes, a refusal only for half a minute, so that a page that is opened often asks rarely and
 * a correction shows soon. Requests that come while one is on its way wait for it.
 *
 * @param agent The agent to ask, for tests; otherwise the configured one.
 * @param now The time, for tests.
 */
export async function claudeProblem(
  agent: Pick<ClaudeAgent, 'check'> | undefined = safelyConfigured(),
  now: () => number = Date.now,
): Promise<string | undefined> {
  if (agent === undefined) return undefined;
  if (checked && now() - checked.at < BELIEVED_MS[checked.problem ? 'problem' : 'fine']) {
    return checked.problem;
  }
  checking ??= agent
    .check(AbortSignal.timeout(CHECK_TIMEOUT_MS))
    .then(explained, (error: unknown) => (error instanceof Error ? error.message : String(error)))
    .then((problem) => {
      checked = { at: now(), problem };
      return problem;
    })
    .finally(() => {
      checking = undefined;
    });
  return checking;
}

/** Forgets what the interface said about the key, as after a change of the configuration. */
export function forgetClaudeCheck(): void {
  checked = undefined;
}

/** The configured agent, or nothing: also when the configuration cannot make one. */
function safelyConfigured(): ClaudeAgent | undefined {
  try {
    return configuredClaude();
  } catch {
    return undefined;
  }
}

/** Says what to do about a refusal an installer can do something about. */
function explained(reason: string | undefined): string | undefined {
  if (reason === undefined) return undefined;
  // The key belongs to the whole organisation and no workspace is named beside it.
  if (/anthropic-workspace-id header|not scoped to a workspace/i.test(reason)) {
    return `${reason} For ECF: add "workspaceId" beside the key (on SAP BTP in the service ecf-model), or use a key of one workspace.`;
  }
  return reason;
}

/** The address under which people reach this installation, when one is configured. */
export function publicUrl(): string | undefined {
  const url = configuration().ecf?.publicUrl;
  return typeof url === 'string' && /^https?:\/\/[^\s]+$/.test(url) ? url : undefined;
}
