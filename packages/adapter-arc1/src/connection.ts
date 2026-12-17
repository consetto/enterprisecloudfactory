/**
 * The connection to an ARC-1 server, as both uses of it need it: agents that read, and the
 * deployment.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';

export interface Arc1Connection {
  /** The address of ARC-1's MCP endpoint, for example `https://arc1.example.com/mcp`. */
  url: string;
  /** The key of ECF at ARC-1. Its profile there decides what ECF can do in the SAP system. */
  apiKey: string;
  /** The name of the SAP system for people, for example its system id. */
  label: string;
  /** For tests: the transport to use instead of HTTP. */
  transport?: () => Transport;
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** A reason for a record: one line, and never what a key or a header said. */
export function reasonOf(error: unknown): string {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return message.replace(/\s+/g, ' ').slice(0, 300);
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

/**
 * Connects and asks which tools the key of ECF is offered.
 *
 * @throws When ARC-1 cannot be reached. The message does not hold the key.
 */
export async function connect(
  connection: Arc1Connection,
  signal?: AbortSignal,
): Promise<{ client: Client; tools: Awaited<ReturnType<Client['listTools']>>['tools'] }> {
  const client = new Client({ name: 'ECF', version: '0.0.0' });
  try {
    const transport =
      connection.transport?.() ??
      new StreamableHTTPClientTransport(new URL(connection.url), {
        requestInit: { headers: { Authorization: `Bearer ${connection.apiKey.trim()}` } },
      });
    await client.connect(transport, signal ? { signal } : {});
    const listed = await client.listTools(undefined, signal ? { signal } : {});
    return { client, tools: listed.tools };
  } catch (error) {
    await client.close().catch(() => {});
    throw new Error(
      `The SAP system ${connection.label} could not be reached through ARC-1: ${reasonOf(error)}`,
    );
  }
}

/**
 * Whether ARC-1 answered that what was asked for is not there. Every other failure, a lock, a
 * missing authorisation, a system that does not answer, is no such answer: who takes it for one
 * writes what is there already, or cannot put back what it changed.
 */
export const saysNotFound = (answer: string): boolean =>
  /not found|does not exist|404|no such/i.test(answer);
