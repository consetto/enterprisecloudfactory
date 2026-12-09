/**
 * The check steps of a template: without a system, or in one. Which of the two a step is, its
 * target says.
 */
import type { Stage, Step, StepExecutor, StepRequest, StepResult } from '@ecf/core';
import type { SystemCheckExecutor } from '../systems/system-check.ts';
import type { OfflineCheckExecutor } from './offline-check.ts';

export class CheckSteps implements StepExecutor {
  private readonly offline: OfflineCheckExecutor;
  private readonly system: SystemCheckExecutor;

  constructor(offline: OfflineCheckExecutor, system: SystemCheckExecutor) {
    this.offline = offline;
    this.system = system;
  }

  private of(step: Step): StepExecutor {
    return step.type === 'check' && step.target === 'offline' ? this.offline : this.system;
  }

  problems(step: Step, stage: Stage): readonly string[] {
    return this.of(step).problems(step, stage);
  }

  execute(request: StepRequest): Promise<StepResult | 'accepted'> {
    return this.of(request.step).execute(request);
  }
}
