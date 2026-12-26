import { describe, expect, it } from 'vitest';
import {
  dataElement,
  dataTypeName,
  domain,
  messageClass,
  type RepositoryObject,
  readRepository,
} from '../src/index.ts';
import { settings } from './fixture.ts';

const xml = (body: string) => `﻿<?xml version="1.0" encoding="utf-8"?>
<abapGit version="v1.0.0" serializer="LCL_OBJECT" serializer_version="v1.0.0">
 <asx:abap xmlns:asx="http://www.sap.com/abapxml" version="1.0">
  <asx:values>
${body}
  </asx:values>
 </asx:abap>
</abapGit>
`;

const tags = (fields: Record<string, string>, indent = '    ') =>
  Object.entries(fields)
    .map(([key, value]) => `${indent}<${key}>${value}</${key}>`)
    .join('\n');

function object(fileName: string, body: string): RepositoryObject {
  const repository = readRepository(
    new Map([
      ['.abapgit.xml', settings()],
      [`src/${fileName}`, xml(body)],
    ]),
    { rootPackage: 'ZPROMO' },
  );
  expect(repository.problems).toEqual([]);
  return repository.objects[0] as RepositoryObject;
}

const labels = {
  HEADLEN: '55',
  SCRLEN1: '10',
  SCRLEN2: '20',
  SCRLEN3: '40',
  REPTEXT: 'Promotion Price',
  SCRTEXT_S: 'Promo Pr.',
  SCRTEXT_M: 'Promotion Price',
  SCRTEXT_L: 'Promotion Price',
};

describe('a data element', () => {
  it('typed by a domain', () => {
    const translated = dataElement(
      object(
        'zpromo_price.dtel.xml',
        `   <DD04V>\n${tags({ ROLLNAME: 'ZPROMO_PRICE', DDLANGUAGE: 'E', DOMNAME: 'ZPRICE', ...labels, DDTEXT: 'Promotion price', DTELMASTER: 'E', REFKIND: 'D' })}\n   </DD04V>`,
      ),
    );
    expect(translated).toEqual({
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
        searchHelp: '',
        searchHelpParameter: '',
        setGetParameter: '',
        defaultComponentName: '',
        changeDocument: false,
        deactivateInputHistory: false,
      },
    });
  });

  it('typed by a built-in type, by the name the system uses', () => {
    const translated = dataElement(
      object(
        'zpromo_note.dtel.xml',
        `   <DD04V>\n${tags({ ROLLNAME: 'ZPROMO_NOTE', DATATYPE: 'STRG', LENG: '000000', ...labels, SHLPNAME: 'ZSH_NOTE', SHLPFIELD: 'NOTE', MEMORYID: 'ZNO', LOGFLAG: 'X' })}\n   </DD04V>`,
      ),
    );
    expect(translated).toMatchObject({
      value: {
        type: { kind: 'builtIn', dataType: 'STRING', length: 0, decimals: 0 },
        searchHelp: 'ZSH_NOTE',
        searchHelpParameter: 'NOTE',
        setGetParameter: 'ZNO',
        changeDocument: true,
      },
    });
  });

  it('is refused when a label is longer than its declared length (SP-2)', () => {
    const translated = dataElement(
      object(
        'zpromo_price.dtel.xml',
        `   <DD04V>\n${tags({ ROLLNAME: 'ZPROMO_PRICE', DOMNAME: 'ZPRICE', ...labels, SCRTEXT_S: 'Promotion Pr.', REFKIND: 'D' })}\n   </DD04V>`,
      ),
    );
    expect(translated).toEqual({
      problems: [
        'ZPROMO_PRICE: the short label "Promotion Pr." has 13 characters; its declared length is 10.',
      ],
    });
  });

  it('is refused as a reference type, or without any type', () => {
    expect(
      dataElement(
        object(
          'zref.dtel.xml',
          `   <DD04V>\n${tags({ ROLLNAME: 'ZREF', DOMNAME: 'ZCL_X', REFKIND: 'R' })}\n   </DD04V>`,
        ),
      ),
    ).toEqual({ problems: ['ZREF is a reference type, which is not written yet.'] });
    expect(
      dataElement(object('zno.dtel.xml', `   <DD04V>\n${tags({ ROLLNAME: 'ZNO' })}\n   </DD04V>`)),
    ).toEqual({
      problems: ['ZNO has neither a domain nor a built-in type.'],
    });
  });
});

describe('a domain', () => {
  it('with its fixed values in their order', () => {
    const translated = domain(
      object(
        'zpromo_status.doma.xml',
        `   <DD01V>\n${tags({ DOMNAME: 'ZPROMO_STATUS', DATATYPE: 'CHAR', LENG: '000010', OUTPUTLEN: '000010', LOWERCASE: 'X', VALEXI: 'X', DDTEXT: 'Promotion status', ENTITYTAB: 'ZPROMO_STAT' })}\n   </DD01V>
   <DD07V_TAB>
    <DD07V>\n${tags({ VALPOS: '0002', DOMVALUE_L: 'ACTIVE', DDTEXT: 'Active' }, '     ')}\n    </DD07V>
    <DD07V>\n${tags({ VALPOS: '0001', DOMVALUE_L: 'DRAFT', DDTEXT: 'Draft' }, '     ')}\n    </DD07V>
    <DD07V>\n${tags({ VALPOS: '0003', DOMVALUE_L: 'A', DOMVALUE_H: 'Z', DDTEXT: 'Other' }, '     ')}\n    </DD07V>
   </DD07V_TAB>`,
      ),
    );
    expect(translated).toEqual({
      value: {
        name: 'ZPROMO_STATUS',
        description: 'Promotion status',
        dataType: 'CHAR',
        length: 10,
        decimals: 0,
        outputLength: 10,
        conversionExit: '',
        signed: false,
        lowercase: true,
        valueTable: 'ZPROMO_STAT',
        fixedValues: [
          { low: 'DRAFT', high: '', description: 'Draft' },
          { low: 'ACTIVE', high: '', description: 'Active' },
          { low: 'A', high: 'Z', description: 'Other' },
        ],
      },
    });
  });

  it('with one fixed value, which abapGit writes without a list', () => {
    const translated = domain(
      object(
        'zflag.doma.xml',
        `   <DD01V>\n${tags({ DOMNAME: 'ZFLAG', DATATYPE: 'CHAR', LENG: '000001' })}\n   </DD01V>\n   <DD07V_TAB>\n    <DD07V>\n${tags({ VALPOS: '0001', DOMVALUE_L: 'X', DDTEXT: 'Yes' }, '     ')}\n    </DD07V>\n   </DD07V_TAB>`,
      ),
    );
    expect(translated).toMatchObject({
      value: { fixedValues: [{ low: 'X', description: 'Yes' }] },
    });
  });

  it('is refused when a length is no number', () => {
    expect(
      domain(
        object(
          'zodd.doma.xml',
          `   <DD01V>\n${tags({ DOMNAME: 'ZODD', DATATYPE: 'CHAR', LENG: 'ten', OUTPUTLEN: '10' })}\n   </DD01V>`,
        ),
      ),
    ).toEqual({ problems: ['ZODD: LENG is "ten", which is no number.'] });
    expect(
      dataElement(
        object(
          'zodd.dtel.xml',
          `   <DD04V>\n${tags({ ROLLNAME: 'ZODD', DATATYPE: 'CHAR', LENG: '000010', SCRLEN1: '1x' })}\n   </DD04V>`,
        ),
      ),
    ).toEqual({ problems: ['ZODD: SCRLEN1 is "1x", which is no number.'] });
  });

  it('is refused for fixed values the system cannot hold', () => {
    const translated = domain(
      object(
        'zlong.doma.xml',
        `   <DD01V>\n${tags({ DOMNAME: 'ZLONG', DATATYPE: 'CHAR', LENG: '000020' })}\n   </DD01V>\n   <DD07V_TAB>\n    <DD07V>\n${tags({ VALPOS: '0001', DOMVALUE_L: 'MUCH_TOO_LONG', DDTEXT: 'x'.repeat(61) }, '     ')}\n    </DD07V>\n   </DD07V_TAB>`,
      ),
    );
    expect(translated).toEqual({
      problems: [
        'ZLONG: the fixed value "MUCH_TOO_LONG" is longer than 10 characters.',
        'ZLONG: the text of the fixed value "MUCH_TOO_LONG" is longer than 60 characters.',
      ],
    });
  });
});

describe('a message class', () => {
  it('with the messages of its original language, and the other languages named', () => {
    const message = (language: string, number: string, text: string) =>
      `    <T100>\n${tags({ SPRSL: language, ARBGB: 'ZPROMO', MSGNR: number, TEXT: text }, '     ')}\n    </T100>`;
    const translated = messageClass(
      object(
        'zpromo.msag.xml',
        `   <T100A>\n${tags({ ARBGB: 'ZPROMO', MASTERLANG: 'E', STEXT: 'Promotion messages' })}\n   </T100A>\n   <T100>\n${message('E', '002', 'Promotion &amp;1 overlaps &amp;2.')}\n${message('E', '001', 'Product &amp;1 is unknown.')}\n${message('D', '001', 'Produkt &amp;1 ist unbekannt.')}\n   </T100>`,
      ),
    );
    expect(translated).toEqual({
      value: {
        name: 'ZPROMO',
        description: 'Promotion messages',
        messages: [
          { number: '001', text: 'Product &1 is unknown.' },
          { number: '002', text: 'Promotion &1 overlaps &2.' },
        ],
        untranslated: ['D'],
      },
    });
  });

  it('is refused for a text longer than a message can be', () => {
    const translated = messageClass(
      object(
        'zpromo.msag.xml',
        `   <T100A>\n${tags({ ARBGB: 'ZPROMO', MASTERLANG: 'E' })}\n   </T100A>\n   <T100>\n    <T100>\n${tags({ SPRSL: 'E', MSGNR: '001', TEXT: 'x'.repeat(74) }, '     ')}\n    </T100>\n   </T100>`,
      ),
    );
    expect(translated).toEqual({
      problems: ['ZPROMO 001: the text is longer than 73 characters.'],
    });
  });
});

describe('built-in types', () => {
  it('are named as the system names them', () => {
    expect([
      dataTypeName('STRG'),
      dataTypeName('RSTR'),
      dataTypeName('SSTR'),
      dataTypeName('CHAR'),
    ]).toEqual(['STRING', 'RAWSTRING', 'SSTRING', 'CHAR']);
  });
});
