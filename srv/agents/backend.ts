/**
 * The agent steps that run in the backend (requirement AI-05): the review of a requirement, the
 * review of code, the draft of a design, and the review of what the transport requests of a
 * feature hold. Which of them a step is, its result says.
 */
import type { AgentUse, Stage, Step, StepExecutor, StepRequest, StepResult } from '@ecf/core';
import { CODE_REVIEW, type CodeReviewExecutor } from './code-review.ts';
import { DESIGN, type DesignExecutor } from './design.ts';
import { KeptUnreadable } from './material.ts';
import type { RequirementReviewExecutor } from './requirement-review.ts';
import { TRANSPORT_REVIEW, type TransportReviewExecutor } from './transport-review.ts';

export class BackendAgents implements StepExecutor {
  private readonly requirement: RequirementReviewExecutor;
  private readonly code: CodeReviewExecutor;
  private readonly design: DesignExecutor;
  private readonly transports: TransportReviewExecutor | undefined;

  constructor(
    requirement: RequirementReviewExecutor,
    code: CodeReviewExecutor,
    design: DesignExecutor,
    transports?: TransportReviewExecutor,
  ) {
    this.requirement = requirement;
    this.code = code;
    this.design = design;
    this.transports = transports;
  }

  private of(step: Step): StepExecutor & { uses(): AgentUse } {
    if (step.type === 'agent' && step.result === CODE_REVIEW) return this.code;
    if (step.type === 'agent' && step.result === DESIGN) return this.design;
    if (step.type === 'agent' && step.result === TRANSPORT_REVIEW && this.transports) {
      return this.transports;
    }
    return this.requirement;
  }

  problems(step: Step, stage: Stage): readonly string[] {
    return this.of(step).problems(step, stage);
  }

  uses(step: Step) {
    return this.of(step).uses();
  }

  async execute(request: StepRequest): Promise<StepResult | 'accepted'> {
    try {
      return await this.of(request.step).execute(request);
    } catch (error) {
      // What ECF kept of earlier work cannot be read: the step fails with what that is, in
      // place of an error of the parser that names no cause.
      if (error instanceof KeptUnreadable) return { outcome: 'failed', reason: error.message };
      throw error;
    }
  }
}
