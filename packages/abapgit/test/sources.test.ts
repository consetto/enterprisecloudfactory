import { describe, expect, it } from 'vitest';
import {
  type RepositoryObject,
  readRepository,
  serviceBinding,
  sourceObject,
} from '../src/index.ts';
import { bdefXml, classXml, ddlsXml, settings } from './fixture.ts';

const wrap = (body: string) => `﻿<?xml version="1.0" encoding="utf-8"?>
<abapGit version="v1.0.0" serializer="LCL_OBJECT" serializer_version="v1.0.0">
 <asx:abap xmlns:asx="http://www.sap.com/abapxml" version="1.0">
  <asx:values>
${body}
  </asx:values>
 </asx:abap>
</abapGit>
`;

/** The one object of a repository made of the given files below `src/`. */
function object(files: Record<string, string>): RepositoryObject {
  const repository = readRepository(
    new Map([
      ['.abapgit.xml', settings()],
      ...Object.entries(files).map(([name, content]) => [`src/${name}`, content] as const),
    ]),
    { rootPackage: 'ZPROMO' },
  );
  expect(repository.problems).toEqual([]);
  expect(repository.objects).toHaveLength(1);
  return repository.objects[0] as RepositoryObject;
}

const poolXml = (definition: string) =>
  wrap(
    `   <VSEOCLASS>\n    <CLSNAME>ZBP_I_PROMO</CLSNAME>\n    <LANGU>E</LANGU>\n    <DESCRIPT>Behaviour of promotions</DESCRIPT>\n    <CATEGORY>06</CATEGORY>\n    <STATE>1</STATE>\n${definition}    <WITH_UNIT_TESTS>X</WITH_UNIT_TESTS>\n   </VSEOCLASS>`,
  );

describe('a class', () => {
  it('as a behaviour pool, with its parts by the names the system uses, main first', () => {
    const translated = sourceObject(
      object({
        'zbp_i_promo.clas.testclasses.abap':
          'CLASS ltc_promo DEFINITION FOR TESTING.\r\nENDCLASS.\r\n',
        'zbp_i_promo.clas.locals_imp.abap': 'CLASS lhc_promo DEFINITION.\nENDCLASS.\n',
        'zbp_i_promo.clas.abap':
          'CLASS zbp_i_promo DEFINITION PUBLIC ABSTRACT FINAL FOR BEHAVIOR OF zi_promo.\nENDCLASS.\n',
        'zbp_i_promo.clas.xml': poolXml('    <CLSDEFINT>ZI_PROMO</CLSDEFINT>\n'),
      }),
    );
    expect(translated).toEqual({
      value: {
        type: 'CLAS',
        name: 'ZBP_I_PROMO',
        description: 'Behaviour of promotions',
        category: 'behaviourPool',
        behaviourDefinition: 'ZI_PROMO',
        includes: [
          {
            include: 'main',
            source:
              'CLASS zbp_i_promo DEFINITION PUBLIC ABSTRACT FINAL FOR BEHAVIOR OF zi_promo.\nENDCLASS.\n',
          },
          { include: 'implementations', source: 'CLASS lhc_promo DEFINITION.\nENDCLASS.\n' },
          // Line ends as the system keeps them.
          {
            include: 'testclasses',
            source: 'CLASS ltc_promo DEFINITION FOR TESTING.\nENDCLASS.\n',
          },
        ],
      },
    });
  });

  it('without a category is a general class; an unknown category is kept by its code', () => {
    const general = sourceObject(
      object({
        'zcl_promo.clas.abap': 'CLASS zcl_promo DEFINITION PUBLIC. ENDCLASS.',
        'zcl_promo.clas.xml': classXml('ZCL_PROMO', 'Promotions'),
      }),
    );
    expect(general).toMatchObject({ value: { category: 'general', behaviourDefinition: null } });
    const other = sourceObject(
      object({
        'zcl_promo.clas.abap': 'CLASS zcl_promo DEFINITION PUBLIC. ENDCLASS.',
        'zcl_promo.clas.xml': classXml('ZCL_PROMO', 'Promotions').replace(
          '<STATE>',
          '<CATEGORY>45</CATEGORY>\n    <STATE>',
        ),
      }),
    );
    expect(other).toMatchObject({ value: { category: { code: '45' } } });
  });

  it('is refused as a behaviour pool that names no behaviour definition', () => {
    expect(
      sourceObject(
        object({
          'zbp_i_promo.clas.abap': 'CLASS zbp_i_promo DEFINITION PUBLIC. ENDCLASS.',
          'zbp_i_promo.clas.xml': poolXml(''),
        }),
      ),
    ).toEqual({
      problems: ['CLAS ZBP_I_PROMO is a behaviour pool, but names no behaviour definition.'],
    });
  });

  it('is refused with a part the system does not have, or without its main source', () => {
    expect(
      sourceObject(
        object({
          'zcl_promo.clas.locals_xyz.abap': '* nothing',
          'zcl_promo.clas.xml': classXml('ZCL_PROMO', 'Promotions'),
        }),
      ),
    ).toEqual({
      problems: [
        'src/zcl_promo.clas.locals_xyz.abap is no part of CLAS ZCL_PROMO that is written.',
        'CLAS ZCL_PROMO has no source file (.abap).',
      ],
    });
  });
});

describe('a CDS definition', () => {
  it('with its source; the base information abapGit adds is derived, not written', () => {
    const translated = sourceObject(
      object({
        'zi_promo.ddls.asddls':
          'define view entity ZI_PROMO as select from zpromo_a { key campaign }',
        'zi_promo.ddls.baseinfo': '{"BASEINFO":{"FROM":["ZPROMO_A"]}}',
        'zi_promo.ddls.xml': ddlsXml('ZI_PROMO', 'Promotion'),
      }),
    );
    expect(translated).toEqual({
      value: {
        type: 'DDLS',
        name: 'ZI_PROMO',
        description: 'Promotion',
        sourceType: 'W',
        includes: [
          {
            include: 'main',
            source: 'define view entity ZI_PROMO as select from zpromo_a { key campaign }',
          },
        ],
      },
    });
  });

  it('is refused with a source file of another type', () => {
    expect(
      sourceObject(
        object({
          'zi_promo.ddls.abap':
            'define view entity ZI_PROMO as select from zpromo_a { key campaign }',
          'zi_promo.ddls.xml': ddlsXml('ZI_PROMO', 'Promotion'),
        }),
      ),
    ).toEqual({
      problems: [
        'src/zi_promo.ddls.abap is no part of DDLS ZI_PROMO that is written.',
        'DDLS ZI_PROMO has no source file (.asddls).',
      ],
    });
  });
});

describe('a behaviour definition', () => {
  it('with its source', () => {
    expect(
      sourceObject(
        object({
          'zi_promo.bdef.asbdef': 'managed implementation in class zbp_i_promo unique;',
          'zi_promo.bdef.xml': bdefXml('ZI_PROMO', 'Behaviour of promotions'),
        }),
      ),
    ).toEqual({
      value: {
        type: 'BDEF',
        name: 'ZI_PROMO',
        description: 'Behaviour of promotions',
        sourceType: null,
        includes: [
          { include: 'main', source: 'managed implementation in class zbp_i_promo unique;' },
        ],
      },
    });
  });

  it('is refused without a description, or with one longer than the system keeps', () => {
    const source = { 'zi_promo.bdef.asbdef': 'managed;' };
    expect(
      sourceObject(object({ ...source, 'zi_promo.bdef.xml': bdefXml('ZI_PROMO', '') })),
    ).toEqual({ problems: ['BDEF ZI_PROMO has no description.'] });
    expect(
      sourceObject(object({ ...source, 'zi_promo.bdef.xml': bdefXml('ZI_PROMO', 'x'.repeat(61)) })),
    ).toEqual({
      problems: ['BDEF ZI_PROMO: the description has 61 characters; the system keeps 60.'],
    });
  });
});

describe('a service definition', () => {
  it('with its source and kind', () => {
    const xml = wrap(
      '   <SRVD>\n    <NAME>ZUI_PROMO</NAME>\n    <TYPE>SRVD/SRV</TYPE>\n    <DESCRIPTION>Promotions</DESCRIPTION>\n    <SRVD_SOURCE_TYPE>S</SRVD_SOURCE_TYPE>\n   </SRVD>',
    );
    expect(
      sourceObject(
        object({
          'zui_promo.srvd.srvdsrv': 'define service ZUI_PROMO { expose ZC_PROMO as Promotion; }',
          'zui_promo.srvd.xml': xml,
        }),
      ),
    ).toMatchObject({ value: { type: 'SRVD', description: 'Promotions', sourceType: 'S' } });
  });
});

describe('an object that is not written from source', () => {
  it('is refused', () => {
    expect(
      sourceObject(object({ 'zui_promo_o4.srvb.xml': wrap('   <SRVB>\n   </SRVB>') })),
    ).toEqual({ problems: ['SRVB ZUI_PROMO_O4 is not written from source.'] });
  });
});

const bindingXml = ({
  version = 'V4',
  category = '',
  type = 'ODATA',
  services = '<item>\n<SERVICE_VERSION>0001</SERVICE_VERSION>\n<SRVD_REF><NAME>ZUI_PROMO</NAME></SRVD_REF>\n</item>',
} = {}) =>
  wrap(`   <SRVB>
    <METADATA>
     <NAME>ZUI_PROMO_O4</NAME>
     <TYPE>SRVB/SVB</TYPE>
     <DESCRIPTION>Promotions, OData V4</DESCRIPTION>
    </METADATA>
    <CONTENT>
     <BIND_TYPE>${type}</BIND_TYPE>
     <BIND_TYPE_VERSION>${version}</BIND_TYPE_VERSION>
     ${category}
     <SERVICES>
      <item>
       <SERVICE_NAME>ZUI_PROMO_O4</SERVICE_NAME>
       <SERVICE_CONTENT>
        ${services}
       </SERVICE_CONTENT>
      </item>
     </SERVICES>
    </CONTENT>
    <PUBLISHED>true</PUBLISHED>
   </SRVB>`);

describe('a service binding', () => {
  const binding = (xml: string) => serviceBinding(object({ 'zui_promo_o4.srvb.xml': xml }));

  it('for the user interface when no category is given', () => {
    expect(binding(bindingXml())).toEqual({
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
  });

  it('as a web API', () => {
    expect(
      binding(
        bindingXml({ version: 'V2', category: '<BIND_TYPE_CATEGORY>1</BIND_TYPE_CATEGORY>' }),
      ),
    ).toMatchObject({ value: { odataVersion: 'V2', category: 'webApi' } });
  });

  it('is refused for other binding types and versions', () => {
    expect(binding(bindingXml({ type: 'INA', version: 'V1' }))).toEqual({
      problems: [
        'SRVB ZUI_PROMO_O4 is a binding of the type INA; only OData is written.',
        'SRVB ZUI_PROMO_O4 has the OData version V1; V2 and V4 are written.',
      ],
    });
  });

  it('is refused with more than one service version, or without a service definition', () => {
    const two =
      '<item><SERVICE_VERSION>0001</SERVICE_VERSION><SRVD_REF><NAME>ZUI_PROMO</NAME></SRVD_REF></item><item><SERVICE_VERSION>0002</SERVICE_VERSION><SRVD_REF><NAME>ZUI_PROMO_2</NAME></SRVD_REF></item>';
    expect(binding(bindingXml({ services: two }))).toEqual({
      problems: ['SRVB ZUI_PROMO_O4 binds 2 service versions; only one is written yet.'],
    });
    expect(
      binding(bindingXml({ services: '<item><SERVICE_VERSION>0001</SERVICE_VERSION></item>' })),
    ).toEqual({ problems: ['SRVB ZUI_PROMO_O4 names no service definition.'] });
  });
});
