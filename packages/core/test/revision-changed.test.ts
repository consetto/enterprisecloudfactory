import { describe, expect, it } from 'vitest';
import {
  decide,
  type Effect,
  initialState,
  type RunEvent,
  type RunState,
  type StepResult,
  statusOf,
  type Template,
} from '../src/index.ts';

/** The process for a change a person writes: review, then approval in the pull request. */
const template: Template = {
  schema: 'ecf/template/v1',
  id: 'code-review',
  name: 'Code review',
  start: { workItem: 'requirement', when: { field: 'tags', becomes: 'review' } },
  stages: [
    {
      id: 'review',
      maxRounds: 3,
      steps: [
        {
          id: 'code-review',
          type: 'agent',
          mode: 'review',
          runs: 'backend',
          role: 'roles/reviewer.md',
          result: 'code-review',
          limits: { time: '20m', cost: 3 },
        },
      ],
      gate: { onReject: { returnTo: 'review', after: 'commit' } },
    },
    {
      id: 'system-check',
      steps: [{ id: 'system', type: 'check', checks: ['syntax'], target: 'sandbox' }],
      gate: { onReject: 'stop' },
    },
    { id: 'approval', gate: { approval: { channel: 'pull-request', by: 'Reviewer' } } },
  ],
};

class Run {
  state: RunState = initialState(template);
  effects: Effect[] = [];
  what: string[] = [];

  send(event: RunEvent) {
    const decided = decide(template, this.state, event);
    this.state = decided.state;
    this.effects.push(...decided.effects);
    this.what.push(...decided.history.map((entry) => entry.what));
    return decided;
  }

  finish(result: StepResult) {
    const last = this.effects.filter((effect) => effect.type === 'dispatch-step').at(-1);
    if (!last) throw new Error('nothing was dispatched');
    return this.send({
      type: 'step-finished',
      stage: last.stage,
      round: last.round,
      step: last.step,
      attempt: last.attempt,
      result,
    });
  }

  get status() {
    return statusOf(this.state);
  }
}

const reviewed = (checks: 'passed' | 'blocked' | 'incomplete'): StepResult => ({
  outcome: 'succeeded',
  outputs: { verdict: checks === 'passed' ? 'pass' : 'changes-needed' },
  checks,
});
const commit = (run: Run, id = 'c2') =>
  run.send({ type: 'revision-changed', stage: 'review', commit: id });

function started(): Run {
  const run = new Run();
  run.send({ type: 'start' });
  return run;
}

describe('a commit that follows the reviewed one (GOV-12, D48)', () => {
  it('sends a run that waits for the approval back to the review', () => {
    const run = started();
    run.finish(reviewed('passed'));
    run.finish({ outcome: 'succeeded', checks: 'passed' });
    expect(run.status).toBe('awaiting-decision');

    expect(commit(run).ignored).toBeUndefined();
    expect(run.state).toMatchObject({ stage: 'review', waiting: 'step', rounds: { review: 2 } });
    expect(run.what.slice(-3)).toEqual([
      'run.revision-changed',
      'stage.entered',
      'step.dispatched',
    ]);
  });

  it('withdraws a step of a later stage that works on the old revision', () => {
    const run = started();
    run.finish(reviewed('passed'));
    expect(run.state).toMatchObject({ stage: 'system-check', waiting: 'step' });
    commit(run);
    expect(run.effects.filter((effect) => effect.type === 'withdraw-step')).toEqual([
      {
        type: 'withdraw-step',
        why: 'superseded',
        stage: 'system-check',
        round: 1,
        step: 'system',
        attempt: 1,
      },
    ]);
    expect(run.state).toMatchObject({ stage: 'review', waiting: 'step' });
    // What the withdrawn step returns no longer counts.
    expect(
      run.send({
        type: 'step-finished',
        stage: 'system-check',
        round: 1,
        step: 'system',
        attempt: 1,
        result: { outcome: 'succeeded', checks: 'passed' },
      }).ignored,
    ).toBe('The run does not wait for this execution of this step.');
  });

  it('changes nothing while the review is still at its steps: it comes again', () => {
    const run = started();
    expect(commit(run).ignored).toBe('The stage is still at its steps.');
    expect(run.state).toMatchObject({ stage: 'review', waiting: 'step', rounds: { review: 1 } });
  });

  it('ends the run when the review was entered as often as it may be', () => {
    const run = started();
    for (const id of ['c2', 'c3']) {
      run.finish(reviewed('passed'));
      commit(run, id);
    }
    run.finish(reviewed('passed'));
    expect(run.state.rounds.review).toBe(3);
    commit(run, 'c4');
    expect(run.status).toBe('stopped');
    expect(run.state.end).toEqual({
      reason: 'rework-limit',
      detail: 'Stage "review" was entered 3 times, which is its limit.',
    });
  });

  it('is not for a run that has ended, or a stage the template does not have', () => {
    const run = started();
    run.finish(reviewed('passed'));
    expect(run.send({ type: 'revision-changed', stage: 'nowhere', commit: 'c2' }).ignored).toBe(
      'The template has no stage "nowhere".',
    );
    run.send({ type: 'cancel' });
    expect(commit(run).ignored).toBe('The run has ended.');
  });
});

describe('a rejected stage that returns after a commit', () => {
  it('waits for the commit instead of judging the same revision again', () => {
    const run = started();
    run.finish(reviewed('blocked'));
    expect(run.status).toBe('awaiting-change');
    expect(run.state).toMatchObject({ stage: 'review', waiting: 'revision', returning: 'review' });
    expect(run.effects.filter((effect) => effect.type === 'dispatch-step')).toHaveLength(1);
    expect(run.what.slice(-2)).toEqual(['step.succeeded', 'stage.rejected']);

    commit(run);
    expect(run.state).toMatchObject({
      stage: 'review',
      waiting: 'step',
      returning: null,
      rounds: { review: 2 },
    });
    expect(run.effects.filter((effect) => effect.type === 'dispatch-step')).toHaveLength(2);
  });

  it('does the same for a review that did not see all of the change', () => {
    const run = started();
    run.finish(reviewed('incomplete'));
    expect(run.status).toBe('awaiting-change');
  });

  it('ends the run at once when the stage may not be entered again', () => {
    const run = started();
    run.finish(reviewed('blocked'));
    commit(run, 'c2');
    run.finish(reviewed('blocked'));
    commit(run, 'c3');
    run.finish(reviewed('blocked'));
    expect(run.state.end?.reason).toBe('rework-limit');
  });

  it('can be cancelled while it waits, and survives a pause', () => {
    const run = started();
    run.finish(reviewed('blocked'));
    run.send({ type: 'pause' });
    run.send({ type: 'resume' });
    expect(run.status).toBe('awaiting-change');
    run.send({ type: 'cancel' });
    expect(run.state).toMatchObject({
      waiting: null,
      returning: null,
      end: { reason: 'cancelled' },
    });
  });
});
