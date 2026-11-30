/**
 * The Claude API as an agent for text work (architecture, sections 5.2 and 7.3; AD-11).
 *
 * This is the only package of ECF that imports the Claude SDK. One task is one request: the model
 * gets the instructions, the material and the form of the answer, and no tools.
 *
 * Cost (requirement AI-11, D41): the interface enforces no limit in money, so the limit is kept
 * here. The input is counted before it is sent, and the cap for the answer is set so that the
 * largest possible answer still fits the limit. A request that leaves no room for an answer is
 * not sent. A request is sent once: nothing here repeats it.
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
  'claude-fable-5-2': { input: 8, output: 40 },
  'claude-opus-5-5': { input: 4, output: 20 },
  'claude-opus-5': { input: 5, output: 25 },
  'claude-opus-4-8': { input: 5, output: 25 },
  'claude-sonnet-5-5': { input: 2, output: 10 },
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
  content: { type: string; text?: string }[];
  usage: Attempt & { iterations?: Attempt[] | null };
  _request_id?: string | null;
}

const tokensIn = (attempt: Attempt) =>
  (attempt.input_tokens ?? 0) +
  (attempt.cache_creation_input_tokens ?? 0) +
  (attempt.cache_read_input_tokens ?? 0);

/** A reason for a record: one line, and never what a key or a header said. */
function reasonOf(error: unknown): string {
  if (error instanceof Anthropic.APIError) {
    const status = error.status === undefined ? '' : ` ${error.status}`;
    return `The Claude API answered${status}: ${error.message}`.replace(/\s+/g, ' ').slice(0, 500);
  }
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return message.replace(/\s+/g, ' ').slice(0, 500);
}

export class ClaudeAgent implements AgentPort {
  readonly product = PRODUCT;
  readonly model: string;
  readonly endpoint: string;
  private readonly client: Anthropic;
  private readonly fallbacks: readonly string[];
  private readonly effort: Effort;
  private readonly maxAnswerTokens: number;
  private readonly prices: Readonly<Record<string, Price>>;

  constructor(settings: ClaudeSettings) {
    if (settings.apiKey.trim() === '') throw new Error('The key for the Claude API is empty.');
    this.model = settings.model ?? DEFAULT_MODEL;
    this.endpoint = settings.baseUrl ?? DEFAULT_ENDPOINT;
    this.fallbacks = settings.fallbackModels ?? DEFAULT_FALLBACKS[this.model] ?? [];
    this.effort = settings.effort ?? 'medium';
    this.maxAnswerTokens = settings.maxAnswerTokens ?? 16_000;
    this.prices = { ...DEFAULT_PRICES, ...settings.prices };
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
      // Sent once. A request that may have been answered is not sent again by itself: the
      // second answer would cost as much as the first.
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
      const usage = { inputTokens: tokensIn(attempt), outputTokens: attempt.output_tokens ?? 0 };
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
    const prices = this.chain.map((model) => this.prices[model] as Price);

    const mark = randomBytes(9).toString('base64url');
    const request = {
      model: this.model,
      system: `${task.instructions.trim()}\n\n${standingRules(mark)}`,
      messages: [
        {
          role: 'user' as const,
          content: `${renderSections(task.sections, mark)}\n\nGive your answer now, in the form asked for.`,
        },
      ],
      output_config: {
        effort: this.effort,
        format: { type: 'json_schema' as const, schema: { ...task.schema } },
      },
    };

    let reply: Reply;
    let cap: number;
    try {
      const counted = await this.client.messages.countTokens(request, { signal: task.signal });
      const inputTokens = Math.ceil(counted.input_tokens * INPUT_MARGIN);
      cap = Math.min(this.maxAnswerTokens, answerTokensWithin(task.costLimit, inputTokens, prices));
      if (cap < MIN_ANSWER_TOKENS) {
        throw new AgentFailure(
          'over-budget',
          `The cost limit of ${task.costLimit.toFixed(2)} US dollars leaves room for an answer of ${cap} tokens; ${MIN_ANSWER_TOKENS} are the least. The input has ${counted.input_tokens} tokens. Nothing was sent.`,
        );
      }
      const options = { signal: task.signal };
      reply = (this.fallbacks.length === 0
        ? await this.client.messages.create({ ...request, max_tokens: cap }, options)
        : await this.client.beta.messages.create(
            {
              ...request,
              max_tokens: cap,
              betas: [FALLBACK_BETA],
              fallbacks: this.fallbacks.map((model) => ({ model })),
            },
            options,
          )) as unknown as Reply;
    } catch (error) {
      if (error instanceof AgentFailure) throw error;
      if (task.signal.aborted) {
        throw new AgentFailure('overdue', 'The time limit passed before the model answered.');
      }
      throw new AgentFailure('unavailable', reasonOf(error));
    }

    const spent = { ...this.spent(reply), model: reply.model };
    if (reply.stop_reason === 'refusal') {
      const category = reply.stop_details?.category;
      throw new AgentFailure(
        'declined',
        `The model declined the task${category ? ` (${category})` : ''}${this.fallbacks.length > 0 ? ', and so did every model it was passed on to' : ''}.`,
        spent,
      );
    }
    if (reply.stop_reason === 'max_tokens') {
      throw new AgentFailure(
        'no-answer',
        `The answer was cut off at its cap of ${cap} tokens. A higher cost limit allows a longer answer.`,
        spent,
      );
    }
    const text = reply.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text ?? '')
      .join('');
    let result: unknown;
    try {
      result = JSON.parse(text);
    } catch {
      throw new AgentFailure('no-answer', 'The answer is not in the form asked for.', spent);
    }
    return {
      result,
      model: reply.model,
      usage: spent.usage,
      cost: spent.cost,
      requestId: reply._request_id ?? null,
    };
  }
}
