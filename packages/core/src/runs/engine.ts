/**
 * The run engine: what a run does next (requirements 7.3; architecture, section 7.1).
 *
 * The engine is a function. It takes the template, the state of a run and one thing that
 * happened, and returns the new state, what has to be done now, and what is to be noted in the
 * history of the run. It reads no clock, calls nothing and stores nothing: the backend does that
 * around it, in one transaction per event. This is what makes a run survive a restart: between
 * two events a run is only its stored state.
 *
 * A run is always at one place: a stage, and within it entering, at a step, at the route, at the
 * gate, or leaving. It moves on by itself until it needs something from outside: a person to
 * start the stage, the result of a step, or a decision at the gate.
 */
import {
  continuesWithoutReview,
  durationMs,
  type Gate,
  type OutputValue,
  type Stage,
  type Step,
  stageOf,
  stepTimeLimitMs,
  type Template,
} from '../templates/model.ts';
import { maxRoundsOf } from '../templates/validate.ts';

/**
 * How often in a row the execution of a step may be lost before a person has to look: the step
 * is started again by itself after every loss but the last of these.
 */
export const MAX_AUTOMATIC_ATTEMPTS = 3;

/** Why a paused run takes no start of a stage and no retry from a person. */
const PAUSED = 'The run is paused. Resume it first.';

/** Why a step failed whose execution was lost as often as it may be. */
function lostReason(times: number): string {
  return `The execution was lost ${times} times: each time the instance that ran the step gave no sign of life. Retry the step. If it is lost again, a system admin looks at the log of the backend.`;
}

/** A time limit for people: `90 seconds`, `30 minutes`, `4 hours`, `2 days`. */
function spelled(milliseconds: number): string {
  const units: [number, string][] = [
    [86_400_000, 'day'],
    [3_600_000, 'hour'],
    [60_000, 'minute'],
    [1000, 'second'],
  ];
  for (const [size, name] of units) {
    if (milliseconds >= size && milliseconds % size === 0) {
      const count = milliseconds / size;
      return `${count} ${name}${count === 1 ? '' : 's'}`;
    }
  }
  return `${milliseconds} ms`;
}

/** Why a step failed that ran past its time limit, and what a person can do about it. */
function overdueReason(limitMs: number | undefined): string {
  const limit = limitMs === undefined ? '' : ` of ${spelled(limitMs)}`;
  return `The step ran past its time limit${limit}. Retry the step. If it needs longer, raise limits.time of the step in the template.`;
}

export type Phase = 'enter' | 'steps' | 'route' | 'gate' | 'leave';

/** What a run waits for from outside. */
export type Waiting = 'starter' | 'step' | 'decision' | 'revision';

/**
 * Why a run ended. The first two are a good end. `work-item`: for something that happened to its
 * work item, which the detail names (RUN-05, RUN-14).
 */
export type EndReason =
  | 'completed'
  | 'handed-over'
  | 'rejected'
  | 'rework-limit'
  | 'cancelled'
  | 'work-item';

export type RunStatus =
  | 'running'
  | 'awaiting-start'
  | 'awaiting-step'
  | 'awaiting-decision'
  | 'awaiting-change'
  | 'failed'
  | 'paused'
  | 'completed'
  | 'stopped';

export interface RunState {
  /** The stage the run is in, or the one it ended in. */
  readonly stage: string;
  readonly phase: Phase;
  /** The position of the current step in its stage. */
  readonly stepIndex: number;
  /** The attempt of the current step, from 1. */
  readonly attempt: number;
  /**
   * How often in a row the execution of the current step was lost, since the step was last
   * started by something else than a loss. Attempts count retries by a person as well; this
   * does not. Missing in the stored state of runs from before this existed.
   */
  readonly lost?: number;
  /** How often each stage was entered. */
  readonly rounds: Readonly<Record<string, number>>;
  readonly waiting: Waiting | null;
  readonly paused: boolean;
  /** The step that failed and waits for a retry. */
  readonly failure: {
    readonly step: string;
    readonly reason: string;
    /**
     * The key a connection refused, when the step failed for that (RUN-16). The run is held
     * then, and shown as paused: it goes on when the key is taken again, or a person resumes it.
     */
    readonly heldBy?: string;
  } | null;
  /**
   * The stage the run returns to once a commit follows the one that was rejected, while it waits
   * for that commit. Missing in the stored state of runs from before this existed.
   */
  readonly returning?: string | null;
  /** Whether the time limit of the open gate has passed. */
  readonly overdue: boolean;
  /**
   * The stage whose result no longer holds because the work item changed, and the fields that
   * changed (RUN-05). Gone when the stage is entered again.
   */
  readonly outdated?: { readonly stage: string; readonly fields: string } | null;
  /** The accountable person per stage (GOV-04). */
  readonly accountable: Readonly<Record<string, string>>;
  /** The run context: what each step returned for later steps, by step id (RUN-10). */
  readonly outputs: Readonly<Record<string, Readonly<Record<string, OutputValue>>>>;
  readonly end: { readonly reason: EndReason; readonly detail?: string } | null;
}

/** The result of one execution of a step. */
export type StepResult =
  | {
      readonly outcome: 'succeeded';
      readonly outputs?: Readonly<Record<string, OutputValue>>;
      /**
       * For steps that check: whether everything ran and nothing blocks. `incomplete` is never
       * read as passed (COD-08).
       */
      readonly checks?: 'passed' | 'blocked' | 'incomplete';
      /** One line for people. */
      readonly summary?: string;
    }
  | {
      readonly outcome: 'failed';
      readonly reason: string;
      /** The name of the key that was refused, when that is why the step failed (RUN-16). */
      readonly heldBy?: string;
    };

interface AtStep {
  readonly stage: string;
  readonly round: number;
  readonly step: string;
  readonly attempt: number;
}

interface AtStage {
  readonly stage: string;
  readonly round: number;
}

/** Something that happened to a run. */
export type RunEvent =
  | { readonly type: 'start' }
  /** The answer to `find-accountable`: the assignee who may answer for the stage, or nobody. */
  | ({ readonly type: 'accountable-found'; readonly person: string | null } & AtStage)
  /** A person with the role the stage names started it and answers for it. */
  | ({ readonly type: 'stage-started'; readonly person: string } & AtStage)
  | ({ readonly type: 'step-finished'; readonly result: StepResult } & AtStep)
  /** The execution of the step vanished, for example with the instance that ran it. */
  | ({ readonly type: 'step-lost' } & AtStep)
  /** The step ran past its time limit. */
  | ({ readonly type: 'step-overdue' } & AtStep)
  /**
   * A person takes the place of a review that failed because every model declined it: the run
   * goes on without the result of the step. The caller has made sure of why the step failed;
   * the engine, that the run stands at that failure and that the template allows it.
   */
  | ({
      readonly type: 'step-waived';
      readonly by: string;
      /** What the person reviewed and found, in their words. */
      readonly note: string;
    } & AtStep)
  | ({
      readonly type: 'decision';
      readonly outcome: 'approved' | 'rejected';
      /**
       * For a rejection: the reviewer asks for changes to what was reviewed. The gate may send
       * such a one elsewhere than a rejection that ends the matter (`onChangeRequest`).
       */
      readonly asks?: 'changes';
      readonly by: string;
      /**
       * What happened, as a sentence, where the channel names no person who rejected: a pull
       * request that was closed, a status in Cloud ALM.
       */
      readonly why?: string;
      readonly channel: string;
    } & AtStage)
  | ({ readonly type: 'gate-overdue' } & AtStage)
  /**
   * The revision a stage judged is no longer the one the run is about: a commit followed it
   * (GOV-12, D48). A run that has left the steps of that stage returns to it.
   */
  | { readonly type: 'revision-changed'; readonly stage: string; readonly commit: string }
  | { readonly type: 'pause' }
  | { readonly type: 'resume' }
  /** A connection takes the key again that a run was held for. */
  | { readonly type: 'key-taken'; readonly key: string }
  /** The work item changed in fields that outdate what a stage found. The template says what follows. */
  | {
      readonly type: 'item-changed';
      readonly stage: string;
      /** The names of the fields, for people. */
      readonly fields: string;
      readonly next: 'continue' | 'return' | 'stop';
    }
  /** The work item is no longer there for the run. `why` is a sentence. */
  | { readonly type: 'item-gone'; readonly why: string }
  | { readonly type: 'cancel' }
  | { readonly type: 'retry' };

/** What the backend has to do now. */
export type Effect =
  | ({ readonly type: 'find-accountable'; readonly role: string } & AtStage)
  | ({
      readonly type: 'dispatch-step';
      readonly timeLimitMs: number;
      readonly accountable: string | null;
    } & AtStep)
  /** The execution no longer counts: whatever it returns is not used. */
  | ({
      readonly type: 'withdraw-step';
      readonly why: 'cancelled' | 'lost' | 'overdue' | 'superseded';
    } & AtStep);

/** A line in the history of a run (RUN-03). */
export interface HistoryEntry {
  readonly what:
    | 'run.started'
    | 'run.paused'
    | 'run.held'
    | 'run.resumed'
    | 'run.retried'
    | 'run.revision-changed'
    | 'run.item-changed'
    | 'run.ended'
    | 'stage.entered'
    | 'stage.awaiting-start'
    | 'stage.started'
    | 'stage.passed'
    | 'stage.rejected'
    | 'step.dispatched'
    | 'step.succeeded'
    | 'step.failed'
    | 'step.lost'
    | 'step.waived'
    | 'gate.opened'
    | 'gate.decided'
    | 'gate.overdue';
  readonly stage?: string;
  readonly round?: number;
  readonly step?: string;
  readonly attempt?: number;
  readonly details?: Readonly<Record<string, string | number | boolean | null>>;
}

export interface Decided {
  readonly state: RunState;
  readonly effects: readonly Effect[];
  readonly history: readonly HistoryEntry[];
  /** Why the event changed nothing, when it did not. */
  readonly ignored?: string;
}

/** The status people see, derived from the state. */
export function statusOf(state: RunState): RunStatus {
  if (state.end) {
    return state.end.reason === 'completed' || state.end.reason === 'handed-over'
      ? 'completed'
      : 'stopped';
  }
  if (state.paused || state.failure?.heldBy !== undefined) return 'paused';
  if (state.failure) return 'failed';
  if (state.waiting === 'starter') return 'awaiting-start';
  if (state.waiting === 'step') return 'awaiting-step';
  if (state.waiting === 'decision') return 'awaiting-decision';
  if (state.waiting === 'revision') return 'awaiting-change';
  return 'running';
}

/** The step a run is at, when it is at one. */
export function currentStep(template: Template, state: RunState): Step | undefined {
  if (state.end || state.phase !== 'steps') return undefined;
  return stageOf(template, state.stage).steps?.[state.stepIndex];
}

/** The gate a run waits at, when it waits at one. */
export function openGate(template: Template, state: RunState): Gate | undefined {
  if (state.end || state.waiting !== 'decision') return undefined;
  return stageOf(template, state.stage).gate;
}

class Move {
  state: RunState;
  readonly effects: Effect[] = [];
  readonly history: HistoryEntry[] = [];
  private readonly template: Template;

  constructor(template: Template, state: RunState) {
    this.template = template;
    this.state = state;
  }

  get stage(): Stage {
    return stageOf(this.template, this.state.stage);
  }

  get round(): number {
    return this.state.rounds[this.state.stage] ?? 0;
  }

  private set(change: Partial<RunState>): void {
    this.state = { ...this.state, ...change };
  }

  note(
    what: HistoryEntry['what'],
    more: Omit<HistoryEntry, 'what' | 'stage' | 'round'> = {},
  ): void {
    this.history.push({ what, stage: this.state.stage, round: this.round, ...more });
  }

  enter(stageId: string): void {
    const round = (this.state.rounds[stageId] ?? 0) + 1;
    this.set({
      stage: stageId,
      phase: 'enter',
      stepIndex: 0,
      attempt: 1,
      lost: 0,
      rounds: { ...this.state.rounds, [stageId]: round },
      waiting: null,
      returning: null,
      failure: null,
      overdue: false,
      ...(this.state.outdated?.stage === stageId ? { outdated: null } : {}),
    });
    this.note('stage.entered');
  }

  end(reason: EndReason, detail?: string): void {
    this.set({
      waiting: null,
      returning: null,
      failure: null,
      overdue: false,
      end: detail === undefined ? { reason } : { reason, detail },
    });
    this.note('run.ended', { details: { reason, detail: detail ?? null } });
  }

  /**
   * The stage did not pass: its gate says where the run goes.
   *
   * @param asks `changes` when a reviewer asked for changes: the gate may name a way of its own
   *   for that.
   */
  reject(why: string, asks?: 'changes'): void {
    const gate = this.stage.gate;
    const onReject =
      (asks === 'changes' ? gate?.onChangeRequest : undefined) ?? gate?.onReject ?? 'stop';
    if (onReject === 'stop') {
      this.note('stage.rejected', { details: { why, next: 'stop' } });
      this.end('rejected', why);
      return;
    }
    const target = stageOf(this.template, onReject.returnTo);
    const afterCommit = 'after' in onReject && onReject.after === 'commit';
    this.note('stage.rejected', {
      details: { why, next: target.id, ...(afterCommit ? { after: 'commit' } : {}) },
    });
    const entered = this.state.rounds[target.id] ?? 0;
    if (entered >= maxRoundsOf(target)) {
      this.end(
        'rework-limit',
        `Stage "${target.id}" was entered ${entered} times, which is its limit.`,
      );
      return;
    }
    if (afterCommit) {
      // Judging the same revision again would find the same. The run waits for another one.
      this.set({ waiting: 'revision', returning: target.id, failure: null, overdue: false });
      return;
    }
    this.enter(target.id);
  }

  /** Takes back the execution the run waits for, when it waits for one. */
  withdraw(why: 'cancelled' | 'superseded'): void {
    const step = currentStep(this.template, this.state);
    if (this.state.waiting !== 'step' || !step) return;
    this.effects.push({
      type: 'withdraw-step',
      why,
      stage: this.state.stage,
      round: this.round,
      step: step.id,
      attempt: this.state.attempt,
    });
  }

  /** Enters a stage once more, or ends the run when the stage was entered as often as it may be. */
  enterAgain(target: Stage): void {
    const entered = this.state.rounds[target.id] ?? 0;
    if (entered >= maxRoundsOf(target)) {
      this.end(
        'rework-limit',
        `Stage "${target.id}" was entered ${entered} times, which is its limit.`,
      );
      return;
    }
    this.enter(target.id);
  }

  dispatch(step: Step): void {
    const at = {
      stage: this.state.stage,
      round: this.round,
      step: step.id,
      attempt: this.state.attempt,
    };
    this.effects.push({
      type: 'dispatch-step',
      ...at,
      timeLimitMs: stepTimeLimitMs(step),
      accountable: this.state.accountable[this.state.stage] ?? null,
    });
    this.set({ waiting: 'step' });
    this.note('step.dispatched', { step: step.id, attempt: this.state.attempt });
  }

  /** Moves on until the run needs something from outside, or has ended. */
  advance(): void {
    for (;;) {
      const { state } = this;
      if (state.end || state.paused || state.failure || state.waiting !== null) return;
      const stage = this.stage;
      switch (state.phase) {
        case 'enter': {
          if (stage.accountable && state.accountable[stage.id] === undefined) {
            this.effects.push({
              type: 'find-accountable',
              stage: stage.id,
              round: this.round,
              role: stage.accountable.role,
            });
            this.set({ waiting: 'starter' });
            break;
          }
          this.set({ phase: 'steps', stepIndex: 0, attempt: 1 });
          break;
        }
        case 'steps': {
          const step = stage.steps?.[state.stepIndex];
          if (step) this.dispatch(step);
          else this.set({ phase: 'route' });
          break;
        }
        case 'route': {
          const route = stage.route;
          if (route) {
            const resultOf = (by: string) => {
              const [stepId = '', output = ''] = by.split('.');
              return state.outputs[stepId]?.[output];
            };
            const value = resultOf(route.by);
            const second = route.and === undefined ? undefined : resultOf(route.and.by);
            const alsoHolds =
              route.and === undefined ||
              (typeof second === 'string' && route.and.in.includes(second));
            if (typeof value === 'string' && route.end.includes(value) && alsoHolds) {
              this.note('stage.passed');
              this.end(
                'handed-over',
                route.and === undefined
                  ? `${route.by} is "${value}".`
                  : `${route.by} is "${value}" and ${route.and.by} is "${second}".`,
              );
              break;
            }
          }
          this.set({ phase: 'gate' });
          break;
        }
        case 'gate': {
          const approval = stage.gate?.approval;
          if (approval) {
            const limit =
              stage.gate?.timeLimit === undefined ? undefined : durationMs(stage.gate.timeLimit);
            this.set({ waiting: 'decision' });
            this.note('gate.opened', {
              details: { channel: approval.channel, timeLimitMs: limit ?? null },
            });
            break;
          }
          this.set({ phase: 'leave' });
          break;
        }
        case 'leave': {
          this.note('stage.passed');
          const index = this.template.stages.findIndex((candidate) => candidate.id === stage.id);
          const next = this.template.stages[index + 1];
          if (!next) {
            this.end('completed');
            break;
          }
          // A stage on the way down is entered again with every return to a stage before it.
          // Where the template gives it a limit of its own, that limit holds here as well.
          const entered = this.state.rounds[next.id] ?? 0;
          if (next.maxRounds !== undefined && entered >= next.maxRounds) {
            this.end(
              'rework-limit',
              `Stage "${next.id}" was entered ${entered} times, which is its limit.`,
            );
            break;
          }
          this.enter(next.id);
          break;
        }
      }
    }
  }
}

function placeOf(at: AtStep): AtStep {
  return { stage: at.stage, round: at.round, step: at.step, attempt: at.attempt };
}

/** The state of a run that has not started. `decide` with `start` turns it into a real one. */
export function initialState(template: Template): RunState {
  const first = template.stages[0];
  if (!first) throw new RangeError(`template ${template.id} has no stage`);
  return {
    stage: first.id,
    phase: 'enter',
    stepIndex: 0,
    attempt: 1,
    lost: 0,
    rounds: {},
    waiting: null,
    returning: null,
    paused: false,
    failure: null,
    overdue: false,
    accountable: {},
    outputs: {},
    end: null,
  };
}

/**
 * What a run does when something happens.
 *
 * An event that does not fit the place the run is at changes nothing and says why. That is how a
 * result that arrives twice, late, or for an attempt that no longer counts stays without effect.
 */
export function decide(template: Template, state: RunState, event: RunEvent): Decided {
  const move = new Move(template, state);
  const ignored = (why: string): Decided => ({ state, effects: [], history: [], ignored: why });
  const done = (): Decided => ({ state: move.state, effects: move.effects, history: move.history });

  if (event.type === 'start') {
    if (Object.keys(state.rounds).length > 0) return ignored('The run has already started.');
    move.history.push({ what: 'run.started' });
    move.enter(state.stage);
    move.advance();
    return done();
  }
  if (state.end) return ignored('The run has ended.');

  const here = (at: AtStage) => at.stage === state.stage && at.round === move.round;
  const atStep = (at: AtStep) => {
    const step = currentStep(template, state);
    return (
      state.waiting === 'step' && here(at) && step?.id === at.step && at.attempt === state.attempt
    );
  };

  switch (event.type) {
    case 'accountable-found':
    case 'stage-started': {
      if (state.waiting !== 'starter' || !here(event)) {
        return ignored('The run does not wait for someone to start this stage.');
      }
      // A person who starts a stage expects it to start. A paused run starts nothing.
      if (event.type === 'stage-started' && state.paused) return ignored(PAUSED);
      if (event.person === null) {
        move.note('stage.awaiting-start', {
          details: { role: move.stage.accountable?.role ?? null },
        });
        return done();
      }
      move.state = {
        ...move.state,
        waiting: null,
        accountable: { ...state.accountable, [state.stage]: event.person },
      };
      move.note('stage.started', {
        details: {
          accountable: event.person,
          how: event.type === 'stage-started' ? 'started by this person' : 'assignee',
        },
      });
      move.advance();
      return done();
    }

    case 'step-finished': {
      if (!atStep(event)) return ignored('The run does not wait for this execution of this step.');
      const at = { step: event.step, attempt: event.attempt };
      if (event.result.outcome === 'failed') {
        move.state = {
          ...move.state,
          waiting: null,
          failure: {
            step: event.step,
            reason: event.result.reason,
            ...(event.result.heldBy === undefined ? {} : { heldBy: event.result.heldBy }),
          },
        };
        const { reason, heldBy } = event.result;
        move.note(heldBy === undefined ? 'step.failed' : 'run.held', {
          ...at,
          details: { reason, ...(heldBy === undefined ? {} : { key: heldBy }) },
        });
        return done();
      }
      const { outputs, checks, summary } = event.result;
      move.state = {
        ...move.state,
        waiting: null,
        outputs: { ...state.outputs, [event.step]: { ...outputs } },
      };
      move.note('step.succeeded', {
        ...at,
        details: { checks: checks ?? null, summary: summary ?? null },
      });
      if (checks !== undefined && checks !== 'passed') {
        move.reject(
          checks === 'blocked'
            ? `Step "${event.step}" has findings that block.`
            : `Step "${event.step}" could not run all of its checks.`,
        );
      } else {
        move.state = { ...move.state, stepIndex: state.stepIndex + 1, attempt: 1, lost: 0 };
      }
      move.advance();
      return done();
    }

    case 'step-lost': {
      if (!atStep(event)) return ignored('The run does not wait for this execution of this step.');
      const at = { step: event.step, attempt: event.attempt };
      move.effects.push({ type: 'withdraw-step', why: 'lost', ...placeOf(event) });
      move.note('step.lost', at);
      // Losses are counted by themselves: an attempt can also be a retry by a person.
      const lost = (state.lost ?? 0) + 1;
      if (lost >= MAX_AUTOMATIC_ATTEMPTS) {
        const reason = lostReason(lost);
        move.state = { ...move.state, waiting: null, lost, failure: { step: event.step, reason } };
        move.note('step.failed', { ...at, details: { reason } });
        return done();
      }
      move.state = { ...move.state, waiting: null, attempt: state.attempt + 1, lost };
      move.advance();
      return done();
    }

    case 'step-waived': {
      const step = currentStep(template, state);
      if (
        !state.failure ||
        state.failure.step !== event.step ||
        step?.id !== event.step ||
        !here(event) ||
        event.attempt !== state.attempt
      ) {
        return ignored('The run does not stand at a failure of this execution of this step.');
      }
      // A person who continues a run expects it to go on. A paused run starts nothing.
      if (state.paused) return ignored(PAUSED);
      if (!continuesWithoutReview(step)) {
        return ignored(
          `The template does not let a run go on without step "${event.step}": it is no review a person can take the place of.`,
        );
      }
      // The step returned nothing: not what it returned in an earlier round either, which a
      // route would otherwise read as the result of this one. No check is recorded as passed
      // (COD-08): the stage goes on because a person said so, and the history says who.
      move.state = {
        ...move.state,
        failure: null,
        outputs: { ...state.outputs, [event.step]: {} },
        stepIndex: state.stepIndex + 1,
        attempt: 1,
        lost: 0,
      };
      move.note('step.waived', {
        step: event.step,
        attempt: event.attempt,
        details: { by: event.by, note: event.note, review: 'none by an AI agent' },
      });
      move.advance();
      return done();
    }

    case 'step-overdue': {
      if (!atStep(event)) return ignored('The run does not wait for this execution of this step.');
      const step = currentStep(template, state);
      const reason = overdueReason(step ? stepTimeLimitMs(step) : undefined);
      move.effects.push({ type: 'withdraw-step', why: 'overdue', ...placeOf(event) });
      move.state = { ...move.state, waiting: null, failure: { step: event.step, reason } };
      move.note('step.failed', { step: event.step, attempt: event.attempt, details: { reason } });
      return done();
    }

    case 'decision': {
      if (state.waiting !== 'decision' || !here(event)) {
        return ignored('The run does not wait for a decision at this gate.');
      }
      const asked = event.outcome === 'rejected' && event.asks === 'changes';
      move.note('gate.decided', {
        details: {
          outcome: event.outcome,
          by: event.by,
          channel: event.channel,
          ...(asked ? { asks: 'changes' } : {}),
        },
      });
      move.state = { ...move.state, waiting: null, overdue: false };
      if (event.outcome === 'approved') move.state = { ...move.state, phase: 'leave' };
      else if (asked) move.reject(`${event.by} asked for changes.`, 'changes');
      else move.reject(event.why ?? `Rejected by ${event.by}.`);
      move.advance();
      return done();
    }

    case 'gate-overdue': {
      if (state.waiting !== 'decision' || !here(event)) {
        return ignored('The run does not wait for a decision at this gate.');
      }
      if (state.overdue) return ignored('The gate is already marked as overdue.');
      move.state = { ...move.state, overdue: true };
      move.note('gate.overdue');
      return done();
    }

    case 'revision-changed': {
      if (state.waiting === 'revision' && state.returning) {
        // The commit the run waited for.
        move.note('run.revision-changed', {
          details: { commit: event.commit, next: state.returning },
        });
        move.enter(state.returning);
        move.advance();
        return done();
      }
      const order = template.stages.map((stage) => stage.id);
      const judged = order.indexOf(event.stage);
      const at = order.indexOf(state.stage);
      if (judged < 0) return ignored(`The template has no stage "${event.stage}".`);
      if (at < judged) return ignored('The run has not reached the stage that judges revisions.');
      if (at === judged && (state.phase === 'enter' || state.phase === 'steps')) {
        // The stage has not judged yet, or judges now: it sees the change by itself, or the
        // event comes again once its steps are through.
        return ignored('The stage is still at its steps.');
      }
      move.withdraw('superseded');
      const target = stageOf(template, event.stage);
      move.note('run.revision-changed', { details: { commit: event.commit, next: target.id } });
      move.enterAgain(target);
      move.advance();
      return done();
    }

    case 'item-changed': {
      const order = template.stages.map((stage) => stage.id);
      const judged = order.indexOf(event.stage);
      const at = order.indexOf(state.stage);
      if (judged < 0) return ignored(`The template has no stage "${event.stage}".`);
      if (at < judged || (at === judged && state.phase === 'enter')) {
        return ignored('The run has not reached the stage that works from it.');
      }
      if (at === judged && state.failure) {
        return ignored('The step that failed reads the work item anew when it is retried.');
      }
      if (event.next !== 'continue') move.withdraw('superseded');
      move.note('run.item-changed', {
        details: { fields: event.fields, outdates: event.stage, next: event.next },
      });
      if (event.next === 'continue') {
        move.state = { ...move.state, outdated: { stage: event.stage, fields: event.fields } };
        return done();
      }
      if (event.next === 'stop') {
        move.end(
          'work-item',
          `The work item changed after the stage "${event.stage}" had worked from it: ${event.fields}.`,
        );
        return done();
      }
      move.enterAgain(stageOf(template, event.stage));
      move.advance();
      return done();
    }

    case 'item-gone': {
      move.withdraw('cancelled');
      move.end('work-item', event.why);
      return done();
    }

    case 'pause': {
      if (state.paused) return ignored('The run is already paused.');
      move.state = { ...move.state, paused: true };
      move.note('run.paused');
      return done();
    }

    case 'key-taken':
    case 'resume': {
      const held = state.failure?.heldBy;
      if (event.type === 'key-taken' && (state.paused || held !== event.key)) {
        return ignored('The run is not held for this key.');
      }
      if (!state.paused && held === undefined) return ignored('The run is not paused.');
      move.state = {
        ...move.state,
        paused: false,
        // The step that was held is started again. Any other failure stays as it is.
        ...(held === undefined ? {} : { failure: null, attempt: state.attempt + 1, lost: 0 }),
      };
      move.note('run.resumed');
      move.advance();
      return done();
    }

    case 'retry': {
      if (!state.failure) return ignored('No step of the run has failed.');
      // A person who retries a step expects it to run. A paused run starts nothing.
      if (state.paused) return ignored(PAUSED);
      move.state = { ...move.state, failure: null, attempt: state.attempt + 1, lost: 0 };
      move.note('run.retried', { step: state.failure.step, attempt: state.attempt + 1 });
      move.advance();
      return done();
    }

    case 'cancel': {
      move.withdraw('cancelled');
      move.end('cancelled');
      return done();
    }
  }
}
