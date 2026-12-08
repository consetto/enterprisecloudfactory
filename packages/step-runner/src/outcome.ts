/**
 * How a run of the agent product ended, read from what it wrote and how its process ended
 * (spike SP-4, section 12.6 of the architecture).
 *
 * The name the product gives its result does not tell success from failure: an error of the
 * model endpoint arrives as `success` with an error flag. So the state is decided here, from
 * everything together.
 */
import type { RunState, StepRunResult } from './contract.ts';

type Message = Readonly<Record<string, unknown>>;

export interface Transcript {
  /** The first message of the product: what it started with. */
  readonly init: Message | undefined;
  /** Its last message: the result. Missing when the process was ended from outside. */
  readonly last: Message | undefined;
  /** Whether a command failed with the message of a sandbox that cannot work. */
  readonly sandboxBroken: boolean;
  readonly usage: { readonly inputTokens: number; readonly outputTokens: number };
}

const count = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;

/** Reads the lines the product wrote, one JSON message each. Lines that are none are passed over. */
export function readTranscript(output: string): Transcript {
  let init: Message | undefined;
  let last: Message | undefined;
  let sandboxBroken = false;
  for (const line of output.split('\n')) {
    if (line.trim() === '') continue;
    let message: Message;
    try {
      message = JSON.parse(line) as Message;
    } catch {
      continue;
    }
    if (typeof message !== 'object' || message === null) continue;
    if (message.type === 'system' && message.subtype === 'init') init ??= message;
    if (message.type === 'result') last = message;
    const content = (message.message as { content?: unknown } | undefined)?.content;
    for (const part of Array.isArray(content) ? (content as Message[]) : []) {
      if (part?.type !== 'tool_result') continue;
      const text = Array.isArray(part.content)
        ? (part.content as { text?: unknown }[]).map((entry) => String(entry?.text ?? '')).join('')
        : String(part.content ?? '');
      // The sandbox is reported as on, and each command fails: the second user namespace is refused.
      if (/^(Exit code \d+\s+)?apply-seccomp: /.test(text)) sandboxBroken = true;
    }
  }
  const models = (last?.modelUsage ?? {}) as Record<string, Record<string, unknown>>;
  let inputTokens = 0;
  let outputTokens = 0;
  for (const usage of Object.values(models)) {
    inputTokens +=
      count(usage?.inputTokens) +
      count(usage?.cacheReadInputTokens) +
      count(usage?.cacheCreationInputTokens);
    outputTokens += count(usage?.outputTokens);
  }
  return { init, last, sandboxBroken, usage: { inputTokens, outputTokens } };
}

export interface Ending {
  readonly transcript: Transcript;
  readonly exitCode: number | null;
  /** Whether the step program ended the process because its time was over. */
  readonly timedOut: boolean;
  /** What the product wrote to its error output. */
  readonly errors: string;
  readonly limits: { readonly turns: number; readonly cost: number; readonly seconds: number };
}

const oneLine = (text: string, length = 300): string =>
  text.replace(/\s+/g, ' ').trim().slice(0, length);

/** The state of a run and, when it did not complete, why. */
export function judgeEnding(ending: Ending): { state: RunState; reason: string | null } {
  const { transcript, limits } = ending;
  const { init, last } = transcript;
  const cost = count(last?.total_cost_usd);
  const spent = `${count(last?.num_turns)} turns, ${cost.toFixed(2)} US dollars`;

  if (ending.timedOut) {
    return {
      state: 'time-limit',
      reason: `The agent did not finish within its time limit of ${limits.seconds} seconds.`,
    };
  }
  if (/sandbox required but unavailable/i.test(ending.errors)) {
    return {
      state: 'no-sandbox',
      reason: `The agent product refused to start without its sandbox: ${oneLine(ending.errors)}`,
    };
  }
  if (init && init.sandbox_enabled !== true) {
    return {
      state: 'no-sandbox',
      reason: 'The agent product started without its sandbox. Nothing of the run is used.',
    };
  }
  if (transcript.sandboxBroken) {
    return {
      state: 'sandbox-broken',
      reason:
        'The sandbox of the agent product was on, and commands failed in it: the machine of the runner does not let the sandbox create its inner user namespace.',
    };
  }
  if (!last) {
    return {
      state: 'failed',
      reason:
        `The agent product ended without a result (exit code ${ending.exitCode ?? 'none'}). ${oneLine(ending.errors)}`.trim(),
    };
  }
  if (last.subtype === 'error_max_turns') {
    return {
      state: 'turn-limit',
      reason: `The agent reached its limit of ${limits.turns} turns (${spent}).`,
    };
  }
  if (last.subtype === 'error_max_budget_usd') {
    return {
      state: 'cost-limit',
      reason: `The agent reached its cost limit of ${limits.cost.toFixed(2)} US dollars (${spent}).`,
    };
  }
  if (last.subtype === 'error_max_structured_output_retries') {
    return {
      state: 'invalid-result',
      reason: `The agent did not answer in the form it was given (${spent}).`,
    };
  }
  if (last.is_error === true && last.terminal_reason === 'api_error') {
    return {
      state: 'model-error',
      reason: `The model endpoint refused or could not be reached: ${oneLine(String(last.result ?? ''))}`,
    };
  }
  if (last.is_error === true || last.subtype !== 'success' || ending.exitCode !== 0) {
    const errors = Array.isArray(last.errors) ? (last.errors as unknown[]).join(' ') : '';
    return {
      state: 'failed',
      reason:
        `The agent product ended with an error (${String(last.subtype ?? 'no name')}, exit code ${ending.exitCode ?? 'none'}). ${oneLine(errors || String(last.result ?? ''))}`.trim(),
    };
  }
  if (last.structured_output === undefined || last.structured_output === null) {
    return {
      state: 'invalid-result',
      reason: `The agent ended without an answer in the form it was given (${spent}).`,
    };
  }
  return { state: 'completed', reason: null };
}

/** What the run used, for the result. */
export function usageOf(transcript: Transcript, seconds: number): StepRunResult['usage'] {
  return {
    turns: count(transcript.last?.num_turns),
    cost: count(transcript.last?.total_cost_usd),
    seconds,
    inputTokens: transcript.usage.inputTokens,
    outputTokens: transcript.usage.outputTokens,
  };
}
