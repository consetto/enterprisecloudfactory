/**
 * The Claude API as an agent for text work (architecture, sections 5.2 and 7.3; AD-11).
 *
 * This is the only package of ECF that imports the Claude SDK. One task is one request: the model
 * gets the instructions, the material and the form of the answer, and no tools.
 *
 * Cost (requirement AI-11, D41): the interface enforces no limit in money, so the limit is kept
 * here. The input is counted before it is sent, and the cap for the answer is set so that the
 * largest possible answer still fits the limit. A request that leaves no room for an answer is
 * not sent.
 *
 * A request is sent again only when the interface did not take it: it answered that it is
 * overloaded or that the rate limit is reached, or no connection came about. Such a request
 * cost nothing. A request that may have been answered is never sent again by itself: the
 * second answer would cost as much as the first. Counting the input costs nothing and is
 * repeated more freely.
 *
 * Answers are streamed. The interface takes a long answer in no other way, and an answer that
 * breaks off on the way is known to have begun: it is not asked for again, and what the model
 * had reported of its cost by then is counted.
 *
 * With tools (AD-18) a task takes several requests: the model asks for a lookup, ECF carries it
 * out and sends the conversation again with the result. The limit then holds for all requests
 * together. Before each one the money left is known, and a turn that looks something up is only
 * allowed while a final answer still fits afterwards, however much the lookup returns. So a task
 * ends with an answer, not with a cut.
 */
import { randomBytes } from 'node:crypto';
import Anthropic from '@anthropic-ai/sdk';
import {
  type AgentAnswer,
  AgentFailure,
  type AgentPort,
  type AgentTask,
  answerTokensWithin,
  costOf,
  dearestInput,
  highestCost,
  type Price,
  renderSections,
  standingRules,
  type TokenUsage,
} from '@ecf/core';

export const PRODUCT = 'Claude';
export const DEFAULT_MODEL = 'claude-opus-5-5';
export const DEFAULT_ENDPOINT = 'https://api.anthropic.com';

/** The beta of the Claude API that passes a declined request on to another model. */
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

/**
 * Prices in US dollars per million tokens, as published on 2026-11-03. An installation overrides
 * them in its settings; a gateway has prices of its own. Where a model has a higher price for
 * long input, the higher one stands here, so that an estimate is never too low.
 */
export const DEFAULT_PRICES: Readonly<Record<string, Price>> = {
  'claude-fable-5-2': { input: 8, output: 40, cacheRead: 0.2 },
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2 },
  'claude-opus-5': { input: 5, output: 25 },
  'claude-opus-4-8': { input: 5, output: 25 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1 },
  'claude-sonnet-5': { input: 2, output: 10 },
  'claude-haiku-5-5': { input: 0.5, output: 2.5 },
};

/** The models a declined request is passed on to when the settings name none. */
const DEFAULT_FALLBACKS: Readonly<Record<string, readonly string[]>> = {
  'claude-opus-5-5': ['claude-opus-4-8'],
};

/** An answer shorter than this cannot hold a result; a limit that allows less is too low. */
export const MIN_ANSWER_TOKENS = 2000;

/** What is added to the counted input before the cap is computed, against small differences. */
const INPUT_MARGIN = 1.05;

/**
 * The least cap for the answer of a turn in which the model may ask for lookups: its thinking
 * and the calls. A turn that is cut off here is paid for and gives nothing, so the cap leaves
 * room for the thinking of a model that thinks before it asks. A model may also give its final
 * answer in such a turn, so the cap is never below what the answer of the task may take.
 */
export const LOOKUP_TURN_TOKENS = 8000;

/** The least time kept for the final answer of a task that has a deadline, in milliseconds. */
export const MIN_ANSWER_MS = 120_000;

/** How often a request that the interface did not take is sent again, unless the settings say. */
export const DEFAULT_RETRIES = 3;

/** The answers with which the interface says that it did not take a request: nothing was billed. */
const NOT_TAKEN = new Set([429, 503, 529]);

/** The errors of a connection that never came about: nothing was sent. */
const NOT_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']);

/** A wait the interface asks for beyond this is not waited: the step fails and says so. */
const LONGEST_WAIT_MS = 60_000;

/**
 * How much text the lookups of one turn may return, in characters. More is cut, and the model is
 * told. The reserve for the final answer reckons with two characters to a token, which is
 * fewer than any text of a system has.
 */
export const LOOKUP_CHARACTERS_PER_TURN = 24_000;
const LOOKUP_TOKENS_PER_TURN = LOOKUP_CHARACTERS_PER_TURN / 2;

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface ClaudeSettings {
  /** The key of the organisation, never a person's (AI-14). */
  apiKey: string;
  /**
   * The workspace requests are made in. Needed for a key that is not tied to one workspace; the
   * interface refuses such a key without it.
   */
  workspaceId?: string;
  /** Another address that speaks the Claude API, such as a gateway (AI-04). */
  baseUrl?: string;
  model?: string;
  /**
   * The models a request is passed on to when the model declines it, in order. Empty: a declined
   * request fails. Not set: the default for the model.
   */
  fallbackModels?: readonly string[];
  effort?: Effort;
  /** The largest answer ever asked for, in tokens. */
  maxAnswerTokens?: number;
  /** Prices by model, on top of the defaults. */
  prices?: Readonly<Record<string, Price>>;
  /** How often a request the interface did not take is sent again. 0: never. */
  retries?: number;
  /** For tests: how a pause before a request is sent again is waited. */
  wait?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  /** For tests: the time, in milliseconds since the epoch. */
  now?: () => number;
  /** For tests: the function that sends the requests. */
  fetch?: typeof fetch;
}

interface Attempt {
  type?: string;
  model?: string | null;
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
}

interface Reply {
  model: string;
  stop_reason: string | null;
  stop_details?: { category?: string | null; explanation?: string | null } | null;
  content: { type: string; text?: string; id?: string; name?: string; input?: unknown }[];
  usage: Attempt & { iterations?: Attempt[] | null };
  _request_id?: string | null;
}

const usageOf = (attempt: Attempt): TokenUsage => {
  const cacheWriteTokens = attempt.cache_creation_input_tokens ?? 0;
  const cacheReadTokens = attempt.cache_read_input_tokens ?? 0;
  return {
    inputTokens: (attempt.input_tokens ?? 0) + cacheWriteTokens + cacheReadTokens,
    outputTokens: attempt.output_tokens ?? 0,
    cacheWriteTokens,
    cacheReadTokens,
  };
};

/** What all requests of a task used so far. */
interface Spent {
  usage: TokenUsage;
  cost: number;
  model: string;
}

/** An answer that broke off after it had begun, with what had arrived of it. */
class BrokenOff extends Error {
  override readonly name = 'BrokenOff';
  readonly begun: Reply;

  constructor(begun: Reply, cause: unknown) {
    super('The answer broke off.', { cause });
    this.begun = begun;
  }
}

/** The code of the failure of a connection, wherever in the chain of causes it stands. */
function connectionCode(error: unknown): string | undefined {
  let at: unknown = error;
  for (let depth = 0; depth < 4 && at !== null && typeof at === 'object'; depth += 1) {
    const code = (at as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    at = (at as { cause?: unknown }).cause;
  }
  return undefined;
}

/**
 * How long to wait before a failed request is sent again, in milliseconds, or nothing when it
 * is not sent again.
 *
 * @param attempt How often the request was sent again already.
 * @param free Whether the request costs nothing and changes nothing, as counting the input.
 */
export function retryAfter(error: unknown, attempt: number, free: boolean): number | undefined {
  // Growing pauses, and not all instances at the same moment.
  const pause = Math.min(1000 * 2 ** attempt, 8000) * (0.75 + Math.random() * 0.25);
  if (error instanceof BrokenOff) return undefined;
  if (error instanceof Anthropic.APIError && error.status !== undefined) {
    const headers = error.headers as Headers | undefined;
    const says = headers?.get('x-should-retry');
    if (says === 'false') return undefined;
    const taken =
      !NOT_TAKEN.has(error.status) &&
      !(free && (error.status === 408 || error.status === 409 || error.status >= 500));
    if (taken && says !== 'true') return undefined;
    const milliseconds = Number(headers?.get('retry-after-ms'));
    const seconds = Number(headers?.get('retry-after'));
    const asked =
      Number.isFinite(milliseconds) && milliseconds > 0
        ? milliseconds
        : Number.isFinite(seconds) && seconds > 0
          ? seconds * 1000
          : undefined;
    if (asked === undefined) return pause;
    return asked <= LONGEST_WAIT_MS ? asked : undefined;
  }
  if (error instanceof Anthropic.APIUserAbortError) return undefined;
  if (error instanceof Anthropic.APIConnectionError) {
    // Without an answer. Sent again only when nothing was sent, or when it costs nothing.
    const code = connectionCode(error);
    return free || (code !== undefined && NOT_SENT.has(code)) ? pause : undefined;
  }
  return undefined;
}

const sleep = (milliseconds: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error('aborted'));
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', stop);
      resolve();
    }, milliseconds);
    const stop = () => {
      clearTimeout(timer);
      reject(new Error('aborted'));
    };
    signal.addEventListener('abort', stop, { once: true });
  });

/** What a check of the caller said about an answer, as one line of bounded length. */
function oneLine(fault: string | undefined): string | undefined {
  const text = fault?.replace(/\s+/g, ' ').trim().slice(0, 400);
  return text === undefined || text === '' ? undefined : text;
}

/** A reason for a record: one line, and never what a key or a header said. */
function reasonOf(error: unknown): string {
  if (error instanceof BrokenOff) {
    return `The answer of the model broke off on the way (${reasonOf(error.cause)}). It was not asked for again: it had begun, and a second answer would cost as much.`.slice(
      0,
      500,
    );
  }
  if (error instanceof Anthropic.APIError) {
    const status = error.status === undefined ? '' : ` ${error.status}`;
    // What the interface said, without the frame it came in; the id finds the request there.
    const said = error.apiMessage ?? error.message;
    const request = error.requestID ? ` (request ${error.requestID})` : '';
    return `The Claude API answered${status}: ${said}`.replace(/\s+/g, ' ').slice(0, 500) + request;
  }
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return message.replace(/\s+/g, ' ').slice(0, 500);
}

export class ClaudeAgent implements AgentPort {
  readonly product = PRODUCT;
  readonly model: string;
  readonly endpoint: string;
  private readonly client: Anthropic;
  readonly fallbacks: readonly string[];
  private readonly effort: Effort;
  private readonly maxAnswerTokens: number;
  private readonly prices: Readonly<Record<string, Price>>;
  private readonly retries: number;
  private readonly wait: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  private readonly now: () => number;

  constructor(settings: ClaudeSettings) {
    if (settings.apiKey.trim() === '') throw new Error('The key for the Claude API is empty.');
    this.model = settings.model ?? DEFAULT_MODEL;
    this.endpoint = settings.baseUrl ?? DEFAULT_ENDPOINT;
    this.fallbacks = settings.fallbackModels ?? DEFAULT_FALLBACKS[this.model] ?? [];
    this.effort = settings.effort ?? 'medium';
    this.maxAnswerTokens = settings.maxAnswerTokens ?? 16_000;
    this.prices = { ...DEFAULT_PRICES, ...settings.prices };
    this.retries =
      typeof settings.retries === 'number' && settings.retries >= 0
        ? Math.floor(settings.retries)
        : DEFAULT_RETRIES;
    this.wait = settings.wait ?? sleep;
    this.now = settings.now ?? Date.now;
    const workspaceId = settings.workspaceId?.trim();
    // The id becomes a header: nothing but the characters of an id gets that far.
    if (workspaceId !== undefined && !/^[\w-]{1,128}$/.test(workspaceId)) {
      throw new Error('The id of the workspace for the Claude API has a form that no id has.');
    }
    this.client = new Anthropic({
      apiKey: settings.apiKey,
      ...(workspaceId === undefined
        ? {}
        : { defaultHeaders: { 'anthropic-workspace-id': workspaceId } }),
      // What is sent again, and when, is decided here (`retryAfter`), not by the SDK: it
      // would also repeat a request that may have been answered.
      maxRetries: 0,
      ...(settings.baseUrl === undefined ? {} : { baseURL: settings.baseUrl }),
      ...(settings.fetch === undefined ? {} : { fetch: settings.fetch }),
    });
  }

  /** The model asked and those a request may be passed on to. */
  private get chain(): readonly string[] {
    return [this.model, ...this.fallbacks];
  }

  problems(): readonly string[] {
    return this.chain
      .filter((model) => this.prices[model] === undefined)
      .map(
        (model) =>
          `No price is known for the model "${model}", so a cost limit cannot be kept. Add its price to the settings of the installation.`,
      );
  }

  /**
   * Whether the interface takes requests of this installation: the key, the workspace named
   * beside it, and the model. It counts the tokens of one word, which costs nothing and is what
   * every task begins with. Asked once: what is wrong now is said now.
   *
   * @returns Why a task would fail at its first request, or nothing.
   */
  async check(signal?: AbortSignal): Promise<string | undefined> {
    try {
      await this.client.messages.countTokens(
        { model: this.model, messages: [{ role: 'user', content: 'ok' }] },
        signal === undefined ? {} : { signal },
      );
      return undefined;
    } catch (error) {
      return reasonOf(error);
    }
  }

  /**
   * Why the interface does not take the key, or nothing when it does (RUN-16). Asked with a
   * request that costs nothing.
   *
   * @throws When it could not be told, as when the interface does not answer.
   */
  async keyRefused(signal?: AbortSignal): Promise<string | undefined> {
    try {
      await this.client.messages.countTokens(
        { model: this.model, messages: [{ role: 'user', content: 'ok' }] },
        signal === undefined ? {} : { signal },
      );
      return undefined;
    } catch (error) {
      if (error instanceof Anthropic.APIError && (error.status === 401 || error.status === 403)) {
        return reasonOf(error);
      }
      throw error;
    }
  }

  /**
   * Sends a request, and again while the interface did not take it.
   *
   * @param free Whether the request costs nothing, as counting the input.
   * @param again Called for every time the request is sent again, with why.
   */
  private async sending<T>(
    send: () => Promise<T>,
    signal: AbortSignal,
    free: boolean,
    again: (why: unknown) => void,
  ): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await send();
      } catch (error) {
        const pause = attempt < this.retries ? retryAfter(error, attempt, free) : undefined;
        if (pause === undefined || signal.aborted) throw error;
        again(error);
        await this.wait(pause, signal);
      }
    }
  }

  /**
   * Counts the input of a request, which costs nothing. Where a request may be passed on to
   * another model, the count is asked for as the answer is: the reply of a model a request was
   * passed on to begins with a block that names both models, it goes back with the conversation,
   * and the interface takes that block only from a request that names the fallback, also where
   * it only counts.
   */
  private inputOf(
    request: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<{ input_tokens: number }> {
    return this.fallbacks.length === 0
      ? this.client.messages.countTokens(request as unknown as Anthropic.MessageCountTokensParams, {
          signal,
        })
      : this.client.beta.messages.countTokens(
          { ...request, betas: [FALLBACK_BETA] } as unknown as Parameters<
            typeof this.client.beta.messages.countTokens
          >[0],
          { signal },
        );
  }

  /** Asks for one answer of the model, streamed, and returns it whole. */
  private async answerOf(body: Record<string, unknown>, signal: AbortSignal): Promise<Reply> {
    const options = { signal };
    const stream =
      this.fallbacks.length === 0
        ? this.client.messages.stream(body as unknown as Anthropic.MessageStreamParams, options)
        : this.client.beta.messages.stream(
            {
              ...body,
              betas: [FALLBACK_BETA],
              fallbacks: this.fallbacks.map((model) => ({ model })),
            } as unknown as Parameters<typeof this.client.beta.messages.stream>[0],
            options,
          );
    try {
      const message = await stream.finalMessage();
      return { ...message, _request_id: stream.request_id ?? null } as unknown as Reply;
    } catch (error) {
      // Once the answer has begun, the request was taken and is billed: also when it ended
      // because the time limit passed, which the caller tells by the signal.
      const begun = stream.currentMessage as unknown as Reply | undefined;
      if (begun === undefined) throw error;
      throw new BrokenOff(begun, error);
    }
  }

  private priceOf(model: string | null | undefined): Price | undefined {
    return model ? this.prices[model] : undefined;
  }

  /** What a reply cost: each attempt at the price of the model that made it. */
  private spent(reply: Reply): { usage: TokenUsage; cost: number } {
    const attempts = reply.usage.iterations?.length ? reply.usage.iterations : [reply.usage];
    let cost = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    for (const attempt of attempts) {
      const usage = usageOf(attempt);
      inputTokens += usage.inputTokens;
      outputTokens += usage.outputTokens;
      // An attempt that names no model was made by the model that answered.
      const price = this.priceOf(attempt.model ?? reply.model) ?? this.priceOf(this.model);
      if (price) cost += costOf(usage, price);
    }
    return { usage: { inputTokens, outputTokens }, cost };
  }

  async run(task: AgentTask): Promise<AgentAnswer> {
    const unknown = this.problems();
    if (unknown.length > 0) throw new AgentFailure('over-budget', unknown.join(' '));
    const tools = task.tools;
    // With tools the conversation is sent again every turn, so its input is kept between turns.
    // Kept input is billed dearer once and far cheaper afterwards; before a request the dearer
    // price is reckoned with.
    const prices = this.chain
      .map((model) => this.prices[model] as Price)
      .map((price) => (tools ? dearestInput(price) : price));

    const mark = randomBytes(9).toString('base64url');
    const closing = tools
      ? 'Look up in the system what your assessment depends on, then give your answer in the form asked for.'
      : 'Give your answer now, in the form asked for.';
    const messages: { role: 'user' | 'assistant'; content: unknown }[] = [
      { role: 'user', content: `${renderSections(task.sections, mark)}\n\n${closing}` },
    ];
    const base = {
      model: this.model,
      system: `${task.instructions.trim()}\n\n${standingRules(mark, tools !== undefined)}`,
      output_config: {
        effort: this.effort,
        format: { type: 'json_schema' as const, schema: { ...task.schema } },
      },
      ...(tools
        ? {
            tools: tools.definitions.map((tool) => ({
              name: tool.name,
              description: tool.description,
              input_schema: tool.inputSchema,
            })),
          }
        : {}),
    };

    const total: Spent = { usage: { inputTokens: 0, outputTokens: 0 }, cost: 0, model: this.model };
    const add = (reply: Reply) => {
      const spent = this.spent(reply);
      total.usage = {
        inputTokens: total.usage.inputTokens + spent.usage.inputTokens,
        outputTokens: total.usage.outputTokens + spent.usage.outputTokens,
      };
      total.cost += spent.cost;
      total.model = reply.model;
    };
    const failure = (
      kind: ConstructorParameters<typeof AgentFailure>[0],
      message: string,
      category?: string,
    ) =>
      new AgentFailure(kind, message, {
        ...(total.usage.inputTokens > 0 ? total : {}),
        ...(category === undefined ? {} : { category }),
      });
    // The least that stays for the final answer while the model looks things up.
    const reserve = Math.min(
      this.maxAnswerTokens,
      Math.max(MIN_ANSWER_TOKENS, Math.floor(task.answerTokens ?? MIN_ANSWER_TOKENS)),
    );
    // A turn in which the model may still look things up may also be the one it answers in.
    const turnCap = Math.max(LOOKUP_TURN_TOKENS, reserve);
    // The time kept for the final answer: a quarter of what the task has, two minutes at
    // least, and never more than half of it.
    const started = this.now();
    const span = task.deadline === undefined ? undefined : task.deadline - started;
    const answerMs = span === undefined ? 0 : Math.min(Math.max(MIN_ANSWER_MS, span / 4), span / 2);
    const notes: string[] = [];
    let sentAgain = 0;
    const again = () => {
      sentAgain += 1;
    };
    const answered = (result: unknown, reply: Reply): AgentAnswer => ({
      result,
      model: reply.model,
      usage: total.usage,
      cost: total.cost,
      requestId: reply._request_id ?? null,
      requests,
      ...(sentAgain > 0
        ? {
            notes: [
              ...notes,
              `${sentAgain} request(s) were sent again, because the interface was overloaded or could not be reached. Such a request costs nothing.`,
            ],
          }
        : notes.length > 0
          ? { notes }
          : {}),
    });

    let lookupTurns = 0;
    let requests = 0;
    // Whether the model is asked to conclude: no tools from here on.
    let conclude = tools === undefined;
    // An answer with a fault in its form, kept while the model is asked once more.
    let faulty: { result: unknown; reply: Reply } | undefined;
    for (;;) {
      let reply: Reply;
      let cap: number;
      try {
        if (tools && lookupTurns >= tools.maxTurns) conclude = true;
        if (!conclude && task.deadline !== undefined && task.deadline - this.now() < answerMs) {
          // Money is not all a task can run out of: what was looked up is lost with the time
          // limit, so the answer is asked for while there is time to give it.
          conclude = true;
          notes.push(
            `The time limit of the step was near after ${lookupTurns} turn(s) of lookups: the model was asked for its answer with what it had looked up until then.`,
          );
        }
        const request = {
          ...base,
          messages,
          ...(tools ? { tool_choice: { type: conclude ? 'none' : 'auto' } } : {}),
        } as unknown as Anthropic.MessageCreateParamsNonStreaming;
        const counted = await this.sending(
          () => this.inputOf(request as unknown as Record<string, unknown>, task.signal),
          task.signal,
          true,
          () => undefined,
        );
        const inputTokens = Math.ceil(counted.input_tokens * INPUT_MARGIN);
        const left = task.costLimit - total.cost;

        if (!conclude) {
          // A turn that looks something up is allowed only while a final answer still fits
          // after it: with this turn at its cap, and its lookups returning all they may.
          const afterLookup = left - highestCost(inputTokens, turnCap, prices);
          const inputThen = Math.ceil(
            (counted.input_tokens + turnCap + LOOKUP_TOKENS_PER_TURN) * INPUT_MARGIN,
          );
          if (answerTokensWithin(afterLookup, inputThen, prices) < reserve) {
            conclude = true;
            (request as { tool_choice?: unknown }).tool_choice = { type: 'none' };
          }
        }
        cap = conclude
          ? Math.min(this.maxAnswerTokens, answerTokensWithin(left, inputTokens, prices))
          : turnCap;
        if (cap < MIN_ANSWER_TOKENS && faulty) {
          notes.push(
            'The cost limit left no room to ask for the answer again: the first answer is returned as it came.',
          );
          return answered(faulty.result, faulty.reply);
        }
        if (cap < MIN_ANSWER_TOKENS) {
          throw failure(
            'over-budget',
            requests === 0
              ? `The cost limit of ${task.costLimit.toFixed(2)} US dollars leaves room for an answer of ${cap} tokens; ${MIN_ANSWER_TOKENS} are the least. The input has ${counted.input_tokens} tokens. Nothing was sent.`
              : `The cost limit of ${task.costLimit.toFixed(2)} US dollars is used up after ${requests} requests: what is left allows an answer of ${cap} tokens, and ${MIN_ANSWER_TOKENS} are the least.`,
          );
        }
        const body = {
          ...request,
          max_tokens: cap,
          // Keeps the conversation so far for the next turn of this task.
          ...(tools ? { cache_control: { type: 'ephemeral' as const } } : {}),
        };
        requests += 1;
        reply = await this.sending(
          () => this.answerOf(body as unknown as Record<string, unknown>, task.signal),
          task.signal,
          false,
          again,
        );
      } catch (error) {
        if (error instanceof AgentFailure) throw error;
        // What had arrived of an answer that broke off is paid for, whatever ended it.
        if (error instanceof BrokenOff) add(error.begun);
        if (task.signal.aborted) {
          throw failure(
            'overdue',
            error instanceof BrokenOff
              ? 'The time limit passed while the model answered. What had arrived of the answer is paid for and is not used.'
              : 'The time limit passed before the model answered.',
          );
        }
        const tried =
          sentAgain === 0 ? '' : ` The request was sent again ${sentAgain} time(s) before.`;
        throw failure('unavailable', `${reasonOf(error)}${tried}`.slice(0, 600));
      }
      add(reply);

      if (reply.stop_reason === 'refusal') {
        const category = reply.stop_details?.category?.slice(0, 60) || undefined;
        throw failure(
          'declined',
          `The model declined the task${category ? ` (${category})` : ''}${this.fallbacks.length > 0 ? ', and so did every model it was passed on to' : ''}.`,
          category,
        );
      }

      if (reply.stop_reason === 'model_context_window_exceeded') {
        // Asking again in the same conversation would end the same way, and be paid again.
        throw failure(
          'no-answer',
          `The conversation no longer fits the model: its context was full after ${requests} request(s), before the answer was whole. Fewer turns of lookups, or less material in the task, leave room for the answer.`,
        );
      }
      if (reply.stop_reason === 'pause_turn') {
        throw failure(
          'no-answer',
          'The model paused its turn without an answer (stop reason pause_turn). ECF uses no tool that makes a turn pause, and does not continue such a turn; a retry asks again.',
        );
      }

      const calls = reply.content.filter((block) => block.type === 'tool_use');
      if (tools && !conclude && reply.stop_reason === 'tool_use' && calls.length > 0) {
        lookupTurns += 1;
        // The reply goes back as it came, with its reasoning: the model continues from it.
        messages.push({ role: 'assistant', content: reply.content });
        let room = LOOKUP_CHARACTERS_PER_TURN;
        const results: unknown[] = [];
        for (const call of calls) {
          let outcome: { text: string; failed: boolean };
          try {
            outcome = await tools.call(
              call.name ?? '',
              (call.input ?? {}) as Record<string, unknown>,
            );
          } catch (error) {
            if (task.signal.aborted) {
              throw failure('overdue', 'The time limit passed during a lookup.');
            }
            throw failure('unavailable', reasonOf(error));
          }
          const share = Math.max(0, Math.floor(room / (calls.length - results.length)));
          const text =
            outcome.text.length <= share
              ? outcome.text
              : `${outcome.text.slice(0, share)}\n[cut: ${outcome.text.length - share} more characters were returned. Ask more narrowly.]`;
          room -= Math.min(outcome.text.length, share);
          // All results of a turn go back together, in one message.
          results.push({
            type: 'tool_result',
            tool_use_id: call.id,
            content: text === '' ? '(nothing returned)' : text,
            ...(outcome.failed ? { is_error: true } : {}),
          });
        }
        messages.push({ role: 'user', content: results });
        continue;
      }

      if (reply.stop_reason === 'max_tokens') {
        if (faulty) {
          notes.push(
            `The second answer was cut off at its cap of ${cap} tokens: the first answer is returned as it came.`,
          );
          return answered(faulty.result, faulty.reply);
        }
        if (conclude) {
          // Which bound cut it: only one of them moves with the cost limit.
          throw failure(
            'no-answer',
            cap >= this.maxAnswerTokens
              ? `The answer was cut off at ${cap} tokens, the largest answer this installation asks for (the setting maxAnswerTokens of the Claude adapter). A higher cost limit does not change that: a higher maxAnswerTokens does, where the model allows it, or a task that needs a shorter answer.`
              : `The answer was cut off at its cap of ${cap} tokens, which is what the cost limit of ${task.costLimit.toFixed(2)} US dollars left for it. A higher cost limit allows a longer answer, up to ${this.maxAnswerTokens} tokens.`,
          );
        }
        // The turn was spent without a lookup and without a whole answer. Ask for the answer.
        notes.push(
          `A turn in which the model could still look things up was cut off at its cap of ${cap} tokens, before it asked for a lookup or gave a whole answer. It was paid for and gave nothing; the model was asked for its answer with what it had looked up until then.`,
        );
        conclude = true;
        continue;
      }

      const text = reply.content
        .filter((block) => block.type === 'text')
        .map((block) => block.text ?? '')
        .join('');
      let result: unknown;
      try {
        result = JSON.parse(text);
      } catch {
        if (faulty) {
          notes.push(
            'The second answer was not in the form asked for: the first answer is returned as it came.',
          );
          return answered(faulty.result, faulty.reply);
        }
        if (conclude) throw failure('no-answer', 'The answer is not in the form asked for.');
        // The model stopped looking things up but did not answer in the form. Ask once more.
        messages.push({ role: 'assistant', content: reply.content });
        messages.push({ role: 'user', content: 'Give your answer now, in the form asked for.' });
        conclude = true;
        continue;
      }
      if (task.check && !faulty) {
        const fault = oneLine(task.check(result));
        if (fault !== undefined) {
          // The answer is paid for and nearly right: the model is told what is wrong and asked
          // once more, in the same conversation and without tools, instead of from the start.
          faulty = { result, reply };
          notes.push(
            `The first answer did not fit the form (${fault}). The model was asked once more in the same conversation, which is paid for like any request.`,
          );
          messages.push({ role: 'assistant', content: reply.content });
          messages.push({
            role: 'user',
            content: `Your answer cannot be used as it is: ${fault} Give the whole answer again, in the form asked for, with this put right and everything else as it was.`,
          });
          conclude = true;
          continue;
        }
      }
      return answered(result, reply);
    }
  }
}
