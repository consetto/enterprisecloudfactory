/**
 * An SAP ABAP system as agents of ECF may read it, through ARC-1 (requirements D44; architecture
 * AD-18). This is the only package of ECF that speaks to ARC-1.
 *
 * ARC-1 is a server of its own that holds the connection to the SAP system and its credentials;
 * ECF holds a key for ARC-1 and nothing of the SAP system. Reading only is kept in three places
 * that do not depend on what an agent asks for:
 *
 *   1. here: of the tools ARC-1 offers, agents get the four that read, and a request for the
 *      content of a table is refused before it is sent;
 *   2. in ARC-1: the key of ECF has a profile that reads only, without table contents and SQL;
 *   3. in the SAP system: the user behind ARC-1 has display rights.
 *
 * ARC-1 is used unchanged (D17).
 */
import type { SystemPort, SystemSession, SystemTool, ToolOutcome } from '@ecf/core';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  type Arc1Connection,
  checkConnection,
  connect,
  keyRefused,
  reasonOf,
  refusalOf,
  saysNotFound,
  whenTaken,
} from './connection.ts';

export type { Arc1Connection } from './connection.ts';
export { Arc1Deployment, DEPLOYMENT_TOOLS } from './deployment.ts';

import { jsonOf } from './deployment.ts';
import { comparable, DEFINITION_TYPES, partArguments } from './parts.ts';

/**
 * The tools of ARC-1 that agents of ECF get: search, read source and definitions, navigate to
 * definitions and references, and dependencies with where-used. Everything else ARC-1 can do,
 * such as writing, activating, transports, SQL, running tests, stays out.
 */
export const READ_TOOLS: readonly string[] = ['SAPSearch', 'SAPRead', 'SAPNavigate', 'SAPContext'];

/** What one lookup may return, in characters. More is cut, and the agent is told. */
export const MAX_RESULT_CHARACTERS = 20_000;

/** How long one lookup may take, in milliseconds. */
const CALL_TIMEOUT_MS = 60_000;

/** Kinds of read that return the content of tables. ECF asks for none of them. */
const TABLE_CONTENT = /^TABLE_(CONTENTS|QUERY)$/i;

export class Arc1System implements SystemPort {
  readonly label: string;
  private readonly connection: Arc1Connection;

  constructor(connection: Arc1Connection) {
    checkConnection(connection);
    this.label = connection.label;
    this.connection = connection;
  }

  keyRefused(signal?: AbortSignal): Promise<string | undefined> {
    return keyRefused(this.connection, signal);
  }

  async open(signal?: AbortSignal): Promise<SystemSession> {
    const { label, connection } = this;
    const { client, tools: listed } = await connect(this.connection, signal);
    const tools: SystemTool[] = listed
      .filter((tool) => READ_TOOLS.includes(tool.name))
      .map((tool) => ({
        name: tool.name,
        description: tool.description ?? '',
        inputSchema: tool.inputSchema as Record<string, unknown>,
      }));
    if (tools.length === 0) {
      await client.close().catch(() => {});
      throw new Error(
        `ARC-1 offers ECF none of its tools that read the SAP system ${label}. Check the profile of ECF's key at ARC-1.`,
      );
    }
    const offered = new Set(tools.map((tool) => tool.name));

    const call = async (
      tool: string,
      input: Readonly<Record<string, unknown>>,
    ): Promise<ToolOutcome> => {
      // What an agent asks for is checked here, whatever ARC-1 would do with it.
      if (!offered.has(tool)) {
        return {
          text: `There is no tool "${tool}". Use one of the tools you were given.`,
          failed: true,
        };
      }
      if (
        Object.values(input).some((value) => typeof value === 'string' && TABLE_CONTENT.test(value))
      ) {
        return {
          text: 'The content of tables is not read. Ask for definitions and source.',
          failed: true,
        };
      }
      let result: Awaited<ReturnType<Client['callTool']>>;
      try {
        result = await whenTaken(
          connection,
          () =>
            client.callTool({ name: tool, arguments: { ...input } }, undefined, {
              timeout: CALL_TIMEOUT_MS,
              ...(signal ? { signal } : {}),
            }),
          signal,
        );
      } catch (error) {
        // The lookup could not be made. The agent hears it and can go on without it.
        return { text: `The lookup failed: ${reasonOf(error)}`, failed: true };
      }
      const parts = Array.isArray(result.content) ? result.content : [];
      const texts = parts
        .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
        .map((part) => part.text);
      const other = parts.length - texts.length;
      let text = texts.join('\n');
      if (other > 0) text += `\n[${other} parts that are no text were left out.]`;
      if (text.length > MAX_RESULT_CHARACTERS) {
        text = `${text.slice(0, MAX_RESULT_CHARACTERS)}\n[cut: ${text.length - MAX_RESULT_CHARACTERS} more characters were returned. Ask more narrowly.]`;
      }
      return { text, failed: result.isError === true };
    };

    // For ECF itself, to compare with git: the whole source, never cut, and only through the
    // tool that reads.
    const source = async (
      object: { readonly type: string; readonly name: string },
      part: string,
    ): Promise<string | null> => {
      const found = await sourceOf(object, part);
      // An include is a program in git and a type of its own for ARC-1, which does not find it
      // as a program.
      return found === null && object.type === 'PROG'
        ? sourceOf({ type: 'INCL', name: object.name }, part)
        : found;
    };
    /** Whether the system has a module, as far as its search says. Other parts count as there. */
    const moduleExists = async (part: string): Promise<boolean> => {
      const name = /^module (.+)$/.exec(part)?.[1];
      if (name === undefined || !offered.has('SAPSearch')) return true;
      const found = await call('SAPSearch', { query: name, objectType: 'FUNC', maxResults: 50 });
      return found.failed || found.text.toUpperCase().includes(`"${name.toUpperCase()}"`);
    };
    const sourceOf = async (
      object: { readonly type: string; readonly name: string },
      part: string,
    ): Promise<string | null> => {
      if (!offered.has('SAPRead')) {
        throw new Error(`ARC-1 does not offer ECF the tool that reads source of ${label}.`);
      }
      let result: Awaited<ReturnType<Client['callTool']>>;
      try {
        result = await whenTaken(
          connection,
          () =>
            client.callTool(
              {
                name: 'SAPRead',
                arguments: {
                  ...partArguments(object.type, object.name, part),
                  ...(DEFINITION_TYPES.has(object.type)
                    ? { version: 'active' }
                    : { format: 'editable' }),
                },
              },
              undefined,
              { timeout: CALL_TIMEOUT_MS, ...(signal ? { signal } : {}) },
            ),
          signal,
        );
      } catch (error) {
        throw new Error(`Reading ${object.type} ${object.name} failed: ${reasonOf(error)}`);
      }
      const parts = Array.isArray(result.content) ? result.content : [];
      const answer = parts
        .filter((each): each is { type: 'text'; text: string } => each.type === 'text')
        .map((each) => each.text)
        .join('\n');
      if (result.isError === true) {
        // ARC-1 answers a read of what is not there as an error that says so.
        if (saysNotFound(answer)) return null;
        // Of a function module that is not there the system says that it failed.
        if (object.type === 'FUGR' && !(await moduleExists(part))) return null;
        throw new Error(`Reading ${object.type} ${object.name} failed: ${refusalOf(answer)}`);
      }
      const read = (jsonOf(answer) as { source?: unknown } | null)?.source;
      return typeof read === 'string' ? comparable(object.type, part, read) : null;
    };

    return { tools, call, source, close: () => client.close() };
  }
}
