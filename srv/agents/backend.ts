/**
 * The agent steps that run in the backend (requirement AI-05): the review of a requirement and
 * the review of code. Which of the two a step is, its result says.
 */
import type { Stage, Step, StepExecutor, StepRequest, StepResult } from '@ecf/core';
import { CODE_REVIEW, type CodeReviewExecutor } from './code-review.ts';
import type { RequirementReviewExecutor } from './requirement-review.ts';

export class BackendAgents implements StepExecutor {
  private readonly requirement: RequirementReviewExecutor;
  private readonly code: CodeReviewExecutor;

  constructor(requirement: RequirementReviewExecutor, code: CodeReviewExecutor) {
    this.requirement = requirement;
    this.code = code;
  }

  private of(step: Step): StepExecutor {
    return step.type === 'agent' && step.result === CODE_REVIEW ? this.code : this.requirement;
  }

  problems(step: Step, stage: Stage): readonly string[] {
    return this.of(step).problems(step, stage);
  }

  execute(request: StepRequest): Promise<StepResult | 'accepted'> {
    return this.of(request.step).execute(request);
  }
}
