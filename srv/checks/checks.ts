/**
 * The check steps of a template: without a system, in one, or of what the transport requests
 * of a feature hold. Which of them a step is, its target says.
 */
import {
  GIT_CHECK,
  type Stage,
  type Step,
  type StepExecutor,
  type StepRequest,
  type StepResult,
} from '@ecf/core';
import type { SystemCheckExecutor } from '../systems/system-check.ts';
import { TransportCheckExecutor } from '../systems/transport-check.ts';
import { TransportGitExecutor } from '../systems/transport-git.ts';
import type { OfflineCheckExecutor } from './offline-check.ts';

export class CheckSteps implements StepExecutor {
  private readonly offline: OfflineCheckExecutor;
  private readonly system: SystemCheckExecutor;
  private readonly transports: TransportCheckExecutor;
  private readonly git: TransportGitExecutor;

  constructor(
    offline: OfflineCheckExecutor,
    system: SystemCheckExecutor,
    transports: TransportCheckExecutor = new TransportCheckExecutor(),
    git: TransportGitExecutor = new TransportGitExecutor(),
  ) {
    this.offline = offline;
    this.system = system;
    this.transports = transports;
    this.git = git;
  }

  private of(step: Step): StepExecutor {
    if (step.type !== 'check') return this.system;
    if (step.target === 'offline') return this.offline;
    if (step.target !== 'transports') return this.system;
    // The comparison with git stands alone in its step.
    return step.checks.includes(GIT_CHECK) ? this.git : this.transports;
  }

  problems(step: Step, stage: Stage): readonly string[] {
    return this.of(step).problems(step, stage);
  }

  execute(request: StepRequest): Promise<StepResult | 'accepted'> {
    return this.of(request.step).execute(request);
  }
}
