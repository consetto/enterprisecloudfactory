/**
 * Process templates from the repository of a project (requirements D20, GOV-09, GIT-13;
 * architecture, section 11, point 28).
 *
 * A project with a repository keeps its templates under `.ecf/templates/`, one folder per
 * template, as the folder of the installation does. They are read from the branch pull requests
 * go to, at the commit it points to when they are loaded: a change to a template takes effect
 * once it is merged, never from the branch that makes it.
 */
import type { GitProviderPort, Template } from '@ecf/core';
import cds from '@sap/cds';
import type { LoadedTemplate, TemplateSource } from '../templates/source.ts';

const PROJECTS = 'ecf.Projects';
/** Where a repository keeps what governs the runs of its project. */
export const GOVERNING_FOLDER = '.ecf/';
const TEMPLATES = `${GOVERNING_FOLDER}templates/`;
const NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const TEMPLATE_FILE = 'template.yaml';

/** The templates of one revision of a repository. */
export class GitTemplates implements TemplateSource {
  readonly kind = 'git';
  private readonly repository: string;
  private readonly commit: string;
  private readonly files: ReadonlyMap<string, string>;

  /** @param files The text files of the revision below the governing folder, by path. */
  constructor(repository: string, commit: string, files: ReadonlyMap<string, string>) {
    this.repository = repository;
    this.commit = commit;
    this.files = files;
  }

  async list(): Promise<string[]> {
    const names = new Set<string>();
    for (const path of this.files.keys()) {
      const [name, file, ...deeper] = path.startsWith(TEMPLATES)
        ? path.slice(TEMPLATES.length).split('/')
        : [];
      if (name && NAME.test(name) && file === TEMPLATE_FILE && deeper.length === 0) names.add(name);
    }
    return [...names].sort();
  }

  async load(name: string): Promise<LoadedTemplate | undefined> {
    if (!NAME.test(name)) return undefined;
    const folder = `${TEMPLATES}${name}/`;
    const text = this.files.get(`${folder}${TEMPLATE_FILE}`);
    if (text === undefined) return undefined;
    return {
      location: `${this.repository}@${this.commit.slice(0, 12)}:${folder}${TEMPLATE_FILE}`,
      text,
      file: async (relative) => {
        // A file of the template lies in its folder. A path that leaves it names nothing.
        const parts = relative.split('/');
        if (relative.startsWith('/') || parts.some((part) => part === '..' || part === '')) {
          return undefined;
        }
        return this.files.get(`${folder}${relative}`);
      },
    };
  }
}

interface ProjectRow {
  repository: string | null;
  branch: string | null;
}

const projectOf = async (projectId: string) =>
  (await cds.tx(() => cds.ql.SELECT.one.from(PROJECTS).where({ ID: projectId }))) as
    | ProjectRow
    | undefined;

/**
 * The templates the repository of a project holds, or nothing when the project has no repository
 * or the repository holds none: then the templates of the installation are used.
 *
 * @throws When the repository cannot be read.
 */
export async function projectTemplates(
  provider: GitProviderPort | undefined,
  projectId: string,
): Promise<GitTemplates | undefined> {
  const project = await projectOf(projectId);
  if (!provider || !project?.repository || !project.branch) return undefined;
  const repository = provider.repository(project.repository);
  const commit = await repository.branchHead(project.branch);
  if (commit === null) {
    throw new Error(`${project.repository} has no branch ${project.branch} any more.`);
  }
  const revision = await repository.files(commit, { under: [GOVERNING_FOLDER] });
  const templates = new GitTemplates(project.repository, commit, revision.files);
  return (await templates.list()).length > 0 ? templates : undefined;
}

/**
 * What stands against using a template in a project, as far as its repository is concerned
 * (GIT-13): a template in which a pull request decides needs a repository whose branch takes
 * changes through pull requests only.
 *
 * @returns Problems that refuse the activation, and what ECF could not verify.
 */
export async function repositoryFindings(
  provider: GitProviderPort | undefined,
  projectId: string,
  template: Template,
): Promise<{ problems: string[]; note: string | null }> {
  const approvals = template.stages
    .map((stage) => stage.gate?.approval)
    .filter((approval) => approval?.channel === 'pull-request')
    .map((approval) => (approval?.channel === 'pull-request' ? (approval.count ?? 1) : 0));
  if (approvals.length === 0) return { problems: [], note: null };
  const project = await projectOf(projectId);
  if (!provider || !project?.repository || !project.branch) {
    return {
      problems: [
        provider
          ? 'A pull request decides a gate of this template, and the project has no repository connected.'
          : 'A pull request decides a gate of this template, and no connection to a git provider is configured.',
      ],
      note: null,
    };
  }
  const where = `The branch ${project.branch} of ${project.repository}`;
  let protection: Awaited<ReturnType<ReturnType<GitProviderPort['repository']>['protection']>>;
  try {
    protection = await provider.repository(project.repository).protection(project.branch);
  } catch (error) {
    protection = { known: false, reason: (error as Error).message };
  }
  if (!protection.known) {
    return {
      problems: [],
      note: `ECF could not verify that ${where.replace(/^The/, 'the')} is protected. ${protection.reason}`,
    };
  }
  const problems: string[] = [];
  const needed = Math.max(...approvals);
  if (!protection.pullRequestRequired) {
    problems.push(`${where} is not protected: changes reach it without a pull request.`);
  } else if (protection.approvals < needed) {
    problems.push(
      `${where} asks for ${protection.approvals} approvals of a pull request, and the template for ${needed}.`,
    );
  }
  // ECF knows who wrote a commit, not who pushed it. Where the provider asks that someone
  // other than the last pusher approves, a pull request ECF counts as approved can still be
  // held there: said, so that nobody looks for the reason in ECF.
  const note = protection.approvalOfLastPush
    ? `${where} asks that the last push is approved by someone other than who pushed it. ${provider.label} checks that itself: a pull request can wait there for it although ECF counts its approvals.`
    : null;
  return { problems, note };
}
