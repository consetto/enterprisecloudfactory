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
 *     fails and says when to come again. Until then no call with that token goes out at all:
 *     GitHub blocks a client that keeps calling while it is asked to wait.
 *   - A token GitHub no longer takes is replaced once, and the call made again.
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

  /** GitHub gave no answer ECF can use: it was not reached, took too long, or sent no JSON. */
  static unanswered(status: 502 | 503 | 504, message: string): GitHubError {
    const error = new GitHubError(status, '');
    error.message = message;
    return error;
  }

  /** GitHub asked to wait, and ECF does: the call was not made. */
  static waiting(seconds: number): GitHubError {
    const error = new GitHubError(429, '', seconds);
    error.message = `GitHub asked ECF to wait: its rate limit is reached. ECF calls again in ${seconds} seconds.`;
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
  /**
   * Gives another token when GitHub no longer takes this one, as after the App was installed
   * anew. The call is then made once more.
   *
   * @param refused The token GitHub did not take.
   */
  readonly renew?: (refused: string) => Promise<string>;
  /**
   * Whose answer this is, where the address does not say: one address answers differently for
   * each installation of the App. Answers are kept by address and by this.
   */
  readonly whose?: string;
}

export interface Answer<T> {
  readonly status: number;
  readonly body: T;
  /** The address of the next page of a list, when there is one. */
  readonly next: string | undefined;
  /** The address of the last page of a list, when GitHub names one. */
  readonly last: string | undefined;
}

const linked = (link: string | null, relation: 'next' | 'last'): string | undefined =>
  link
    ?.split(',')
    .map((part) => new RegExp(`<([^>]+)>;\\s*rel="${relation}"`).exec(part)?.[1])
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
  /** The large readings that wait for their turn end here. */
  private large: Promise<void> = Promise.resolve();
  private lastWrite = Number.NEGATIVE_INFINITY;
  /** Answers of reading calls by address, each with the mark GitHub gave it. Oldest first. */
  private readonly answers = new Map<
    string,
    {
      etag: string;
      text: string;
      next: string | undefined;
      last: string | undefined;
      /** A page of a list that is full and the last one: the next entry opens a page after it. */
      fullLastPage: boolean;
    }
  >();
  /** Until when GitHub asked not to be called, by the token it said so to. */
  private readonly blocked = new Map<string, number>();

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
    // A token travels with the call: the address of a next page is followed at GitHub only.
    if (url.origin !== new URL(this.base).origin) {
      throw new Error(
        `GitHub named an address that is not its own, ${url.origin}. ECF does not call it.`,
      );
    }
    for (const [name, value] of Object.entries(query ?? {}))
      url.searchParams.set(name, String(value));
    return url.toString();
  }

  /**
   * Carries work out when the work given here before it is done, whether that ended well or
   * not: for readings that hold much in memory, of which two at once are too much.
   */
  async oneAtATime<T>(work: () => Promise<T>): Promise<T> {
    const before = this.large;
    let done: () => void = () => undefined;
    this.large = new Promise<void>((resolve) => {
      done = resolve;
    });
    await before;
    try {
      return await work();
    } finally {
      done();
    }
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

  /** How long calls with this token are still held back, in milliseconds. None: zero. */
  private heldBack(token: string): number {
    const until = this.blocked.get(token);
    if (until === undefined) return 0;
    const left = until - this.now();
    if (left <= 0) this.blocked.delete(token);
    return Math.max(0, left);
  }

  /** GitHub asked to wait: no call with this token goes out before the time it named. */
  private holdBack(token: string, ms: number): void {
    const now = this.now();
    for (const [held, until] of this.blocked) if (until <= now) this.blocked.delete(held);
    this.blocked.set(token, Math.max(this.blocked.get(token) ?? 0, now + ms));
  }

  /**
   * How long GitHub asks to wait before the call is made again, in milliseconds: for a rate
   * limit as it says, for a reading call also when it is unwell. Nothing when the answer is
   * the answer.
   *
   * @param token The token of the call: a rate limit holds back every call with it.
   */
  private async waitAsked(
    response: Response,
    reads: boolean,
    attempt: number,
    token: string,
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
      this.holdBack(token, wait);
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
    let token = call.token;
    // Whether this call waited as GitHub asked: then it is its turn, whatever others were told.
    let waited = false;
    let renewed = false;
    const once = () =>
      this.fetch(this.address(target, call.query), {
        method,
        headers: {
          Accept: accept,
          Authorization: `Bearer ${token}`,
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
      // GitHub asked to wait: a call that goes out all the same counts against ECF.
      const held = waited ? 0 : this.heldBack(token);
      if (held > 0) throw GitHubError.waiting(Math.ceil(held / 1000));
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
      // The token is no longer taken: nothing was carried out, so another one may try, once.
      if (response.status === 401 && call.renew && !renewed) {
        renewed = true;
        await response.body?.cancel();
        token = await call.renew(token);
        attempt -= 1;
        continue;
      }
      const wait = await this.waitAsked(response, reads, attempt, token);
      if (typeof wait === 'number' && attempt < ATTEMPTS) {
        await response.body?.cancel();
        await this.pause(wait);
        waited = true;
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

  /** @param token The token of the call, to say how long calls with it are held back. */
  private async failure(response: Response, token: string): Promise<GitHubError> {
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
          ? Math.max(1, Math.ceil(reset - this.now() / 1000))
          : (response.status === 403 || response.status === 429) && this.heldBack(token) > 0
            ? Math.ceil(this.heldBack(token) / 1000)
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
    const key = address === undefined ? undefined : `${call.whose ?? ''} ${address}`;
    const known = key === undefined ? undefined : this.answers.get(key);
    const response = await this.send(
      target,
      call,
      'application/vnd.github+json',
      this.callTimeoutMs,
      // A full last page is asked for anew: the entry after it opens a next page, which the
      // page itself does not show, and "not changed" would hide it.
      known?.fullLastPage ? undefined : known?.etag,
    );
    const link = response.headers.get('link');
    if (response.status === 304 && known !== undefined && key !== undefined) {
      await response.body?.cancel();
      // Used now: to the end of the order.
      this.answers.delete(key);
      this.answers.set(key, known);
      return {
        status: 200,
        body: JSON.parse(known.text) as T,
        // Where the pages go on is taken from this answer when it says so.
        next: link === null ? known.next : linked(link, 'next'),
        last: link === null ? known.last : linked(link, 'last'),
      };
    }
    if (!response.ok && !expected.includes(response.status)) {
      throw await this.failure(response, call.token);
    }
    const text = await this.read(() => response.text(), call, this.callTimeoutMs);
    let body: unknown;
    try {
      body = text === '' ? undefined : JSON.parse(text);
    } catch {
      // Nothing of what was sent goes into the message: it may be a page of something in
      // between, or an answer that was cut off.
      throw GitHubError.unanswered(502, `GitHub answered ${response.status} with what is no JSON.`);
    }
    const next = linked(link, 'next');
    const last = linked(link, 'last');
    const etag = response.headers.get('etag');
    if (key !== undefined && address !== undefined) {
      this.answers.delete(key);
      if (response.status === 200 && etag && text !== '' && text.length <= KEPT_ANSWER_CHARACTERS) {
        const perPage = Number(new URL(address).searchParams.get('per_page') ?? Number.NaN);
        const fullLastPage = next === undefined && Array.isArray(body) && body.length >= perPage;
        this.answers.set(key, { etag, text, next, last, fullLastPage });
        for (const oldest of this.answers.keys()) {
          if (this.answers.size <= KEPT_ANSWERS) break;
          this.answers.delete(oldest);
        }
      }
    }
    return { status: response.status, body: body as T, next, last };
  }

  /**
   * All entries of a list, page by page.
   *
   * @param limit Reading stops after this many entries; `complete` then says that more exist.
   * @param pick Where a page is no list itself: takes the entries out of it.
   */
  async list<T>(
    target: string,
    call: Call,
    limit = 1000,
    pick: (page: unknown) => unknown = (page) => page,
  ): Promise<{ entries: T[]; complete: boolean }> {
    const entries: T[] = [];
    let next: string | undefined = target;
    let query: Call['query'] | undefined = { per_page: 100, ...call.query };
    while (next !== undefined) {
      const page: Answer<unknown> = await this.json<unknown>(next, {
        ...call,
        ...(query === undefined ? { query: {} } : { query }),
      });
      const found = pick(page.body);
      if (Array.isArray(found)) entries.push(...(found as T[]));
      next = page.next;
      // The address of the next page carries the query already.
      query = undefined;
      if (entries.length >= limit && next !== undefined) return { entries, complete: false };
    }
    return { entries, complete: true };
  }

  /**
   * The pages of a list from its end: the last page first, then the one before it, each read
   * when it is asked for. For a list GitHub gives oldest first only, where the newest entries
   * are wanted.
   *
   * @param pages The most pages to read from the end.
   * @returns The pages one by one, each in GitHub's order.
   */
  async *pagesFromEnd<T>(target: string, call: Call, pages = 10): AsyncGenerator<T[]> {
    const query = { per_page: 100, ...call.query };
    const page = (answer: Answer<unknown>): T[] =>
      Array.isArray(answer.body) ? (answer.body as T[]) : [];
    const first = await this.json<unknown>(target, { ...call, query });
    if (first.next === undefined) {
      yield page(first);
      return;
    }
    // To the end: the page GitHub calls the last, and on from it while one follows.
    let endAt = first.last ?? first.next;
    let end = await this.json<unknown>(endAt, { ...call, query: {} });
    while (end.next !== undefined) {
      endAt = end.next;
      end = await this.json<unknown>(endAt, { ...call, query: {} });
    }
    yield page(end);
    const address = new URL(endAt);
    const number = Number.parseInt(address.searchParams.get('page') ?? '', 10);
    // Pages GitHub does not number cannot be walked back: what was read is all that is known.
    if (!Number.isFinite(number)) return;
    for (let at = number - 1, read = 1; at >= 1 && read < pages; at -= 1, read += 1) {
      if (at === 1) {
        yield page(first);
      } else {
        address.searchParams.set('page', String(at));
        yield page(await this.json<unknown>(address.toString(), { ...call, query: {} }));
      }
    }
  }

  /** One call that answers in bytes, following where GitHub sends it. */
  async bytes(target: string, call: Call): Promise<Uint8Array> {
    const response = await this.send(
      target,
      call,
      'application/vnd.github+json',
      this.downloadTimeoutMs,
    );
    if (!response.ok) throw await this.failure(response, call.token);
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
