import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import cds from '@sap/cds';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { claudeProblem, configuredClaude, forgetClaudeCheck } from '../../srv/agents/claude.ts';

/**
 * The key for the model as an installation configures it: where the workspace of the key is
 * taken from, and that a key which is configured is asked whether it can be used.
 */
interface Env {
  requires: { claude?: unknown };
  ecf?: { agents?: { claude?: unknown } };
}
const env = cds.env as unknown as Env;
const before = { claude: env.requires.claude, ecf: env.ecf };

/** An endpoint that speaks as much of the interface as the check needs. */
let server: Server;
let baseUrl = '';
const asked: IncomingHttpHeaders[] = [];
let refusal: { status: number; message: string } | undefined;

beforeAll(async () => {
  server = createServer((request, response) => {
    asked.push(request.headers);
    request.resume();
    request.on('end', () => {
      response.setHeader('content-type', 'application/json');
      if (refusal) {
        response.statusCode = refusal.status;
        response.end(
          JSON.stringify({
            type: 'error',
            error: { type: 'invalid_request_error', message: refusal.message },
          }),
        );
        return;
      }
      response.end(JSON.stringify({ input_tokens: 8 }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
afterEach(() => {
  env.requires.claude = before.claude;
  env.ecf = before.ecf;
  asked.length = 0;
  refusal = undefined;
  forgetClaudeCheck();
});

/** Configures the key as a bound service does, and the settings of the installation. */
function configure(credentials: object | undefined, settings: object = {}): void {
  env.requires.claude = credentials === undefined ? undefined : { credentials };
  env.ecf = { ...before.ecf, agents: { claude: { baseUrl, ...settings } } };
}

const workspaceAsked = async (variables: Record<string, string> = {}) => {
  asked.length = 0;
  await configuredClaude(variables)?.check();
  return asked[0]?.['anthropic-workspace-id'];
};

describe('the workspace of the key for the model', () => {
  it('is taken from where the key is, then from the settings, then from the environment', async () => {
    configure({ apiKey: 'k', workspaceId: ' wrkspc_service ' }, { workspaceId: 'wrkspc_settings' });
    expect(await workspaceAsked({ ANTHROPIC_WORKSPACE_ID: 'wrkspc_env' })).toBe('wrkspc_service');

    configure({ apiKey: 'k', workspaceId: '' }, { workspaceId: 'wrkspc_settings' });
    expect(await workspaceAsked({ ANTHROPIC_WORKSPACE_ID: 'wrkspc_env' })).toBe('wrkspc_settings');

    configure({ apiKey: 'k' });
    expect(await workspaceAsked({ ANTHROPIC_WORKSPACE_ID: 'wrkspc_env' })).toBe('wrkspc_env');

    // A key of one workspace needs none, and none is made up.
    expect(await workspaceAsked()).toBeUndefined();
  });

  it('is beside a key from the environment too', async () => {
    configure(undefined);
    expect(
      await workspaceAsked({ ANTHROPIC_API_KEY: 'k', ANTHROPIC_WORKSPACE_ID: 'wrkspc_env' }),
    ).toBe('wrkspc_env');
  });
});

describe('whether the configured key can be used', () => {
  const NO_WORKSPACE =
    'This API key is not scoped to a workspace, so this request must include the anthropic-workspace-id header with the ID of the workspace to use.';

  it('is nothing to say without a key, and nothing is asked', async () => {
    configure(undefined);
    expect(await claudeProblem(configuredClaude({}))).toBeUndefined();
    expect(asked).toHaveLength(0);
  });

  it('asks the interface, and keeps a good answer for some minutes', async () => {
    configure({ apiKey: 'k' });
    let time = 1_000_000;
    const now = () => time;
    const agent = configuredClaude({});
    expect(await claudeProblem(agent, now)).toBeUndefined();
    time += 4 * 60_000;
    expect(await claudeProblem(agent, now)).toBeUndefined();
    expect(asked).toHaveLength(1);
    time += 2 * 60_000;
    await claudeProblem(agent, now);
    expect(asked).toHaveLength(2);
  });

  it('says why the interface refuses the key and what to do, and asks again soon', async () => {
    configure({ apiKey: 'sk-ant-secret-1' });
    refusal = { status: 400, message: NO_WORKSPACE };
    let time = 1_000_000;
    const now = () => time;
    const agent = configuredClaude({});
    const problem = await claudeProblem(agent, now);
    expect(problem).toContain('The Claude API answered 400');
    expect(problem).toContain('not scoped to a workspace');
    expect(problem).toContain('add "workspaceId" beside the key');
    expect(problem).not.toContain('sk-ant-secret-1');

    // Corrected: the page says so after half a minute, not after five.
    refusal = undefined;
    time += 10_000;
    expect(await claudeProblem(agent, now)).toBe(problem);
    time += 25_000;
    expect(await claudeProblem(agent, now)).toBeUndefined();
    expect(asked).toHaveLength(2);
  });

  it('asks once for requests that come at the same time', async () => {
    configure({ apiKey: 'k' });
    const agent = configuredClaude({});
    await Promise.all([claudeProblem(agent), claudeProblem(agent), claudeProblem(agent)]);
    expect(asked).toHaveLength(1);
  });

  it('gives another refusal as the interface says it', async () => {
    configure({ apiKey: 'k' });
    refusal = { status: 401, message: 'invalid x-api-key' };
    const problem = await claudeProblem(configuredClaude({}));
    expect(problem).toContain('The Claude API answered 401');
    expect(problem).not.toContain('workspaceId');
  });
});
