/**
 * The agent steps that run in the backend (requirement AI-05): the review of a requirement, the
 * review of code, and the draft of a design. Which of them a step is, its result says.
 */
import type { Stage, Step, StepExecutor, StepRequest, StepResult } from '@ecf/core';
import { CODE_REVIEW, type CodeReviewExecutor } from './code-review.ts';
import { DESIGN, type DesignExecutor } from './design.ts';
import type { RequirementReviewExecutor } from './requirement-review.ts';

export class BackendAgents implements StepExecutor {
  private readonly requirement: RequirementReviewExecutor;
  private readonly code: CodeReviewExecutor;
  private readonly design: DesignExecutor;

  constructor(
    requirement: RequirementReviewExecutor,
    code: CodeReviewExecutor,
    design: DesignExecutor,
  ) {
    this.requirement = requirement;
    this.code = code;
    this.design = design;
  }

  private of(step: Step): StepExecutor {
    if (step.type === 'agent' && step.result === CODE_REVIEW) return this.code;
    if (step.type === 'agent' && step.result === DESIGN) return this.design;
    return this.requirement;
  }

  problems(step: Step, stage: Stage): readonly string[] {
    return this.of(step).problems(step, stage);
  }

  execute(request: StepRequest): Promise<StepResult | 'accepted'> {
    return this.of(request.step).execute(request);
  }
}
