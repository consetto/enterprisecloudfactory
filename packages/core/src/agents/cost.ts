/**
 * What a request to a model costs, and how ECF keeps a cost limit (requirement AI-11, D41).
 *
 * No model interface enforces a limit in money. A request has two parts that cost: what is sent,
 * which can be counted before sending, and what comes back, which the interface caps at a number
 * of tokens the caller names. So the cap is chosen such that even the largest answer stays within
 * the limit, and a request whose input alone leaves no room for an answer is not sent.
 */

/** The price of a model, in US dollars per million tokens. */
export interface Price {
  readonly input: number;
  readonly output: number;
  /**
   * Input that is kept for the next request of the same task, and input that was kept. An agent
   * that works in turns sends its whole conversation again every turn; kept input makes that
   * cheap. Where a model's price list does not say, writing costs a quarter more than plain
   * input and reading a tenth of it.
   */
  readonly cacheWrite?: number;
  readonly cacheRead?: number;
}

export interface TokenUsage {
  /** All input: plain, written to the cache, and read from it. */
  readonly inputTokens: number;
  readonly outputTokens: number;
  /** The part of the input that was written to the cache, and the part read from it. */
  readonly cacheWriteTokens?: number;
  readonly cacheReadTokens?: number;
}

const MILLION = 1_000_000;

const cacheWritePrice = (price: Price) => price.cacheWrite ?? price.input * 1.25;
const cacheReadPrice = (price: Price) => price.cacheRead ?? price.input * 0.1;

/** What a request cost, from the tokens the interface reported. ECF's estimate, not an invoice. */
export function costOf(usage: TokenUsage, price: Price): number {
  const written = usage.cacheWriteTokens ?? 0;
  const read = usage.cacheReadTokens ?? 0;
  const plain = usage.inputTokens - written - read;
  return (
    (plain * price.input +
      written * cacheWritePrice(price) +
      read * cacheReadPrice(price) +
      usage.outputTokens * price.output) /
    MILLION
  );
}

/**
 * The price to reckon with before a request is sent, when its input may be written to the cache:
 * the dearest way input can be billed.
 */
export function dearestInput(price: Price): Price {
  return { ...price, input: Math.max(price.input, cacheWritePrice(price)) };
}

/**
 * The largest answer, in tokens, that keeps a request within a cost limit.
 *
 * @param prices The prices of every model that may answer: the model asked, and each model the
 *   request may be passed on to. Each of them may be billed for the whole input and its whole
 *   answer, so the limit must cover them all.
 * @returns The cap for the answer, or 0 when the input alone uses up the limit.
 */
export function answerTokensWithin(
  limit: number,
  inputTokens: number,
  prices: readonly Price[],
): number {
  const inputCost = prices.reduce((sum, price) => sum + inputTokens * price.input, 0) / MILLION;
  const perAnswerToken = prices.reduce((sum, price) => sum + price.output, 0) / MILLION;
  if (perAnswerToken <= 0) return 0;
  // A tiny margin against rounding: the cap must never be a token too high.
  return Math.max(0, Math.floor((limit - inputCost) / perAnswerToken - 1e-9));
}

/** The highest cost of a request with this input and this cap for the answer. */
export function highestCost(
  inputTokens: number,
  answerTokens: number,
  prices: readonly Price[],
): number {
  return prices.reduce(
    (sum, price) => sum + costOf({ inputTokens, outputTokens: answerTokens }, price),
    0,
  );
}
