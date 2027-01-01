import type { DeployObject } from '@ecf/abap-deploy';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, it } from 'vitest';
import {
  adviceOn,
  reasonOf,
  refusalOf,
  saysNoAnswer,
  saysNotFound,
  whenTaken,
} from '../src/connection.ts';
import { Arc1Deployment, DEPLOYMENT_TOOLS } from '../src/index.ts';

type Input = Record<string, unknown>;
/** Instead of an answer: the connection is closed while the call waits. */
const LOST = Symbol('the connection is lost');
type Answer = string | { text: string; isError: true } | Error | typeof LOST;

/**
 * A server in memory that answers as ARC-1 was seen to answer (1.11.0 on A4H), and notes its
 * calls.
 */
function arc1(
  answer: (tool: string, input: Input) => Answer,
  tools = DEPLOYMENT_TOOLS,
  pauses: number[] = [],
) {
  const calls: { tool: string; input: Input }[] = [];
  /** How often a connection was opened. */
  const opened = { count: 0 };
  const transport = () => {
    opened.count += 1;
    const server = new Server({ name: 'arc-1', version: 'test' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: tools.map((name) => ({ name, inputSchema: { type: 'object' as const } })),
    }));
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const input = (request.params.arguments ?? {}) as Input;
      calls.push({ tool: request.params.name, input });
      const answered = answer(request.params.name, input);
      if (answered instanceof Error) throw answered;
      if (answered === LOST) {
        await serverSide.close();
        return new Promise<never>(() => {});
      }
      return typeof answered === 'string'
        ? { content: [{ type: 'text', text: answered }] }
        : { content: [{ type: 'text', text: answered.text }], isError: true };
    });
    const [client, serverSide] = InMemoryTransport.createLinkedPair();
    void server.connect(serverSide);
    return client;
  };
  const system = new Arc1Deployment({
    url: 'http://127.0.0.1:8090/mcp',
    apiKey: 'key-for-tests',
    label: 'A4H',
    transport,
    pause: async (ms) => void pauses.push(ms),
  });
  return { system, calls, opened };
}

const version = (sha256: string, available = true) => ({ available, statusCode: 200, sha256 });
const hit = (objectType: string, objectName: string, packageName = '$ECF_T1') =>
  JSON.stringify([{ objectType, objectName, description: `Text of ${objectName}`, packageName }]);

const classObject: DeployObject = {
  type: 'CLAS',
  name: 'ZCL_PROMO',
  package: 'ZPROMO',
  description: 'Promotions',
  definition: {
    kind: 'source',
    layout: 'kept',
    parts: [
      { part: 'main', source: 'CLASS zcl_promo DEFINITION PUBLIC. ENDCLASS.\n' },
      { part: 'testclasses', source: '" tests\n' },
    ],
  },
};

const domainObject: DeployObject = {
  type: 'DOMA',
  name: 'ZPROMO_STATE',
  package: 'ZPROMO',
  description: 'State',
  definition: {
    kind: 'domain',
    value: {
      name: 'ZPROMO_STATE',
      description: 'State',
      dataType: 'CHAR',
      length: 1,
      decimals: 0,
      outputLength: 1,
      conversionExit: '',
      signed: false,
      lowercase: false,
      valueTable: '',
      fixedValues: [
        { low: 'A', high: '', description: 'Active' },
        { low: 'B', high: 'D', description: 'Others' },
      ],
    },
  },
};

describe('the state of an object, read through ARC-1', () => {
  it('is that it does not exist when the search does not find it under this name and type', async () => {
    const { system, calls } = arc1(() =>
      // The search also finds names that only begin alike, and objects of other types.
      JSON.stringify([
        { objectType: 'CLAS/OC', objectName: 'ZCL_PROMO_RULES', packageName: 'ZPROMO' },
        { objectType: 'INTF/OI', objectName: 'ZCL_PROMO', packageName: 'ZPROMO' },
      ]),
    );
    const session = await system.open();
    expect(await session.state({ type: 'CLAS', name: 'ZCL_PROMO' })).toEqual({
      exists: false,
      package: null,
      description: null,
      parts: {},
      values: null,
    });
    expect(calls).toEqual([
      { tool: 'SAPSearch', input: { query: 'ZCL_PROMO', objectType: 'CLAS', maxResults: 50 } },
    ]);
    await session.close();
  });

  it('holds the hashes of the parts of a class, and what a developer sees where a part has no other version', async () => {
    const { system } = arc1((tool) =>
      tool === 'SAPSearch'
        ? `[cached]\n${hit('CLAS/OC', 'ZCL_PROMO', 'ZPROMO')}`
        : JSON.stringify({
            type: 'CLAS',
            hasInactiveDivergence: true,
            sections: [
              { section: 'main', active: version('aa'), inactive: version('bb') },
              { section: 'testclasses', active: version('cc'), inactive: version('', false) },
              { section: 'something new', active: version('dd'), inactive: version('dd') },
            ],
          }),
    );
    const session = await system.open();
    expect(await session.state({ type: 'CLAS', name: 'ZCL_PROMO' })).toEqual({
      exists: true,
      package: 'ZPROMO',
      description: 'Text of ZCL_PROMO',
      parts: {
        main: { active: 'aa', inactive: 'bb' },
        testclasses: { active: 'cc', inactive: 'cc' },
      },
      values: null,
    });
    await session.close();
  });

  it('holds the values of an object without source, in the names of ECF', async () => {
    const { system, calls } = arc1((tool) =>
      tool === 'SAPSearch'
        ? hit('DOMA/DD', 'ZPROMO_STATE', 'ZPROMO')
        : JSON.stringify({
            name: 'ZPROMO_STATE',
            description: 'State',
            dataType: 'CHAR',
            length: '000001',
            decimals: '000000',
            outputLength: '000001',
            conversionExit: '',
            signExists: false,
            lowercase: false,
            valueTable: '',
            fixedValues: [
              { low: 'A', high: '', description: 'Active' },
              { low: 'B', high: 'D', description: 'Others' },
            ],
            package: 'ZPROMO',
          }),
    );
    const session = await system.open();
    const state = await session.state({ type: 'DOMA', name: 'ZPROMO_STATE' });
    expect(state.values).toEqual(domainObject.definition);
    expect(calls[1]).toEqual({ tool: 'SAPRead', input: { type: 'DOMA', name: 'ZPROMO_STATE' } });
    await session.close();
  });

  it('holds a data element, a message class and a service binding as they are compared with git', async () => {
    const rows: Record<string, Record<string, unknown>> = {
      // Typed by a domain. Lengths come as text with leading zeros.
      ZPROMO_PRICE: {
        description: 'Promotion price',
        typeKind: 'domain',
        typeName: 'ZPRICE',
        shortLabel: 'Promo Pr.',
        shortLength: '10',
        mediumLabel: 'Promotion Price',
        mediumLength: '20',
        longLabel: 'Promotion Price',
        longLength: '40',
        headingLabel: 'Promotion Price',
        headingLength: '000055',
        searchHelp: 'ZSH_PRICE',
        searchHelpParameter: 'PRICE',
        setGetParameter: 'ZPR',
        defaultComponentName: 'PRICE',
        changeDocument: true,
        deactivateInputHistory: 'true',
      },
      // Typed by a built-in type; what the system leaves out is empty or zero.
      ZPROMO_NOTE: {
        description: 'Note',
        typeKind: 'predefinedAbapType',
        dataType: 'CHAR',
        length: '000030',
        decimals: '000000',
      },
      ZPROMO: {
        description: 'Promotion messages',
        messages: [
          { number: '1', shortText: 'Product &1 is unknown.' },
          { number: '012', shortText: 'Promotion &1 overlaps &2.' },
        ],
      },
      ZUI_PROMO_O4: {
        description: 'Promotions, OData V4',
        odataVersion: 'V4',
        bindingCategory: 'ui',
        serviceName: 'ZUI_PROMO_O4',
        serviceVersion: '0001',
        serviceDefinition: 'ZUI_PROMO',
        published: true,
      },
      ZAPI_PROMO_O2: {
        description: 'Promotions, as an interface',
        odataVersion: 'V2',
        bindingCategory: 'WEB_API',
        serviceName: 'ZAPI_PROMO_O2',
        serviceVersion: '0001',
        serviceDefinition: 'ZAPI_PROMO',
        published: false,
      },
    };
    const { system, calls } = arc1((tool, input) =>
      tool === 'SAPSearch'
        ? hit(`${String(input.objectType)}/XX`, String(input.query), 'ZPROMO')
        : JSON.stringify(rows[String(input.name)]),
    );
    const session = await system.open();
    const noLabels = {
      short: '',
      shortLength: 0,
      medium: '',
      mediumLength: 0,
      long: '',
      longLength: 0,
      heading: '',
      headingLength: 0,
    };
    expect((await session.state({ type: 'DTEL', name: 'ZPROMO_PRICE' })).values).toEqual({
      kind: 'dataElement',
      value: {
        name: 'ZPROMO_PRICE',
        description: 'Promotion price',
        type: { kind: 'domain', domain: 'ZPRICE' },
        labels: {
          short: 'Promo Pr.',
          shortLength: 10,
          medium: 'Promotion Price',
          mediumLength: 20,
          long: 'Promotion Price',
          longLength: 40,
          heading: 'Promotion Price',
          headingLength: 55,
        },
        searchHelp: 'ZSH_PRICE',
        searchHelpParameter: 'PRICE',
        setGetParameter: 'ZPR',
        defaultComponentName: 'PRICE',
        changeDocument: true,
        deactivateInputHistory: true,
      },
    });
    expect((await session.state({ type: 'DTEL', name: 'ZPROMO_NOTE' })).values).toEqual({
      kind: 'dataElement',
      value: {
        name: 'ZPROMO_NOTE',
        description: 'Note',
        type: { kind: 'builtIn', dataType: 'CHAR', length: 30, decimals: 0 },
        labels: noLabels,
        searchHelp: '',
        searchHelpParameter: '',
        setGetParameter: '',
        defaultComponentName: '',
        changeDocument: false,
        deactivateInputHistory: false,
      },
    });
    // The numbers of messages in three digits, as the files have them.
    const messages = await session.state({ type: 'MSAG', name: 'ZPROMO' });
    expect(messages).toMatchObject({ exists: true, package: 'ZPROMO' });
    expect(messages.description).toBe('Promotion messages');
    expect(messages.values).toEqual({
      kind: 'messageClass',
      value: {
        name: 'ZPROMO',
        description: 'Promotion messages',
        messages: [
          { number: '001', text: 'Product &1 is unknown.' },
          { number: '012', text: 'Promotion &1 overlaps &2.' },
        ],
        untranslated: [],
      },
    });
    expect((await session.state({ type: 'SRVB', name: 'ZUI_PROMO_O4' })).values).toEqual({
      kind: 'serviceBinding',
      value: {
        type: 'SRVB',
        name: 'ZUI_PROMO_O4',
        description: 'Promotions, OData V4',
        odataVersion: 'V4',
        category: 'ui',
        serviceName: 'ZUI_PROMO_O4',
        serviceVersion: '0001',
        serviceDefinition: 'ZUI_PROMO',
        published: true,
      },
    });
    expect((await session.state({ type: 'SRVB', name: 'ZAPI_PROMO_O2' })).values).toMatchObject({
      value: { odataVersion: 'V2', category: 'webApi', published: false },
    });
    // Each is read once, by its type and name.
    expect(calls.filter((call) => call.tool === 'SAPRead').map((call) => call.input)).toEqual([
      { type: 'DTEL', name: 'ZPROMO_PRICE' },
      { type: 'DTEL', name: 'ZPROMO_NOTE' },
      { type: 'MSAG', name: 'ZPROMO' },
      { type: 'SRVB', name: 'ZUI_PROMO_O4' },
      { type: 'SRVB', name: 'ZAPI_PROMO_O2' },
    ]);
    await session.close();
  });

  it('is not guessed when ARC-1 answers in a form ECF does not know', async () => {
    const { system } = arc1(() => 'Found 1 object.');
    const session = await system.open();
    await expect(session.state({ type: 'CLAS', name: 'ZCL_PROMO' })).rejects.toThrow(
      'ARC-1 answered in a form ECF does not know.',
    );
    await session.close();
  });

  it('lists the objects with a version that is not active once each, by their main type', async () => {
    const { system } = arc1(() =>
      JSON.stringify({
        count: 3,
        objects: [
          { name: 'ZCL_PROMO', type: 'CLAS/OC' },
          { name: 'ZCL_PROMO', type: 'CLAS/OCN/definitions' },
          { name: 'zpromo_a', type: 'TABL/DT' },
        ],
      }),
    );
    const session = await system.open();
    expect(await session.inactive()).toEqual([
      { type: 'CLAS', name: 'ZCL_PROMO' },
      { type: 'TABL', name: 'ZPROMO_A' },
    ]);
    await session.close();
  });
});

describe('writing through ARC-1', () => {
  it('reads the source of a part, and tells a part that is not there from a read that failed', async () => {
    const { system } = arc1((_tool, input) =>
      input.include === 'testclasses'
        ? { text: 'ADT API error: status 404: Resource does not exist.', isError: true }
        : input.include === 'macros'
          ? {
              text: 'ADT API error: status 403: No authorization to read ZCL_PROMO.',
              isError: true,
            }
          : JSON.stringify({ source: 'CLASS zcl_promo DEFINITION PUBLIC. ENDCLASS.\n' }),
    );
    const session = await system.open();
    expect(await session.source(classObject, 'main')).toContain('CLASS zcl_promo');
    expect(await session.source(classObject, 'testclasses')).toBeNull();
    // Taken for "not there", the part would be written and could not be put back.
    await expect(session.source(classObject, 'macros')).rejects.toThrow(
      'Reading CLAS ZCL_PROMO (macros) failed: ADT API error: status 403: No authorization to read ZCL_PROMO.',
    );
  });

  it('creates a class with its main source, and writes a further part as an update of it', async () => {
    const { system, calls } = arc1(() => 'Created CLAS ZCL_PROMO in package ZPROMO.');
    const session = await system.open();
    expect(await session.create(classObject, { transport: 'A4HK900123' })).toEqual({ ok: true });
    const tests = { part: 'testclasses' as const, source: '" tests\n' };
    expect(await session.writePart(classObject, tests, { expected: 'cc' })).toEqual({ ok: true });
    expect(calls).toEqual([
      {
        tool: 'SAPWrite',
        input: {
          action: 'create',
          type: 'CLAS',
          name: 'ZCL_PROMO',
          package: 'ZPROMO',
          description: 'Promotions',
          transport: 'A4HK900123',
          source: 'CLASS zcl_promo DEFINITION PUBLIC. ENDCLASS.\n',
          lintBeforeWrite: false,
          preflightBeforeWrite: false,
        },
      },
      {
        tool: 'SAPWrite',
        input: {
          action: 'update',
          type: 'CLAS',
          name: 'ZCL_PROMO',
          source: '" tests\n',
          include: 'testclasses',
          expectedSourceHash: 'cc',
          lintBeforeWrite: false,
          preflightBeforeWrite: false,
        },
      },
    ]);
    await session.close();
  });

  it('creates a structure as one, and a domain from its values', async () => {
    const { system, calls } = arc1(() => 'Created.');
    const session = await system.open();
    const structure: DeployObject = {
      type: 'TABL',
      name: 'ZPROMO_S',
      package: 'ZPROMO',
      description: 'A structure',
      structure: true,
      definition: {
        kind: 'source',
        layout: 'rewritten',
        parts: [{ part: 'main', source: 'define structure zpromo_s { id : abap.char(10); }' }],
      },
    };
    await session.create(structure, {});
    await session.create(domainObject, {});
    expect(calls[0]?.input).toMatchObject({ action: 'create', type: 'TABL/DS', name: 'ZPROMO_S' });
    expect(calls[1]?.input).toEqual({
      action: 'create',
      type: 'DOMA',
      name: 'ZPROMO_STATE',
      package: 'ZPROMO',
      description: 'State',
      dataType: 'CHAR',
      length: 1,
      decimals: 0,
      outputLength: 1,
      conversionExit: '',
      signExists: false,
      lowercase: false,
      valueTable: '',
      fixedValues: [
        { low: 'A', description: 'Active' },
        { low: 'B', high: 'D', description: 'Others' },
      ],
    });
    await session.close();
  });

  it('creates a data element and a service binding from their values, and changes them', async () => {
    const { system, calls } = arc1(() => 'Done.');
    const session = await system.open();
    const labels = {
      short: 'Promo Pr.',
      shortLength: 10,
      medium: 'Promotion Price',
      mediumLength: 20,
      long: 'Promotion Price',
      longLength: 40,
      heading: 'Promotion Price',
      headingLength: 55,
    };
    const rest = {
      labels,
      searchHelp: 'ZSH_PRICE',
      searchHelpParameter: 'PRICE',
      setGetParameter: 'ZPR',
      defaultComponentName: 'PRICE',
      changeDocument: true,
      deactivateInputHistory: false,
    };
    const element = (
      type:
        | { kind: 'domain'; domain: string }
        | { kind: 'builtIn'; dataType: string; length: number; decimals: number },
    ): DeployObject => ({
      type: 'DTEL',
      name: 'ZPROMO_PRICE',
      package: 'ZPROMO',
      description: 'Promotion price',
      definition: {
        kind: 'dataElement',
        value: { name: 'ZPROMO_PRICE', description: 'Promotion price', type, ...rest },
      },
    });
    const binding = (category: 'ui' | 'webApi'): DeployObject => ({
      type: 'SRVB',
      name: 'ZUI_PROMO_O4',
      package: 'ZPROMO',
      description: 'Promotions, OData V4',
      definition: {
        kind: 'serviceBinding',
        value: {
          type: 'SRVB',
          name: 'ZUI_PROMO_O4',
          description: 'Promotions, OData V4',
          odataVersion: 'V4',
          category,
          serviceName: 'ZUI_PROMO_O4',
          serviceVersion: '0001',
          serviceDefinition: 'ZUI_PROMO',
          published: true,
        },
      },
    });
    const written = {
      shortLabel: 'Promo Pr.',
      shortLength: 10,
      mediumLabel: 'Promotion Price',
      mediumLength: 20,
      longLabel: 'Promotion Price',
      longLength: 40,
      headingLabel: 'Promotion Price',
      headingLength: 55,
      searchHelp: 'ZSH_PRICE',
      searchHelpParameter: 'PRICE',
      setGetParameter: 'ZPR',
      defaultComponentName: 'PRICE',
      changeDocument: true,
      deactivateInputHistory: false,
    };

    expect(await session.create(element({ kind: 'domain', domain: 'ZPRICE' }), {})).toEqual({
      ok: true,
    });
    expect(calls[0]).toEqual({
      tool: 'SAPWrite',
      input: {
        action: 'create',
        type: 'DTEL',
        name: 'ZPROMO_PRICE',
        package: 'ZPROMO',
        description: 'Promotion price',
        typeKind: 'domain',
        typeName: 'ZPRICE',
        ...written,
      },
    });
    await session.writeValues(
      element({ kind: 'builtIn', dataType: 'CURR', length: 15, decimals: 2 }),
      { transport: 'A4HK900164' },
    );
    expect(calls[1]?.input).toEqual({
      action: 'update',
      type: 'DTEL',
      name: 'ZPROMO_PRICE',
      description: 'Promotion price',
      typeKind: 'predefinedAbapType',
      dataType: 'CURR',
      length: 15,
      decimals: 2,
      ...written,
      transport: 'A4HK900164',
    });

    // A binding is written, never published: `published` is not passed on.
    await session.create(binding('ui'), { transport: 'A4HK900164' });
    expect(calls[2]?.input).toEqual({
      action: 'create',
      type: 'SRVB',
      name: 'ZUI_PROMO_O4',
      package: 'ZPROMO',
      description: 'Promotions, OData V4',
      transport: 'A4HK900164',
      serviceDefinition: 'ZUI_PROMO',
      odataVersion: 'V4',
      category: '0',
      version: '0001',
    });
    await session.writeValues(binding('webApi'), {});
    expect(calls[3]?.input).toMatchObject({ action: 'update', type: 'SRVB', category: '1' });
    expect(calls[3]?.input).not.toHaveProperty('package');
    await session.close();
  });

  it('writes no values for an object that has source, and none without the messages that are there', async () => {
    const { system, calls } = arc1((tool) =>
      tool === 'SAPRead'
        ? { text: 'ADT API error: status 500: Internal error.', isError: true }
        : 'Done.',
    );
    const session = await system.open();
    expect(await session.writeValues(classObject, {})).toEqual({
      ok: false,
      message: 'The object is not written as values.',
    });
    // Which messages to delete is not known: nothing is written.
    const outcome = await session.writeValues(
      {
        type: 'MSAG',
        name: 'ZPROMO',
        package: 'ZPROMO',
        description: 'Messages',
        definition: {
          kind: 'messageClass',
          value: { name: 'ZPROMO', description: 'Messages', messages: [], untranslated: [] },
        },
      },
      {},
    );
    expect(outcome).toMatchObject({ ok: false });
    expect((outcome as { message: string }).message).toMatch(/^The messages could not be read: /);
    expect(calls.filter((call) => call.tool === 'SAPWrite')).toEqual([]);
    await session.close();
  });

  it('names the messages for deletion that the files no longer hold', async () => {
    const { system, calls } = arc1((tool) =>
      tool === 'SAPRead'
        ? JSON.stringify({
            messages: [
              { number: '001', shortText: 'One' },
              { number: '2', shortText: 'Two' },
            ],
          })
        : 'Successfully updated MSAG ZPROMO.',
    );
    const session = await system.open();
    const messages: DeployObject = {
      type: 'MSAG',
      name: 'ZPROMO',
      package: 'ZPROMO',
      description: 'Messages',
      definition: {
        kind: 'messageClass',
        value: {
          name: 'ZPROMO',
          description: 'Messages',
          messages: [{ number: '001', text: 'One, changed' }],
          untranslated: [],
        },
      },
    };
    expect(await session.writeValues(messages, {})).toEqual({ ok: true });
    expect(calls[1]?.input).toEqual({
      action: 'update',
      type: 'MSAG',
      name: 'ZPROMO',
      description: 'Messages',
      messages: [{ number: '001', shortText: 'One, changed' }],
      deleteMessages: ['002'],
    });
    await session.close();
  });

  it('creates a package below its parent, and says so when ARC-1 offers no tool for it', async () => {
    const devc: DeployObject = {
      type: 'DEVC',
      name: 'ZPROMO_UTIL',
      package: 'ZPROMO_UTIL',
      description: 'Helpers',
      definition: { kind: 'package', parent: 'ZPROMO' },
    };
    const { system, calls } = arc1(() => 'Created package.');
    const session = await system.open();
    expect(await session.create(devc, {})).toEqual({ ok: true });
    // In a system where packages record changes: with what the system wants for a new one.
    expect(
      await session.create(devc, {
        transport: 'A4HK900164',
        newPackage: { softwareComponent: 'HOME', transportLayer: 'ZDEV' },
      }),
    ).toEqual({ ok: true });
    expect(calls).toEqual([
      {
        tool: 'SAPManage',
        input: {
          action: 'create_package',
          name: 'ZPROMO_UTIL',
          description: 'Helpers',
          superPackage: 'ZPROMO',
        },
      },
      {
        tool: 'SAPManage',
        input: {
          action: 'create_package',
          name: 'ZPROMO_UTIL',
          description: 'Helpers',
          superPackage: 'ZPROMO',
          softwareComponent: 'HOME',
          transportLayer: 'ZDEV',
          transport: 'A4HK900164',
        },
      },
    ]);
    await session.close();

    const without = arc1(
      () => 'never',
      DEPLOYMENT_TOOLS.filter((tool) => tool !== 'SAPManage'),
    );
    const second = await without.system.open();
    expect(await second.create(devc, {})).toEqual({
      ok: false,
      message: 'ARC-1 does not offer ECF the tool that creates packages.',
    });
    expect(without.calls).toEqual([]);
    await second.close();
  });

  it('passes on what the system said when it refuses, and does not throw when a call is lost', async () => {
    const { system } = arc1((_tool, input) =>
      input.name === 'ZCL_PROMO'
        ? {
            text: 'ADT API error: status 400: The statement ENDCLASS. is unexpected',
            isError: true,
          }
        : new Error('socket hang up'),
    );
    const session = await system.open();
    expect(await session.create(classObject, {})).toEqual({
      ok: false,
      message: 'ADT API error: status 400: The statement ENDCLASS. is unexpected',
    });
    const lost = await session.delete({ type: 'CLAS', name: 'ZCL_OTHER' }, {});
    expect(lost.ok).toBe(false);
    expect(!lost.ok && lost.message).toMatch(/^The call did not return: /);
    await session.close();
  });

  it('writes the technical settings of a table and puts them into effect', async () => {
    const { system, calls } = arc1(() => 'ok');
    const session = await system.open();
    await session.writeSettings(
      { type: 'TABL', name: 'ZPROMO_A' },
      {
        dataClass: 'APPL1',
        sizeCategory: 2,
        logging: true,
        buffering: 'X',
        bufferingType: 'G',
        bufferedKeyFields: 2,
      },
      {},
    );
    expect(calls).toEqual([
      {
        tool: 'SAPWrite',
        input: {
          action: 'update',
          type: 'TABL/DTT',
          name: 'ZPROMO_A',
          source:
            '{"dataClass":"APPL1","sizeCategory":2,"loggingEnabled":true,"buffering":{"allowed":"X","type":"G","areaKeyFields":2}}',
        },
      },
      { tool: 'SAPActivate', input: { type: 'TABL/DTT', name: 'ZPROMO_A' } },
    ]);
    await session.close();
  });
});

describe('the technical settings of a table, read through ARC-1', () => {
  const settingsOf = (answer: Answer) => async () => {
    const { system, calls } = arc1(() => answer);
    const session = await system.open();
    try {
      return { settings: await session.settings({ type: 'TABL', name: 'ZPROMO_A' }), calls };
    } finally {
      await session.close();
    }
  };

  it('are in the names of ECF, with buffering that is not allowed for everything else', async () => {
    const read = await settingsOf(
      JSON.stringify({
        source: {
          dataClass: 'APPL1',
          sizeCategory: '2',
          loggingEnabled: true,
          buffering: { allowed: 'X', type: 'G', areaKeyFields: '002' },
        },
      }),
    )();
    expect(read.settings).toEqual({
      dataClass: 'APPL1',
      sizeCategory: 2,
      logging: true,
      buffering: 'X',
      bufferingType: 'G',
      bufferedKeyFields: 2,
    });
    expect(read.calls).toEqual([
      { tool: 'SAPRead', input: { type: 'TABL/DTT', name: 'ZPROMO_A' } },
    ]);
    const allowed = async (value: unknown) =>
      (
        await settingsOf(
          JSON.stringify({ source: { dataClass: 'APPL0', buffering: { allowed: value } } }),
        )()
      ).settings;
    expect(await allowed('A')).toMatchObject({ buffering: 'A', logging: false, sizeCategory: 0 });
    expect(await allowed('N')).toMatchObject({ buffering: 'N' });
    // Anything else, also nothing at all, is read as not allowed.
    expect(await allowed('')).toMatchObject({ buffering: 'N', bufferingType: '' });
    expect(await allowed('P')).toMatchObject({ buffering: 'N' });
  });

  it('are none for a table that has none, and for an answer without them', async () => {
    const gone = await settingsOf({
      text: 'ADT API error: status 404: Resource does not exist.',
      isError: true,
    })();
    expect(gone.settings).toBeNull();
    expect((await settingsOf(JSON.stringify({ name: 'ZPROMO_A' }))()).settings).toBeNull();
    expect(
      (await settingsOf(JSON.stringify({ source: { dataClass: 'APPL1' } }))()).settings,
    ).toBeNull();
  });

  it('are not taken for none when the read failed', async () => {
    await expect(
      settingsOf({ text: 'ADT API error: status 423: ZPROMO_A is locked.', isError: true })(),
    ).rejects.toThrow('Reading the settings of ZPROMO_A failed: ');
  });
});

describe('activating through ARC-1', () => {
  const refs = [
    { type: 'CLAS', name: 'ZCL_A' },
    { type: 'CLAS', name: 'ZCL_B' },
  ];

  it('sends the objects together and names the one with the error', async () => {
    const { system, calls } = arc1(() => ({
      isError: true,
      text: 'Batch activation failed for: ZCL_A, ZCL_B.\n- ZCL_A (CLAS): unknown\n- ZCL_B (CLAS): error — [line 8] Field "X" is unknown. (/sap/bc/adt/oo/classes/zcl_b/source/main#start=8,13;end=8,29)\nWarnings:\n- Activation was cancelled.',
    }));
    const session = await system.open();
    const outcome = await session.activate(refs);
    expect(calls).toEqual([{ tool: 'SAPActivate', input: { objects: refs } }]);
    expect(outcome.ok).toBe(false);
    expect(outcome.objects).toEqual([
      { type: 'CLAS', name: 'ZCL_A', error: false, message: 'unknown' },
      {
        type: 'CLAS',
        name: 'ZCL_B',
        error: true,
        message:
          '[line 8] Field "X" is unknown. (/sap/bc/adt/oo/classes/zcl_b/source/main#start=8,13;end=8,29)',
      },
    ]);
    await session.close();
  });

  it('relies on whether the call failed, not on the sentences', async () => {
    const { system, calls } = arc1(() => 'Everything went wrong, said in an unknown way.');
    const session = await system.open();
    const outcome = await session.activate([{ type: 'TABL', name: 'ZPROMO_A' }]);
    expect(outcome).toEqual({
      ok: true,
      message: 'Everything went wrong, said in an unknown way.',
      objects: [],
    });
    // One object is activated as one.
    expect(calls[0]?.input).toEqual({ type: 'TABL', name: 'ZPROMO_A' });
    await session.close();
  });
});

describe('the users of an object, read through ARC-1', () => {
  it('are the objects directly below a package, without the object itself', async () => {
    const entry = (type: string, name: string, parentUri: string) => ({
      type,
      name,
      parentUri,
      packageName: '$ECF_T1',
    });
    const { system, calls } = arc1(() =>
      JSON.stringify({
        total: 6,
        truncated: false,
        references: [
          entry('TABL/DT', 'ZECF_E_ITEM', '/sap/bc/adt/packages/%24ecf_t1'),
          // A field of the table: a place inside it, although it has a type.
          entry('TABL/DTF', 'STATE', '/sap/bc/adt/ddic/tables/zecf_e_item'),
          entry('INTF/OI', 'zif_ecf_e_rules', '/sap/bc/adt/packages/%24ecf_t1'),
          entry('', 'Interface Section', '/sap/bc/adt/oo/interfaces/zif_ecf_e_rules'),
          entry('DTEL/DE', 'ZECF_E_STATE', '/sap/bc/adt/packages/%24ecf_t1'),
          { type: 'DEVC/K', name: '$ECF_T1', packageName: '$ECF_T1' },
        ],
      }),
    );
    const session = await system.open();
    expect(await session.users({ type: 'DTEL', name: 'ZECF_E_STATE' })).toEqual({
      users: [
        { type: 'TABL', name: 'ZECF_E_ITEM', package: '$ECF_T1' },
        { type: 'INTF', name: 'ZIF_ECF_E_RULES', package: '$ECF_T1' },
      ],
      complete: true,
    });
    expect(calls[0]).toEqual({
      tool: 'SAPNavigate',
      input: { action: 'references', type: 'DTEL', name: 'ZECF_E_STATE', maxResults: 1000 },
    });
    await session.close();
  });

  it('are marked as incomplete when the list was cut', async () => {
    const { system } = arc1(() => JSON.stringify({ truncated: true, references: [] }));
    const session = await system.open();
    expect(await session.users({ type: 'CLAS', name: 'ZCL_A' })).toEqual({
      users: [],
      complete: false,
    });
    await session.close();
  });
});

describe('the checks through ARC-1', () => {
  it('ask for the syntax check of the types it covers, twenty objects at a time', async () => {
    const { system, calls } = arc1((_tool, input) =>
      JSON.stringify({
        results: (input.objects as { type: string; name: string }[]).map((object) =>
          object.name === 'ZCL_3'
            ? {
                ...object,
                status: 'failed',
                messages: [
                  {
                    severity: 'error',
                    text: 'Field "X" is unknown.',
                    line: 8,
                    column: 13,
                    uri: '/sap/bc/adt/oo/classes/zcl_3/includes/testclasses#start=8,13',
                    code: 'MESSAGE(GTU)',
                  },
                ],
              }
            : object.name === 'ZCL_4'
              ? { ...object, status: 'not-checked', statusText: 'Object is locked' }
              : { ...object, status: 'passed', messages: [] },
        ),
      }),
    );
    const session = await system.open();
    const refs = [
      { type: 'DOMA', name: 'ZPROMO_STATE' },
      ...Array.from({ length: 23 }, (_, index) => ({ type: 'CLAS', name: `ZCL_${index + 1}` })),
    ];
    const results = await session.syntax(refs, 'inactive');
    expect(calls.map((call) => (call.input.objects as unknown[]).length)).toEqual([20, 3]);
    expect(calls[0]?.input).toMatchObject({ action: 'syntax', version: 'inactive' });
    // A domain has no source: there is no such check for it.
    expect(results[0]).toBeUndefined();
    expect(results[1]).toEqual({ status: 'passed', findings: [] });
    expect(results[3]).toEqual({
      status: 'failed',
      findings: [
        {
          severity: 'error',
          message: 'Field "X" is unknown.',
          part: 'testclasses',
          line: 8,
          column: 13,
          rule: 'MESSAGE(GTU)',
        },
      ],
    });
    expect(results[4]).toEqual({ status: 'not-run', reason: 'Object is locked', findings: [] });
    await session.close();
  });

  it('report a failed unit test once, with what the system said', async () => {
    const alert = {
      scope: 'method',
      testClass: 'LTC_RULES',
      testMethod: 'DISCOUNT',
      kind: 'failedAssertion',
      severity: 'critical',
      title: 'Critical Assertion Error',
      details: ['Expected [21] Actual [20]'],
    };
    const { system, calls } = arc1(() =>
      JSON.stringify({
        outcome: 'failed',
        summary: { tests: 2, passed: 1, failures: 1 },
        tests: [
          { testClass: 'LTC_RULES', testMethod: 'DISCOUNT', status: 'failed', alerts: [alert] },
          { testClass: 'LTC_RULES', testMethod: 'OTHER', status: 'passed', alerts: [] },
        ],
        alerts: [alert],
        sourceSelectionEvidence: {
          omittedTestClasses: [{ testClass: 'LTC_DANGEROUS', riskLevel: 'dangerous' }],
        },
      }),
    );
    const session = await system.open();
    expect(await session.unitTests({ type: 'CLAS', name: 'ZCL_RULES' })).toEqual({
      status: 'failed',
      tests: 2,
      findings: [
        {
          severity: 'error',
          message: 'LTC_RULES=>DISCOUNT: Critical Assertion Error Expected [21] Actual [20]',
          part: 'testclasses',
          rule: 'failedAssertion',
        },
        {
          severity: 'warning',
          message: 'The test class LTC_DANGEROUS was not run: its risk level is dangerous.',
          part: 'testclasses',
        },
      ],
    });
    expect(calls[0]?.input).toEqual({
      action: 'unittest',
      type: 'CLAS',
      name: 'ZCL_RULES',
      resultFormat: 'structured',
    });
    await session.close();
  });

  it('tell a class without tests from one whose tests passed, and a run that did not end', async () => {
    const outcomes = ['no_tests', 'passed', 'incomplete'];
    const { system } = arc1(() =>
      JSON.stringify({ outcome: outcomes.shift(), summary: { tests: 3 }, tests: [], alerts: [] }),
    );
    const session = await system.open();
    const ref = { type: 'CLAS', name: 'ZCL_A' };
    expect(await session.unitTests(ref)).toEqual({ status: 'passed', tests: 0, findings: [] });
    expect(await session.unitTests(ref)).toEqual({ status: 'passed', tests: 3, findings: [] });
    expect(await session.unitTests(ref)).toEqual({
      status: 'not-run',
      reason: 'The test run ended as "incomplete".',
      tests: 3,
      findings: [],
    });
    await session.close();
  });

  it('count an ATC run that is not complete as not run, whatever it found', async () => {
    const finding = {
      priority: 1,
      checkTitle: 'ABAP Unit',
      messageTitle: 'Assertion Error',
      uri: '/sap/bc/adt/oo/classes/zcl_a/includes/testclasses#start=9,0',
      line: 9,
    };
    const answers = [
      {
        complete: true,
        variant: 'ZECF',
        findings: [finding, { ...finding, priority: 3, line: 0 }],
      },
      { complete: true, variant: 'ZECF', findings: [{ ...finding, priority: 2 }] },
      { complete: false, incompleteReasons: ['The run was cancelled'], findings: [] },
    ];
    const { system, calls } = arc1(() => JSON.stringify(answers.shift()));
    const session = await system.open();
    const ref = { type: 'CLAS', name: 'ZCL_A' };
    expect(await session.atc(ref, 'ZECF')).toEqual({
      status: 'failed',
      findings: [
        {
          severity: 'error',
          message: 'ABAP Unit: Assertion Error',
          part: 'testclasses',
          line: 9,
          rule: 'ZECF',
        },
        {
          severity: 'info',
          message: 'ABAP Unit: Assertion Error',
          part: 'testclasses',
          rule: 'ZECF',
        },
      ],
    });
    expect(calls[0]?.input).toEqual({
      action: 'atc',
      type: 'CLAS',
      name: 'ZCL_A',
      resultFormat: 'structured',
      variant: 'ZECF',
    });
    // Warnings alone do not fail the check; whether they block is for the gate to say.
    expect((await session.atc(ref)).status).toBe('passed');
    expect(await session.atc(ref)).toEqual({
      status: 'not-run',
      reason: 'The ATC run is not complete: The run was cancelled',
      findings: [],
    });
    await session.close();
  });
});

describe('transport requests through ARC-1', () => {
  it('asks whether a package records changes, and which request holds an object', async () => {
    const { system, calls } = arc1((_tool, input) => {
      if (input.action === 'check') {
        return JSON.stringify({
          operation: 'create',
          package: input.package,
          transportRequired: input.package === 'ZPROMO',
          isLocal: input.package !== 'ZPROMO',
          deliveryUnit: input.package === 'ZPROMO' ? 'HOME' : 'LOCAL',
        });
      }
      return input.name === 'ZCL_PROMO'
        ? JSON.stringify({
            lockedTransport: 'A4HK900164',
            relatedTransports: [
              { id: 'A4HK900100', owner: 'OTHER', status: 'D' },
              { id: 'A4HK900164', owner: 'DEVELOPER', status: 'D' },
            ],
          })
        : // An object that does not exist, or that no request holds.
          JSON.stringify({ lockStatusUnknown: true, relatedTransports: [] });
    });
    const session = await system.open();
    expect(await session.records('ZPROMO')).toBe(true);
    expect(await session.records('$PROMO')).toBe(false);
    expect(await session.heldBy({ type: 'CLAS', name: 'ZCL_PROMO' })).toEqual({
      request: 'A4HK900164',
      owner: 'DEVELOPER',
    });
    expect(await session.heldBy({ type: 'CLAS', name: 'ZCL_NEW' })).toBeNull();
    expect(calls.map((call) => call.input)).toEqual([
      { action: 'check', type: 'DEVC', name: 'ZPROMO', package: 'ZPROMO' },
      { action: 'check', type: 'DEVC', name: '$PROMO', package: '$PROMO' },
      { action: 'history', type: 'CLAS', name: 'ZCL_PROMO' },
      { action: 'history', type: 'CLAS', name: 'ZCL_NEW' },
    ]);
    await session.close();
  });

  it('reads a request with what its tasks record, and tells one that is released', async () => {
    const { system } = arc1((_tool, input) => {
      if (input.id === 'A4HK999999') {
        return {
          text: 'ADT API error: status 404 at /sap/bc/adt/cts/transportrequests/A4HK999999: Resource Transport Request/Task A4HK999999 does not exist.',
          isError: true,
        };
      }
      if (input.id === 'A4HK900001') return { text: 'The system is not available.', isError: true };
      return JSON.stringify({
        id: input.id,
        description: 'Promotions',
        owner: 'DEVELOPER',
        status: input.id === 'A4HK900154' ? 'R' : 'D',
        type: 'K',
        target: input.id === 'A4HK900154' ? '' : 'DEV',
        tasks: [
          {
            id: 'A4HK900165',
            status: 'D',
            objects: [
              { pgmid: 'R3TR', type: 'CLAS', name: 'ZCL_PROMO', locked: true },
              { pgmid: 'LIMU', type: 'TABT', name: 'ZPROMO_A', locked: true },
            ],
          },
        ],
        // What a released task recorded is in the request. The note about the release is no
        // object.
        requestObjects: [
          { pgmid: 'CORR', type: 'RELE', name: 'A4HK900165 20261125' },
          { pgmid: 'R3TR', type: 'CLAS', name: 'ZCL_PROMO', locked: true },
          { pgmid: 'R3TR', type: 'DOMA', name: 'ZPROMO_STATE', locked: true },
        ],
      });
    });
    const session = await system.open();
    expect(await session.request('A4HK900164')).toEqual({
      id: 'A4HK900164',
      description: 'Promotions',
      owner: 'DEVELOPER',
      modifiable: true,
      target: 'DEV',
      tasks: ['A4HK900165'],
      objects: [
        { type: 'CLAS', name: 'ZCL_PROMO', whole: true },
        { type: 'DOMA', name: 'ZPROMO_STATE', whole: true },
        { type: 'TABT', name: 'ZPROMO_A', whole: false },
      ],
    });
    expect(await session.request('A4HK900154')).toMatchObject({ modifiable: false, target: null });
    expect(await session.request('A4HK999999')).toBeNull();
    await expect(session.request('A4HK900001')).rejects.toThrow('SAPTransport failed');
    await session.close();
  });

  it('creates a request for a package, or with the target of the layer of a package to come', async () => {
    const { system, calls } = arc1((_tool, input) => {
      if (input.action === 'layers') {
        return JSON.stringify({
          transportLayers: [
            { name: '', description: 'Local' },
            { name: 'ZDEV', description: 'Development', target: 'DEV' },
          ],
        });
      }
      if (input.action === 'create') {
        return input.description === 'Refused'
          ? { text: 'No authorization to create requests.', isError: true }
          : 'Created transport request: A4HK900164\nTasks: 1\nTransport target: DEV (gCTS generated)';
      }
      return JSON.stringify({
        id: input.id,
        description: 'Promotions',
        status: 'D',
        target: 'DEV',
      });
    });
    const session = await system.open();
    expect(await session.createRequest({ description: 'Promotions', package: 'ZPROMO' })).toEqual({
      ok: true,
      request: {
        id: 'A4HK900164',
        description: 'Promotions',
        owner: '',
        modifiable: true,
        target: 'DEV',
        tasks: [],
        objects: [],
      },
    });
    expect(
      await session.createRequest({ description: 'Promotions', transportLayer: 'zdev' }),
    ).toMatchObject({ ok: true });
    expect(await session.createRequest({ description: 'P', transportLayer: 'ZQAS' })).toEqual({
      ok: false,
      message: 'The system has no transport layer ZQAS.',
    });
    expect(await session.createRequest({ description: 'Refused', package: 'ZPROMO' })).toEqual({
      ok: false,
      message: 'No authorization to create requests.',
    });
    expect(
      calls.filter((call) => call.input.action === 'create').map((call) => call.input),
    ).toEqual([
      { action: 'create', description: 'Promotions', package: 'ZPROMO' },
      { action: 'create', description: 'Promotions', target: 'DEV' },
      { action: 'create', description: 'Refused', package: 'ZPROMO' },
    ]);
    await session.close();
  });
});

describe('an SAP system that gives ARC-1 no answer', () => {
  // As ARC-1 1.11.0 on BTP answered while the Cloud Connector was switched off.
  const HIDDEN =
    'ADT API error: status 503. Hint: Detailed SAP error text is hidden because ARC1_MINIMAL_ERRORS=true. Use the request ID to correlate server-side audit and SAP-native logs.';

  it('is said in words, with where to look, before what ARC-1 said', async () => {
    const { system } = arc1(() => ({ text: HIDDEN, isError: true }));
    const session = await system.open();
    const words =
      'The SAP system gave ARC-1 no answer: it may be stopped, or the way to it may be closed (on SAP BTP the Cloud Connector).';
    // A read that fails, and a change that is refused.
    await expect(session.request('A4HK900001')).rejects.toThrow(
      `SAPTransport failed: ${words} ARC-1 said: ADT API error: status 503.`,
    );
    const activated = await session.activate([{ type: 'CLAS', name: 'ZCL_PROMO' }]);
    expect(activated.ok).toBe(false);
    expect(activated.message).toBe(`${words} ARC-1 said: ${HIDDEN}`);
    await session.close();
  });

  it('is told from a system that answers and refuses', () => {
    for (const gone of [
      HIDDEN,
      'ADT API error: status 502 at /sap/bc/adt/cts/transportrequests',
      'Request failed with status code 504',
      'connect ECONNREFUSED 10.0.0.5:44300',
      'socket hang up',
    ]) {
      expect(saysNoAnswer(gone), gone).toBe(true);
    }
    for (const answered of [
      'ADT API error: status 404: Resource does not exist.',
      'ADT API error: status 403: No authorization for package ZECF_T1.',
      'ADT API error: status 500: Syntax error in line 503.',
      'The object ZCL_503 is locked by DEVELOPER.',
    ]) {
      expect(saysNoAnswer(answered), answered).toBe(false);
      expect(refusalOf(answered)).toBe(answered);
    }
  });
});

describe('what is not there', () => {
  it('is told by the status, or by the words where there is no status', () => {
    for (const gone of [
      'ADT API error: status 404: Resource does not exist.',
      'ADT API error: status 404 at /sap/bc/adt/cts/transportrequests/A4HK999999: Resource Transport Request/Task A4HK999999 does not exist.',
      'ADT API error: status 404. Hint: Detailed SAP error text is hidden because ARC1_MINIMAL_ERRORS=true.',
      'Request failed with status code 404',
      'Object ZCL_GONE not found',
      'There is no such include.',
    ]) {
      expect(saysNotFound(gone), gone).toBe(true);
    }
    for (const failed of [
      // The digits in a number or a name are no status.
      'SAPTransport failed: lock on A4HK900404',
      'ADT API error: status 500 for ZCL_ORDER404',
      // Another status decides, whatever the words say.
      'ADT API error: status 403: The object ZCL_X does not exist in your authorisations.',
      'ADT API error: status 423: ZCL_NOT_FOUND_HANDLER is locked by DEVELOPER.',
      'The object ZCL_NOT_FOUND_HANDLER is locked by DEVELOPER.',
      'ADT API error: status 503.',
    ]) {
      expect(saysNotFound(failed), failed).toBe(false);
    }
  });

  it('is not what a read answers that failed on a request whose number holds 404', async () => {
    const { system } = arc1(() => ({
      text: 'ADT API error: status 423: Request A4HK900404 is locked by DEVELOPER.',
      isError: true,
    }));
    const session = await system.open();
    // Taken for "not there", ECF would create another request and forget this one.
    await expect(session.request('A4HK900404')).rejects.toThrow('SAPTransport failed: ');
    await session.close();
  });
});

describe('a connection to ARC-1 that is lost', () => {
  it('is opened once more for a call that reads, and the call is made again', async () => {
    let asked = 0;
    const { system, calls, opened } = arc1(() => {
      asked += 1;
      return asked === 1 ? LOST : JSON.stringify({ transportRequired: true });
    });
    const session = await system.open();
    expect(await session.records('ZPROMO')).toBe(true);
    expect(calls.map((call) => call.tool)).toEqual(['SAPTransport', 'SAPTransport']);
    expect(opened.count).toBe(2);
    // The session goes on with the new connection.
    expect(await session.records('ZPROMO')).toBe(true);
    expect(opened.count).toBe(2);
    await session.close();
  });

  it('fails the read when the second try fails too, and tries no third time', async () => {
    const { system, calls, opened } = arc1(() => LOST);
    const session = await system.open();
    await expect(session.inactive()).rejects.toThrow();
    expect(calls).toHaveLength(2);
    expect(opened.count).toBe(2);
    await session.close();
  });

  it('never has a call made again that changes the system', async () => {
    const { system, calls, opened } = arc1(() => LOST);
    const session = await system.open();
    const outcome = await session.writePart(
      classObject,
      { part: 'main', source: 'CLASS zcl_promo DEFINITION PUBLIC. ENDCLASS.\n' },
      {},
    );
    // The change may have arrived: the deployment is told, and decides.
    expect(outcome).toMatchObject({ ok: false, unknown: true });
    expect(calls).toHaveLength(1);
    expect(opened.count).toBe(1);
    await session.close();
  });

  it('is not what an answer of ARC-1 is that says no, or a call that ran out of time', async () => {
    const { system, calls, opened } = arc1(() => new Error('The tool failed.'));
    const session = await system.open();
    await expect(session.inactive()).rejects.toThrow('The tool failed.');
    expect(calls).toHaveLength(1);
    expect(opened.count).toBe(1);
    await session.close();
  });
});

describe('a session whose step was told to stop', () => {
  it('still reads and writes, so that a deployment can take back what it wrote', async () => {
    const { system, calls } = arc1((tool) =>
      tool === 'SAPRead' ? JSON.stringify({ objects: [] }) : 'Deleted CLAS ZCL_PROMO.',
    );
    const stop = new AbortController();
    const session = await system.open(stop.signal);
    stop.abort();
    expect(await session.inactive()).toEqual([]);
    expect(await session.delete({ type: 'CLAS', name: 'ZCL_PROMO' }, {})).toEqual({ ok: true });
    expect(await session.activate([{ type: 'CLAS', name: 'ZCL_PROMO' }])).toMatchObject({
      ok: true,
    });
    expect(calls.map((call) => call.tool)).toEqual(['SAPRead', 'SAPWrite', 'SAPActivate']);
    await session.close();
  });

  it('runs no check any more: those take long and change nothing', async () => {
    const { system, calls } = arc1(() => JSON.stringify({ outcome: 'passed', summary: {} }));
    const stop = new AbortController();
    const session = await system.open(stop.signal);
    stop.abort();
    await expect(session.unitTests({ type: 'CLAS', name: 'ZCL_PROMO' })).rejects.toThrow();
    await expect(session.atc({ type: 'CLAS', name: 'ZCL_PROMO' })).rejects.toThrow();
    await expect(session.syntax([{ type: 'CLAS', name: 'ZCL_PROMO' }], 'active')).rejects.toThrow();
    expect(calls).toEqual([]);
    await session.close();
  });
});

describe('a transport request that was created', () => {
  it('is returned with its number when it cannot be read afterwards', async () => {
    const { system } = arc1((_tool, input) =>
      input.action === 'create'
        ? 'Created transport request: A4HK900777'
        : { text: 'ADT API error: status 503.', isError: true },
    );
    const session = await system.open();
    const outcome = await session.createRequest({ description: 'REQ-1', package: 'ZPROMO' });
    // Without the number the caller would create another request the next time.
    expect(outcome).toEqual({
      ok: true,
      request: {
        id: 'A4HK900777',
        description: 'REQ-1',
        owner: '',
        modifiable: true,
        target: null,
        tasks: [],
        objects: [],
      },
    });
    await session.close();
  });
});

describe('why ARC-1 could not be reached', () => {
  it('is said with the cause Node keeps behind "fetch failed", and with what to check', () => {
    const refusedConnection = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8090'), {
      code: 'ECONNREFUSED',
    });
    const noHost = Object.assign(new Error('getaddrinfo arc1.example.com'), { code: 'ENOTFOUND' });
    expect(reasonOf(new TypeError('fetch failed', { cause: refusedConnection }))).toBe(
      'TypeError: fetch failed (connect ECONNREFUSED 127.0.0.1:8090)',
    );
    const reason = reasonOf(new TypeError('fetch failed', { cause: noHost }));
    expect(reason).toBe('TypeError: fetch failed (ENOTFOUND getaddrinfo arc1.example.com)');
    expect(adviceOn(reason)).toBe(
      ' Check the address of ARC-1 and whether it runs; on SAP BTP, the destination.',
    );
    expect(adviceOn('Error: Error POSTing to endpoint (HTTP 401): Unauthorized')).toBe(
      ' Check the key of ECF at ARC-1 and the profile of that key.',
    );
    expect(adviceOn('Error: ARC-1 answered in a form ECF does not know.')).toBe('');
  });

  it('never holds the key', async () => {
    const system = new Arc1Deployment({
      url: 'http://127.0.0.1:8090/mcp',
      apiKey: 'key-for-tests',
      label: 'A4H',
      transport: () => {
        throw new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED') });
      },
    });
    const failure = await system.open().catch((error: Error) => error.message);
    expect(failure).toBe(
      'The SAP system A4H could not be reached through ARC-1: TypeError: fetch failed (connect ECONNREFUSED) Check the address of ARC-1 and whether it runs; on SAP BTP, the destination.',
    );
    expect(failure).not.toContain('key-for-tests');
  });
});

describe('a deployment session', () => {
  it('is not opened when ARC-1 does not offer the tools a deployment needs', async () => {
    const { system } = arc1(() => 'never', ['SAPSearch', 'SAPRead', 'SAPNavigate', 'SAPContext']);
    await expect(system.open()).rejects.toThrow(
      "ARC-1 does not offer ECF the tools a deployment to the SAP system A4H needs: SAPWrite, SAPActivate, SAPDiagnose, SAPTransport. Check the profile of ECF's deployment key at ARC-1.",
    );
  });
});

describe('programs through ARC-1', () => {
  const state = JSON.stringify({
    sections: [{ section: 'main', active: version('aa'), inactive: version('aa') }],
  });
  const include: DeployObject = {
    type: 'PROG',
    name: 'ZPROMO_FORMS',
    package: 'ZPROMO',
    description: 'Forms',
    include: true,
    definition: { kind: 'source', layout: 'kept', parts: [{ part: 'main', source: '* x\n' }] },
  };

  it('names an include as ARC-1 does, whether it was created or found', async () => {
    const { system, calls } = arc1((tool, input) => {
      if (tool === 'SAPSearch') return hit('PROG/I', 'ZPROMO_FORMS');
      if (input.action === 'object_state') return state;
      return 'Done.';
    });
    const session = await system.open();
    await session.create(include, {});
    await session.writePart(include, { part: 'main', source: '* y\n' }, {});
    await session.activate([{ type: 'PROG', name: 'ZPROMO_FORMS' }]);
    await session.close();

    const other = await system.open();
    expect((await other.state({ type: 'PROG', name: 'ZPROMO_FORMS' })).exists).toBe(true);
    expect(await other.users({ type: 'PROG', name: 'ZPROMO_FORMS' })).toEqual({
      users: [],
      complete: true,
      notKept: true,
    });
    await other.delete({ type: 'PROG', name: 'ZPROMO_FORMS' }, {});
    await other.close();
    expect(calls.filter(({ tool }) => tool !== 'SAPSearch').map(({ input }) => input.type)).toEqual(
      ['INCL', 'INCL', 'INCL', 'INCL', 'INCL'],
    );
  });

  it('asks for no syntax check and no tests of an include alone', async () => {
    const { system, calls } = arc1((tool) =>
      tool === 'SAPSearch' ? hit('PROG/I', 'ZPROMO_FORMS') : 'Done.',
    );
    const session = await system.open();
    expect(await session.syntax([{ type: 'PROG', name: 'ZPROMO_FORMS' }], 'active')).toEqual([
      undefined,
    ]);
    expect(await session.unitTests({ type: 'PROG', name: 'ZPROMO_FORMS' })).toMatchObject({
      tests: 0,
    });
    expect(calls.every(({ tool }) => tool === 'SAPSearch')).toBe(true);
  });

  it('reads the text elements by part, and writes only the parts that differ', async () => {
    const held: Record<string, string> = {
      symbols: '@MaxLength:10\r\n001=Price\r\n\r\n@MaxLength:20\r\n002=a = b\r\n',
      selections:
        '@DDICReference\r\nP_BUKRS =Company Code\r\n\r\nP_NAME  =Name\r\n\r\nP_X=?...\r\n',
      headings: 'listHeader=List\r\n\r\ncolumnHeader_1=\r\ncolumnHeader_2=Two\r\n',
    };
    const { system, calls } = arc1((_tool, input) =>
      input.type === 'TEXT_ELEMENTS' ? (held[String(input.include)] ?? '') : 'Done.',
    );
    const session = await system.open();
    const report = { type: 'PROG', name: 'ZPROMO_REPORT' };
    const texts = await session.texts(report);
    expect(texts).toEqual({
      symbols: [
        { key: '001', text: 'Price', length: 10 },
        { key: '002', text: 'a = b', length: 20 },
      ],
      selections: [
        { name: 'P_BUKRS', text: '', fromDictionary: true },
        { name: 'P_NAME', text: 'Name', fromDictionary: false },
      ],
      headings: ['List', '', 'Two'],
    });
    calls.length = 0;
    const changed = {
      ...texts,
      symbols: [{ key: '001', text: 'Amount', length: 10 }],
    };
    expect(await session.writeTexts(report, changed, texts, { transport: 'A4HK900001' })).toEqual({
      ok: true,
    });
    expect(calls).toEqual([
      {
        tool: 'SAPWrite',
        input: {
          action: 'edit_text_symbols',
          type: 'PROG',
          name: 'ZPROMO_REPORT',
          textPart: 'symbols',
          source: '@MaxLength:10\n001=Amount\n',
          transport: 'A4HK900001',
        },
      },
    ]);
  });
});

describe('the further types of objects through ARC-1', () => {
  const given = (type: string, name: string, definition: DeployObject['definition']) =>
    ({ type, name, package: 'ZPROMO', description: 'Text', definition }) as DeployObject;
  const writes = (calls: { tool: string; input: Input }[]) =>
    calls.filter(({ tool }) => tool === 'SAPWrite').map(({ input }) => input);

  it('reads a definition with its version, and writes it without a hash', async () => {
    let held = 'inactive';
    const { system, calls } = arc1((tool) =>
      tool === 'SAPSearch'
        ? hit('DRTY/DF', 'ZTYPE')
        : tool === 'SAPRead'
          ? JSON.stringify({ name: 'ZTYPE', version: held, source: 'define type\r\nZTYPE' })
          : 'Done.',
    );
    const session = await system.open();
    const draft = (await session.state({ type: 'DRTY', name: 'ZTYPE' })).parts.main;
    expect(draft?.active).toBeNull();
    held = 'active';
    const active = (await session.state({ type: 'DRTY', name: 'ZTYPE' })).parts.main;
    expect(active).toEqual({ active: draft?.inactive, inactive: draft?.inactive });
    expect(await session.source({ type: 'DRTY', name: 'ZTYPE' }, 'main')).toContain('define type');
    const part = { part: 'main', source: 'new' } as const;
    const object = given('DRTY', 'ZTYPE', { kind: 'source', layout: 'kept', parts: [part] });
    await session.writePart(object, part, { expected: 'aa' });
    expect(writes(calls)[0]).not.toHaveProperty('expectedSourceHash');
    await session.close();
  });

  it('switches off the lock parameters the system adds by itself', async () => {
    const parameter = (fieldName: string, parameterWanted = true) => ({
      parameterName: fieldName,
      tableName: 'ZPROMO',
      fieldName,
      parameterWanted,
    });
    const { system, calls } = arc1((tool) =>
      tool === 'SAPRead'
        ? JSON.stringify({
            description: 'Text',
            primaryTable: { tableName: 'ZPROMO', lockMode: 'E' },
            secondaryTables: [],
            lockParameters: [parameter('ID'), parameter('YEAR')],
            allowRFC: false,
          })
        : 'Done.',
    );
    const session = await system.open();
    const done = await session.create(
      given('ENQU', 'EZPROMO', {
        kind: 'lockObject',
        value: {
          name: 'EZPROMO',
          description: 'Text',
          remote: false,
          tables: [{ table: 'ZPROMO', mode: 'E' }],
          parameters: [{ name: 'ID', table: 'ZPROMO', field: 'ID' }],
        },
      }),
      { transport: 'REQ1' },
    );
    expect(done.ok).toBe(true);
    const [created, updated] = writes(calls);
    expect(created).toMatchObject({ action: 'create', transport: 'REQ1' });
    expect(updated).toMatchObject({ action: 'update', transport: 'REQ1' });
    expect(JSON.parse(String(updated?.source)).lockParameters).toEqual([
      parameter('ID'),
      parameter('YEAR', false),
    ]);
    await session.close();
  });

  it('does not write over a table type whose keys would be gone', async () => {
    const row = { rowType: 'ZPROMO_S', rowTypeKind: 'dictionaryType', plainStandardTable: false };
    const { system, calls } = arc1((tool) => (tool === 'SAPRead' ? JSON.stringify(row) : 'Done.'));
    const session = await system.open();
    const done = await session.writeValues(
      given('TTYP', 'ZTT', {
        kind: 'tableType',
        value: {
          name: 'ZTT',
          description: 'Text',
          rowType: 'ZPROMO_S',
          builtIn: false,
          length: 0,
          decimals: 0,
          plain: true,
        },
      }),
      {},
    );
    expect(done).toMatchObject({ ok: false, message: expect.stringContaining('would remove') });
    expect(writes(calls)).toEqual([]);
    await session.close();
  });

  it('creates a document first and gives it its texts when its nodes are known', async () => {
    const { system, calls } = arc1((tool) => (tool === 'SAPRead' ? 'To be written.\n' : 'Done.'));
    const session = await system.open();
    await session.create(
      given('SKTD', 'ZI_PROMO', {
        kind: 'document',
        value: {
          name: 'ZI_PROMO',
          of: { type: 'DDLS/DF', name: 'ZI_PROMO' },
          sections: [{ node: 'ZI_PROMO', text: 'About' }],
          withShortText: [],
        },
      }),
      {},
    );
    expect(writes(calls)).toMatchObject([
      { action: 'create', refObjectType: 'DDLS/DF', refObjectName: 'ZI_PROMO' },
      { action: 'update', source: 'About\n' },
    ]);
    await session.close();
  });

  it('asks for the users of a communication target by its generated class', async () => {
    const entry = (type: string, name: string) => ({
      type,
      name,
      packageName: 'ZPROMO',
      parentUri: '/sap/bc/adt/packages/zpromo',
    });
    const { system, calls } = arc1(() =>
      JSON.stringify({
        references: [entry('COTA/TYP', 'ZTARGET'), entry('CLAS/OC', 'ZCL_CALLER')],
      }),
    );
    const session = await system.open();
    expect((await session.users({ type: 'COTA', name: 'ZTARGET' })).users).toEqual([
      { type: 'CLAS', name: 'ZCL_CALLER', package: 'ZPROMO' },
    ]);
    expect(calls.at(-1)?.input).toMatchObject({ type: 'CLAS', name: 'ZTARGET' });
    await session.close();
  });
});

describe('a limit of ARC-1 for requests in a minute', () => {
  const limited = {
    text: JSON.stringify({ error: 'rate_limited', retryAfter: 7, message: 'Rate limit exceeded' }),
    isError: true,
  } as const;
  const write = (session: Awaited<ReturnType<Arc1Deployment['open']>>) =>
    session.writePart(classObject, { part: 'main', source: 'x' }, {});

  it('is waited for as long as ARC-1 says, and then the same request is made again', async () => {
    const pauses: number[] = [];
    let left = 2;
    const { system, calls } = arc1(
      () => {
        left -= 1;
        return left >= 0 ? limited : 'Done.';
      },
      DEPLOYMENT_TOOLS,
      pauses,
    );
    const session = await system.open();
    expect(await write(session)).toEqual({ ok: true });
    expect(pauses).toEqual([8000, 8000]);
    expect(new Set(calls.map((call) => JSON.stringify(call)))).toHaveLength(1);
    await session.close();
  });

  it('is an error when it does not end, and another refusal is not waited for', async () => {
    const pauses: number[] = [];
    let answer: Answer = limited;
    const { system } = arc1(() => answer, DEPLOYMENT_TOOLS, pauses);
    const session = await system.open();
    expect(await write(session)).toMatchObject({ ok: false });
    expect(pauses.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(180_000);
    pauses.length = 0;
    answer = { text: 'The object is locked.', isError: true };
    expect(await write(session)).toMatchObject({ ok: false });
    expect(pauses).toEqual([]);
    await session.close();
  });

  it('is waited for too where the web server of ARC-1 answers it', async () => {
    const pauses: number[] = [];
    let asked = 0;
    const refused = Object.assign(new Error('Too many requests'), { code: 429 });
    const result = await whenTaken(
      { url: '', apiKey: '', label: 'A4H', pause: async (ms) => void pauses.push(ms) },
      async () => {
        asked += 1;
        if (asked === 1) throw refused;
        return 'taken';
      },
    );
    expect([result, asked, pauses]).toEqual(['taken', 2, [10_000]]);
  });
});
