/**
 * Calls of GitHub's REST interface: one place for the address, the headers every call carries,
 * the form of errors, and the pages of a list.
 */

/** The version of the interface this adapter was written against. */
export const API_VERSION = '2026-03-10';

const USER_AGENT = 'enterprise-cloud-factory';

/** How often a reading call is repeated when GitHub answers that it is unwell. */
const READ_ATTEMPTS = 3;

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
}

export interface Call {
  readonly method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  /** The value of the `Authorization` header after `Bearer`. */
  readonly token: string;
  readonly query?: Readonly<Record<string, string | number>>;
  readonly body?: unknown;
  readonly signal?: AbortSignal;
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

export class Api {
  private readonly base: string;
  private readonly fetch: Fetch;
  private readonly pause: (ms: number) => Promise<void>;

  constructor(
    base: string,
    fetcher: Fetch,
    pause: (ms: number) => Promise<void> = (ms) =>
      new Promise((resolve) => {
        setTimeout(resolve, ms);
      }),
  ) {
    this.base = base.replace(/\/+$/, '');
    this.fetch = fetcher;
    this.pause = pause;
  }

  private address(target: string, query?: Call['query']): string {
    const url = new URL(/^https?:/.test(target) ? target : `${this.base}${target}`);
    for (const [name, value] of Object.entries(query ?? {}))
      url.searchParams.set(name, String(value));
    return url.toString();
  }

  private async send(target: string, call: Call, accept: string): Promise<Response> {
    const method = call.method ?? 'GET';
    for (let attempt = 1; ; attempt += 1) {
      const response = await this.fetch(this.address(target, call.query), {
        method,
        headers: {
          Accept: accept,
          Authorization: `Bearer ${call.token}`,
          'User-Agent': USER_AGENT,
          'X-GitHub-Api-Version': API_VERSION,
          ...(call.body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }),
        ...(call.signal ? { signal: call.signal } : {}),
      });
      // Repeating is safe for a call that only reads.
      if (method === 'GET' && response.status >= 502 && response.status <= 504) {
        if (attempt < READ_ATTEMPTS) {
          await response.body?.cancel();
          await this.pause(500 * 2 ** (attempt - 1));
          continue;
        }
      }
      return response;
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
    const after = Number.parseInt(response.headers.get('retry-after') ?? '', 10);
    return new GitHubError(
      response.status,
      message.replace(/\s+/g, ' ').slice(0, 300) || response.statusText,
      Number.isFinite(after) ? after : undefined,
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
    const response = await this.send(target, call, 'application/vnd.github+json');
    if (!response.ok && !expected.includes(response.status)) throw await Api.failure(response);
    const text = await response.text();
    return {
      status: response.status,
      body: (text === '' ? undefined : JSON.parse(text)) as T,
      next: nextOf(response.headers.get('link')),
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
    const response = await this.send(target, call, 'application/vnd.github+json');
    if (!response.ok) throw await Api.failure(response);
    return new Uint8Array(await response.arrayBuffer());
  }
}
