/**
 * The check steps of a template: without a system, in one, or of what the transport requests
 * of a feature hold. Which of them a step is, its target says.
 */
import type { Stage, Step, StepExecutor, StepRequest, StepResult } from '@ecf/core';
import type { SystemCheckExecutor } from '../systems/system-check.ts';
import { TransportCheckExecutor } from '../systems/transport-check.ts';
import type { OfflineCheckExecutor } from './offline-check.ts';

export class CheckSteps implements StepExecutor {
  private readonly offline: OfflineCheckExecutor;
  private readonly system: SystemCheckExecutor;
  private readonly transports: TransportCheckExecutor;

  constructor(
    offline: OfflineCheckExecutor,
    system: SystemCheckExecutor,
    transports: TransportCheckExecutor = new TransportCheckExecutor(),
  ) {
    this.offline = offline;
    this.system = system;
    this.transports = transports;
  }

  private of(step: Step): StepExecutor {
    if (step.type !== 'check') return this.system;
    if (step.target === 'offline') return this.offline;
    return step.target === 'transports' ? this.transports : this.system;
  }

  problems(step: Step, stage: Stage): readonly string[] {
    return this.of(step).problems(step, stage);
  }

  execute(request: StepRequest): Promise<StepResult | 'accepted'> {
    return this.of(request.step).execute(request);
  }
}
