import { describe, expect, it } from 'vitest';
import {
  APPEARED,
  conditionMet,
  currentStep,
  type Decided,
  decide,
  type Effect,
  type HistoryEntry,
  hasValue,
  initialState,
  isAgentReview,
  MAX_AUTOMATIC_ATTEMPTS,
  openGate,
  type RunEvent,
  type RunState,
  resultProblem,
  type Step,
  type StepResult,
  statusOf,
  type Template,
} from '../src/index.ts';
import { abapFeature, changed } from './template-fixture.ts';

type Dispatch = Extract<Effect, { type: 'dispatch-step' }>;

/** A run in memory: what the backend does around the engine, without a database. */
class Run {
  state: RunState;
  effects: Effect[] = [];
  history: HistoryEntry[] = [];
  readonly template: Template;

  constructor(template: Template = abapFeature) {
    this.template = template;
    this.state = initialState(template);
  }

  send(event: RunEvent): Decided {
    const decided = decide(this.template, this.state, event);
    this.state = decided.state;
    this.effects.push(...decided.effects);
    this.history.push(...decided.history);
    return decided;
  }

  get status() {
    return statusOf(this.state);
  }

  get round() {
    return this.state.rounds[this.state.stage] ?? 0;
  }

  /** The step the run waits for, as it was dispatched. */
  get dispatched(): Dispatch {
    const last = this.effects.filter((effect) => effect.type === 'dispatch-step').at(-1);
    if (!last) throw new Error('nothing was dispatched');
    return last;
  }

  get dispatches(): string[] {
    return this.effects
      .filter((effect) => effect.type === 'dispatch-step')
      .map((effect) => `${effect.step}#${effect.round}.${effect.attempt}`);
  }

  finish(result: StepResult = { outcome: 'succeeded' }): Decided {
    const { stage, round, step, attempt } = this.dispatched;
    return this.send({ type: 'step-finished', stage, round, step, attempt, result });
  }

  decision(outcome: 'approved' | 'rejected', by = 'reviewer', asks?: 'changes'): Decided {
    return this.send({
      type: 'decision',
      stage: this.state.stage,
      round: this.round,
      outcome,
      ...(asks ? { asks } : {}),
      by,
      channel: 'test',
    });
  }

  accountable(person: string | null): Decided {
    return this.send({
      type: 'accountable-found',
      stage: this.state.stage,
      round: this.round,
      person,
    });
  }

  whats(): string[] {
    return this.history.map((entry) => entry.what);
  }
}

const reviewed = (approach: string): StepResult => ({
  outcome: 'succeeded',
  outputs: { verdict: 'ready', approach },
});

/** A run that has passed the requirement review and waits for the approval in Cloud ALM. */
function atFirstGate(template?: Template): Run {
  const run = new Run(template);
  run.send({ type: 'start' });
  run.finish(reviewed('development'));
  return run;
}

/** A run whose code is generated and checked offline, waiting for the code review. */
function atCodeReview(template?: Template): Run {
  const run = atFirstGate(template);
  run.decision('approved', 'decided in Cloud ALM');
  run.accountable('dana');
  run.finish(); // draft
  run.decision('approved');
  run.finish(); // create-feature
  run.accountable('dana');
  run.finish(); // generate
  run.finish({ outcome: 'succeeded', checks: 'passed' }); // offline
  return run;
}

describe('a run', () => {
  it('starts in the first stage and has its first step carried out', () => {
    const run = new Run();
    expect(statusOf(run.state)).toBe('running');
    run.send({ type: 'start' });
    expect(run.status).toBe('awaiting-step');
    expect(run.effects).toEqual([
      {
        type: 'dispatch-step',
        stage: 'requirement-review',
        round: 1,
        step: 'review',
        attempt: 1,
        timeLimitMs: 600_000,
        accountable: null,
      },
    ]);
    expect(run.whats()).toEqual(['run.started', 'stage.entered', 'step.dispatched']);
    expect(currentStep(run.template, run.state)?.id).toBe('review');
  });

  it('does not start twice', () => {
    const run = new Run();
    run.send({ type: 'start' });
    const again = run.send({ type: 'start' });
    expect(again.ignored).toBe('The run has already started.');
    expect(run.dispatches).toEqual(['review#1.1']);
  });

  it('waits at the gate for the approval, with the time limit of the gate', () => {
    const run = atFirstGate();
    expect(run.status).toBe('awaiting-decision');
    expect(openGate(run.template, run.state)?.approval?.channel).toBe('cloud-alm');
    expect(run.history.at(-1)).toEqual({
      what: 'gate.opened',
      stage: 'requirement-review',
      round: 1,
      details: { channel: 'cloud-alm', timeLimitMs: 14 * 86_400_000 },
    });
    expect(run.state.outputs).toEqual({ review: { verdict: 'ready', approach: 'development' } });
  });

  it('ends with a hand-over when the requirement needs no development (TPL-24)', () => {
    for (const approach of ['standard', 'configuration', 'not-feasible']) {
      const run = new Run();
      run.send({ type: 'start' });
      run.finish(reviewed(approach));
      expect(run.status).toBe('completed');
      expect(run.state.end).toEqual({
        reason: 'handed-over',
        detail: `review.approach is "${approach}".`,
      });
    }
  });

  it('ends with a hand-over only when a second result agrees, where the template asks for one', () => {
    const template: Template = {
      ...abapFeature,
      stages: abapFeature.stages.map((stage, index) =>
        index === 0 && stage.route
          ? { ...stage, route: { ...stage.route, and: { by: 'review.verdict', in: ['ready'] } } }
          : stage,
      ),
    };
    const outcome = (verdict: string, approach: string) => {
      const run = new Run(template);
      run.send({ type: 'start' });
      run.finish({ outcome: 'succeeded', outputs: { verdict, approach } });
      return run;
    };
    const ended = outcome('ready', 'standard');
    expect(ended.status).toBe('completed');
    expect(ended.state.end).toEqual({
      reason: 'handed-over',
      detail: 'review.approach is "standard" and review.verdict is "ready".',
    });
    // Standard may cover it, but the requirement is not clear yet: a person decides.
    expect(outcome('needs-clarification', 'standard').status).toBe('awaiting-decision');
    expect(outcome('not-feasible', 'not-feasible').status).toBe('awaiting-decision');
    expect(outcome('ready', 'development').status).toBe('awaiting-decision');
  });

  it('goes on to the gate for the approaches that need development', () => {
    for (const approach of ['extension', 'development']) {
      const run = new Run();
      run.send({ type: 'start' });
      run.finish(reviewed(approach));
      expect(run.status).toBe('awaiting-decision');
    }
  });

  it('stops when the stage is rejected and its gate says stop', () => {
    const run = atFirstGate();
    run.decision('rejected', 'ben');
    expect(run.status).toBe('stopped');
    expect(run.state.end).toEqual({
      reason: 'rejected',
      detail: 'Rejected by ben.',
    });
    expect(run.whats().slice(-3)).toEqual(['gate.decided', 'stage.rejected', 'run.ended']);
  });

  it('says what happened in the words of the decision, where that names no person', () => {
    const run = atFirstGate();
    run.send({
      type: 'decision',
      stage: run.state.stage,
      round: 1,
      outcome: 'rejected',
      by: 'closed without a merge',
      why: 'The pull request was closed without a merge.',
      channel: 'test',
    });
    expect(run.state.end).toEqual({
      reason: 'rejected',
      detail: 'The pull request was closed without a merge.',
    });
    expect(run.history.find((entry) => entry.what === 'stage.rejected')?.details).toEqual({
      why: 'The pull request was closed without a merge.',
      next: 'stop',
    });
  });

  describe('and the accountable person (RUN-11, GOV-04)', () => {
    it('asks who answers for a stage in which an agent generates', () => {
      const run = atFirstGate();
      run.decision('approved');
      expect(run.status).toBe('awaiting-start');
      expect(run.effects.at(-1)).toEqual({
        type: 'find-accountable',
        stage: 'design',
        round: 1,
        role: 'Developer',
      });
    });

    it('goes on with the assignee when they hold the role', () => {
      const run = atFirstGate();
      run.decision('approved');
      run.accountable('dana');
      expect(run.status).toBe('awaiting-step');
      expect(run.dispatched).toMatchObject({ step: 'draft', accountable: 'dana' });
      expect(run.history.find((entry) => entry.what === 'stage.started')?.details).toEqual({
        accountable: 'dana',
        how: 'assignee',
      });
    });

    it('waits for a person with the role when the assignee cannot answer', () => {
      const run = atFirstGate();
      run.decision('approved');
      run.accountable(null);
      expect(run.status).toBe('awaiting-start');
      expect(run.history.at(-1)).toMatchObject({
        what: 'stage.awaiting-start',
        details: { role: 'Developer' },
      });
      expect(run.dispatches).toEqual(['review#1.1']);

      run.send({ type: 'stage-started', stage: 'design', round: 1, person: 'carl' });
      expect(run.dispatched).toMatchObject({ step: 'draft', accountable: 'carl' });
      expect(run.state.accountable).toEqual({ design: 'carl' });
    });

    it('takes a start only for the stage it waits in', () => {
      const run = atFirstGate();
      const early = run.send({ type: 'stage-started', stage: 'design', round: 1, person: 'carl' });
      expect(early.ignored).toBeDefined();
      run.decision('approved');
      const wrong = run.send({
        type: 'stage-started',
        stage: 'implementation',
        round: 1,
        person: 'carl',
      });
      expect(wrong.ignored).toBeDefined();
      expect(run.status).toBe('awaiting-start');
    });
  });

  it('passes all stages in order and completes', () => {
    const run = atCodeReview();
    run.finish({ outcome: 'succeeded', checks: 'passed' }); // code-review
    run.finish({ outcome: 'succeeded', checks: 'passed' }); // system
    expect(run.status).toBe('awaiting-decision');
    run.decision('approved');
    expect(run.status).toBe('completed');
    expect(run.state.end).toEqual({ reason: 'completed' });
    expect(run.dispatches).toEqual([
      'review#1.1',
      'draft#1.1',
      'create-feature#1.1',
      'generate#1.1',
      'offline#1.1',
      'code-review#1.1',
      'system#1.1',
    ]);
    expect(run.history.filter((entry) => entry.what === 'stage.passed')).toHaveLength(7);
    expect(run.state.rounds).toEqual({
      'requirement-review': 1,
      design: 1,
      feature: 1,
      implementation: 1,
      review: 1,
      'system-check': 1,
      approval: 1,
    });
  });

  describe('and rework (TPL-12)', () => {
    it('returns to the stage the gate names when a check blocks', () => {
      const run = atCodeReview();
      run.finish({ outcome: 'succeeded', checks: 'blocked' });
      expect(run.state.stage).toBe('implementation');
      expect(run.round).toBe(2);
      // The person who answered for the first round answers for the second.
      expect(run.dispatched).toMatchObject({
        step: 'generate',
        round: 2,
        attempt: 1,
        accountable: 'dana',
      });
      expect(run.history.find((entry) => entry.what === 'stage.rejected')?.details).toEqual({
        why: 'Step "code-review" has findings that block.',
        next: 'implementation',
      });
    });

    it('never reads a check that could not run as passed (COD-08)', () => {
      const run = atCodeReview();
      run.finish({ outcome: 'succeeded', checks: 'incomplete' });
      expect(run.state.stage).toBe('implementation');
      expect(run.history.find((entry) => entry.what === 'stage.rejected')?.details?.why).toBe(
        'Step "code-review" could not run all of its checks.',
      );
    });

    it('returns to the same stage when its own check blocks', () => {
      const run = atCodeReview();
      run.finish({ outcome: 'succeeded', checks: 'blocked' }); // code-review, back to round 2
      run.finish(); // generate
      run.finish({ outcome: 'succeeded', checks: 'blocked' }); // offline
      expect(run.state.stage).toBe('implementation');
      expect(run.round).toBe(3);
    });

    it('stops when the stage has been entered as often as it may be', () => {
      const run = atCodeReview();
      for (const round of [2, 3]) {
        run.finish({ outcome: 'succeeded', checks: 'blocked' }); // code-review
        expect(run.round).toBe(round);
        run.finish(); // generate
        run.finish({ outcome: 'succeeded', checks: 'passed' }); // offline
      }
      run.finish({ outcome: 'succeeded', checks: 'blocked' });
      expect(run.status).toBe('stopped');
      expect(run.state.end).toEqual({
        reason: 'rework-limit',
        detail: 'Stage "implementation" was entered 3 times, which is its limit.',
      });
      expect(run.state.rounds.implementation).toBe(3);
    });

    it('holds the limit of a stage on the way down as well, not only of the one returned to', () => {
      // The review may be entered twice; the implementation before it three times.
      const template: Template = {
        ...abapFeature,
        stages: abapFeature.stages.map((stage) =>
          stage.id === 'review' ? { ...stage, maxRounds: 2 } : stage,
        ),
      };
      const run = atCodeReview(template);
      run.finish({ outcome: 'succeeded', checks: 'blocked' }); // code-review, round 1
      run.finish(); // generate
      run.finish({ outcome: 'succeeded', checks: 'passed' }); // offline
      expect(run.state.stage).toBe('review');
      expect(run.round).toBe(2);
      run.finish({ outcome: 'succeeded', checks: 'blocked' }); // code-review, round 2
      run.finish(); // generate, round 3
      run.finish({ outcome: 'succeeded', checks: 'passed' }); // offline: the review is not entered a third time
      expect(run.status).toBe('stopped');
      expect(run.state.end).toEqual({
        reason: 'rework-limit',
        detail: 'Stage "review" was entered 2 times, which is its limit.',
      });
      expect(run.state.rounds).toMatchObject({ implementation: 3, review: 2 });
    });
  });

  describe('and a reviewer who asks for changes', () => {
    /** The template with a design that is reworked when a reviewer asks for changes. */
    const reworking: Template = {
      ...abapFeature,
      stages: abapFeature.stages.map((stage) =>
        stage.id === 'design'
          ? {
              ...stage,
              maxRounds: 2,
              gate: { ...stage.gate, onChangeRequest: { returnTo: 'design' } },
            }
          : stage,
      ),
    };
    const atDesignGate = (template?: Template) => {
      const run = atFirstGate(template);
      run.decision('approved', 'decided in Cloud ALM');
      run.accountable('dana');
      run.finish(); // draft
      expect(run.status).toBe('awaiting-decision');
      return run;
    };

    it('returns to the stage the gate names for that, and has its step carried out again', () => {
      const run = atDesignGate(reworking);
      run.decision('rejected', 'ben', 'changes');
      expect(run.state.stage).toBe('design');
      expect(run.round).toBe(2);
      // The person who answered for the first draft answers for the reworked one.
      expect(run.dispatched).toMatchObject({ step: 'draft', round: 2, accountable: 'dana' });
      expect(run.history.filter((entry) => entry.what === 'gate.decided').at(-1)?.details).toEqual({
        outcome: 'rejected',
        by: 'ben',
        channel: 'test',
        asks: 'changes',
      });
      expect(run.history.find((entry) => entry.what === 'stage.rejected')?.details).toEqual({
        why: 'ben asked for changes.',
        next: 'design',
      });
      // The reworked design waits at the same gate, and is approved there.
      run.finish();
      expect(run.status).toBe('awaiting-decision');
      run.decision('approved');
      expect(run.state.stage).toBe('feature');
    });

    it('still stops for a rejection that ends the matter', () => {
      const run = atDesignGate(reworking);
      run.decision('rejected', 'ben');
      expect(run.status).toBe('stopped');
      expect(run.state.end).toEqual({
        reason: 'rejected',
        detail: 'Rejected by ben.',
      });
    });

    it('stops where the gate names no way for it', () => {
      const run = atDesignGate();
      run.decision('rejected', 'ben', 'changes');
      expect(run.status).toBe('stopped');
      expect(run.state.end).toEqual({ reason: 'rejected', detail: 'ben asked for changes.' });
    });

    it('stops when the stage has been entered as often as it may be', () => {
      const run = atDesignGate(reworking);
      run.decision('rejected', 'ben', 'changes');
      run.finish(); // the reworked draft
      run.decision('rejected', 'ben', 'changes');
      expect(run.status).toBe('stopped');
      expect(run.state.end).toEqual({
        reason: 'rework-limit',
        detail: 'Stage "design" was entered 2 times, which is its limit.',
      });
    });
  });

  describe('and a step that fails', () => {
    it('waits for a retry and then runs the step again as a new attempt (RUN-04)', () => {
      const run = new Run();
      run.send({ type: 'start' });
      run.finish({ outcome: 'failed', reason: 'The model endpoint refused the request.' });
      expect(run.status).toBe('failed');
      expect(run.state.failure).toEqual({
        step: 'review',
        reason: 'The model endpoint refused the request.',
      });

      run.send({ type: 'retry' });
      expect(run.status).toBe('awaiting-step');
      expect(run.dispatches).toEqual(['review#1.1', 'review#1.2']);
      run.finish(reviewed('development'));
      expect(run.status).toBe('awaiting-decision');
    });

    it('retries nothing when nothing failed', () => {
      const run = atFirstGate();
      expect(run.send({ type: 'retry' }).ignored).toBe('No step of the run has failed.');
    });

    describe('that a person takes the place of', () => {
      const DECLINED = 'The model declined to answer.';
      const waive = (run: Run, more: Partial<{ step: string; attempt: number }> = {}) =>
        run.send({
          type: 'step-waived',
          stage: run.state.stage,
          round: run.round,
          step: run.state.failure?.step ?? 'review',
          attempt: run.state.attempt,
          by: 'rita',
          note: 'Read the requirement myself: complete.',
          ...more,
        });

      it('goes on to the gate without a result of the review', () => {
        const run = new Run();
        run.send({ type: 'start' });
        run.finish({ outcome: 'failed', reason: DECLINED });

        const waived = waive(run);
        expect(waived.ignored).toBeUndefined();
        expect(run.status).toBe('awaiting-decision');
        expect(run.state.failure).toBeNull();
        expect(openGate(run.template, run.state)?.approval?.channel).toBe('cloud-alm');
        // No verdict and no approach: the route has nothing to end the run by.
        expect(run.state.outputs).toEqual({ review: {} });
        expect(waived.history[0]).toEqual({
          what: 'step.waived',
          stage: 'requirement-review',
          round: 1,
          step: 'review',
          attempt: 1,
          details: {
            by: 'rita',
            note: 'Read the requirement myself: complete.',
            review: 'none by an AI agent',
          },
        });
        // Nothing says that the step succeeded, and nothing was dispatched for it.
        expect(run.whats()).not.toContain('step.succeeded');
        expect(run.dispatches).toEqual(['review#1.1']);
      });

      it('passes a stage whose review reports checks, and records no check as passed (COD-08)', () => {
        const run = atCodeReview();
        expect(run.dispatched.step).toBe('code-review');
        run.finish({ outcome: 'failed', reason: DECLINED });

        const waived = waive(run);
        expect(waived.ignored).toBeUndefined();
        expect(run.state.stage).toBe('system-check');
        expect(run.dispatched.step).toBe('system');
        const whats = waived.history.map((entry) => entry.what);
        expect(whats.slice(0, 2)).toEqual(['step.waived', 'stage.passed']);
        expect(
          run.history.filter((entry) => entry.step === 'code-review').map((entry) => entry.what),
        ).toEqual(['step.dispatched', 'step.failed', 'step.waived']);
      });

      it('forgets what the step returned in an earlier round', () => {
        const run = atCodeReview();
        run.finish({ outcome: 'succeeded', checks: 'blocked', outputs: { verdict: 'rework' } });
        expect(run.state.stage).toBe('implementation');
        run.finish(); // generate
        run.finish({ outcome: 'succeeded', checks: 'passed' }); // offline
        expect(run.state.outputs['code-review']).toEqual({ verdict: 'rework' });
        run.finish({ outcome: 'failed', reason: DECLINED });

        expect(waive(run).ignored).toBeUndefined();
        expect(run.state.outputs['code-review']).toEqual({});
      });

      it('counts the attempts of the next step anew', () => {
        const run = new Run();
        run.send({ type: 'start' });
        run.finish({ outcome: 'failed', reason: 'x' });
        run.send({ type: 'retry' });
        run.finish({ outcome: 'failed', reason: DECLINED });
        expect(run.state.attempt).toBe(2);

        waive(run);
        expect(run.state.attempt).toBe(1);
        expect(run.state.lost).toBe(0);
      });

      it('is taken only for the execution that failed', () => {
        const run = new Run();
        run.send({ type: 'start' });
        const refused = 'The run does not stand at a failure of this execution of this step.';
        // Nothing failed: the step still runs.
        expect(waive(run).ignored).toBe(refused);
        run.finish({ outcome: 'failed', reason: 'x' });
        run.send({ type: 'retry' });
        // A retry runs: the failure the person saw is no longer the state of the run.
        expect(waive(run, { attempt: 1 }).ignored).toBe(refused);
        run.finish({ outcome: 'failed', reason: DECLINED });
        expect(waive(run, { attempt: 1 }).ignored).toBe(refused);
        expect(waive(run, { step: 'other' }).ignored).toBe(refused);
        expect(run.state.failure).not.toBeNull();
        expect(waive(run).ignored).toBeUndefined();
        // And not twice.
        expect(waive(run, { step: 'review', attempt: 2 }).ignored).toBe(refused);
      });

      it('is not taken while the run is paused', () => {
        const run = new Run();
        run.send({ type: 'start' });
        run.finish({ outcome: 'failed', reason: DECLINED });
        run.send({ type: 'pause' });
        expect(waive(run).ignored).toBe('The run is paused. Resume it first.');
        expect(run.state.failure).not.toBeNull();
        run.send({ type: 'resume' });
        expect(waive(run).ignored).toBeUndefined();
      });

      it('is not taken for a step that is no review, or where the template says so', () => {
        const design = atFirstGate();
        design.decision('approved', 'decided in Cloud ALM');
        design.accountable('dana');
        design.finish({ outcome: 'failed', reason: DECLINED });
        expect(waive(design).ignored).toBe(
          'The template does not let a run go on without step "draft": it is no review a person can take the place of.',
        );
        expect(design.status).toBe('failed');

        const strict = new Run(
          changed((template) => {
            (template.stages[0]?.steps?.[0] as { declined?: string }).declined = 'fail';
          }),
        );
        strict.send({ type: 'start' });
        strict.finish({ outcome: 'failed', reason: DECLINED });
        expect(waive(strict).ignored).toContain('The template does not let a run go on');
        expect(strict.status).toBe('failed');
      });
    });

    it('starts a lost execution again by itself, a limited number of times', () => {
      const run = new Run();
      run.send({ type: 'start' });
      for (let attempt = 1; attempt < MAX_AUTOMATIC_ATTEMPTS; attempt += 1) {
        const lost = run.send({ type: 'step-lost', ...at(run.dispatched) });
        expect(lost.effects.map((effect) => effect.type)).toEqual([
          'withdraw-step',
          'dispatch-step',
        ]);
        expect(lost.effects[0]).toMatchObject({ why: 'lost', attempt });
        expect(run.dispatched.attempt).toBe(attempt + 1);
      }
      run.send({ type: 'step-lost', ...at(run.dispatched) });
      expect(run.status).toBe('failed');
      // The reason says what happened and what a person can do.
      expect(run.state.failure?.reason).toBe(
        'The execution was lost 3 times: each time the instance that ran the step gave no sign of life. Retry the step. If it is lost again, a system admin looks at the log of the backend.',
      );
      expect(run.dispatches).toEqual(['review#1.1', 'review#1.2', 'review#1.3']);
    });

    it('counts losses by themselves: a retry by a person uses up none of the restarts', () => {
      const run = new Run();
      run.send({ type: 'start' });
      // Two failures that a person repaired: the third attempt runs.
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        run.finish({ outcome: 'failed', reason: 'The model endpoint refused the request.' });
        run.send({ type: 'retry' });
      }
      expect(run.dispatched.attempt).toBe(3);

      // Its instance dies once. That is the first loss, and the step starts again by itself.
      run.send({ type: 'step-lost', ...at(run.dispatched) });
      expect(run.status).toBe('awaiting-step');
      expect(run.dispatched.attempt).toBe(4);
      expect(run.state.lost).toBe(1);

      run.send({ type: 'step-lost', ...at(run.dispatched) });
      expect(run.status).toBe('awaiting-step');
      run.send({ type: 'step-lost', ...at(run.dispatched) });
      expect(run.status).toBe('failed');
      expect(run.state.failure?.reason).toMatch(/^The execution was lost 3 times: /);

      // A retry starts the count afresh, and so does a step that succeeds.
      run.send({ type: 'retry' });
      expect(run.state.lost).toBe(0);
      run.send({ type: 'step-lost', ...at(run.dispatched) });
      expect(run.state.lost).toBe(1);
      run.finish(reviewed('development'));
      expect(run.state.lost).toBe(0);
    });

    it('counts the losses of a run stored before losses were counted from none', () => {
      const run = new Run();
      run.send({ type: 'start' });
      const { lost: _, ...before } = run.state;
      run.state = before;
      run.send({ type: 'step-lost', ...at(run.dispatched) });
      expect(run.status).toBe('awaiting-step');
      expect(run.state.lost).toBe(1);
    });

    it('fails a step that runs past its time limit, and takes no late result', () => {
      const run = new Run();
      run.send({ type: 'start' });
      const first = at(run.dispatched);
      const overdue = run.send({ type: 'step-overdue', ...first });
      expect(overdue.effects).toEqual([{ type: 'withdraw-step', why: 'overdue', ...first }]);
      expect(run.status).toBe('failed');
      // The reason names the limit and says what a person can do.
      expect(run.state.failure?.reason).toMatch(
        /^The step ran past its time limit of \d+ (second|minute|hour|day)s?\. Retry the step\. If it needs longer, raise limits\.time of the step in the template\.$/,
      );

      const late = run.send({ type: 'step-finished', ...first, result: reviewed('standard') });
      expect(late.ignored).toBeDefined();
      expect(run.status).toBe('failed');
    });
  });

  describe('and events that do not fit (NFR-09)', () => {
    it('takes a result once', () => {
      const run = new Run();
      run.send({ type: 'start' });
      const first = at(run.dispatched);
      run.send({ type: 'step-finished', ...first, result: reviewed('development') });
      const again = run.send({ type: 'step-finished', ...first, result: reviewed('standard') });
      expect(again.ignored).toBe('The run does not wait for this execution of this step.');
      expect(again.effects).toEqual([]);
      expect(run.status).toBe('awaiting-decision');
    });

    it('takes no result for another step, round or attempt', () => {
      const run = new Run();
      run.send({ type: 'start' });
      const right = at(run.dispatched);
      for (const wrong of [
        { ...right, step: 'draft' },
        { ...right, stage: 'design' },
        { ...right, round: 2 },
        { ...right, attempt: 2 },
      ]) {
        const decided = run.send({ type: 'step-finished', ...wrong, result: reviewed('standard') });
        expect(decided.ignored, JSON.stringify(wrong)).toBeDefined();
      }
      expect(run.status).toBe('awaiting-step');
    });

    it('takes no result of the attempt before a retry', () => {
      const run = new Run();
      run.send({ type: 'start' });
      const first = at(run.dispatched);
      run.finish({ outcome: 'failed', reason: 'x' });
      run.send({ type: 'retry' });
      const stale = run.send({ type: 'step-finished', ...first, result: reviewed('standard') });
      expect(stale.ignored).toBeDefined();
      expect(run.status).toBe('awaiting-step');
    });

    it('takes a decision only at the gate it waits at', () => {
      const run = new Run();
      run.send({ type: 'start' });
      expect(run.decision('approved').ignored).toBe(
        'The run does not wait for a decision at this gate.',
      );
      run.finish(reviewed('development'));
      const elsewhere = run.send({
        type: 'decision',
        stage: 'design',
        round: 1,
        outcome: 'approved',
        by: 'x',
        channel: 'test',
      });
      expect(elsewhere.ignored).toBeDefined();
      expect(run.status).toBe('awaiting-decision');
    });

    it('takes nothing after its end', () => {
      const run = atFirstGate();
      run.send({ type: 'cancel' });
      for (const event of [
        { type: 'pause' },
        { type: 'resume' },
        { type: 'retry' },
        { type: 'cancel' },
      ] as const) {
        expect(run.send(event).ignored).toBe('The run has ended.');
      }
      expect(run.decision('approved').ignored).toBe('The run has ended.');
    });
  });

  describe('and its work item changes (RUN-05, RUN-14)', () => {
    const changed = (next: 'continue' | 'return' | 'stop', stage = 'requirement-review') =>
      ({ type: 'item-changed', stage, fields: 'description', next }) as const;
    const started = () => {
      const run = new Run();
      run.send({ type: 'start' });
      return run;
    };

    it('goes on and is marked, returns to the stage, or ends, as the template says', () => {
      const marked = started();
      marked.send(changed('continue'));
      expect(marked.status).toBe('awaiting-step');
      expect(marked.state.outdated).toEqual({
        stage: 'requirement-review',
        fields: 'description',
      });

      marked.send(changed('return'));
      expect(marked.dispatched).toMatchObject({ step: 'review', round: 2 });
      // The stage works from the work item as it is now.
      expect(marked.state.outdated ?? null).toBeNull();

      const ended = started();
      ended.send(changed('stop'));
      expect(ended.status).toBe('stopped');
      expect(ended.state.end?.reason).toBe('work-item');
    });

    it('is not touched before it reached the stage, and returns no more often than it may', () => {
      const run = started();
      expect(run.send(changed('return', 'design')).ignored).toContain('has not reached');
      for (let round = 2; run.status === 'awaiting-step' && round < 20; round += 1) {
        run.send(changed('return'));
      }
      expect(run.state.end?.reason).toBe('rework-limit');
    });

    it('ends with the reason when the work item is gone, also while it is paused', () => {
      const run = started();
      run.send({ type: 'pause' });
      run.send({ type: 'item-gone', why: 'The work item was deleted.' });
      expect(run.state.end).toEqual({ reason: 'work-item', detail: 'The work item was deleted.' });
    });
  });

  describe('and a key that is refused (RUN-16)', () => {
    const held = () => {
      const run = new Run();
      run.send({ type: 'start' });
      run.finish({ outcome: 'failed', reason: 'The key is refused.', heldBy: 'model' });
      return run;
    };

    it('is held as paused, and goes on with the step when the key is taken again', () => {
      const run = held();
      expect(run.status).toBe('paused');
      expect(run.history.at(-1)).toMatchObject({
        what: 'run.held',
        details: { reason: 'The key is refused.', key: 'model' },
      });
      expect(run.send({ type: 'key-taken', key: 'git' }).ignored).toBe(
        'The run is not held for this key.',
      );
      run.send({ type: 'key-taken', key: 'model' });
      expect(run.status).toBe('awaiting-step');
      expect(run.dispatched).toMatchObject({ step: 'review', attempt: 2 });
      expect(run.send({ type: 'key-taken', key: 'model' }).ignored).toBeDefined();
    });

    it('goes on when a person resumes it', () => {
      const run = held();
      run.send({ type: 'resume' });
      expect(run.dispatched).toMatchObject({ step: 'review', attempt: 2 });
    });

    it('stays paused where a person paused it as well, until that person resumes it', () => {
      const run = held();
      run.send({ type: 'pause' });
      expect(run.send({ type: 'key-taken', key: 'model' }).ignored).toBeDefined();
      expect(run.status).toBe('paused');
      run.send({ type: 'resume' });
      expect(run.status).toBe('awaiting-step');
    });
  });

  describe('and its time limits', () => {
    it('marks a gate as overdue once and keeps waiting', () => {
      const run = atFirstGate();
      const event = { type: 'gate-overdue', stage: 'requirement-review', round: 1 } as const;
      run.send(event);
      expect(run.state.overdue).toBe(true);
      expect(run.status).toBe('awaiting-decision');
      expect(run.send(event).ignored).toBe('The gate is already marked as overdue.');
      run.decision('approved');
      expect(run.state.overdue).toBe(false);
    });

    it('marks no gate the run does not wait at', () => {
      const run = new Run();
      run.send({ type: 'start' });
      const decided = run.send({ type: 'gate-overdue', stage: 'requirement-review', round: 1 });
      expect(decided.ignored).toBeDefined();
      expect(run.state.overdue).toBe(false);
    });
  });

  describe('that a developer pauses or cancels (RUN-04)', () => {
    it('takes the result of the running step but starts nothing new while paused', () => {
      const run = atFirstGate();
      run.decision('approved');
      run.accountable('dana');
      run.send({ type: 'pause' });
      expect(run.status).toBe('paused');
      run.finish(); // draft
      expect(run.status).toBe('paused');
      expect(run.state.waiting).toBeNull();

      run.send({ type: 'resume' });
      expect(run.status).toBe('awaiting-decision');
    });

    it('takes a decision while paused and goes on after it is resumed', () => {
      const run = atFirstGate();
      run.send({ type: 'pause' });
      run.decision('approved');
      expect(run.status).toBe('paused');
      expect(run.dispatches).toEqual(['review#1.1']);
      expect(run.effects.some((effect) => effect.type === 'find-accountable')).toBe(false);

      run.send({ type: 'resume' });
      expect(run.status).toBe('awaiting-start');
      expect(run.state.stage).toBe('design');
    });

    it('takes no start of a stage from a person while paused, and says why', () => {
      const run = atFirstGate();
      run.decision('approved');
      run.accountable(null);
      expect(run.status).toBe('awaiting-start');
      run.send({ type: 'pause' });

      const start: RunEvent = { type: 'stage-started', stage: 'design', round: 1, person: 'carl' };
      const refused = run.send(start);
      expect(refused.ignored).toBe('The run is paused. Resume it first.');
      expect(run.state.waiting).toBe('starter');
      expect(run.state.accountable.design).toBeUndefined();

      run.send({ type: 'resume' });
      expect(run.status).toBe('awaiting-start');
      expect(run.send(start).ignored).toBeUndefined();
      expect(run.status).toBe('awaiting-step');
      expect(run.state.accountable.design).toBe('carl');
    });

    it('takes no retry while paused, and says why', () => {
      const run = new Run();
      run.send({ type: 'start' });
      run.finish({ outcome: 'failed', reason: 'The model endpoint refused the request.' });
      run.send({ type: 'pause' });

      expect(run.send({ type: 'retry' }).ignored).toBe('The run is paused. Resume it first.');
      expect(run.state.failure).not.toBeNull();
      expect(run.dispatches).toEqual(['review#1.1']);

      run.send({ type: 'resume' });
      expect(run.status).toBe('failed');
      run.send({ type: 'retry' });
      expect(run.dispatches).toEqual(['review#1.1', 'review#1.2']);
    });

    it('pauses and resumes once', () => {
      const run = atFirstGate();
      expect(run.send({ type: 'resume' }).ignored).toBe('The run is not paused.');
      run.send({ type: 'pause' });
      expect(run.send({ type: 'pause' }).ignored).toBe('The run is already paused.');
    });

    it('withdraws the running step when it is cancelled', () => {
      const run = new Run();
      run.send({ type: 'start' });
      const running = at(run.dispatched);
      const cancelled = run.send({ type: 'cancel' });
      expect(cancelled.effects).toEqual([{ type: 'withdraw-step', why: 'cancelled', ...running }]);
      expect(run.status).toBe('stopped');
      expect(run.state.end).toEqual({ reason: 'cancelled' });
    });

    it('withdraws nothing when it is cancelled at a gate', () => {
      const run = atFirstGate();
      expect(run.send({ type: 'cancel' }).effects).toEqual([]);
      expect(run.status).toBe('stopped');
    });
  });

  it('keeps its rules whatever happens in whatever order', () => {
    // A small generator of pseudo-random numbers, so that a failure can be repeated.
    let seed = 20261130;
    const random = (below: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % below;
    };
    const pick = <T>(values: readonly T[]): T => values[random(values.length)] as T;

    for (let n = 0; n < 400; n += 1) {
      const run = new Run();
      run.send({ type: 'start' });
      for (let turn = 0; turn < 80; turn += 1) {
        const before = run.state;
        const open = run.effects.filter((effect) => effect.type === 'dispatch-step').at(-1);
        const event: RunEvent = pick<() => RunEvent>([
          () => ({
            type: 'step-finished',
            ...at(open as Dispatch),
            result: pick<StepResult>([
              { outcome: 'succeeded', outputs: { approach: pick(['development', 'standard']) } },
              { outcome: 'succeeded', checks: pick(['passed', 'blocked', 'incomplete']) },
              { outcome: 'succeeded' },
              { outcome: 'failed', reason: 'x' },
            ]),
          }),
          () => ({ type: 'step-lost', ...at(open as Dispatch) }),
          () => ({ type: 'step-overdue', ...at(open as Dispatch) }),
          () => ({
            type: 'step-waived',
            ...at(open as Dispatch),
            attempt: pick([run.state.attempt, 1]),
            by: 'someone',
            note: 'reviewed by a person',
          }),
          () => ({
            type: 'decision',
            stage: pick([run.state.stage, 'design']),
            round: pick([run.round, 1]),
            outcome: pick(['approved', 'approved', 'rejected']),
            by: 'someone',
            channel: 'test',
          }),
          () => ({
            type: 'accountable-found',
            stage: run.state.stage,
            round: run.round,
            person: pick(['dana', null]),
          }),
          () => ({ type: 'stage-started', stage: run.state.stage, round: run.round, person: 'c' }),
          () => ({ type: 'gate-overdue', stage: run.state.stage, round: run.round }),
          () => ({ type: 'pause' }),
          () => ({ type: 'resume' }),
          () => ({ type: 'retry' }),
          () => ({ type: pick(['retry', 'retry', 'retry', 'cancel']) }),
        ])();
        const decided = run.send(event);

        // An event that is ignored changes nothing and does nothing.
        if (decided.ignored !== undefined) {
          expect(decided.state).toBe(before);
          expect(decided.effects).toEqual([]);
          expect(decided.history).toEqual([]);
        }
        // A run that has ended stays as it is.
        if (before.end) expect(decided.state).toBe(before);
        // A run waits for one thing at most, and never while it has ended or failed.
        const { state } = run;
        if (state.end || state.failure) expect(state.waiting).toBeNull();
        // It waits for a step exactly when the last dispatched step is still open.
        const dispatched = decided.effects.filter((effect) => effect.type === 'dispatch-step');
        expect(dispatched.length).toBeLessThanOrEqual(1);
        if (dispatched.length === 1) expect(state.waiting).toBe('step');
        // A person takes the place of a failed review only, and then the failure is gone.
        if (event.type === 'step-waived' && decided.ignored === undefined) {
          expect(before.failure?.step).toBe(event.step);
          expect(isAgentReview(currentStep(run.template, before) as Step)).toBe(true);
          expect(state.failure).toBeNull();
          expect(decided.history[0]?.what).toBe('step.waived');
        }
        // No step is recorded as succeeded that did not report so.
        if (event.type !== 'step-finished') {
          expect(decided.history.map((entry) => entry.what)).not.toContain('step.succeeded');
        }
        // A paused run starts nothing.
        if (before.paused && event.type !== 'resume') expect(dispatched).toEqual([]);
        // No stage that others return to is entered more often than it may be.
        expect(state.rounds.implementation ?? 0).toBeLessThanOrEqual(3);
        // The status says what the state says.
        expect(statusOf(state)).not.toBe(state.end ? 'running' : 'completed');
      }
    }
  });
});

function at(dispatch: Dispatch) {
  const { stage, round, step, attempt } = dispatch;
  return { stage, round, step, attempt };
}

describe('the result of a step (AI-02)', () => {
  const review = abapFeature.stages[0]?.steps?.[0] as Step;
  const codeReview = abapFeature.stages[4]?.steps?.[0] as Step;
  const offline = abapFeature.stages[3]?.steps?.[1] as Step;
  const createFeature = abapFeature.stages[2]?.steps?.[0] as Step;
  const results = { 'code-review': { outputs: {}, checks: true } };

  it('is taken when it has what its definition names', () => {
    expect(resultProblem(review, reviewed('development'))).toBeUndefined();
    expect(
      resultProblem(codeReview, { outcome: 'succeeded', checks: 'blocked' }, results),
    ).toBeUndefined();
    expect(resultProblem(offline, { outcome: 'succeeded', checks: 'passed' })).toBeUndefined();
    expect(
      resultProblem(createFeature, { outcome: 'succeeded', outputs: { feature: '6-12' } }),
    ).toBeUndefined();
  });

  it('is not judged when the step failed anyway', () => {
    expect(resultProblem(review, { outcome: 'failed', reason: 'x' })).toBeUndefined();
  });

  it('must have every value of its definition, of the right kind', () => {
    expect(resultProblem(review, { outcome: 'succeeded', outputs: { verdict: 'ready' } })).toBe(
      'The result "approach" is missing.',
    );
    expect(resultProblem(review, reviewed('customizing'))).toBe(
      'The result "approach" is "customizing", which is none of its possible values.',
    );
    expect(
      resultProblem(review, {
        outcome: 'succeeded',
        outputs: { verdict: 'ready', approach: 'standard', confidence: 0.9 },
      }),
    ).toBe('The result "confidence" is not part of "requirement-review".');
  });

  it('must say how the checks went where the step checks (COD-08)', () => {
    expect(resultProblem(offline, { outcome: 'succeeded' })).toBe(
      'The result does not say whether its checks passed.',
    );
    expect(resultProblem(codeReview, { outcome: 'succeeded' }, results)).toBe(
      'The result does not say whether its checks passed.',
    );
  });

  it('says nothing about checks where the step runs none: it could stop the stage', () => {
    expect(
      resultProblem(review, {
        outcome: 'succeeded',
        outputs: { verdict: 'ready', approach: 'development' },
        checks: 'blocked',
      }),
    ).toBe('The result says how checks went, and the step runs none.');
    expect(
      resultProblem(createFeature, {
        outcome: 'succeeded',
        outputs: { feature: '6-12' },
        checks: 'incomplete',
      }),
    ).toBe('The result says how checks went, and the step runs none.');
    // A step that checks says it as before.
    expect(resultProblem(offline, { outcome: 'succeeded', checks: 'blocked' })).toBeUndefined();
  });

  it('must be of a definition that exists', () => {
    const unknown = { ...codeReview, result: 'security-review' };
    expect(resultProblem(unknown, { outcome: 'succeeded', checks: 'passed' })).toBe(
      'No result definition is called "security-review".',
    );
  });

  it('carries only plain values to later steps (RUN-10)', () => {
    const outputs = { feature: { id: 1 } } as unknown as Record<string, string>;
    expect(resultProblem(createFeature, { outcome: 'succeeded', outputs })).toBe(
      'The result "feature" is not a text, a number or yes or no.',
    );
  });
});

describe('what starts a run (TPL-05)', () => {
  const when = { field: 'approvalState', becomes: 'READY_4_APPR' };

  it('is the field reaching the value', () => {
    const transition = { field: 'approvalState', from: null, to: 'READY_4_APPR' };
    expect(conditionMet(when, transition, {})).toBe(true);
  });

  it('is not another field, another value, or the same value again', () => {
    expect(conditionMet(when, { field: 'status', from: null, to: 'READY_4_APPR' }, {})).toBe(false);
    expect(conditionMet(when, { field: 'approvalState', from: null, to: 'APPROVED' }, {})).toBe(
      false,
    );
    expect(
      conditionMet(when, { field: 'approvalState', from: 'READY_4_APPR', to: 'READY_4_APPR' }, {}),
    ).toBe(false);
  });

  it('is a work item that appears with the value', () => {
    const appeared = { field: APPEARED, from: null, to: 'CALMREQU' };
    expect(conditionMet(when, appeared, { approvalState: 'READY_4_APPR' })).toBe(true);
    expect(conditionMet(when, appeared, { approvalState: null })).toBe(false);
    expect(conditionMet(when, appeared, {})).toBe(false);
  });

  it('is a tag that is added, not one that was there', () => {
    const tagged = { field: 'tags', becomes: 'ecf-go' };
    expect(conditionMet(tagged, { field: 'tags', from: ['a'], to: ['a', 'ecf-go'] }, {})).toBe(
      true,
    );
    expect(conditionMet(tagged, { field: 'tags', from: null, to: ['ecf-go'] }, {})).toBe(true);
    expect(conditionMet(tagged, { field: 'tags', from: ['ecf-go'], to: ['b', 'ecf-go'] }, {})).toBe(
      false,
    );
    expect(conditionMet(tagged, { field: 'tags', from: ['ecf-go'], to: ['b'] }, {})).toBe(false);
  });

  it('compares numbers and yes or no as Cloud ALM writes them', () => {
    expect(hasValue(20, '20')).toBe(true);
    expect(hasValue(true, 'true')).toBe(true);
    expect(hasValue(null, 'null')).toBe(false);
    expect(hasValue(undefined, 'undefined')).toBe(false);
  });
});
