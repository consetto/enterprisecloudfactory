/**
 * GitHub in memory for the tests of the adapter: answers by method and path as the REST
 * interface was seen and is documented to answer, and notes every call.
 */
import { generateKeyPairSync } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { GitHub } from '../src/index.ts';

export interface Seen {
  readonly method: string;
  readonly path: string;
  readonly query: Readonly<Record<string, string>>;
  readonly body: unknown;
  /** The token the call carried. */
  readonly token: string;
  readonly headers: Readonly<Record<string, string>>;
}

export type Reply =
  | {
      readonly status?: number;
      readonly json: unknown;
      readonly link?: string;
      readonly headers?: Readonly<Record<string, string>>;
    }
  | { readonly status?: number; readonly bytes: Uint8Array }
  | {
      readonly status: number;
      readonly text: string;
      readonly retryAfter?: number;
      readonly headers?: Readonly<Record<string, string>>;
    }
  /** GitHub gives no answer until the call is given up. */
  | { readonly hangs: true }
  /** No connection comes about, or one breaks, with the code of the failure. */
  | { readonly connection: string };

export type Route = (seen: Seen) => Reply;

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
export const PRIVATE_KEY = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
export const PUBLIC_KEY = publicKey;

export const REPOSITORY = 'consetto/test-repo';
export const ROOT = '/repos/consetto/test-repo';

/**
 * @param routes Answers by `METHOD /path`. The sign-in of the App is answered by itself.
 */
export function fakeGitHub(
  routes: Record<string, Route>,
  options: {
    now?: () => number;
    webhookSecret?: string;
    installed?: boolean;
    /** The time limit of one call, in milliseconds. */
    callTimeoutMs?: number;
    /** The most bytes of one download. */
    downloadLimitBytes?: number;
    /** Told every pause the adapter asks for: a test whose time moves lets it pass here. */
    onPause?: (ms: number) => void;
  } = {},
) {
  const calls: Seen[] = [];
  /** The pauses the adapter asked for, in milliseconds. None is waited. */
  const paused: number[] = [];
  const now = options.now ?? (() => Date.parse('2026-12-04T10:00:00Z'));
  let issued = 0;
  const signIn: Record<string, Route> = {
    [`GET ${ROOT}/installation`]: () =>
      options.installed === false
        ? { status: 404, json: { message: 'Not Found' } }
        : { json: { id: 77 } },
    // The App is installed in one place.
    'GET /app/installations': () => ({ json: options.installed === false ? [] : [{ id: 77 }] }),
    'POST /app/installations/77/access_tokens': (seen) => {
      issued += 1;
      const permissions = (seen.body as { permissions: Record<string, string> }).permissions;
      return {
        status: 201,
        json: {
          token: `ghs_${Object.keys(permissions).sort().join('+')}_${issued}`,
          expires_at: new Date(now() + 3_600_000).toISOString(),
        },
      };
    },
  };
  const fetcher = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const headers = Object.fromEntries(
      Object.entries((init?.headers ?? {}) as Record<string, string>).map(([name, value]) => [
        name.toLowerCase(),
        value,
      ]),
    );
    const seen: Seen = {
      method: init?.method ?? 'GET',
      path: decodeURIComponent(url.pathname),
      query: Object.fromEntries(url.searchParams),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      token: (headers.authorization ?? '').replace(/^Bearer /, ''),
      headers,
    };
    calls.push(seen);
    const route = routes[`${seen.method} ${seen.path}`] ?? signIn[`${seen.method} ${seen.path}`];
    if (!route) return Response.json({ message: 'Not Found' }, { status: 404 });
    const reply = route(seen);
    if ('hangs' in reply) {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
    }
    if ('connection' in reply) {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: reply.connection } });
    }
    if ('bytes' in reply) return new Response(reply.bytes, { status: reply.status ?? 200 });
    if ('text' in reply) {
      return new Response(reply.text === '' ? null : reply.text, {
        status: reply.status,
        headers: {
          ...(reply.retryAfter === undefined ? {} : { 'retry-after': String(reply.retryAfter) }),
          ...reply.headers,
        },
      });
    }
    return Response.json(reply.json, {
      status: reply.status ?? 200,
      headers: { ...(reply.link ? { link: reply.link } : {}), ...reply.headers },
    });
  };
  const github = new GitHub({
    appId: 'Iv23liEXAMPLE',
    privateKey: PRIVATE_KEY,
    fetch: fetcher,
    now,
    api: {
      pause: async (ms) => {
        paused.push(Math.round(ms));
        options.onPause?.(ms);
      },
      ...(options.callTimeoutMs === undefined ? {} : { callTimeoutMs: options.callTimeoutMs }),
      ...(options.downloadLimitBytes === undefined
        ? {}
        : { downloadLimitBytes: options.downloadLimitBytes }),
    },
    ...(options.webhookSecret === undefined ? {} : { webhookSecret: options.webhookSecret }),
  });
  /** The calls without those of the sign-in. */
  const work = () =>
    calls.filter((call) => !call.path.endsWith('/installation') && !call.path.startsWith('/app/'));
  return { github, repository: github.repository(REPOSITORY), calls, work, paused };
}

/** A tar archive as GitHub wraps a revision: everything in one folder, long paths in a header before the file. */
export function archiveOf(files: Record<string, string | Uint8Array>): Uint8Array {
  const blocks: Uint8Array[] = [];
  const entry = (name: string, type: string, data: Uint8Array) => {
    const header = new Uint8Array(512);
    const write = (text: string, at: number) => header.set(new TextEncoder().encode(text), at);
    write(name, 0);
    write('0000644\0', 100);
    write(`${data.length.toString(8).padStart(11, '0')}\0`, 124);
    write(type, 156);
    write('ustar\0', 257);
    blocks.push(header, data, new Uint8Array((512 - (data.length % 512)) % 512));
  };
  const root = 'consetto-test-repo-603a6d1';
  entry(
    'pax_global_header',
    'g',
    new TextEncoder().encode('52 comment=603a6d1603a6d1603a6d1603a6d1603a6d1603a\n'),
  );
  entry(`${root}/`, '5', new Uint8Array());
  for (const [path, content] of Object.entries(files)) {
    const data = typeof content === 'string' ? new TextEncoder().encode(content) : content;
    const full = `${root}/${path}`;
    if (full.length > 100) {
      const record = ` path=${full}\n`;
      let length = record.length + 2;
      if (String(length).length + record.length !== length) length += 1;
      entry('PaxHeader', 'x', new TextEncoder().encode(`${length}${record}`));
      entry(full.slice(0, 100), '0', data);
    } else {
      entry(full, '0', data);
    }
  }
  blocks.push(new Uint8Array(1024));
  return gzipSync(Buffer.concat(blocks));
}
