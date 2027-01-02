/**
 * The connection to an ARC-1 server, as both uses of it need it: agents that read, and the
 * deployment.
 */
import { setTimeout } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';

export interface Arc1Connection {
  /** The address of ARC-1's MCP endpoint, for example `https://arc1.example.com/mcp`. */
  url: string;
  /** The key of ECF at ARC-1. Its profile there decides what ECF can do in the SAP system. */
  apiKey: string;
  /** The name of the SAP system for people, for example its system id. */
  label: string;
  /** For tests: the transport to use instead of HTTP. */
  transport?: () => Transport;
  /** For tests: how to wait, in milliseconds. */
  pause?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** How long ECF waits altogether for ARC-1 to take requests again. Its limits are per minute. */
const MAX_WAIT_MS = 180_000;
/** The wait before the next try, where ARC-1 does not say how long. */
const WAIT_MS = 10_000;

/** Whether ARC-1 refused a request because there were too many, and how long it says to wait. */
function tooMany(outcome: { error: unknown } | { result: unknown }): number | undefined {
  if ('error' in outcome) {
    // The limit for an address is an answer of the web server.
    return (outcome.error as { code?: unknown } | null)?.code === 429 ? WAIT_MS : undefined;
  }
  // The limit for a user is an answer of the tool.
  const { isError, content } = outcome.result as { isError?: unknown; content?: unknown };
  const [first] = Array.isArray(content) ? (content as { text?: unknown }[]) : [];
  if (isError !== true || typeof first?.text !== 'string') return undefined;
  try {
    const said = JSON.parse(first.text) as { error?: unknown; retryAfter?: unknown } | null;
    if (said?.error !== 'rate_limited') return undefined;
    return typeof said.retryAfter === 'number' ? (said.retryAfter + 1) * 1000 : WAIT_MS;
  } catch {
    return undefined;
  }
}

/**
 * Makes a request, and makes it again while ARC-1 refuses it because there were too many. ARC-1
 * refuses such a request before it does anything with it, so this is safe for one that changes
 * the system too. Left alone, the limit would end a deployment half way, and would refuse taking
 * back what it wrote as well.
 */
export async function whenTaken<T>(
  connection: Arc1Connection,
  ask: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const pause =
    connection.pause ??
    ((ms: number, stop?: AbortSignal) => setTimeout(ms, undefined, { signal: stop }));
  let waited = 0;
  for (;;) {
    const outcome = await ask().then(
      (result) => ({ result }),
      (error: unknown) => ({ error }),
    );
    const wait = tooMany(outcome);
    if (wait === undefined || waited + wait > MAX_WAIT_MS) {
      if ('error' in outcome) throw outcome.error;
      return outcome.result;
    }
    await pause(wait, signal);
    waited += wait;
  }
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * A reason for a record: one line, and never what a key or a header said. Node says "fetch
 * failed" for every request that did not get through and keeps why in the cause: no such host,
 * a refused connection, a certificate. That is what a person has to read, so it is added.
 */
export function reasonOf(error: unknown): string {
  let message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  const cause = error instanceof Error ? (error.cause as unknown) : undefined;
  if (cause instanceof Error) {
    const code = (cause as { code?: unknown }).code;
    const why = typeof code === 'string' && !cause.message.includes(code) ? `${code} ` : '';
    message += ` (${why}${cause.message})`;
  }
  return message.replace(/\s+/g, ' ').slice(0, 300);
}

/**
 * What a person can do about a connection to ARC-1 that failed, by what the failure said. Empty
 * when it does not tell.
 */
export function adviceOn(reason: string): string {
  if (/\b(?:401|403)\b|unauthori[sz]ed|forbidden/i.test(reason)) {
    return ' Check the key of ECF at ARC-1 and the profile of that key.';
  }
  if (/\brate_limited\b|too many requests/i.test(reason)) {
    return ' ARC-1 takes only so many requests in a minute: raise ARC1_MCP_HTTP_RATE_LIMIT there.';
  }
  if (
    /\b(?:ENOTFOUND|ECONNREFUSED|EHOSTUNREACH|ETIMEDOUT|ECONNRESET)\b|fetch failed/i.test(reason)
  ) {
    return ' Check the address of ARC-1 and whether it runs; on SAP BTP, the destination.';
  }
  return '';
}

/**
 * Whether a call failed because the connection to ARC-1 is gone: it was closed, or the request
 * never got an answer. An answer of ARC-1 that says no is none of that, and neither is a call
 * that ran out of time: the system may still be working on it.
 */
export function lostConnection(error: unknown): boolean {
  if (error instanceof McpError) return error.code === ErrorCode.ConnectionClosed;
  if ((error as { code?: unknown } | null)?.code === 429) return false;
  return !(
    error instanceof Error &&
    (error.name === 'AbortError' || error.name === 'TimeoutError')
  );
}

/**
 * What ARC-1 says when the SAP system gave it no answer at all: the status of a gateway before
 * the system, as the connectivity of a platform answers for a Cloud Connector that is not
 * connected, or no connection.
 */
const NO_ANSWER =
  /\bstatus(?: code)?:? ?(?:502|503|504)\b|\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EHOSTUNREACH)\b|socket hang up/i;

/** Whether a failure ARC-1 reports says that the SAP system gave it no answer. */
export const saysNoAnswer = (answer: string): boolean => NO_ANSWER.test(answer);

/** That the SAP system gave no answer, in the words of ECF, with what a person can look at. */
export const NO_ANSWER_SAID =
  'The SAP system gave ARC-1 no answer: it may be stopped, or the way to it may be closed (on SAP BTP the Cloud Connector).';

/**
 * What ARC-1 answered to a call it could not carry out, as one line for a record. ARC-1 hides
 * the text of the system where it is told to, and what is left then is a status: that a system
 * gave no answer is said first in words, with what ARC-1 said after it.
 */
export function refusalOf(answer: string, length = 300): string {
  const line = answer.replace(/\s+/g, ' ').trim().slice(0, length);
  return saysNoAnswer(line) ? `${NO_ANSWER_SAID} ARC-1 said: ${line}` : line;
}

/** @throws When the connection is one ECF does not open. */
export function checkConnection(connection: Arc1Connection): void {
  if (!/^[\w .-]{1,40}$/.test(connection.label)) {
    throw new Error('The name of the SAP system has a form that no name has.');
  }
  if (connection.apiKey.trim() === '') throw new Error('The key for ARC-1 is empty.');
  let url: URL;
  try {
    url = new URL(connection.url);
  } catch {
    throw new Error('The address of ARC-1 is no address.');
  }
  // The key travels with every request. Unprotected it may only travel on this machine.
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname))) {
    throw new Error('ARC-1 is reached over https, or over http on this machine only.');
  }
}

const transportOf = (connection: Arc1Connection): Transport =>
  connection.transport?.() ??
  new StreamableHTTPClientTransport(new URL(connection.url), {
    requestInit: { headers: { Authorization: `Bearer ${connection.apiKey.trim()}` } },
  });

/**
 * Connects and asks which tools the key of ECF is offered.
 *
 * @throws When ARC-1 cannot be reached. The message does not hold the key.
 */
export async function connect(
  connection: Arc1Connection,
  signal?: AbortSignal,
): Promise<{ client: Client; tools: Awaited<ReturnType<Client['listTools']>>['tools'] }> {
  let client = new Client({ name: 'ECF', version: '0.0.0' });
  const start = async () => {
    // A client that was refused is not used again.
    await client.close().catch(() => {});
    client = new Client({ name: 'ECF', version: '0.0.0' });
    await client.connect(transportOf(connection), signal ? { signal } : {});
    return client.listTools(undefined, signal ? { signal } : {});
  };
  try {
    const listed = await whenTaken(connection, start, signal);
    return { client, tools: listed.tools };
  } catch (error) {
    await client.close().catch(() => {});
    const reason = reasonOf(error);
    throw new Error(
      `The SAP system ${connection.label} could not be reached through ARC-1: ${reason}${adviceOn(reason)}`,
    );
  }
}

/**
 * Why ARC-1 does not take the key of ECF, or nothing when it does.
 *
 * @throws When it could not be told.
 */
export async function keyRefused(
  connection: Arc1Connection,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const client = new Client({ name: 'ECF', version: '0.0.0' });
  try {
    await client.connect(transportOf(connection), signal ? { signal } : {});
    return undefined;
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    const name = error instanceof Error ? error.name : '';
    if (code === 401 || code === 403 || name === 'UnauthorizedError') {
      return 'ARC-1 does not take the key. Check the key of ECF at ARC-1 and the profile of that key.';
    }
    throw error;
  } finally {
    await client.close().catch(() => {});
  }
}

/**
 * Whether ARC-1 answered that what was asked for is not there. Every other failure, a lock, a
 * missing authorisation, a system that does not answer, is no such answer: who takes it for one
 * writes what is there already, or cannot put back what it changed.
 *
 * Where the answer names a status, the status decides, and it has to stand as a status: the
 * digits 404 inside the number of a transport request or the name of an object say nothing.
 * Without a status the words decide, as whole words.
 */
export function saysNotFound(answer: string): boolean {
  const status = /\bstatus(?: code)?:? ?(\d{3})\b/i.exec(answer)?.[1];
  if (status !== undefined) return status === '404';
  return /\b(?:not found|does not exist|no such)\b/i.test(answer);
}
