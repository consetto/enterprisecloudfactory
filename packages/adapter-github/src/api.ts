/**
 * Calls of GitHub's REST interface: one place for the address, the headers every call carries,
 * the form of errors, and the pages of a list.
 *
 * And for what a call does when GitHub is slow, unwell or asks for patience:
 *
 *   - Every call has a time limit. A call that GitHub does not answer ends with an error and
 *     holds no step and no page.
 *   - A call that only reads is repeated when GitHub is unwell or cannot be reached. A call
 *     that writes is repeated only when GitHub did not take it: it answered with a rate limit,
 *     or no connection came about. A write that may have been carried out is never repeated.
 *   - A rate limit is waited for as long as GitHub says, up to a minute. Beyond that the call
 *     fails and says when to come again.
 *   - Writes go out one after the other, with a pause between them, as GitHub asks of clients
 *     that write: many writes at once bring the rate limit down on the whole installation.
 *   - What a reading call returned is kept with the mark GitHub gave it, and the next call for
 *     the same address asks only whether it changed. GitHub does not count an answer "not
 *     changed" against the limit of the hour, so reading the same pull request every minute
 *     costs nothing while nothing happens to it.
 */

/** The version of the interface this adapter was written against. */
export const API_VERSION = '2026-03-10';

const USER_AGENT = 'enterprise-cloud-factory';

/** How often a call is made at most, the first time included. */
const ATTEMPTS = 3;

/** How long one call may take, and one download of a revision, in milliseconds. */
export const CALL_TIMEOUT_MS = 30_000;
export const DOWNLOAD_TIMEOUT_MS = 180_000;

/** The most bytes of one download: the packed archive of a revision. A larger one is refused. */
export const DOWNLOAD_LIMIT_BYTES = 100 * 1024 * 1024;

/** The pause between two writes, as GitHub asks for it. */
export const WRITE_GAP_MS = 1000;

/** A rate limit is waited for up to this long. A longer one fails the call. */
export const LONGEST_WAIT_MS = 60_000;

/** How many answers are kept to ask whether they changed, and how large one may be. */
const KEPT_ANSWERS = 1000;
const KEPT_ANSWER_CHARACTERS = 512 * 1024;

/** The failures of a connection that never came about: nothing was sent. */
const NOT_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']);

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** GitHub answered with an error. The message is GitHub's and never holds a token. */
export class GitHubError extends Error {
  override readonly name = 'GitHubError';
  readonly status: number;
  /** Seconds after which GitHub asks to come again, when it said so. */
  readonly retryAfter: number | undefined;

  constructor(status: number, message: string, retryAfter?: number) {
    super(`GitHub answered ${status}: ${message}`);
    this.status = status;
    this.retryAfter = retryAfter;
  }

  /** GitHub gave no answer at all: it was not reached, or took too long. */
  static unanswered(status: 503 | 504, message: string): GitHubError {
    const error = new GitHubError(status, '');
    error.message = message;
    return error;
  }
}

/** What an `Api` is built with beside its address. All for tests but the limits. */
export interface ApiOptions {
  /** How a pause is waited. */
  readonly pause?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  readonly callTimeoutMs?: number;
  readonly downloadTimeoutMs?: number;
  readonly writeGapMs?: number;
  /** The most bytes one download may have. */
  readonly downloadLimitBytes?: number;
}

export interface Call {
  readonly method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  /** The value of the `Authorization` header after `Bearer`. */
  readonly token: string;
  readonly query?: Readonly<Record<string, string | number>>;
  readonly body?: unknown;
  readonly signal?: AbortSignal;
  /** For a write that creates nothing in a repository, such as asking for a token: not paced. */
  readonly unpaced?: boolean;
}

export interface Answer<T> {
  readonly status: number;
  readonly body: T;
  /** The address of the next page of a list, when there is one. */
  readonly next: string | undefined;
}

const nextOf = (link: string | null): string | undefined =>
  link
    ?.split(',')
    .map((part) => /<([^>]+)>;\s*rel="next"/.exec(part)?.[1])
    .find((address) => address !== undefined);

/** A path of the interface from its segments, each written safely. */
export const path = (...segments: (string | number)[]): string =>
  `/${segments.map((segment) => encodeURIComponent(String(segment))).join('/')}`;

/** A branch or file path as part of an address: its `/` stay, everything else is written safely. */
export const slashed = (value: string): string =>
  value.split('/').map(encodeURIComponent).join('/');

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

const isTimeout = (error: unknown): boolean =>
  error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');

export class Api {
  private readonly base: string;
  private readonly fetch: Fetch;
  private readonly pause: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly callTimeoutMs: number;
  private readonly downloadTimeoutMs: number;
  private readonly writeGapMs: number;
  private readonly downloadLimitBytes: number;
  /** The writes that wait for their turn end here. */
  private writes: Promise<void> = Promise.resolve();
  private lastWrite = Number.NEGATIVE_INFINITY;
  /** Answers of reading calls by address, each with the mark GitHub gave it. Oldest first. */
  private readonly answers = new Map<
    string,
    { etag: string; text: string; next: string | undefined }
  >();

  constructor(base: string, fetcher: Fetch, options: ApiOptions = {}) {
    this.base = base.replace(/\/+$/, '');
    this.fetch = fetcher;
    this.pause =
      options.pause ??
      ((ms) =>
        new Promise((resolve) => {
          setTimeout(resolve, ms);
        }));
    this.now = options.now ?? Date.now;
    this.callTimeoutMs = options.callTimeoutMs ?? CALL_TIMEOUT_MS;
    this.downloadTimeoutMs = options.downloadTimeoutMs ?? DOWNLOAD_TIMEOUT_MS;
    this.writeGapMs = options.writeGapMs ?? WRITE_GAP_MS;
    this.downloadLimitBytes = options.downloadLimitBytes ?? DOWNLOAD_LIMIT_BYTES;
  }

  private address(target: string, query?: Call['query']): string {
    const url = new URL(/^https?:/.test(target) ? target : `${this.base}${target}`);
    for (const [name, value] of Object.entries(query ?? {}))
      url.searchParams.set(name, String(value));
    return url.toString();
  }

  /** Carries a write out when the writes before it are done, and no sooner than the pause allows. */
  private async inTurn<T>(work: () => Promise<T>): Promise<T> {
    const before = this.writes;
    let done: () => void = () => undefined;
    this.writes = new Promise<void>((resolve) => {
      done = resolve;
    });
    await before;
    try {
      const wait = this.writeGapMs - (this.now() - this.lastWrite);
      if (wait > 0) await this.pause(wait);
      return await work();
    } finally {
      this.lastWrite = this.now();
      done();
    }
  }

  /**
   * How long GitHub asks to wait before the call is made again, in milliseconds: for a rate
   * limit as it says, for a reading call also when it is unwell. Nothing when the answer is
   * the answer.
   */
  private async waitAsked(
    response: Response,
    reads: boolean,
    attempt: number,
  ): Promise<number | 'too-long' | undefined> {
    const { status, headers } = response;
    if (status === 429 || status === 403) {
      const after = Number.parseInt(headers.get('retry-after') ?? '', 10);
      const reset = Number.parseInt(headers.get('x-ratelimit-reset') ?? '', 10);
      let wait: number | undefined;
      if (Number.isFinite(after)) wait = after * 1000;
      else if (headers.get('x-ratelimit-remaining') === '0' && Number.isFinite(reset)) {
        wait = Math.max(0, reset * 1000 - this.now()) + 1000;
      } else if (status === 429) wait = LONGEST_WAIT_MS;
      else {
        // A 403 is a rate limit only when it says so. Anything else is a refusal.
        const said = await response
          .clone()
          .text()
          .catch(() => '');
        if (/rate limit/i.test(said)) wait = LONGEST_WAIT_MS;
      }
      if (wait === undefined) return undefined;
      return wait <= LONGEST_WAIT_MS ? wait : 'too-long';
    }
    // Unwell. Repeating is safe for a call that only reads.
    if (reads && status >= 500 && status <= 504) return 500 * 2 ** (attempt - 1);
    return undefined;
  }

  private async send(
    target: string,
    call: Call,
    accept: string,
    timeoutMs: number,
    unlessMarked?: string,
  ): Promise<Response> {
    const method = call.method ?? 'GET';
    const reads = method === 'GET';
    const once = () =>
      this.fetch(this.address(target, call.query), {
        method,
        headers: {
          Accept: accept,
          Authorization: `Bearer ${call.token}`,
          'User-Agent': USER_AGENT,
          'X-GitHub-Api-Version': API_VERSION,
          ...(unlessMarked === undefined ? {} : { 'If-None-Match': unlessMarked }),
          ...(call.body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }),
        // The limit holds until the answer is read to its end.
        signal: call.signal
          ? AbortSignal.any([AbortSignal.timeout(timeoutMs), call.signal])
          : AbortSignal.timeout(timeoutMs),
      });
    for (let attempt = 1; ; attempt += 1) {
      let response: Response;
      try {
        response = reads || call.unpaced ? await once() : await this.inTurn(once);
      } catch (error) {
        // Stopped by the caller: that is no failure of GitHub.
        if (call.signal?.aborted) throw error;
        const code = connectionCode(error);
        // A read is safe to repeat. A write only when nothing was sent.
        if ((reads || (code !== undefined && NOT_SENT.has(code))) && attempt < ATTEMPTS) {
          await this.pause(500 * 2 ** (attempt - 1));
          continue;
        }
        throw Api.unanswered(error, timeoutMs);
      }
      const wait = await this.waitAsked(response, reads, attempt);
      if (typeof wait === 'number' && attempt < ATTEMPTS) {
        await response.body?.cancel();
        await this.pause(wait);
        continue;
      }
      return response;
    }
  }

  /** The error for a call GitHub gave no answer to. */
  private static unanswered(error: unknown, timeoutMs: number): GitHubError {
    if (isTimeout(error)) {
      return GitHubError.unanswered(
        504,
        `GitHub did not answer within ${Math.round(timeoutMs / 1000)} seconds.`,
      );
    }
    const code = connectionCode(error);
    return GitHubError.unanswered(
      503,
      `GitHub could not be reached${code === undefined ? '' : ` (${code})`}.`,
    );
  }

  /** Reads the body of an answer; a body that does not arrive in time is no answer. */
  private async read<T>(body: () => Promise<T>, call: Call, timeoutMs: number): Promise<T> {
    try {
      return await body();
    } catch (error) {
      if (call.signal?.aborted) throw error;
      // What this adapter says itself, such as that a download is too large, stays as it is.
      if (error instanceof Error && error.name === 'Error') throw error;
      throw Api.unanswered(error, timeoutMs);
    }
  }

  private static async failure(response: Response): Promise<GitHubError> {
    const text = await response.text().catch(() => '');
    let message = text.slice(0, 300);
    try {
      const parsed = JSON.parse(text) as { message?: unknown; errors?: unknown };
      if (typeof parsed.message === 'string') {
        const details = Array.isArray(parsed.errors)
          ? parsed.errors
              .map((entry) =>
                typeof entry === 'string'
                  ? entry
                  : String((entry as { message?: unknown }).message ?? ''),
              )
              .filter((entry) => entry !== '')
              .join('; ')
          : '';
        message = details ? `${parsed.message} (${details})` : parsed.message;
      }
    } catch {
      // Not JSON: the text as it is.
    }
    // When to come again: as GitHub says, or when the limit it names starts anew.
    const after = Number.parseInt(response.headers.get('retry-after') ?? '', 10);
    const reset = Number.parseInt(response.headers.get('x-ratelimit-reset') ?? '', 10);
    const limited =
      (response.status === 403 || response.status === 429) &&
      response.headers.get('x-ratelimit-remaining') === '0' &&
      Number.isFinite(reset);
    return new GitHubError(
      response.status,
      message.replace(/\s+/g, ' ').slice(0, 300) || response.statusText,
      Number.isFinite(after)
        ? after
        : limited
          ? Math.max(1, Math.ceil(reset - Date.now() / 1000))
          : undefined,
    );
  }

  /**
   * One call that answers in JSON.
   *
   * @param expected Statuses besides success that are an answer and no error, such as 404 for
   *   something that may be missing. Their body is returned as GitHub sent it.
   * @throws GitHubError for every other status that is no success.
   */
  async json<T>(target: string, call: Call, expected: readonly number[] = []): Promise<Answer<T>> {
    // A reading call asks only whether what it got last time has changed.
    const address = (call.method ?? 'GET') === 'GET' ? this.address(target, call.query) : undefined;
    const known = address === undefined ? undefined : this.answers.get(address);
    const response = await this.send(
      target,
      call,
      'application/vnd.github+json',
      this.callTimeoutMs,
      known?.etag,
    );
    if (response.status === 304 && known !== undefined && address !== undefined) {
      await response.body?.cancel();
      // Used now: to the end of the order.
      this.answers.delete(address);
      this.answers.set(address, known);
      return { status: 200, body: JSON.parse(known.text) as T, next: known.next };
    }
    if (!response.ok && !expected.includes(response.status)) throw await Api.failure(response);
    const text = await this.read(() => response.text(), call, this.callTimeoutMs);
    const next = nextOf(response.headers.get('link'));
    const etag = response.headers.get('etag');
    if (address !== undefined) {
      this.answers.delete(address);
      if (response.status === 200 && etag && text !== '' && text.length <= KEPT_ANSWER_CHARACTERS) {
        this.answers.set(address, { etag, text, next });
        for (const oldest of this.answers.keys()) {
          if (this.answers.size <= KEPT_ANSWERS) break;
          this.answers.delete(oldest);
        }
      }
    }
    return {
      status: response.status,
      body: (text === '' ? undefined : JSON.parse(text)) as T,
      next,
    };
  }

  /**
   * All entries of a list, page by page.
   *
   * @param limit Reading stops after this many entries; `complete` then says that more exist.
   */
  async list<T>(
    target: string,
    call: Call,
    limit = 1000,
  ): Promise<{ entries: T[]; complete: boolean }> {
    const entries: T[] = [];
    let next: string | undefined = target;
    let query: Call['query'] | undefined = { per_page: 100, ...call.query };
    while (next !== undefined) {
      const page: Answer<T[]> = await this.json<T[]>(next, {
        ...call,
        ...(query === undefined ? { query: {} } : { query }),
      });
      entries.push(...page.body);
      next = page.next;
      // The address of the next page carries the query already.
      query = undefined;
      if (entries.length >= limit && next !== undefined) return { entries, complete: false };
    }
    return { entries, complete: true };
  }

  /** One call that answers in bytes, following where GitHub sends it. */
  async bytes(target: string, call: Call): Promise<Uint8Array> {
    const response = await this.send(
      target,
      call,
      'application/vnd.github+json',
      this.downloadTimeoutMs,
    );
    if (!response.ok) throw await Api.failure(response);
    // Taken piece by piece, and given up as soon as it is more than ECF reads: the size
    // GitHub announces is not relied on, and nothing larger is ever held in memory.
    const limit = this.downloadLimitBytes;
    const tooLarge = () => new Error('The download is larger than ECF reads.');
    if (Number(response.headers.get('content-length') ?? 0) > limit) {
      await response.body?.cancel();
      throw tooLarge();
    }
    return this.read(
      async () => {
        const reader = response.body?.getReader();
        if (!reader) return new Uint8Array(0);
        const pieces: Uint8Array[] = [];
        let size = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.length;
          if (size > limit) {
            await reader.cancel();
            throw tooLarge();
          }
          pieces.push(value);
        }
        const all = new Uint8Array(size);
        let at = 0;
        for (const piece of pieces) {
          all.set(piece, at);
          at += piece.length;
        }
        return all;
      },
      call,
      this.downloadTimeoutMs,
    );
  }
}
