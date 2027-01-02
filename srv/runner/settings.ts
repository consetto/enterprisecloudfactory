/**
 * The settings of the installation for jobs in the pipeline of the git provider, under
 * `ecf.runner`. The names of the pipelines are those of the files ECF delivers for GitHub.
 */
import cds from '@sap/cds';
import { CLAUDE_API } from '../agents/allowed.ts';

export interface RunnerSettings {
  /** The file of the pipeline ECF starts for an agent, on the default branch of the repository. */
  readonly pipeline: string;
  /** The file of the agent pipeline that pipeline calls, pinned by commit. */
  readonly agentPipeline: string;
  /**
   * The repository that holds the pipelines the callers call, for an organisation that keeps
   * them in one place. When not set, each repository holds its own.
   */
  readonly repository?: string;
  /** The commit of the agent pipeline this installation expects. Any pinned commit when not set. */
  readonly commit?: string;
  /** The model the agent is started with. */
  readonly model: string;
  /**
   * The address the agent sends its requests to. The job takes it from the caller on the default
   * branch and compares it with this one: whoever may start a pipeline by hand could otherwise
   * name an address of their own, and get the model key.
   */
  readonly endpoint: string;
  /** The file of the pipeline ECF starts for checks that run code, and the one it calls. */
  readonly checkPipeline: string;
  readonly checkJobPipeline: string;
  /** The commit of the check pipeline this installation expects. Any pinned commit when not set. */
  readonly checkCommit?: string;
}

export function runnerSettings(): RunnerSettings {
  const configured = (cds.env as { ecf?: { runner?: Partial<RunnerSettings> } }).ecf?.runner ?? {};
  return {
    pipeline: configured.pipeline ?? 'ecf-agent-dispatch.yml',
    agentPipeline: configured.agentPipeline ?? 'ecf-agent.yml',
    model: configured.model ?? 'claude-sonnet-5-5',
    endpoint: configured.endpoint ?? CLAUDE_API,
    checkPipeline: configured.checkPipeline ?? 'ecf-check-dispatch.yml',
    checkJobPipeline: configured.checkJobPipeline ?? 'ecf-check.yml',
    ...(configured.repository ? { repository: configured.repository } : {}),
    ...(configured.commit ? { commit: configured.commit } : {}),
    ...(configured.checkCommit ? { checkCommit: configured.checkCommit } : {}),
  };
}
