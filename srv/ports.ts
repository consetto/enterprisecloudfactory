/**
 * The outbound ports of the backend as they are wired in this process.
 *
 * Start-up puts the real adapters here; tests put their own. The registry hangs on the global
 * object and not on this module, because a test and the backend it starts load this file
 * separately and must still see the same ports.
 */
import type {
  GitProviderPort,
  PersonDirectory,
  StepExecutor,
  SystemPort,
  WorkItemPort,
} from '@ecf/core';
import type { DeploymentTarget } from './systems/connection.ts';
import type { TemplateSource } from './templates/source.ts';

interface Ports {
  workItems?: WorkItemPort;
  /** By the key of the steps they carry out: `agent:backend`, `check`, and so on. */
  executors: Map<string, StepExecutor>;
  persons?: PersonDirectory;
  templates?: TemplateSource;
  /** The SAP systems agents may read, by the name the installation gives each. */
  systems: Map<string, SystemPort>;
  /** The SAP systems ECF may deploy to, by the same names. */
  targets: Map<string, DeploymentTarget>;
  git?: GitProviderPort;
}

const KEY = Symbol.for('ecf.ports');
const holder = globalThis as { [KEY]?: Ports };

function ports(): Ports {
  holder[KEY] ??= { executors: new Map(), systems: new Map(), targets: new Map() };
  return holder[KEY];
}

/** The port to the work item system, or nothing when no connection is configured. */
export function workItemPort(): WorkItemPort | undefined {
  return ports().workItems;
}

export function setWorkItemPort(port: WorkItemPort | undefined): void {
  if (port === undefined) delete ports().workItems;
  else ports().workItems = port;
}

/** The executor for the steps with this key, or nothing when none is installed. */
export function stepExecutor(key: string): StepExecutor | undefined {
  return ports().executors.get(key);
}

export function stepExecutors(): ReadonlyMap<string, StepExecutor> {
  return ports().executors;
}

export function setStepExecutor(key: string, executor: StepExecutor | undefined): void {
  if (executor === undefined) ports().executors.delete(key);
  else ports().executors.set(key, executor);
}

/** Who the assignee of a work item is in ECF, or nothing while ECF cannot tell. */
export function personDirectory(): PersonDirectory | undefined {
  return ports().persons;
}

export function setPersonDirectory(directory: PersonDirectory | undefined): void {
  if (directory === undefined) delete ports().persons;
  else ports().persons = directory;
}

/** Where process templates are loaded from. */
export function templateSource(): TemplateSource | undefined {
  return ports().templates;
}

export function setTemplateSource(source: TemplateSource | undefined): void {
  if (source === undefined) delete ports().templates;
  else ports().templates = source;
}

/** The SAP system of this name, or nothing when the installation has none connected. */
export function systemPort(name: string): SystemPort | undefined {
  return ports().systems.get(name);
}

export function systemNames(): string[] {
  return [...ports().systems.keys()].sort();
}

export function setSystemPort(name: string, port: SystemPort | undefined): void {
  if (port === undefined) ports().systems.delete(name);
  else ports().systems.set(name, port);
}

/** The SAP system of this name as ECF may deploy to it, or nothing when it may not. */
export function deploymentTarget(name: string): DeploymentTarget | undefined {
  return ports().targets.get(name);
}

export function deploymentTargetNames(): string[] {
  return [...ports().targets.keys()].sort();
}

export function setDeploymentTarget(name: string, target: DeploymentTarget | undefined): void {
  if (target === undefined) ports().targets.delete(name);
  else ports().targets.set(name, target);
}

/** The port to the git provider, or nothing when no connection is configured. */
export function gitProvider(): GitProviderPort | undefined {
  return ports().git;
}

export function setGitProvider(port: GitProviderPort | undefined): void {
  if (port === undefined) delete ports().git;
  else ports().git = port;
}
