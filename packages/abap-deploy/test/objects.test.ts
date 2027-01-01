/**
 * The object types that are written as values or definitions (requirements D85), from files in
 * abapGit format to a system in memory.
 */
import { changesBetween, readFilter, showFilter } from '@ecf/abapgit';
import { describe, expect, it } from 'vitest';
import { deploy, planDeployment } from '../src/index.ts';
import { FakeSystem } from './fake-system.ts';
import {
  classFiles,
  definitionFiles,
  documentFiles,
  enhancementFiles,
  type Files,
  lockObjectFiles,
  packageFiles,
  planFrom,
  planOf,
  repository,
  structuredFiles,
  tableTypeFiles,
  viewFiles,
} from './files.ts';

const PACKAGE = packageFiles('src/', 'Promotions');
/** What the files of one object are written as. */
const definitionIn = (files: Files) =>
  planOf([], [...PACKAGE, ...files]).writes.find((object) => object.type !== 'DEVC')?.definition;
const problemsOf = (files: Files) => {
  const head = repository([...PACKAGE, ...files]);
  const planned = planDeployment(changesBetween(repository([]), head), head);
  return 'problems' in planned ? planned.problems : [];
};
const seeded = (files: Files) => {
  const system = new FakeSystem();
  for (const object of planOf([], files).writes) system.seed(object);
  return system;
};
const job = (text = 'Job') => [
  ...classFiles('ZCL_JOB', `" ${text}`),
  ...structuredFiles('sajc', 'ZJOB', { generalInformation: { className: 'ZCL_JOB' } }, text),
  ...structuredFiles('sajt', 'ZJOB', { generalInformation: { catalogName: 'ZJOB' } }, text),
];

describe('table types', () => {
  it('have the rows of a dictionary type, or of a built-in one with the length it lets one choose', () => {
    expect(definitionIn(tableTypeFiles('ZTT', 'ZPROMO_S'))).toMatchObject({
      kind: 'tableType',
      value: { rowType: 'ZPROMO_S', builtIn: false, length: 0, decimals: 0 },
    });
    expect(definitionIn(tableTypeFiles('ZTT', 'DEC', { length: 9, decimals: 2 }))).toMatchObject({
      value: { rowType: 'DEC', builtIn: true, length: 9, decimals: 2 },
    });
    // abapGit notes the length of an integer, which nobody chose.
    expect(definitionIn(tableTypeFiles('ZTT', 'INT4', { length: 10 }))).toMatchObject({
      value: { rowType: 'INT4', builtIn: true, length: 0 },
    });
  });

  it('are refused when they are more than a standard table with the standard key', () => {
    for (const options of [{ access: 'S' }, { key: 'K' }]) {
      expect(problemsOf(tableTypeFiles('ZTT', 'ZPROMO_S', options)).join()).toContain(
        'sorted and hashed tables and further keys are not written',
      );
    }
  });
});

describe('lock objects', () => {
  it('have their primary table first, their parameters, and whether they are for remote calls', () => {
    expect(
      definitionIn(
        lockObjectFiles('EZPROMO', { ZPROMO: 'E', ZITEM: 'S' }, ['ZPROMO-ID', 'ZITEM-POS'], true),
      ),
    ).toMatchObject({
      kind: 'lockObject',
      value: {
        remote: true,
        tables: [
          { table: 'ZPROMO', mode: 'E' },
          { table: 'ZITEM', mode: 'S' },
        ],
        parameters: [
          { name: 'ID', table: 'ZPROMO', field: 'ID' },
          { name: 'POS', table: 'ZITEM', field: 'POS' },
        ],
      },
    });
  });

  it('are refused in a lock mode the development interface does not know', () => {
    expect(problemsOf(lockObjectFiles('EZPROMO', { ZPROMO: 'V' }, ['ZPROMO-ID']))).toHaveLength(1);
  });
});

describe('implementations of BAdIs', () => {
  const badi = { spot: 'ZSPOT', badi: 'ZBADI', class: 'ZCL_IMPL' };

  it('have a filter whose conditions all hold, or of which any holds', () => {
    const filterOf = (groups: [string, string, string][][]) => {
      const definition = definitionIn(enhancementFiles('ZENH', badi, groups));
      if (definition?.kind !== 'enhancement') throw new Error('no enhancement');
      const filter = definition.value.implementations[0]?.filter;
      return filter ? showFilter(filter) : null;
    };
    expect(filterOf([])).toBeNull();
    expect(
      filterOf([
        [
          ['LAND', '=', 'BE'],
          ['KIND', '<>', "it's"],
        ],
      ]),
    ).toBe("KIND <> 'it''s' AND LAND = 'BE'");
    expect(filterOf([[['LAND', '=', 'NL']], [['LAND', '=', 'BE']]])).toBe(
      "LAND = 'BE' OR LAND = 'NL'",
    );
  });

  it('are refused with a filter that mixes both, and when they enhance anything but a BAdI', () => {
    const mixed: [string, string, string][][] = [
      [
        ['LAND', '=', 'BE'],
        ['KIND', '=', 'A'],
      ],
      [['LAND', '=', 'NL']],
    ];
    expect(problemsOf(enhancementFiles('ZENH', badi, mixed)).join()).toContain('mixes AND and OR');
    expect(problemsOf(enhancementFiles('ZENH', badi, [], 'HOOK_IMPL')).join()).toContain(
      'only implementations of BAdIs are written',
    );
  });

  it('have the same filter whatever the order of its conditions, also with AND and OR in a value', () => {
    const shown = "B = 'this OR that' AND A = '(x)'";
    expect(readFilter(shown)).toEqual(readFilter("A = '(x)' AND B = 'this OR that'"));
    expect(readFilter(shown)).toEqual({ join: 'AND', terms: ["A = '(x)'", "B = 'this OR that'"] });
    // A condition ECF would never write differs from every one it writes.
    expect(readFilter("( A = '1' OR A = '2' ) AND B = '3'")?.terms).toHaveLength(1);
  });
});

describe('documents', () => {
  it('hold the texts of the nodes that have one, and short texts are named as not written', () => {
    const files = documentFiles(
      'ZI_PROMO',
      { ZI_PROMO: 'Größe\r\nand more\n', OTHER: '' },
      'DDLS/DF',
      '\n      <SHORT_TEXT>Short</SHORT_TEXT>',
    );
    const head = repository([...PACKAGE, ...files]);
    const planned = planDeployment(changesBetween(repository([]), head), head);
    if (!('plan' in planned)) throw new Error(planned.problems.join());
    expect(planned.plan.writes.at(-1)?.definition).toMatchObject({
      kind: 'document',
      value: {
        of: { type: 'DDLS/DF', name: 'ZI_PROMO' },
        sections: [{ node: 'ZI_PROMO', text: 'Größe\nand more' }],
      },
    });
    expect(planned.plan.notes).toEqual([
      'SKTD ZI_PROMO: the short texts of ZI_PROMO, OTHER are not written.',
    ]);
  });

  it('are refused for an object that can have none', () => {
    expect(problemsOf(documentFiles('ZCL_A', { ZCL_A: 'x' }, 'CLAS/OC'))).toEqual([
      'SKTD ZCL_A documents an object of the type CLAS/OC, for which no document can be created.',
    ]);
  });
});

describe('objects in the ABAP file format', () => {
  const files = (content: object, description = 'Logs') =>
    structuredFiles('aplo', 'ZLOG', content, description);

  it('are read from one file without XML, with the description in its header', () => {
    const [object] = repository([...files({ subobjects: [] })]).objects;
    expect(object).toMatchObject({ type: 'APLO', name: 'ZLOG', description: 'Logs', sources: [] });
    expect(object?.json?.path).toBe('src/zlog.aplo.json');
    expect(definitionIn(files({ subobjects: [] }))).toMatchObject({
      kind: 'structured',
      value: { type: 'APLO', content: { formatVersion: '1' } },
    });
  });

  it('are the same whatever the order of names, the language, and what says nothing', async () => {
    const before = files({ subobjects: [{ name: 'A', description: 'x' }] });
    const system = seeded([...PACKAGE, ...before]);
    const same: Files = [
      [
        'src/zlog.aplo.json',
        JSON.stringify({
          subobjects: [{ description: 'x', name: 'A', note: '' }],
          header: {
            originalLanguage: 'de',
            description: 'Logs',
            abapLanguageVersion: 'cloudDevelopment',
          },
          formatVersion: '1',
          more: [],
        }),
      ],
    ];
    const report = await deploy(planOf([], [...PACKAGE, ...same]), system);
    expect(report.outcome).toBe('unchanged');
  });

  it('are not taken as written when the system keeps another value, which is named', async () => {
    const system = new FakeSystem();
    const create = system.create.bind(system);
    system.create = async (object, options) => {
      const { definition } = object;
      return create(
        definition.kind === 'structured'
          ? {
              ...object,
              definition: {
                ...definition,
                value: {
                  ...definition.value,
                  content: { ...definition.value.content, limits: { days: 7 } },
                },
              },
            }
          : object,
        options,
      );
    };
    const report = await deploy(
      planOf([], [...PACKAGE, ...files({ limits: { days: 30 } })]),
      system,
    );
    expect(report.outcome).toBe('failed');
    expect(report.problems.join()).toContain('It keeps others for: limits.days.');
  });

  it('are refused when the file is no JSON', () => {
    expect(repository([['src/zlog.aplo.json', '{']]).problems).toHaveLength(1);
  });
});

describe('the class of a communication target', () => {
  const target = structuredFiles('cota', 'ZTARGET', { configuration: {} });

  it('is left to the system, which generates it, and is not deleted either', () => {
    const files = [...PACKAGE, ...classFiles('ZTARGET', ''), ...target];
    const created = planOf([], files);
    expect(created.writes.map((object) => object.type)).toEqual(['DEVC', 'COTA']);
    expect(created.notes.join()).toContain('CLAS ZTARGET belongs to the communication target');
    expect(planOf(files, PACKAGE).deletions.map((ref) => ref.type)).toEqual(['COTA']);
  });
});

describe('what needs other objects to be active', () => {
  it('is written and activated one by one when they are', async () => {
    const system = new FakeSystem();
    const plan = planOf(
      [],
      [
        ...PACKAGE,
        ...job(),
        ...viewFiles('ZI_PROMO', 'define view entity ZI_PROMO as select from t000 { key mandt }\n'),
        ...documentFiles('ZI_PROMO', { ZI_PROMO: 'About' }),
      ],
    );
    const report = await deploy(plan, system);
    expect(report.problems).toEqual([]);
    expect(system.changes).toEqual([
      'create DEVC ZPROMO',
      'create DDLS ZI_PROMO',
      'create CLAS ZCL_JOB',
      'activate DDLS ZI_PROMO, CLAS ZCL_JOB',
      'create SAJC ZJOB',
      'activate SAJC ZJOB',
      'create SAJT ZJOB',
      'activate SAJT ZJOB',
      'create SKTD ZI_PROMO',
      'activate SKTD ZI_PROMO',
    ]);
    expect(new Set(report.objects.map((object) => object.result))).toEqual(new Set(['created']));
    system.changes.length = 0;
    expect((await deploy(plan, system)).outcome).toBe('unchanged');
    expect(system.changes).toEqual([]);
  });

  it('is taken back alone when the system refuses it, and what is active stays', async () => {
    const base = [...PACKAGE, ...job('Old')];
    const system = seeded(base);
    system.keptInactive.add('SAJC ZJOB');
    const report = await deploy(planFrom(base, [...PACKAGE, ...job('New')]), system);
    expect(report.outcome).toBe('failed');
    expect(
      Object.fromEntries(
        report.objects.map((object) => [`${object.type} ${object.name}`, object.result]),
      ),
    ).toMatchObject({
      'CLAS ZCL_JOB': 'changed',
      'SAJC ZJOB': 'failed',
      'SAJT ZJOB': 'not-written',
    });
    expect(report.problems).toEqual([
      'SAJC ZJOB: it could not be brought after the other objects of the revision, which are active.',
    ]);
    const held = await system.state({ type: 'SAJC', name: 'ZJOB' });
    expect(held.values).toMatchObject({ value: { description: 'Old' } });
  });

  it('is removed again when it is new, and nothing of it is written when the others fail', async () => {
    const system = new FakeSystem();
    system.keptInactive.add('SAJT ZJOB');
    const failed = await deploy(planOf([], [...PACKAGE, ...job()]), system);
    expect(failed.outcome).toBe('failed');
    expect(system.objects.has('SAJC ZJOB')).toBe(true);
    expect(system.objects.has('SAJT ZJOB')).toBe(false);

    const other = new FakeSystem();
    await deploy(planOf([], [...PACKAGE, ...job('SYNTAX ERROR')]), other);
    expect(other.changes.filter((change) => change.includes('SAJ'))).toEqual([]);
  });
});

describe('definitions', () => {
  it('are source of one part, with the description from the file beside them', () => {
    const plan = planOf(
      [],
      [
        ...PACKAGE,
        ...definitionFiles('dtdc', 'ZCACHE', 'define dynamic cache ZCACHE on t000 { count(*) }\n'),
        ...definitionFiles('drty', 'ZTYPE', 'define type ZTYPE : abap.int2\n'),
      ],
    );
    expect(plan.writes.slice(1)).toMatchObject([
      { type: 'DRTY', description: 'Definition ZTYPE', definition: { layout: 'kept' } },
      { type: 'DTDC', description: 'Definition ZCACHE', definition: { layout: 'kept' } },
    ]);
  });
});
