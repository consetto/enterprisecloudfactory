import { changesBetween } from '@ecf/abapgit';
import { describe, expect, it } from 'vitest';
import { planDeployment } from '../src/index.ts';
import {
  classFiles,
  domainFiles,
  type Files,
  packageFiles,
  planOf,
  programFiles,
  repository,
  tableFiles,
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
      planned([], [...classFiles('ZCL_A', 'result = 1.'), ...programFiles('ZPROMO_REPORT')]),
    ).toEqual({
      problems: ['PROG ZPROMO_REPORT was changed, and objects of this type cannot be written.'],
    });
    expect(planned(programFiles('ZPROMO_REPORT'), [])).toEqual({
      problems: ['PROG ZPROMO_REPORT was deleted, and objects of this type cannot be written.'],
    });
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

  it('refuses a repository that has problems of its own', () => {
    const result = planned(
      [],
      [['src/zcl_a.clas.abap', 'CLASS zcl_a DEFINITION PUBLIC. ENDCLASS.']],
    );
    expect('problems' in result && result.problems[0]).toMatch(/has no metadata file/);
  });
});
