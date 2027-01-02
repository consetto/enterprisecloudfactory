/**
 * How the agent product is started in a job (architecture, section 7.4; spike SP-4, section 12.6).
 *
 * The product is Claude Code, without a person. Everything here follows from what the spike
 * showed on a runner:
 *
 *   - nothing of the working copy steers the agent: no settings, hooks, tool servers, agents,
 *     skills, commands or project instructions of it are loaded;
 *   - commands run in the sandbox of the product, which lets them write into the working copy
 *     only and gives them no network; the product refuses to start without it;
 *   - the tools that read and edit files work inside the working copy only, and there not in a
 *     git directory: what stands in `.git` tells git which programs to run;
 *   - the model key is not in the environment: the product fetches it through a helper from a
 *     file, and the sandbox hides the folder of that file from commands;
 *   - nobody answers questions: what would need a permission is refused.
 */
import type { AgentTask } from './contract.ts';

/** The folders and files of one job. All but the working copy lie outside the working copy. */
export interface JobPaths {
  /** The working copy the agent changes. */
  readonly work: string;
  /** Holds the model key. Hidden from commands. */
  readonly secret: string;
  readonly keyFile: string;
  readonly settingsFile: string;
  readonly roleFile: string;
  /** The home directory of the agent product: empty, so that no settings of a user apply. */
  readonly home: string;
  /** Commands the step program offers the agent, such as the offline check. */
  readonly bin: string;
}

/**
 * The tools of the product the agent may get. No tool reaches the web. Started as below, the
 * pinned version gives the agent three of them: Bash, Read and Edit (seen on a runner).
 */
export const TOOLS = 'Read,Edit,Write,Glob,Grep,Bash';

/** Keeps the working copy from steering the agent. */
const ISOLATION = [
  '--restricted',
  '--bare',
  '--setting-sources',
  '',
  '--strict-mcp-config',
  '--disable-slash-commands',
] as const;

const quoted = (path: string) => `'${path.replaceAll("'", "'\\''")}'`;

/** The settings of the product for this job, written to a file outside the working copy. */
export function agentSettings(task: AgentTask, paths: JobPaths): Record<string, unknown> {
  // A step that names its commands gets these and commands that only read. Otherwise the
  // sandbox is the limit (point 61 of the confirmed points).
  const commands =
    task.commands === null
      ? ['Bash']
      : task.commands.flatMap((command) => [`Bash(${command})`, `Bash(${command} *)`]);
  return {
    apiKeyHelper: `cat ${quoted(paths.keyFile)}`,
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: true,
      network: { allowedDomains: [] },
      filesystem: { denyRead: [paths.secret] },
    },
    permissions: {
      // Editing inside the working copy. A permission for all paths would reach outside it.
      allow: [...commands, 'Edit(./**)'],
      // A refusal comes before a permission. The rule for editing holds for every tool that
      // writes files; a path with two slashes in front is one of the machine, not of the
      // working copy.
      deny: ['WebFetch', 'WebSearch', 'Edit(**/.git/**)', `Read(/${paths.secret}/**)`],
    },
  };
}

/** The arguments the product is started with. The request itself goes in on standard input. */
export function agentArguments(task: AgentTask, paths: JobPaths): string[] {
  return [
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    '--no-session-persistence',
    '--model',
    task.model,
    '--tools',
    TOOLS,
    '--settings',
    paths.settingsFile,
    '--permission-prompts',
    'none',
    ...ISOLATION,
    '--max-turns',
    String(task.limits.turns),
    '--max-budget-usd',
    String(task.limits.cost),
    '--append-system-prompt-file',
    paths.roleFile,
    '--json-schema',
    JSON.stringify(task.form),
  ];
}

/**
 * The address of the model the pipeline names for the job, or nothing for the one of the product.
 *
 * @throws When it is no address the key may be sent to: https, without a sign-in in it.
 */
export function modelEndpoint(
  job: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const named = job.ECF_MODEL_ENDPOINT?.trim();
  if (!named) return undefined;
  const url = URL.canParse(named) ? new URL(named) : undefined;
  if (url?.protocol !== 'https:' || url.username !== '' || url.password !== '') {
    throw new Error('The model address the workflow names is no https address.');
  }
  return named;
}

/**
 * The environment of the product: a few values, and neither the model key nor anything else the
 * job holds.
 *
 * @param job The environment of the job, for the path of programs and the workspace of the key.
 */
export function agentEnvironment(
  paths: JobPaths,
  job: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const workspace = job.ANTHROPIC_WORKSPACE_ID?.trim();
  const endpoint = modelEndpoint(job);
  return {
    PATH: `${paths.bin}:${job.PATH ?? '/usr/local/bin:/usr/bin:/bin'}`,
    HOME: paths.home,
    LANG: 'C.UTF-8',
    CI: 'true',
    DISABLE_AUTOUPDATER: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    ...(endpoint === undefined ? {} : { ANTHROPIC_BASE_URL: endpoint }),
    // A key of an organisation that is bound to no workspace names the workspace in a header.
    ...(workspace && /^[\w-]{1,128}$/.test(workspace)
      ? { ANTHROPIC_CUSTOM_HEADERS: `anthropic-workspace-id: ${workspace}` }
      : {}),
  };
}
