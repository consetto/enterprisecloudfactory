import { changesBetween } from '@ecf/abapgit';
import { describe, expect, it } from 'vitest';
import { planDeployment } from '../src/index.ts';
import {
  classFiles,
  dataElementFiles,
  domainFiles,
  type Files,
  groupFiles,
  messageClassFiles,
  packageFiles,
  planOf,
  programFiles,
  repository,
  serviceBindingFiles,
  tableFiles,
  transactionFiles,
} from './files.ts';

const planned = (base: Files, head: Files) => {
  const headRepository = repository(head);
  return planDeployment(changesBetween(repository(base), headRepository), headRepository);
};

describe('the plan of a deployment', () => {
  it('holds the changed objects in the order of writing, each as it is written', () => {
    const plan = planOf(
      [],
      [
        ...packageFiles('src/', 'Promotions'),
        ...classFiles('ZCL_PROMO', 'result = 1.', {
          testclasses: 'CLASS ltc DEFINITION. ENDCLASS.',
        }),
        ...tableFiles('ZPROMO_A'),
        ...domainFiles('ZPROMO_STATE', 'State', ['A', 'B']),
      ],
    );
    expect(plan.writes.map((object) => `${object.type} ${object.name}`)).toEqual([
      'DEVC ZPROMO',
      'DOMA ZPROMO_STATE',
      'TABL ZPROMO_A',
      'CLAS ZCL_PROMO',
    ]);
    const [devc, doma, tabl, clas] = plan.writes;
    expect(devc).toMatchObject({
      package: 'ZPROMO',
      description: 'Promotions',
      definition: { kind: 'package', parent: null },
    });
    expect(doma?.definition).toMatchObject({
      kind: 'domain',
      value: { dataType: 'CHAR', fixedValues: [{ low: 'A' }, { low: 'B' }] },
    });
    expect(tabl).toMatchObject({
      description: 'Table ZPROMO_A',
      definition: { layout: 'rewritten' },
    });
    expect(tabl?.settings).toBeUndefined();
    expect(clas).toMatchObject({
      package: 'ZPROMO',
      description: 'Class ZCL_PROMO',
      definition: {
        kind: 'source',
        layout: 'kept',
        parts: [
          { part: 'main' },
          { part: 'testclasses', source: 'CLASS ltc DEFINITION. ENDCLASS.' },
        ],
      },
    });
    expect(plan.deletions).toEqual([]);
  });

  it('holds a data element, a message class and a service binding as their values, and says what it does not write', () => {
    const head = repository([
      ...packageFiles('src/', 'Promotions'),
      ...domainFiles('ZPROMO_STATE', 'State', ['A']),
      ...dataElementFiles('ZPROMO_STATE_E', 'State of a promotion', 'ZPROMO_STATE'),
      ...messageClassFiles(
        'ZPROMO',
        'Promotion messages',
        { '002': 'Promotion &amp;1 overlaps &amp;2.', '001': 'Product &amp;1 is unknown.' },
        { '001': 'Produkt &amp;1 ist unbekannt.' },
      ),
      ...serviceBindingFiles('ZUI_PROMO_O4', 'Promotions, OData V4', 'ZUI_PROMO', true),
    ]);
    const planned = planDeployment(changesBetween(repository([]), head), head);
    if (!('plan' in planned)) throw new Error(planned.problems.join('\n'));
    const { plan } = planned;
    const written = (type: string) => plan.writes.find((object) => object.type === type);
    expect(written('DTEL')).toMatchObject({
      name: 'ZPROMO_STATE_E',
      package: 'ZPROMO',
      description: 'State of a promotion',
      definition: {
        kind: 'dataElement',
        value: {
          type: { kind: 'domain', domain: 'ZPROMO_STATE' },
          labels: { short: 'State of a', shortLength: 10, headingLength: 55 },
        },
      },
    });
    expect(written('MSAG')).toMatchObject({
      name: 'ZPROMO',
      description: 'Promotion messages',
      definition: {
        kind: 'messageClass',
        value: {
          messages: [
            { number: '001', text: 'Product &1 is unknown.' },
            { number: '002', text: 'Promotion &1 overlaps &2.' },
          ],
        },
      },
    });
    expect(written('SRVB')).toMatchObject({
      name: 'ZUI_PROMO_O4',
      description: 'Promotions, OData V4',
      definition: {
        kind: 'serviceBinding',
        value: { odataVersion: 'V4', category: 'ui', serviceDefinition: 'ZUI_PROMO' },
      },
    });
    // The data element is written after the domain that types it.
    const order = plan.writes.map((object) => object.type);
    expect(order.indexOf('DOMA')).toBeLessThan(order.indexOf('DTEL'));
    // What a deployment leaves undone is said with the plan, not found out afterwards.
    expect(plan.notes).toEqual([
      'MSAG ZPROMO: the texts in the languages D are not written.',
      'SRVB ZUI_PROMO_O4: the binding is written, the service is not published.',
    ]);
  });

  it('says nothing of a message class in one language, or of a binding that is not published', () => {
    const plan = planOf(
      [],
      [
        ...packageFiles('src/', 'Promotions'),
        ...messageClassFiles('ZPROMO', 'Promotion messages', {
          '001': 'Product &amp;1 is unknown.',
        }),
        ...serviceBindingFiles('ZUI_PROMO_O4', 'Promotions, OData V4', 'ZUI_PROMO'),
      ],
    );
    expect(plan.notes).toEqual([]);
  });

  it('refuses a message class that the translation refuses, with its reason', () => {
    const long = 'x'.repeat(74);
    const refused = planned(
      [],
      [
        ...packageFiles('src/', 'Promotions'),
        ...messageClassFiles('ZPROMO', 'Promotion messages', { '001': long }),
      ],
    );
    expect(refused).toEqual({
      problems: ['ZPROMO 001: the text is longer than 73 characters.'],
    });
  });

  it('names the package a sub-package is in', () => {
    const plan = planOf(
      [],
      [...packageFiles('src/', 'Promotions'), ...packageFiles('src/util/', 'Helpers')],
    );
    expect(plan.writes.map((object) => [object.name, object.definition])).toEqual([
      ['ZPROMO', { kind: 'package', parent: null }],
      ['ZPROMO_UTIL', { kind: 'package', parent: 'ZPROMO' }],
    ]);
  });

  it('carries the technical settings of a table in plain names', () => {
    const plan = planOf(
      [],
      tableFiles('ZPROMO_A', {
        settings: {
          TABKAT: '2',
          TABART: 'APPL1',
          PROTOKOLL: 'X',
          BUFALLOW: 'X',
          PUFFERUNG: 'G',
          SCHFELDANZ: '002',
        },
      }),
    );
    expect(plan.writes[0]?.settings).toEqual({
      dataClass: 'APPL1',
      sizeCategory: 2,
      logging: true,
      buffering: 'X',
      bufferingType: 'G',
      bufferedKeyFields: 2,
    });
  });

  it('holds deletions apart, and writes only what changed', () => {
    const base = [...classFiles('ZCL_A', 'result = 1.'), ...classFiles('ZCL_B', 'result = 2.')];
    const plan = planOf(base, [...classFiles('ZCL_A', 'result = 11.')]);
    expect(plan.writes.map((object) => object.name)).toEqual(['ZCL_A']);
    expect(plan.deletions).toEqual([{ type: 'CLAS', name: 'ZCL_B', package: 'ZPROMO' }]);
  });

  it('refuses a changed object of a type that cannot be written, before anything else', () => {
    expect(
      planned([], [...classFiles('ZCL_A', 'result = 1.'), ...transactionFiles('ZPROMO_START')]),
    ).toEqual({
      problems: ['TRAN ZPROMO_START was changed, and objects of this type cannot be written.'],
    });
    expect(planned(transactionFiles('ZPROMO_START'), [])).toEqual({
      problems: ['TRAN ZPROMO_START was deleted, and objects of this type cannot be written.'],
    });
  });

  it('holds a report with its text elements, and an include as one', () => {
    const result = planned(
      [],
      [
        ...programFiles('ZPROMO_REPORT', {
          title: 'List promotions',
          source: 'REPORT zpromo_report.\nINCLUDE zpromo_forms.\n',
          symbols: { '001': 'Campaign' },
          selections: { P_CAMP: 'Campaign' },
        }),
        ...programFiles('ZPROMO_FORMS', { kind: 'I', source: 'FORM run.\nENDFORM.\n' }),
      ],
    );
    if ('problems' in result) throw new Error(result.problems.join('\n'));
    expect(result.plan.writes.filter((object) => object.type === 'PROG')).toMatchObject([
      { name: 'ZPROMO_FORMS', description: 'ZPROMO_FORMS', include: true },
      {
        name: 'ZPROMO_REPORT',
        description: 'List promotions',
        texts: {
          symbols: [{ key: '001', text: 'Campaign', length: 8 }],
          selections: [{ name: 'P_CAMP', text: 'Campaign', fromDictionary: false }],
          headings: [],
        },
      },
    ]);
  });

  it('empties the text elements a change removed, and leaves those alone that no revision has', () => {
    const texts = (base: Files, head: Files) => {
      const result = planned(base, head);
      if ('problems' in result) throw new Error(result.problems.join('\n'));
      return result.plan.writes.find((object) => object.type === 'PROG')?.texts;
    };
    const bare = programFiles('ZPROMO_REPORT');
    const changed = programFiles('ZPROMO_REPORT', { source: 'REPORT zpromo_report.\nWRITE 1.\n' });
    expect(texts(programFiles('ZPROMO_REPORT', { symbols: { '001': 'A' } }), bare)).toEqual({
      symbols: [],
      selections: [],
      headings: [],
    });
    expect(texts(bare, changed)).toBeUndefined();
  });

  it('refuses screens, a GUI status and kinds of programs it cannot write', () => {
    const screens = (text: string) =>
      `\n   <DYNPROS>\n    <item>\n     <HEADER><SCREEN>${text}</SCREEN></HEADER>\n    </item>\n   </DYNPROS>`;
    const withScreen = programFiles('ZPROMO_REPORT', { more: screens('0100') });
    expect(planned([], withScreen)).toEqual({
      problems: [
        'PROG ZPROMO_REPORT: the change brings screens (DYNPROS), which cannot be written yet.',
      ],
    });
    expect(planned(withScreen, programFiles('ZPROMO_REPORT', { more: screens('0200') }))).toEqual({
      problems: [
        'PROG ZPROMO_REPORT: the change touches screens (DYNPROS), which cannot be written yet.',
      ],
    });
    // The source of a program that has a screen can change: the screen stays as it is.
    expect(
      planned(
        withScreen,
        programFiles('ZPROMO_REPORT', { more: screens('0100'), source: 'REPORT x.\n' }),
      ),
    ).toHaveProperty('plan');
    expect(planned([], programFiles('ZPROMO_POOL', { kind: 'M' }))).toEqual({
      problems: ['PROG ZPROMO_POOL is a module pool; only reports and includes can be created.'],
    });
    expect(
      planned(programFiles('ZPROMO_REPORT'), programFiles('ZPROMO_REPORT', { kind: 'I' })),
    ).toEqual({
      problems: ['PROG ZPROMO_REPORT: the change makes another kind of program of it (1 to I).'],
    });
  });

  it('holds a function module with the interface the metadata gives it', () => {
    const list = (container: string, row: string, entries: string[]) =>
      `<${container}>${entries.map((entry) => `<${row}>${entry}</${row}>`).join('')}</${container}>`;
    const about = [
      '<REMOTE_CALL>R</REMOTE_CALL>',
      list('IMPORT', 'RSIMP', [
        "<PARAMETER>IV_ID</PARAMETER><DEFAULT>'a b'</DEFAULT><OPTIONAL>X</OPTIONAL><TYP>CHAR3</TYP>",
        '<PARAMETER>IO_LOG</PARAMETER><REFERENCE>X</REFERENCE><TYP>IF_LOG</TYP><CLASS>X</CLASS>',
        '<PARAMETER>IV_ANY</PARAMETER><OPTIONAL>X</OPTIONAL><REFERENCE>X</REFERENCE>',
      ]),
      list('TABLES', 'RSTBL', ['<PARAMETER>IT_A</PARAMETER><DBSTRUCT>T000</DBSTRUCT>']),
      list('EXCEPTION', 'RSEXC', ['<EXCEPTION>NOT_FOUND</EXCEPTION>']),
    ].join('');
    const result = planned(
      [],
      groupFiles('ZPROMO', {
        modules: { ZPROMO_READ: "  x = 'a.b'.\n*\" kept?\n" },
        about: { ZPROMO_READ: about },
      }),
    );
    if ('problems' in result) throw new Error(result.problems.join('\n'));
    const group = result.plan.writes.find((object) => object.type === 'FUGR');
    expect(group?.description).toBe('Group ZPROMO');
    const module =
      group?.definition.kind === 'source'
        ? group.definition.parts.find((part) => part.part === 'module ZPROMO_READ')
        : undefined;
    expect(module?.module).toEqual({ description: 'Module ZPROMO_READ', processing: 'rfc' });
    expect(module?.source).toBe(
      [
        'FUNCTION ZPROMO_READ',
        '  IMPORTING',
        "    VALUE(IV_ID) TYPE CHAR3 DEFAULT 'a b'",
        '    IO_LOG TYPE REF TO IF_LOG',
        '    IV_ANY TYPE ANY OPTIONAL ##ADT_PARAMETER_UNTYPED',
        '  TABLES',
        '    IT_A LIKE T000',
        '  EXCEPTIONS',
        '    NOT_FOUND.',
        '',
        "  x = 'a.b'.",
        '*" kept?',
        '',
        'ENDFUNCTION.',
        '',
      ].join('\n'),
    );
  });

  it('refuses what it cannot write of a function group', () => {
    const modules = { ZPROMO_READ: '  a = 1.' };
    const rfc = { ZPROMO_READ: '<REMOTE_CALL>R</REMOTE_CALL>' };
    const said = (base: Files, head: Files) => {
      const result = planned(base, head);
      return 'problems' in result ? result.problems.join('\n') : '';
    };
    const plain = groupFiles('ZPROMO', { modules });
    expect(said(plain, groupFiles('ZPROMO', { modules, about: rfc }))).toContain(
      'makes another kind of module of ZPROMO_READ (REMOTE_CALL)',
    );
    expect(
      said([], groupFiles('ZPROMO', { modules, main: 'INCLUDE lzpromotop.\nDATA a.\n' })),
    ).toContain('the change touches the code of the main program SAPLZPROMO');
    expect(
      said(
        [],
        groupFiles('ZPROMO', {
          modules,
          includes: { LZPROMOD01: '* x\n' },
          main: 'INCLUDE lzpromotop.\n',
        }),
      ),
    ).toContain('the new include LZPROMOD01 is not named in the main program');
    expect(
      said([], [...plain, ['src/zpromo.fugr.screen_0100.abap', 'PROCESS BEFORE OUTPUT.\n']]),
    ).toContain('the flow logic of a screen');
  });

  it('refuses what the translation refuses, with its reason', () => {
    const result = planned([], classFiles('ZCL_A', 'result = 1.', { text: '' }));
    expect(result).toEqual({ problems: ['CLAS ZCL_A has no description.'] });
  });

  it('refuses an object that moved to another package', () => {
    const result = planned(
      [...packageFiles('src/util/', 'Helpers'), ...classFiles('ZCL_A', 'result = 1.')],
      [
        ...packageFiles('src/util/', 'Helpers'),
        ...classFiles('ZCL_A', 'result = 1.', { folder: 'src/util/' }),
      ],
    );
    expect(result).toEqual({
      problems: [
        'CLAS ZCL_A moved from the package ZPROMO to ZPROMO_UTIL; moving an object is not built yet.',
      ],
    });
  });

  it('carries the changed and deleted objects as the change started from them, when it is told', () => {
    const base = [
      ...packageFiles('src/', 'Promotions'),
      ...classFiles('ZCL_A', 'result = 1.'),
      ...classFiles('ZCL_OLD', 'result = 0.'),
      ...classFiles('ZCL_SAME', 'result = 5.'),
    ];
    const head = [
      ...packageFiles('src/', 'Promotions'),
      ...classFiles('ZCL_A', 'result = 2.'),
      ...classFiles('ZCL_NEW', 'result = 3.'),
      ...classFiles('ZCL_SAME', 'result = 5.'),
    ];
    const headRepository = repository(head);
    const baseRepository = repository(base);
    const changes = changesBetween(baseRepository, headRepository);
    // Nothing is carried unless the caller says what the change started from.
    expect(planOf(base, head).earlier).toBeUndefined();

    const result = planDeployment(changes, headRepository, [baseRepository]);
    const earlier = 'plan' in result ? (result.plan.earlier ?? []) : [];
    // Not the object that is new, and not the one the change does not touch.
    expect(earlier.map((object) => `${object.type} ${object.name}`)).toEqual([
      'CLAS ZCL_A',
      'CLAS ZCL_OLD',
    ]);
    const [changed] = earlier;
    expect(changed?.definition.kind === 'source' && changed.definition.parts[0]?.source).toContain(
      'result = 1.',
    );
  });

  it('refuses a repository that has problems of its own', () => {
    const result = planned(
      [],
      [['src/zcl_a.clas.abap', 'CLASS zcl_a DEFINITION PUBLIC. ENDCLASS.']],
    );
    expect('problems' in result && result.problems[0]).toMatch(/has no metadata file/);
  });
});
