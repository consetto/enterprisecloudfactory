/**
 * Stand-ins for what later work packages bring: executors of steps, a source of templates, a
 * directory of persons. Tests put them where the real ones will be.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  BranchProtection,
  GitProviderPort,
  GitRepository,
  KnownPerson,
  PersonDirectory,
  ResultDefinition,
  Step,
  StepExecutor,
  StepRequest,
  StepResult,
  WorkItemPort,
} from '@ecf/core';
import { WORK_ITEM_KINDS } from '@ecf/core';
import { setStepExecutor } from '../../srv/ports.ts';
import { type ReadResult, readWorkItems } from '../../srv/reading/reader.ts';
import type { LoadedTemplate, TemplateSource } from '../../srv/templates/source.ts';

export const FIXTURES = join(import.meta.dirname, '..', 'fixtures', 'templates');

type Answer = StepResult | 'accepted';

/** Carries out steps by answering what the test told it to, and remembers what it was asked. */
export class StandIn implements StepExecutor {
  readonly results: Record<string, ResultDefinition> = {
    design: { outputs: {} },
    code: { outputs: {} },
    'code-review': { outputs: {}, checks: true },
  };
  requests: StepRequest[] = [];
  /** What a step returns, by step id. A step without an entry succeeds. */
  answers = new Map<string, Answer | ((request: StepRequest) => Answer | Promise<Answer>)>();
  /** What the executor says it cannot run, by step id. */
  refusals = new Map<string, string>();

  problems(step: Step): string[] {
    const refusal = this.refusals.get(step.id);
    return refusal === undefined ? [] : [refusal];
  }

  async execute(request: StepRequest): Promise<Answer> {
    this.requests.push(request);
    const answer = this.answers.get(request.step.id);
    if (typeof answer === 'function') return answer(request);
    if (answer !== undefined) return answer;
    if (request.step.type === 'check') return { outcome: 'succeeded', checks: 'passed' };
    if (request.step.type === 'agent' && request.step.result === 'code-review') {
      return { outcome: 'succeeded', checks: 'passed' };
    }
    if (request.step.type === 'agent' && request.step.result === 'requirement-review') {
      return { outcome: 'succeeded', outputs: { verdict: 'ready', approach: 'development' } };
    }
    return { outcome: 'succeeded' };
  }

  /** The step ids this stand-in was asked to carry out, in order. */
  get steps(): string[] {
    return this.requests.map((request) => request.step.id);
  }

  reset(): void {
    this.requests = [];
    this.answers.clear();
    this.refusals.clear();
  }
}

export const EXECUTOR_KEYS = [
  'agent:backend',
  'agent:runner',
  'check',
  'pipeline',
  'cloud-alm',
  'notification',
];

/** Installs one stand-in for every kind of step. */
export function installStandIn(standIn: StandIn): void {
  for (const key of EXECUTOR_KEYS) setStepExecutor(key, standIn);
}

/** Templates in memory, so that a test can publish a new version of one. */
export class MemoryTemplates implements TemplateSource {
  readonly kind = 'test';
  private readonly templates = new Map<string, { text: string; files: Map<string, string> }>();

  /** Puts a template of the fixtures folder in, with its files, optionally changed. */
  putFixture(name: string, change: (text: string) => string = (text) => text): void {
    const folder = join(FIXTURES, name);
    const text = change(readFileSync(join(folder, 'template.yaml'), 'utf8'));
    const files = new Map<string, string>();
    for (const [, path] of text.matchAll(/^\s*(?:role|criteria): (\S+)$/gm)) {
      try {
        files.set(path as string, readFileSync(join(folder, path as string), 'utf8'));
      } catch {
        // A file the template names and the folder lacks is what some tests are about.
      }
    }
    this.templates.set(name, { text, files });
  }

  put(name: string, text: string, files: Record<string, string> = {}): void {
    this.templates.set(name, { text, files: new Map(Object.entries(files)) });
  }

  clear(): void {
    this.templates.clear();
  }

  async list(): Promise<string[]> {
    return [...this.templates.keys()].sort();
  }

  async load(name: string): Promise<LoadedTemplate | undefined> {
    const template = this.templates.get(name);
    if (!template) return undefined;
    return {
      location: `memory:${name}`,
      text: template.text,
      file: async (path) => template.files.get(path),
    };
  }
}

/** Persons by what Cloud ALM calls them. */
export class Persons implements PersonDirectory {
  readonly known = new Map<string, KnownPerson>();

  async find(assignee: string): Promise<KnownPerson | undefined> {
    return this.known.get(assignee);
  }
}

/**
 * Reads Cloud ALM for the projects named, as the reading of all projects does for each of them.
 *
 * A test file connects a project for every test. Reading all of them every time is work that
 * grows with the square of the tests, and more than half the time of a file was spent on it. What
 * the reading of all projects does beyond this, tests of the reading itself show.
 */
export async function readProjects(
  port: WorkItemPort,
  ...projects: string[]
): Promise<ReadResult[]> {
  const results: ReadResult[] = [];
  for (const project of projects) {
    for (const kind of WORK_ITEM_KINDS) results.push(await readWorkItems(port, project, kind));
  }
  return results;
}

/** Waits until something is the case: the queue works in the background. */
export async function until<T>(
  probe: () => Promise<T | undefined | false>,
  what: string,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = await probe();
    if (found !== undefined && found !== false) return found;
    if (Date.now() > deadline) throw new Error(`Waited ${timeoutMs} ms in vain for: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/**
 * A git provider with one repository whose branch is protected, for tests that are about runs
 * and templates and not about git. Whatever else is asked of it fails loudly.
 */
export class FakeGit implements GitProviderPort {
  static readonly REPOSITORY = 'example/project';
  readonly label = 'Git for tests';
  readonly capabilities = { checkRuns: false, protection: true, appIdentity: false };
  protection: BranchProtection = {
    known: true,
    pullRequestRequired: true,
    approvals: 2,
    dismissesStaleApprovals: true,
    requiredChecks: [],
  };

  repository(name: string): GitRepository {
    const known = name === FakeGit.REPOSITORY;
    const answers: Partial<GitRepository> = {
      name,
      info: async () => {
        if (!known) throw new Error(`There is no repository ${name}.`);
        return {
          id: '1',
          name,
          defaultBranch: 'main',
          private: true,
          url: `https://git.example.com/${name}`,
        };
      },
      protection: async () => this.protection,
      branchHead: async () => 'c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00',
      branches: async (options) => ({
        branches: [
          { name: 'main', commit: 'c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00', protected: true },
        ].filter((branch) => branch.name.startsWith(options?.prefix ?? '')),
        complete: true,
      }),
      files: async (commit) => ({ commit, files: new Map(), skipped: [] }),
    };
    return new Proxy(answers as GitRepository, {
      get(target, property) {
        if (property in target) return target[property as keyof GitRepository];
        return () => {
          throw new Error(`The test asked the git stand-in for ${String(property)}.`);
        };
      },
    });
  }

  async repositories() {
    return {
      repositories: [await this.repository(FakeGit.REPOSITORY).info()],
      complete: true,
    };
  }

  /** Every id is a person, whose name the stand-in does not tell: the name a test typed stays. */
  async account(id: string) {
    return { id, login: '', kind: 'person' as const };
  }

  delivery(): { accepted: false; reason: string } {
    return { accepted: false, reason: 'The git stand-in takes no deliveries.' };
  }
}
