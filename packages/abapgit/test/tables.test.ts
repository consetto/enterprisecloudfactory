import { describe, expect, it } from 'vitest';
import {
  dataElementsOf,
  type RepositoryObject,
  readRepository,
  tableSource,
} from '../src/index.ts';
import { settings } from './fixture.ts';

const xml = (body: string) => `﻿<?xml version="1.0" encoding="utf-8"?>
<abapGit version="v1.0.0" serializer="LCL_OBJECT_TABL" serializer_version="v1.0.0">
 <asx:abap xmlns:asx="http://www.sap.com/abapxml" version="1.0">
  <asx:values>
${body}
  </asx:values>
 </asx:abap>
</abapGit>
`;

const row = (fields: Record<string, string>) =>
  `    <DD03P>\n${Object.entries(fields)
    .map(([key, value]) => `     <${key}>${value}</${key}>`)
    .join('\n')}\n    </DD03P>`;

/** The objects of a small repository: the tables given, and data elements typed as given. */
function objects(tables: Record<string, string>, dataElements: Record<string, string> = {}) {
  const files = new Map([['.abapgit.xml', settings()]]);
  for (const [name, content] of Object.entries(tables)) files.set(`src/${name}.tabl.xml`, content);
  for (const [name, type] of Object.entries(dataElements)) {
    files.set(
      `src/${name}.dtel.xml`,
      xml(
        `   <DD04V>\n    <ROLLNAME>${name.toUpperCase()}</ROLLNAME>\n    <DATATYPE>${type}</DATATYPE>\n   </DD04V>`,
      ),
    );
  }
  const repository = readRepository(files, { rootPackage: 'ZPROMO' });
  expect(repository.problems).toEqual([]);
  return repository.objects;
}

const table = (objectsRead: readonly RepositoryObject[], name: string) =>
  objectsRead.find((object) => object.type === 'TABL' && object.name === name) as RepositoryObject;

const promotions = xml(`   <DD02V>
    <TABNAME>ZPROMO_A</TABNAME>
    <DDLANGUAGE>E</DDLANGUAGE>
    <TABCLASS>TRANSP</TABCLASS>
    <DDTEXT>Product price promotions</DDTEXT>
    <CONTFLAG>A</CONTFLAG>
    <EXCLASS>1</EXCLASS>
   </DD02V>
   <DD09L>
    <TABNAME>ZPROMO_A</TABNAME>
    <AS4LOCAL>A</AS4LOCAL>
    <TABKAT>0</TABKAT>
    <TABART>APPL0</TABART>
    <BUFALLOW>N</BUFALLOW>
   </DD09L>
   <DD03P_TABLE>
${row({ FIELDNAME: 'CLIENT', KEYFLAG: 'X', INTTYPE: 'C', INTLEN: '000006', NOTNULL: 'X', DATATYPE: 'CLNT', LENG: '000003', MASK: '  CLNT' })}
${row({ FIELDNAME: 'PROMO_UUID', KEYFLAG: 'X', ROLLNAME: 'SYSUUID_X16', NOTNULL: 'X', COMPTYPE: 'E' })}
${row({ FIELDNAME: 'CAMPAIGN', DATATYPE: 'CHAR', LENG: '000040' })}
${row({ FIELDNAME: 'DISCOUNT_PCT', DATATYPE: 'DEC', LENG: '000005', DECIMALS: '000002' })}
${row({ FIELDNAME: 'VALID_FROM', DATATYPE: 'DATS', LENG: '000008' })}
${row({ FIELDNAME: 'LIST_PRICE', DATATYPE: 'CURR', LENG: '000015', DECIMALS: '000002', REFTABLE: 'ZPROMO_A', REFFIELD: 'CURRENCY_CODE' })}
${row({ FIELDNAME: 'PROMO_PRICE', ROLLNAME: 'ZPROMO_PRICE', REFTABLE: 'ZPROMO_A', REFFIELD: 'CURRENCY_CODE', COMPTYPE: 'E' })}
${row({ FIELDNAME: 'CURRENCY_CODE', DATATYPE: 'CUKY', LENG: '000005' })}
${row({ FIELDNAME: 'MAX_QUANTITY', ROLLNAME: 'ZPROMO_QUANTITY', REFTABLE: 'ZPROMO_A', REFFIELD: 'UNIT', COMPTYPE: 'E' })}
${row({ FIELDNAME: 'UNIT', DATATYPE: 'UNIT', LENG: '000003' })}
${row({ FIELDNAME: 'STATUS_CRITICALITY', DATATYPE: 'INT1', LENG: '000003' })}
${row({ FIELDNAME: 'NOTE', DATATYPE: 'STRG', LENG: '000000' })}
${row({ FIELDNAME: 'PICTURE', DATATYPE: 'RSTR', LENG: '000000' })}
${row({ FIELDNAME: 'REMARK', DATATYPE: 'SSTR', LENG: '000255' })}
${row({ FIELDNAME: '.INCLUDE', PRECFIELD: 'SYCH_BDL_DRAFT_ADMIN_INC', MASK: '      S', COMPTYPE: 'S', GROUPNAME: '%ADMIN' })}
   </DD03P_TABLE>`);

describe('the definition of a table, from abapGit metadata', () => {
  it('is what the system shows for the same table', () => {
    const read = objects({ zpromo_a: promotions }, { zpromo_quantity: 'QUAN' });
    const definition = tableSource(table(read, 'ZPROMO_A'), dataElementsOf(read));
    expect(definition).toEqual({
      source: `@EndUserText.label : 'Product price promotions'
@AbapCatalog.enhancement.category : #NOT_EXTENSIBLE
@AbapCatalog.tableCategory : #TRANSPARENT
@AbapCatalog.deliveryClass : #A
@AbapCatalog.dataMaintenance : #RESTRICTED
define table zpromo_a {

  key client : abap.clnt not null;
  key promo_uuid : sysuuid_x16 not null;
  campaign : abap.char(40);
  discount_pct : abap.dec(5,2);
  valid_from : abap.dats;
  @Semantics.amount.currencyCode : 'zpromo_a.currency_code'
  list_price : abap.curr(15,2);
  @Semantics.amount.currencyCode : 'zpromo_a.currency_code'
  promo_price : zpromo_price;
  currency_code : abap.cuky;
  @Semantics.quantity.unitOfMeasure : 'zpromo_a.unit'
  max_quantity : zpromo_quantity;
  unit : abap.unit(3);
  status_criticality : abap.int1;
  note : abap.string(0);
  picture : abap.rawstring(0);
  remark : abap.sstring(255);
  "%admin" : include sych_bdl_draft_admin_inc;

}
`,
      technicalSettings: {
        TABNAME: 'ZPROMO_A',
        AS4LOCAL: 'A',
        TABKAT: '0',
        TABART: 'APPL0',
        BUFALLOW: 'N',
      },
    });
  });

  it('writes a structure, with an include under a group name', () => {
    const read = objects({
      zpromo_s: xml(`   <DD02V>
    <TABNAME>ZPROMO_S</TABNAME>
    <TABCLASS>INTTAB</TABCLASS>
    <DDTEXT>Promotion's data</DDTEXT>
    <EXCLASS>4</EXCLASS>
   </DD02V>
   <DD03P_TABLE>
${row({ FIELDNAME: '.INCLUDE', PRECFIELD: '/DMO/BOOKING_DATA', COMPTYPE: 'S', GROUPNAME: 'GR_DATA' })}
${row({ FIELDNAME: '.INCLUDE', PRECFIELD: 'ZPROMO_MORE', COMPTYPE: 'S' })}
   </DD03P_TABLE>`),
    });
    expect((tableSource(table(read, 'ZPROMO_S')) as { source: string }).source).toBe(
      `@EndUserText.label : 'Promotion\\'s data'
@AbapCatalog.enhancement.category : #EXTENSIBLE_ANY
define structure zpromo_s {

  gr_data : include /dmo/booking_data;
  include zpromo_more;

}
`,
    );
    expect(
      (tableSource(table(read, 'ZPROMO_S')) as { technicalSettings: object }).technicalSettings,
    ).toEqual({});
  });

  it('takes the kind of a reference from the field it refers to, when its own type is not known', () => {
    const read = objects({ zpromo_a: promotions });
    // ZPROMO_PRICE refers to a currency key: an amount. ZPROMO_QUANTITY refers to a unit.
    const source = (tableSource(table(read, 'ZPROMO_A')) as { source: string }).source;
    expect(source).toContain(
      "@Semantics.amount.currencyCode : 'zpromo_a.currency_code'\n  promo_price",
    );
    expect(source).toContain("@Semantics.quantity.unitOfMeasure : 'zpromo_a.unit'\n  max_quantity");
  });

  describe('is refused, with the reason, where it would lose something', () => {
    const refused = (fields: string, header = '<TABCLASS>TRANSP</TABCLASS>') =>
      tableSource(
        table(
          objects({
            zt: xml(`   <DD02V>\n    <TABNAME>ZT</TABNAME>\n    ${header}\n   </DD02V>\n${fields}`),
          }),
          'ZT',
        ),
      );

    it('for foreign keys and indexes', () => {
      expect(
        refused(
          '   <DD08V_TABLE>\n    <DD08V>\n     <FIELDNAME>F</FIELDNAME>\n     <CHECKTABLE>T</CHECKTABLE>\n    </DD08V>\n   </DD08V_TABLE>\n   <DD12V_TABLE>\n    <DD12V>\n     <INDEXNAME>Z01</INDEXNAME>\n    </DD12V>\n   </DD12V_TABLE>',
        ),
      ).toEqual({
        problems: [
          'ZT has foreign keys, which are not written yet.',
          'ZT has secondary indexes, which are not written yet.',
        ],
      });
    });

    it('for appends and other kinds of table', () => {
      expect(refused('', '<TABCLASS>APPEND</TABCLASS>')).toEqual({
        problems: ['ZT is an append structure; appends are not written yet.'],
      });
      expect(refused('', '<TABCLASS>POOL</TABCLASS>')).toEqual({
        problems: [
          'ZT is a table of the kind POOL; only transparent tables and structures are written.',
        ],
      });
    });

    it('for a reference whose kind cannot be told', () => {
      const fields = `   <DD03P_TABLE>\n${row({ FIELDNAME: 'PRICE', ROLLNAME: 'ZPRICE', REFTABLE: 'ZT', REFFIELD: 'CUR', COMPTYPE: 'E' })}\n${row({ FIELDNAME: 'CUR', ROLLNAME: 'ZCUR', COMPTYPE: 'E' })}\n   </DD03P_TABLE>`;
      expect(refused(fields)).toEqual({
        problems: [
          'ZT-PRICE refers to ZT-CUR, but whether it is an amount or a quantity cannot be told: the type of its data element is not known.',
        ],
      });
    });

    it('for types and components it does not know', () => {
      const fields = `   <DD03P_TABLE>\n${row({ FIELDNAME: 'ODD', DATATYPE: 'GEOM_EWKB' })}\n${row({ FIELDNAME: '.INCLU--AP', PRECFIELD: 'ZAPPEND', COMPTYPE: 'S' })}\n${row({ FIELDNAME: 'REF', ROLLNAME: 'ZCL_X', COMPTYPE: 'R' })}\n   </DD03P_TABLE>`;
      expect(refused(fields)).toEqual({
        problems: [
          'ZT-ODD has a type that is not known here: GEOM_EWKB.',
          'ZT has a component .INCLU--AP, which is not written yet.',
          'ZT-REF is a reference, which is not written yet.',
        ],
      });
    });
  });
});
