/**
 * Contract tests: every further type of object a deployment writes (requirements D85), from the
 * files of a repository in abapGit format to a real system and back. They WRITE: they create,
 * change and delete objects named Z*ECF_C_* in the package they are given, and leave nothing
 * behind. How they are configured is said in `deployment.contract.test.ts`.
 */
import { deploy, planDeployment } from '@ecf/abap-deploy';
import { changesBetween } from '@ecf/abapgit';
import { afterAll, describe, expect, it } from 'vitest';
import {
  behaviorFiles,
  definitionFiles,
  documentFiles,
  enhancementFiles,
  type Files,
  lockObjectFiles,
  repository,
  structuredFiles,
  tableTypeFiles,
  viewFiles,
} from '../../abap-deploy/test/files.ts';
import { Arc1Deployment } from '../src/index.ts';

const envFile = process.env.ECF_CONTRACT_ARC1_ENV_FILE;
if (envFile) process.loadEnvFile(envFile);

const systemName = process.env.ECF_CONTRACT_ARC1_SYSTEM ?? '';
const devclass = process.env.ECF_CONTRACT_ARC1_PACKAGE ?? '';
const url =
  process.env[`ECF_ARC1_DEPLOY_URL_${systemName}`] ?? process.env[`ECF_ARC1_URL_${systemName}`];
const apiKey = process.env[`ECF_ARC1_DEPLOY_KEY_${systemName}`];
const configured = Boolean(systemName && devclass && url && apiKey);
const recordingPackage = process.env.ECF_CONTRACT_ARC1_TRANSPORT_PACKAGE ?? '';
const withTransport = configured && recordingPackage !== '';

/** A class from its whole source. */
const source = (name: string, text: string): Files => [
  [`src/${name.toLowerCase()}.clas.abap`, text],
  [
    `src/${name.toLowerCase()}.clas.xml`,
    `<?xml version="1.0" encoding="utf-8"?>
<abapGit version="v1.0.0" serializer="LCL_OBJECT_CLAS" serializer_version="v1.0.0">
 <asx:abap xmlns:asx="http://www.sap.com/abapxml" version="1.0">
  <asx:values>
   <VSEOCLASS>
    <CLSNAME>${name}</CLSNAME>
    <LANGU>E</LANGU>
    <DESCRIPT>ECF contract test, safe to delete</DESCRIPT>
    <STATE>1</STATE>
   </VSEOCLASS>
  </asx:values>
 </asx:abap>
</abapGit>
`,
  ],
];

const session = () =>
  new Arc1Deployment({ url: url as string, apiKey: apiKey as string, label: systemName }).open();

/** Brings the system from the files of `base` to those of `head`. */
async function bring(base: Files, head: Files, packageName = devclass, transport?: string) {
  const before = repository(base, packageName);
  const after = repository(head, packageName);
  const planned = planDeployment(changesBetween(before, after), after, [before]);
  if ('problems' in planned) throw new Error(planned.problems.join('\n'));
  const open = await session();
  try {
    return await deploy(planned.plan, open, transport === undefined ? {} : { transport });
  } finally {
    await open.close();
  }
}

type Report = Awaited<ReturnType<typeof bring>>;
/** Each object with what became of it, and every word the system said about it. */
const told = (report: Report) => ({
  problems: report.problems,
  said: report.objects.flatMap((object) => [
    ...object.messages.map((message) => `${object.type} ${object.name}: ${message}`),
    ...object.findings
      .filter((finding) => finding.severity === 'error')
      .map((finding) => `${object.type} ${object.name}: ${finding.message}`),
  ]),
  results: Object.fromEntries(
    report.objects.map((object) => [`${object.type} ${object.name}`, object.result]),
  ),
});
const all = (files: Files, result: string) =>
  Object.fromEntries(
    repository(files, devclass).objects.map((object) => [`${object.type} ${object.name}`, result]),
  );

/** A block of its own for objects that belong together: created, unchanged, changed, deleted. */
function lifeOf(
  title: string,
  first: Files,
  second: Files,
  changed: string[],
  fixed: Files = [],
): void {
  describe.skipIf(!configured)(`${title} through ARC-1`, () => {
    afterAll(async () => {
      const open = await session();
      for (const object of [...repository([...first, ...fixed], devclass).objects].reverse()) {
        // Whatever a failed test left behind.
        await open.delete({ type: object.type, name: object.name }, {}).catch(() => {});
      }
      await open.close();
    }, 120_000);

    it('are created and active, and a second time there is nothing to do', async () => {
      if (fixed.length > 0) {
        const ground = told(await bring([], fixed));
        expect(ground).toEqual({ problems: [], said: [], results: all(fixed, 'created') });
      }
      const head = [...fixed, ...first];
      expect(told(await bring(fixed, head))).toEqual({
        problems: [],
        said: [],
        results: all(first, 'created'),
      });
      expect(told(await bring(fixed, head)).results).toEqual(all(first, 'unchanged'));
    }, 240_000);

    it('are changed, and have then nothing left to do', async () => {
      const head = [...fixed, ...second];
      const done = told(await bring([...fixed, ...first], head));
      expect(done.problems).toEqual([]);
      expect(done.said).toEqual([]);
      expect(
        Object.entries(done.results)
          .filter(([, result]) => result === 'changed')
          .map(([name]) => name)
          .sort(),
      ).toEqual([...changed].sort());
      const again = told(await bring([...fixed, ...first], head));
      expect(new Set(Object.values(again.results))).toEqual(new Set(['unchanged']));
    }, 240_000);

    it('are deleted', async () => {
      const gone = told(await bring([...fixed, ...second], []));
      expect(gone.problems).toEqual([]);
      expect(gone.results).toEqual(all([...fixed, ...second], 'deleted'));
    }, 240_000);
  });
}

lifeOf(
  'simple types, scalar functions and caches',
  [
    ...definitionFiles('drty', 'ZECF_C_DRTY', 'define type ZECF_C_DRTY : abap.int2\n'),
    ...definitionFiles(
      'dsfd',
      'ZECF_C_DSFD',
      'define scalar function ZECF_C_DSFD\n  with parameters\n    p1 : abap.int4\n  returns abap.int4;\n',
    ),
    ...definitionFiles(
      'dtdc',
      'ZECF_C_DTDC',
      'define dynamic cache ZECF_C_DTDC on t000\n{\n  count(*)\n}\n',
    ),
  ],
  [
    ...definitionFiles('drty', 'ZECF_C_DRTY', 'define type ZECF_C_DRTY : abap.int4\n'),
    ...definitionFiles(
      'dsfd',
      'ZECF_C_DSFD',
      'define scalar function ZECF_C_DSFD\n  with parameters\n    p1 : abap.int4,\n    p2 : abap.int4\n  returns abap.int4;\n',
    ),
    ...definitionFiles(
      'dtdc',
      'ZECF_C_DTDC',
      'define dynamic cache ZECF_C_DTDC on t000\n{\n  count( * ),\n  max( mtext )\n}\n',
    ),
  ],
  ['DRTY ZECF_C_DRTY', 'DSFD ZECF_C_DSFD', 'DTDC ZECF_C_DTDC'],
);

lifeOf(
  'table types and lock objects',
  [
    ...tableTypeFiles('ZECF_C_TT1', 'T000'),
    ...tableTypeFiles('ZECF_C_TT2', 'CHAR', { length: 5 }),
    ...tableTypeFiles('ZECF_C_TT3', 'STRG', { length: 0 }),
    ...lockObjectFiles(
      'EZECF_C_LOCK',
      { SFLIGHT: 'E', SBOOK: 'S' },
      ['SFLIGHT-CARRID', 'SFLIGHT-CONNID'],
      true,
    ),
  ],
  [
    ...tableTypeFiles('ZECF_C_TT1', 'DEC', { length: 9, decimals: 2 }),
    ...tableTypeFiles('ZECF_C_TT2', 'CHAR', { length: 7 }),
    ...tableTypeFiles('ZECF_C_TT3', 'STRG', { length: 0 }),
    ...lockObjectFiles('EZECF_C_LOCK', { SFLIGHT: 'X' }, ['SFLIGHT-CARRID']),
  ],
  ['TTYP ZECF_C_TT1', 'TTYP ZECF_C_TT2', 'ENQU EZECF_C_LOCK'],
);

const job = (text: string) =>
  source(
    'ZCL_ECF_C_JOB',
    `CLASS zcl_ecf_c_job DEFINITION PUBLIC FINAL CREATE PUBLIC.\n  PUBLIC SECTION.\n    INTERFACES if_apj_dt_exec_object.\n    INTERFACES if_apj_rt_exec_object.\nENDCLASS.\n\nCLASS zcl_ecf_c_job IMPLEMENTATION.\n  METHOD if_apj_dt_exec_object~get_parameters.\n  ENDMETHOD.\n  METHOD if_apj_rt_exec_object~execute.\n    " ${text}\n  ENDMETHOD.\nENDCLASS.\n`,
  );
const catalog = (text: string) =>
  structuredFiles(
    'sajc',
    'ZECF_C_JOB',
    { generalInformation: { className: 'ZCL_ECF_C_JOB' } },
    text,
  );
const structuredObjects = (text: string, schema: string, logs: object[]): Files => [
  ...structuredFiles('aplo', 'ZECF_C_LOG', { subobjects: logs }, text),
  ...structuredFiles(
    'desd',
    'ZECF_C_DESD',
    { generalInformation: { defaultRemoteSchemaName: schema } },
    text,
  ),
  ...structuredFiles(
    'ront',
    'ZECF_C_RONT',
    { typeCategory: 'technicalObject', name: 'ZECF_C_RONT', objectTypeCode: '91234' },
    text,
  ),
  ...structuredFiles(
    'nont',
    'ZECF_C_RONT',
    { name: 'ZECF_C_RONT', sapObjectType: 'ZECF_C_RONT', rootNode: true },
    text,
  ),
];
lifeOf(
  'objects in the ABAP file format',
  structuredObjects('First', 'SCHEMA_A', [{ name: 'LOG', description: 'Logging' }]),
  structuredObjects('Second', 'SCHEMA_B', [
    { name: 'LOG', description: 'Logging' },
    { name: 'OTHER', description: 'Others' },
  ]),
  ['APLO ZECF_C_LOG', 'DESD ZECF_C_DESD', 'RONT ZECF_C_RONT', 'NONT ZECF_C_RONT'],
);

const template = (text: string) =>
  structuredFiles(
    'sajt',
    'ZECF_C_TMPL',
    { generalInformation: { catalogName: 'ZECF_C_JOB' } },
    text,
  );
lifeOf(
  'a job class, its catalog entry and a template of it',
  [...job('First'), ...catalog('First'), ...template('First')],
  [...job('Second'), ...catalog('Second'), ...template('Second')],
  ['CLAS ZCL_ECF_C_JOB', 'SAJC ZECF_C_JOB', 'SAJT ZECF_C_TMPL'],
);

const specifics = source(
  'ZCL_ECF_C_OA2C',
  `CLASS zcl_ecf_c_oa2c DEFINITION PUBLIC INHERITING FROM cl_oa2c_specifics_abstract FINAL CREATE PUBLIC.\n  PUBLIC SECTION.\n    METHODS if_oa2c_specifics~get_endpoint_settings REDEFINITION.\n    METHODS if_oa2c_specifics~get_supported_grant_types REDEFINITION.\n    METHODS if_oa2c_specifics~get_config_extension REDEFINITION.\n    METHODS if_oa2c_specifics~get_ac_auth_requ_param_names REDEFINITION.\nENDCLASS.\n\nCLASS zcl_ecf_c_oa2c IMPLEMENTATION.\n  METHOD if_oa2c_specifics~get_endpoint_settings.\n  ENDMETHOD.\n  METHOD if_oa2c_specifics~get_supported_grant_types.\n  ENDMETHOD.\n  METHOD if_oa2c_specifics~get_config_extension.\n  ENDMETHOD.\n  METHOD if_oa2c_specifics~get_ac_auth_requ_param_names.\n  ENDMETHOD.\nENDCLASS.\n`,
);
const badi = {
  spot: 'OA2C_SPECIFICS',
  badi: 'OA2C_SPECIFICS_BADI_DEF',
  class: 'ZCL_ECF_C_OA2C',
};
lifeOf(
  'implementations of a BAdI',
  [
    ...specifics,
    ...enhancementFiles('ZECF_C_ENHO', badi, [[['IMPLEMENTATION_NAME', '=', 'ZECFPROBE']]]),
  ],
  [
    ...specifics,
    ...enhancementFiles('ZECF_C_ENHO', badi, [
      [['IMPLEMENTATION_NAME', '=', 'ZECFB']],
      [['IMPLEMENTATION_NAME', '=', 'ZECFA']],
    ]),
  ],
  ['ENHO ZECF_C_ENHO'],
);

const AT = '/sap/bc/adt/bo/behaviordefinitions/zecf_c_root/source/main#type=';
const root: Files = [
  ...viewFiles(
    'ZECF_C_ROOT',
    `@AccessControl.authorizationCheck: #NOT_REQUIRED\n@EndUserText.label: 'ECF contract test'\ndefine root view entity ZECF_C_ROOT as select from sflight { key carrid as Carrier, seatsmax as Seats }\n`,
  ),
  ...behaviorFiles(
    'ZECF_C_ROOT',
    'unmanaged implementation in class zbp_ecf_c_root unique;\nstrict ( 2 );\n\ndefine behavior for ZECF_C_ROOT alias Flight\nlock master\nauthorization master ( instance )\n{\n  create;\n  update;\n  delete;\n  field ( readonly ) Carrier;\n  action Cancel;\n}\n',
  ),
];
lifeOf(
  'documentation together with the objects it is about',
  [
    ...root,
    ...documentFiles(
      'ZECF_C_ROOT',
      {
        // Headings that are like the names of nodes, and are not.
        ZECF_C_ROOT:
          'Hello **world**.\n\n## A heading\n\n- one\n- two\n\n## ZECF_C_ROOT\n\n\\## ZECF_C_ROOT.Cancel\n\n\\## Kept\n\nlast',
        [`${AT}BDEF/BAC;name=ZECF_C_ROOT.Cancel`]: 'How a flight is cancelled.',
      },
      'BDEF/BDO',
    ),
  ],
  [
    ...root,
    ...documentFiles(
      'ZECF_C_ROOT',
      { [`${AT}BDEF/BSO;name=ZECF_C_ROOT.create`]: '## ZECF_C_ROOT.update\n\nis something else.' },
      'BDEF/BDO',
    ),
  ],
  ['SKTD ZECF_C_ROOT'],
);

const flights = (retention: number) => [
  ...viewFiles(
    'ZECF_C_VIEW',
    `@AccessControl.authorizationCheck: #NOT_REQUIRED\n@EndUserText.label: 'ECF contract test'\ndefine view entity ZECF_C_VIEW as select from sflight { key carrid as Carrier, key connid as Connid, key fldate as Fldate, seatsmax as Seats }\n`,
  ),
  ...definitionFiles(
    'dtsc',
    'ZECF_C_DTSC',
    `define static cache ZECF_C_DTSC on ZECF_C_VIEW\n{\n  Carrier,\n  sum( Seats )\n}\nretention ${retention}\n`,
  ),
];
lifeOf('a static cache together with its view', flights(60), flights(120), ['DTSC ZECF_C_DTSC']);

const target = (multiple: boolean): Files =>
  structuredFiles('cota', 'ZECF_C_COTA', {
    configuration: {
      communicationTargetClass: 'ZECF_C_COTA',
      multitenancyMode: 'crossClient',
      ...(multiple ? { allowMultipleDestinations: true } : {}),
    },
    rfcSettings: {},
  });
lifeOf('a communication target', target(true), target(false), ['COTA ZECF_C_COTA']);

describe.skipIf(!withTransport)('objects of every kind in a package that records changes', () => {
  const files: Files = [
    ...definitionFiles('drty', 'ZECF_C_DRTY_T', 'define type ZECF_C_DRTY_T : abap.int2\n'),
    ...definitionFiles(
      'dsfd',
      'ZECF_C_DSFD_T',
      'define scalar function ZECF_C_DSFD_T\n  with parameters\n    p1 : abap.int4\n  returns abap.int4;\n',
    ),
    ...definitionFiles(
      'dtdc',
      'ZECF_C_DTDC_T',
      'define dynamic cache ZECF_C_DTDC_T on t000\n{\n  count(*)\n}\n',
    ),
    ...tableTypeFiles('ZECF_C_TT_T', 'T000'),
    ...lockObjectFiles('EZECF_C_LOCK_T', { SFLIGHT: 'E' }, ['SFLIGHT-CARRID']),
    ...structuredFiles('aplo', 'ZECF_C_LOG_T', { subobjects: [] }),
    ...structuredFiles('desd', 'ZECF_C_DESD_T', {
      generalInformation: { defaultRemoteSchemaName: 'SCHEMA_A' },
    }),
    ...structuredFiles('ront', 'ZECF_C_RONT_T', {
      typeCategory: 'technicalObject',
      name: 'ZECF_C_RONT_T',
      objectTypeCode: '91235',
    }),
    ...viewFiles(
      'ZECF_C_VIEW_T',
      `@AccessControl.authorizationCheck: #NOT_REQUIRED\n@EndUserText.label: 'ECF contract test'\ndefine view entity ZECF_C_VIEW_T as select from sflight { key carrid as Carrier, seatsmax as Seats }\n`,
    ),
    ...documentFiles('ZECF_C_VIEW_T', { ZECF_C_VIEW_T: 'What the view is for.' }),
  ];
  let transport = process.env.ECF_CONTRACT_ARC1_TRANSPORT ?? '';

  afterAll(async () => {
    const open = await session();
    for (const object of [...repository(files, recordingPackage).objects].reverse()) {
      await open.delete({ type: object.type, name: object.name }, { transport }).catch(() => {});
    }
    await open.close();
  }, 120_000);

  it('are created in the transport request, which then holds them, and are deleted with it', async () => {
    if (transport === '') {
      const open = await session();
      const made = await open.createRequest({
        description: 'ECF contract tests, safe to delete',
        package: recordingPackage,
      });
      await open.close();
      if (!made.ok) throw new Error(made.message);
      transport = made.request.id;
      console.info(`The tests created the transport request ${transport}.`);
    }
    const created = await bring([], files, recordingPackage, transport);
    expect(told(created)).toEqual({ problems: [], said: [], results: all(files, 'created') });
    expect(created.notes.filter((note) => note.includes('transport request'))).toEqual([]);
    const gone = await bring(files, [], recordingPackage, transport);
    expect(told(gone).problems).toEqual([]);
    expect(told(gone).results).toEqual(all(files, 'deleted'));
    expect(gone.notes.filter((note) => note.includes('transport request'))).toEqual([]);
  }, 300_000);
});
