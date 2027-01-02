/**
 * The ports through which the run engine has steps carried out and persons looked up
 * (architecture, section 5.2). The engine decides what happens next; an executor does one step.
 */
import type { OutputValue, ResultDefinition, Stage, Step } from '../templates/model.ts';
import type { WorkItemKind } from '../workitems/work-item.ts';
import type { StepResult } from './engine.ts';

/** Everything an executor gets to carry out one step once. */
export interface StepRequest {
  /**
   * The same for every delivery of the same attempt of the same step of the same run. An executor
   * that acts on the outside world looks for the effect under this key before it repeats it.
   */
  readonly key: string;
  readonly run: {
    readonly id: string;
    readonly project: string;
    readonly template: string;
    readonly workItem: {
      readonly kind: WorkItemKind;
      readonly id: string;
      readonly displayId: string;
    };
  };
  readonly stage: string;
  readonly round: number;
  readonly step: Step;
  readonly attempt: number;
  /** The person who answers for what the step produces, when the stage names one (GOV-04). */
  readonly accountable: string | null;
  /** What earlier steps returned, by step id (RUN-10). */
  readonly outputs: Readonly<Record<string, Readonly<Record<string, OutputValue>>>>;
  /** A file the template refers to, as it was when the run's template version was loaded. */
  file(path: string): Promise<string | undefined>;
  /** Aborts when the step's time limit has passed. */
  readonly signal: AbortSignal;
}

/**
 * Carries out the steps of one kind.
 *
 * `execute` returns the result when the step is done within the call, or `accepted` when the work
 * continues elsewhere, in a CI job for example, and the result is reported later.
 */
/** What an agent step uses, for the decision whether it may (AI-10). */
export interface AgentUse {
  readonly product: string;
  /** Every model that may answer: the one asked, and those a request is passed on to. */
  readonly models: readonly string[];
  /** The address the data of the step is sent to. */
  readonly endpoint: string;
}

export interface StepExecutor {
  /** Why this executor cannot run the step as the template writes it; empty when it can. */
  problems(step: Step, stage: Stage): readonly string[];
  /** The result definitions this executor can produce, by name. */
  readonly results?: Readonly<Record<string, ResultDefinition>>;
  /** What an agent step uses. An executor of agent steps says it; others have none. */
  uses?(step: Step): AgentUse;
  execute(request: StepRequest): Promise<StepResult | 'accepted'>;
}

/** A person as far as the engine needs to know them. */
export interface KnownPerson {
  readonly id: string;
  readonly roles: readonly string[];
}

/** Tells who the assignee of a work item is in ECF. */
export interface PersonDirectory {
  /**
   * @param assignee The assignee as the work item system names them.
   * @returns The person in ECF with their roles, or nothing when ECF does not know them.
   */
  find(assignee: string): Promise<KnownPerson | undefined>;
}
