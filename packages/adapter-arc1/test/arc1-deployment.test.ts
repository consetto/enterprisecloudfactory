import type { DeployObject } from '@ecf/abap-deploy';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, it } from 'vitest';
import { refusalOf, saysNoAnswer } from '../src/connection.ts';
import { Arc1Deployment, DEPLOYMENT_TOOLS } from '../src/index.ts';

type Input = Record<string, unknown>;
type Answer = string | { text: string; isError: true } | Error;

/**
 * A server in memory that answers as ARC-1 was seen to answer (1.11.0 on A4H), and notes its
 * calls.
 */
function arc1(answer: (tool: string, input: Input) => Answer, tools = DEPLOYMENT_TOOLS) {
  const calls: { tool: string; input: Input }[] = [];
  const transport = () => {
    const server = new Server({ name: 'arc-1', version: 'test' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: tools.map((name) => ({ name, inputSchema: { type: 'object' as const } })),
    }));
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const input = (request.params.arguments ?? {}) as Input;
      calls.push({ tool: request.params.name, input });
      const answered = answer(request.params.name, input);
      if (answered instanceof Error) throw answered;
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
  });
  return { system, calls };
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

describe('a deployment session', () => {
  it('is not opened when ARC-1 does not offer the tools a deployment needs', async () => {
    const { system } = arc1(() => 'never', ['SAPSearch', 'SAPRead', 'SAPNavigate', 'SAPContext']);
    await expect(system.open()).rejects.toThrow(
      "ARC-1 does not offer ECF the tools a deployment to the SAP system A4H needs: SAPWrite, SAPActivate, SAPDiagnose, SAPTransport. Check the profile of ECF's deployment key at ARC-1.",
    );
  });
});
