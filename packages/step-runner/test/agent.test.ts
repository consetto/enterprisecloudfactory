import { describe, expect, it } from 'vitest';
import { agentArguments, agentEnvironment, agentSettings, type JobPaths } from '../src/agent.ts';
import { type AgentTask, TASK_SCHEMA } from '../src/contract.ts';

const paths: JobPaths = {
  work: '/w/work',
  secret: '/job/secret',
  keyFile: "/job/secret/it's key",
  settingsFile: '/job/settings.json',
  roleFile: '/job/role.md',
  home: '/job/home',
  bin: '/job/bin',
};
const task = (commands: string[] | null = null): AgentTask => ({
  schema: TASK_SCHEMA,
  key: 'k',
  model: 'claude-sonnet-5-5',
  role: 'role',
  prompt: 'prompt',
  form: { type: 'object' },
  commands,
  limits: { turns: 60, cost: 5, seconds: 1560 },
});

describe('how the agent product is started in a job', () => {
  it('requires the sandbox, gives commands no network, and hides the folder of the key', () => {
    const settings = agentSettings(task(), paths) as {
      apiKeyHelper: string;
      sandbox: Record<string, unknown>;
      permissions: { allow: string[]; deny: string[] };
    };
    expect(settings.sandbox).toEqual({
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: true,
      network: { allowedDomains: [] },
      filesystem: { denyRead: ['/job/secret'] },
    });
    expect(settings.apiKeyHelper).toBe("cat '/job/secret/it'\\''s key'");
    expect(settings.permissions.deny).toContain('WebFetch');
    expect(settings.permissions.deny).toContain('WebSearch');
    expect(settings.permissions.deny).toContain('Read(//job/secret/**)');
  });

  it('refuses the file tools a git directory, at the top of the working copy and below', () => {
    const { permissions } = agentSettings(task(), paths) as { permissions: { deny: string[] } };
    expect(permissions.deny).toContain('Edit(**/.git/**)');
  });

  it('lets any command run in the sandbox, and edits only inside the working copy', () => {
    const { permissions } = agentSettings(task(), paths) as { permissions: { allow: string[] } };
    expect(permissions.allow).toEqual(['Bash', 'Edit(./**)']);
  });

  it('lets only the named commands run when the step names some', () => {
    const { permissions } = agentSettings(task(['ecf-check', 'npm']), paths) as {
      permissions: { allow: string[] };
    };
    expect(permissions.allow).toEqual([
      'Bash(ecf-check)',
      'Bash(ecf-check *)',
      'Bash(npm)',
      'Bash(npm *)',
      'Edit(./**)',
    ]);
  });

  it('loads nothing of the working copy, asks nobody, and holds the limits', () => {
    const args = agentArguments(task(), paths);
    for (const flag of [
      '--restricted',
      '--bare',
      '--strict-mcp-config',
      '--disable-slash-commands',
      '--no-session-persistence',
    ]) {
      expect(args, flag).toContain(flag);
    }
    const after = (flag: string) => args[args.indexOf(flag) + 1];
    expect(after('--setting-sources')).toBe('');
    expect(after('--permission-prompts')).toBe('none');
    expect(after('--settings')).toBe('/job/settings.json');
    expect(after('--append-system-prompt-file')).toBe('/job/role.md');
    expect(after('--max-turns')).toBe('60');
    expect(after('--max-budget-usd')).toBe('5');
    expect(after('--model')).toBe('claude-sonnet-5-5');
    expect(after('--tools')).not.toMatch(/Web/);
    expect(after('--json-schema')).toBe('{"type":"object"}');
    expect(args).not.toContain('prompt');
  });

  it('gives the product a small environment without the key or anything else of the job', () => {
    const environment = agentEnvironment(paths, {
      PATH: '/usr/bin',
      ANTHROPIC_API_KEY: 'the-key',
      ANTHROPIC_WORKSPACE_ID: ' wrkspc_01 ',
      GITHUB_TOKEN: 'token',
      ACTIONS_RUNTIME_TOKEN: 'token',
    });
    expect(environment).toEqual({
      PATH: '/job/bin:/usr/bin',
      HOME: '/job/home',
      LANG: 'C.UTF-8',
      CI: 'true',
      DISABLE_AUTOUPDATER: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      ANTHROPIC_CUSTOM_HEADERS: 'anthropic-workspace-id: wrkspc_01',
    });
    expect(JSON.stringify(environment)).not.toContain('the-key');
    // The option of the product that removes credentials from commands is not used: with it
    // commands wrote outside the working copy (spike SP-4).
    expect(environment).not.toHaveProperty('CLAUDE_CODE_SUBPROCESS_ENV_SCRUB');
  });

  it('sends the requests to the address the pipeline names, when it is one the key may go to', () => {
    const named = (address: string) =>
      agentEnvironment(paths, { ECF_MODEL_ENDPOINT: address }).ANTHROPIC_BASE_URL;
    expect(named(' https://gateway.example.com/claude ')).toBe(
      'https://gateway.example.com/claude',
    );
    expect(named('')).toBeUndefined();
    for (const address of ['http://gateway.example.com', 'gateway', 'https://a:b@example.com']) {
      expect(() => named(address), address).toThrow('no https address');
    }
  });

  it('names no workspace when the job has none, or it is no id', () => {
    expect(agentEnvironment(paths, { PATH: '/usr/bin' })).not.toHaveProperty(
      'ANTHROPIC_CUSTOM_HEADERS',
    );
    expect(agentEnvironment(paths, { ANTHROPIC_WORKSPACE_ID: 'x\nX-Other: y' })).not.toHaveProperty(
      'ANTHROPIC_CUSTOM_HEADERS',
    );
  });
});
