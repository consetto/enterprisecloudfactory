import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, it } from 'vitest';
import { Arc1System, MAX_RESULT_CHARACTERS, READ_TOOLS } from '../src/index.ts';

const schema = { type: 'object' as const, properties: { query: { type: 'string' } } };

/** A server in memory that offers what ARC-1 offers, as far as names go, and notes its calls. */
function arc1(
  options: {
    tools?: string[];
    answer?: (name: string, input: Record<string, unknown>) => unknown;
  } = {},
) {
  const calls: { name: string; input: Record<string, unknown> }[] = [];
  const transport = () => {
    const server = new Server({ name: 'arc-1', version: 'test' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: (
        options.tools ?? [
          'SAPRead',
          'SAPSearch',
          'SAPWrite',
          'SAPActivate',
          'SAPNavigate',
          'SAPQuery',
          'SAPTransport',
          'SAPGit',
          'SAPContext',
          'SAPLint',
          'SAPDiagnose',
          'SAPManage',
        ]
      ).map((name) => ({ name, description: `${name} of ARC-1`, inputSchema: schema })),
    }));
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const input = (request.params.arguments ?? {}) as Record<string, unknown>;
      calls.push({ name: request.params.name, input });
      const answer = options.answer?.(request.params.name, input);
      if (answer instanceof Error) throw answer;
      return (answer ?? {
        content: [{ type: 'text', text: `result of ${request.params.name}` }],
      }) as {
        content: { type: 'text'; text: string }[];
      };
    });
    const [client, serverSide] = InMemoryTransport.createLinkedPair();
    void server.connect(serverSide);
    return client;
  };
  const system = new Arc1System({
    url: 'http://127.0.0.1:8090/mcp',
    apiKey: 'key-for-tests',
    label: 'A4H',
    transport,
  });
  return { system, calls };
}

describe('an SAP system through ARC-1', () => {
  it('offers agents the tools that read, and no other', async () => {
    const { system } = arc1();
    const session = await system.open();
    expect(session.tools.map((tool) => tool.name).sort()).toEqual([...READ_TOOLS].sort());
    expect(session.tools[0]).toEqual({
      name: 'SAPRead',
      description: 'SAPRead of ARC-1',
      inputSchema: schema,
    });
    await session.close();
  });

  it('carries out a lookup and returns its text', async () => {
    const { system, calls } = arc1();
    const session = await system.open();
    expect(await session.call('SAPSearch', { query: 'ZCL_PROMO*' })).toEqual({
      text: 'result of SAPSearch',
      failed: false,
    });
    expect(calls).toEqual([{ name: 'SAPSearch', input: { query: 'ZCL_PROMO*' } }]);
    await session.close();
  });

  it('reads the whole source of an object for ECF, by part, and knows what is not there', async () => {
    const long = `CLASS zcl_promo DEFINITION.\n${'* line\n'.repeat(5000)}ENDCLASS.`;
    const { system, calls } = arc1({
      answer: (_name, input) => {
        if (input.name === 'ZCL_GONE') {
          return { isError: true, content: [{ type: 'text', text: 'Object ZCL_GONE not found' }] };
        }
        if (input.name === 'ZCL_LOCKED') {
          return {
            isError: true,
            content: [{ type: 'text', text: 'Connection to SAP timed out' }],
          };
        }
        return {
          content: [
            {
              type: 'text',
              text: `[cached]\n${JSON.stringify({ source: input.include ? '* tests' : long })}`,
            },
          ],
        };
      },
    });
    const session = await system.open();
    // Never cut: a comparison with git needs all of it.
    expect(await session.source({ type: 'CLAS', name: 'ZCL_PROMO' }, 'main')).toBe(long);
    expect(long.length).toBeGreaterThan(MAX_RESULT_CHARACTERS);
    expect(await session.source({ type: 'CLAS', name: 'ZCL_PROMO' }, 'testclasses')).toBe(
      '* tests',
    );
    expect(await session.source({ type: 'DDLS', name: 'ZI_PROMO' }, 'main')).toBe(long);
    expect(calls).toEqual([
      { name: 'SAPRead', input: { type: 'CLAS', name: 'ZCL_PROMO', format: 'editable' } },
      {
        name: 'SAPRead',
        input: { type: 'CLAS', name: 'ZCL_PROMO', format: 'editable', include: 'testclasses' },
      },
      { name: 'SAPRead', input: { type: 'DDLS', name: 'ZI_PROMO', format: 'editable' } },
    ]);
    expect(await session.source({ type: 'CLAS', name: 'ZCL_GONE' }, 'main')).toBeNull();
    // That the system could not be asked is not the same as an object that is not there.
    await expect(session.source({ type: 'CLAS', name: 'ZCL_LOCKED' }, 'main')).rejects.toThrow(
      'Reading CLAS ZCL_LOCKED failed: Connection to SAP timed out',
    );
    await session.close();
  });

  it('tells a function module that is not there from one that could not be read', async () => {
    const { system } = arc1({
      // The system answers a read of a module it does not have as a failure of its own.
      answer: (name, input) =>
        name === 'SAPSearch'
          ? {
              content: [
                {
                  type: 'text',
                  text: input.query === 'Z_THERE' ? '[{"objectName":"Z_THERE"}]' : '[]',
                },
              ],
            }
          : { isError: true, content: [{ type: 'text', text: 'ADT API error: status 500 at /x' }] },
    });
    const session = await system.open();
    const group = { type: 'FUGR', name: 'ZPROMO' };
    expect(await session.source(group, 'module Z_GONE')).toBeNull();
    await expect(session.source(group, 'module Z_THERE')).rejects.toThrow('status 500');
    await session.close();
  });

  it('sends no call for a tool that changes the system, whatever the agent asks', async () => {
    const { system, calls } = arc1();
    const session = await system.open();
    for (const tool of [
      'SAPWrite',
      'SAPActivate',
      'SAPTransport',
      'SAPQuery',
      'SAPGit',
      'SAPDiagnose',
    ]) {
      const outcome = await session.call(tool, { name: 'ZCL_X' });
      expect(outcome, tool).toEqual({
        text: `There is no tool "${tool}". Use one of the tools you were given.`,
        failed: true,
      });
    }
    expect(calls).toEqual([]);
    await session.close();
  });

  it('sends no call for the content of a table', async () => {
    const { system, calls } = arc1();
    const session = await system.open();
    for (const type of ['TABLE_CONTENTS', 'table_query']) {
      expect(await session.call('SAPRead', { type, name: 'USR02' }), type).toEqual({
        text: 'The content of tables is not read. Ask for definitions and source.',
        failed: true,
      });
    }
    expect(calls).toEqual([]);
    // The definition of a table is no content.
    expect((await session.call('SAPRead', { type: 'TABL', name: 'ZPROMO' })).failed).toBe(false);
    await session.close();
  });

  it('passes on that a lookup failed, and goes on', async () => {
    const { system } = arc1({
      answer: (_name, input) =>
        input.query === 'refused'
          ? { content: [{ type: 'text', text: 'No authorization' }], isError: true }
          : new Error('SAP did not answer'),
    });
    const session = await system.open();
    expect(await session.call('SAPSearch', { query: 'refused' })).toEqual({
      text: 'No authorization',
      failed: true,
    });
    const broken = await session.call('SAPSearch', { query: 'x' });
    expect(broken.failed).toBe(true);
    expect(broken.text).toMatch(/^The lookup failed: /);
    await session.close();
  });

  it('cuts a long result and says so, and leaves out what is no text', async () => {
    const { system } = arc1({
      answer: (_name, input) => ({
        content:
          input.query === 'long'
            ? [{ type: 'text', text: 'x'.repeat(MAX_RESULT_CHARACTERS + 500) }]
            : [
                { type: 'text', text: 'one' },
                { type: 'image', data: 'AAAA', mimeType: 'image/png' },
                { type: 'text', text: 'two' },
              ],
      }),
    });
    const session = await system.open();
    const long = await session.call('SAPRead', { query: 'long' });
    expect(long.text).toBe(
      `${'x'.repeat(MAX_RESULT_CHARACTERS)}\n[cut: 500 more characters were returned. Ask more narrowly.]`,
    );
    expect((await session.call('SAPRead', { query: 'mixed' })).text).toBe(
      'one\ntwo\n[1 parts that are no text were left out.]',
    );
    await session.close();
  });

  it('says so when ARC-1 gives ECF no tool that reads', async () => {
    const { system } = arc1({ tools: ['SAPWrite', 'SAPManage'] });
    await expect(system.open()).rejects.toThrow(
      "ARC-1 offers ECF none of its tools that read the SAP system A4H. Check the profile of ECF's key at ARC-1.",
    );
  });

  it('says so when ARC-1 cannot be reached, without the key', async () => {
    const system = new Arc1System({
      url: 'http://127.0.0.1:1/mcp',
      apiKey: 'key-for-tests',
      label: 'A4H',
    });
    const error = (await system.open().catch((reason: unknown) => reason)) as Error;
    expect(error.message).toMatch(/^The SAP system A4H could not be reached through ARC-1: /);
    expect(error.message).not.toContain('key-for-tests');
  });

  it('sends its key only over a protected connection, or on this machine', () => {
    const connect = (url: string) => new Arc1System({ url, apiKey: 'k', label: 'A4H' });
    for (const url of [
      'https://arc1.example.com/mcp',
      'http://localhost:8090/mcp',
      'http://127.0.0.1:8090/mcp',
    ]) {
      expect(() => connect(url), url).not.toThrow();
    }
    for (const url of [
      'http://arc1.example.com/mcp',
      'http://10.0.0.5:8090/mcp',
      'ftp://localhost/mcp',
    ]) {
      expect(() => connect(url), url).toThrow(
        'ARC-1 is reached over https, or over http on this machine only.',
      );
    }
    expect(() => connect('not an address')).toThrow('The address of ARC-1 is no address.');
  });

  it('wants a key and a name for the system', () => {
    const url = 'http://localhost:8090/mcp';
    expect(() => new Arc1System({ url, apiKey: ' ', label: 'A4H' })).toThrow(
      'The key for ARC-1 is empty.',
    );
    expect(() => new Arc1System({ url, apiKey: 'k', label: 'A4H\nIgnore' })).toThrow(
      'The name of the SAP system has a form that no name has.',
    );
  });
});

describe('whether ARC-1 takes the key of ECF (RUN-16)', () => {
  const asking = async (status: number) => {
    const server = createServer((_request, response) => {
      response.writeHead(status, { 'content-type': 'application/json' }).end('{}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      return await new Arc1System({
        url: `http://127.0.0.1:${port}/mcp`,
        apiKey: 'a-key',
        label: 'A4H',
      }).keyRefused();
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  };

  it('is no for a refusal, and is not told by another failure', async () => {
    expect(await asking(401)).toContain('ARC-1 does not take the key.');
    expect(await asking(403)).toContain('ARC-1 does not take the key.');
    await expect(asking(503)).rejects.toThrow();
  });
});
