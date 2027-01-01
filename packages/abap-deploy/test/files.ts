/** Small repositories in abapGit format, for the tests of the deployment. */
import { changesBetween, readRepository } from '@ecf/abapgit';
import { type Plan, planDeployment } from '../src/index.ts';

const SETTINGS = `<?xml version="1.0" encoding="utf-8"?>
<asx:abap xmlns:asx="http://www.sap.com/abapxml" version="1.0">
 <asx:values>
  <DATA>
   <MASTER_LANGUAGE>E</MASTER_LANGUAGE>
   <STARTING_FOLDER>/src/</STARTING_FOLDER>
   <FOLDER_LOGIC>PREFIX</FOLDER_LOGIC>
  </DATA>
 </asx:values>
</asx:abap>
`;

const wrap = (body: string) => `<?xml version="1.0" encoding="utf-8"?>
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

export type Files = [string, string][];

export const packageFiles = (folder: string, text: string): Files => [
  [`${folder}package.devc.xml`, wrap(`   <DEVC>\n    <CTEXT>${text}</CTEXT>\n   </DEVC>`)],
];

/** A class with a method that returns what `body` computes, and optionally further parts. */
export function classFiles(
  name: string,
  body: string,
  parts: { testclasses?: string; locals_imp?: string; folder?: string; text?: string } = {},
): Files {
  const lower = name.toLowerCase();
  const folder = parts.folder ?? 'src/';
  const files: Files = [
    [
      `${folder}${lower}.clas.abap`,
      `CLASS ${lower} DEFINITION PUBLIC FINAL CREATE PUBLIC.\n  PUBLIC SECTION.\n    METHODS run RETURNING VALUE(result) TYPE i.\nENDCLASS.\n\nCLASS ${lower} IMPLEMENTATION.\n  METHOD run.\n    ${body}\n  ENDMETHOD.\nENDCLASS.\n`,
    ],
    [
      `${folder}${lower}.clas.xml`,
      wrap(
        `   <VSEOCLASS>\n${tags({ CLSNAME: name, LANGU: 'E', DESCRIPT: parts.text ?? `Class ${name}`, STATE: '1', CLSCCINCL: 'X', FIXPT: 'X', UNICODE: 'X' })}\n   </VSEOCLASS>`,
      ),
    ],
  ];
  if (parts.testclasses !== undefined) {
    files.push([`${folder}${lower}.clas.testclasses.abap`, parts.testclasses]);
  }
  if (parts.locals_imp !== undefined) {
    files.push([`${folder}${lower}.clas.locals_imp.abap`, parts.locals_imp]);
  }
  return files;
}

export function tableFiles(
  name: string,
  options: { settings?: Record<string, string>; field?: string } = {},
): Files {
  const field = (fields: Record<string, string>) =>
    `    <DD03P>\n${tags(fields, '     ')}\n    </DD03P>`;
  const settings = options.settings
    ? `\n   <DD09L>\n${tags({ TABNAME: name, AS4LOCAL: 'A', ...options.settings })}\n   </DD09L>`
    : '';
  return [
    [
      `src/${name.toLowerCase()}.tabl.xml`,
      wrap(
        `   <DD02V>\n${tags({ TABNAME: name, DDLANGUAGE: 'E', TABCLASS: 'TRANSP', DDTEXT: `Table ${name}`, CONTFLAG: 'A', EXCLASS: '1' })}\n   </DD02V>${settings}\n   <DD03P_TABLE>\n${field({ FIELDNAME: 'CLIENT', KEYFLAG: 'X', NOTNULL: 'X', DATATYPE: 'CLNT', LENG: '000003' })}\n${field({ FIELDNAME: options.field ?? 'ID', KEYFLAG: 'X', NOTNULL: 'X', DATATYPE: 'CHAR', LENG: '000010' })}\n   </DD03P_TABLE>`,
      ),
    ],
  ];
}

export function domainFiles(name: string, text: string, values: string[] = []): Files {
  const fixed =
    values.length === 0
      ? ''
      : `\n   <DD07V_TAB>\n${values
          .map(
            (value, index) =>
              `    <DD07V>\n${tags({ VALPOS: String(index + 1).padStart(4, '0'), DDLANGUAGE: 'E', DOMVALUE_L: value, DDTEXT: `Value ${value}` }, '     ')}\n    </DD07V>`,
          )
          .join('\n')}\n   </DD07V_TAB>`;
  return [
    [
      `src/${name.toLowerCase()}.doma.xml`,
      wrap(
        `   <DD01V>\n${tags({ DOMNAME: name, DDLANGUAGE: 'E', DATATYPE: 'CHAR', LENG: '000001', OUTPUTLEN: '000001', ...(values.length > 0 ? { VALEXI: 'X' } : {}), DDTEXT: text })}\n   </DD01V>${fixed}`,
      ),
    ],
  ];
}

/** A data element typed by a domain, with labels within their lengths. */
export const dataElementFiles = (name: string, text: string, domain: string): Files => [
  [
    `src/${name.toLowerCase()}.dtel.xml`,
    wrap(
      `   <DD04V>\n${tags({ ROLLNAME: name, DDLANGUAGE: 'E', DOMNAME: domain, HEADLEN: '55', SCRLEN1: '10', SCRLEN2: '20', SCRLEN3: '40', DDTEXT: text, REPTEXT: text, SCRTEXT_S: text.slice(0, 10), SCRTEXT_M: text.slice(0, 20), SCRTEXT_L: text, DTELMASTER: 'E', REFKIND: 'D' })}\n   </DD04V>`,
    ),
  ],
];

/**
 * A message class with its messages by number, in English.
 *
 * @param german Further texts in German, by number.
 */
export function messageClassFiles(
  name: string,
  text: string,
  messages: Record<string, string>,
  german: Record<string, string> = {},
): Files {
  const message = (language: string, number: string, said: string) =>
    `    <T100>\n${tags({ SPRSL: language, ARBGB: name, MSGNR: number, TEXT: said }, '     ')}\n    </T100>`;
  const all = [
    ...Object.entries(messages).map(([number, said]) => message('E', number, said)),
    ...Object.entries(german).map(([number, said]) => message('D', number, said)),
  ];
  return [
    [
      `src/${name.toLowerCase()}.msag.xml`,
      wrap(
        `   <T100A>\n${tags({ ARBGB: name, MASTERLANG: 'E', STEXT: text })}\n   </T100A>\n   <T100>\n${all.join('\n')}\n   </T100>`,
      ),
    ],
  ];
}

/** A service binding for OData V4 and the user interface, of one version of a service definition. */
export const serviceBindingFiles = (
  name: string,
  text: string,
  definition: string,
  published = false,
): Files => [
  [
    `src/${name.toLowerCase()}.srvb.xml`,
    wrap(`   <SRVB>
    <METADATA>
     <NAME>${name}</NAME>
     <TYPE>SRVB/SVB</TYPE>
     <DESCRIPTION>${text}</DESCRIPTION>
    </METADATA>
    <CONTENT>
     <BIND_TYPE>ODATA</BIND_TYPE>
     <BIND_TYPE_VERSION>V4</BIND_TYPE_VERSION>
     <SERVICES>
      <item>
       <SERVICE_NAME>${name}</SERVICE_NAME>
       <SERVICE_CONTENT>
        <item>
         <SERVICE_VERSION>0001</SERVICE_VERSION>
         <SRVD_REF><NAME>${definition}</NAME></SRVD_REF>
        </item>
       </SERVICE_CONTENT>
      </item>
     </SERVICES>
    </CONTENT>${published ? '\n    <PUBLISHED>true</PUBLISHED>' : ''}
   </SRVB>`),
  ],
];

/** A report, or with `kind: 'I'` an include, with its title and its text elements. */
export function programFiles(
  name: string,
  options: {
    source?: string;
    kind?: string;
    title?: string;
    symbols?: Record<string, string>;
    selections?: Record<string, string>;
    more?: string;
  } = {},
): Files {
  const lower = name.toLowerCase();
  const row = (fields: Record<string, string>) =>
    `    <item>\n${tags(fields, '     ')}\n    </item>`;
  const rows = [
    ...Object.entries(options.symbols ?? {}).map(([key, text]) =>
      row({ ID: 'I', KEY: key, ENTRY: text, LENGTH: String(text.length) }),
    ),
    ...(options.title === undefined
      ? []
      : [row({ ID: 'R', ENTRY: options.title, LENGTH: String(options.title.length) })]),
    ...Object.entries(options.selections ?? {}).map(([key, text]) =>
      row({ ID: 'S', KEY: key, ENTRY: text, LENGTH: String(text.length + 8) }),
    ),
  ];
  const pool = rows.length === 0 ? '' : `\n   <TPOOL>\n${rows.join('\n')}\n   </TPOOL>`;
  return [
    [`src/${lower}.prog.abap`, options.source ?? `REPORT ${lower}.\n`],
    [
      `src/${lower}.prog.xml`,
      wrap(
        `   <PROGDIR>\n${tags({ NAME: name, SUBC: options.kind ?? '1', FIXPT: 'X', UCCHECK: 'X' })}\n   </PROGDIR>${pool}${options.more ?? ''}`,
      ),
    ],
  ];
}

/** A function group, with the source below the comment of each module by its name. */
export function groupFiles(
  name: string,
  options: {
    modules?: Record<string, string>;
    includes?: Record<string, string>;
    /** What the metadata of a module says beside its name and text, as XML. */
    about?: Record<string, string>;
    symbols?: Record<string, string>;
    main?: string;
    more?: string;
  } = {},
): Files {
  const lower = name.toLowerCase();
  const includes = {
    [`L${name}TOP`]: `FUNCTION-POOL ${lower}.\n`,
    ...options.includes,
  };
  const program = (kind: string, of: string, pool = '') =>
    wrap(`   <PROGDIR>\n${tags({ NAME: of, SUBC: kind })}\n   </PROGDIR>${pool}`);
  const pool = Object.entries(options.symbols ?? {})
    .map(
      ([key, text]) =>
        `    <item>\n${tags({ ID: 'I', KEY: key, ENTRY: text, LENGTH: '20' }, '     ')}\n    </item>`,
    )
    .join('\n');
  const modules = Object.keys(options.modules ?? {})
    .map(
      (module) =>
        `    <item>\n${tags({ FUNCNAME: module, SHORT_TEXT: `Module ${module}` }, '     ')}${options.about?.[module] ?? ''}\n    </item>`,
    )
    .join('\n');
  return [
    [
      `src/${lower}.fugr.xml`,
      wrap(
        `   <AREAT>Group ${name}</AREAT>\n   <INCLUDES>\n${Object.keys(includes)
          .map((include) => `    <SOBJ_NAME>${include}</SOBJ_NAME>`)
          .join(
            '\n',
          )}\n   </INCLUDES>\n   <FUNCTIONS>\n${modules}\n   </FUNCTIONS>${options.more ?? ''}`,
      ),
    ],
    [
      `src/${lower}.fugr.sapl${lower}.abap`,
      options.main ??
        `* Main program\n${Object.keys(includes)
          .map((include) => `  INCLUDE ${include}.   " Part\n`)
          .join('')}  INCLUDE L${name}UXX.\n`,
    ],
    [
      `src/${lower}.fugr.sapl${lower}.xml`,
      program('F', `SAPL${name}`, pool ? `\n   <TPOOL>\n${pool}\n   </TPOOL>` : ''),
    ],
    ...Object.entries(includes).flatMap(
      ([include, source]): Files => [
        [`src/${lower}.fugr.${include.toLowerCase()}.abap`, source],
        [`src/${lower}.fugr.${include.toLowerCase()}.xml`, program('I', include)],
      ],
    ),
    ...Object.entries(options.modules ?? {}).map(([module, source]): [string, string] => [
      `src/${lower}.fugr.${module.toLowerCase()}.abap`,
      `FUNCTION ${module.toLowerCase()}.\n*"---\n*"*"Local Interface:\n*"---\n\n${source}\nENDFUNCTION.\n`,
    ]),
  ];
}

/** A definition kept as text, with its description beside it as the newer serializers write it. */
export const definitionFiles = (
  type: 'drty' | 'dsfd' | 'dtsc' | 'dtdc',
  name: string,
  source: string,
): Files => {
  const file = `src/${name.toLowerCase()}.${type}`;
  return [
    [`${file}.${type === 'dtdc' ? 'asdtdc' : 'acds'}`, source],
    type === 'dtdc'
      ? [
          `${file}.xml`,
          wrap(`   <DTDC>
    <METADATA>
     <NAME>${name}</NAME>
     <TYPE>DTDC/DF</TYPE>
     <DESCRIPTION>Definition ${name}</DESCRIPTION>
    </METADATA>
   </DTDC>`),
        ]
      : [`${file}.json`, structured(`Definition ${name}`)],
  ];
};

const structured = (description: string, content: object = {}) =>
  `${JSON.stringify({ formatVersion: '1', header: { description, originalLanguage: 'en' }, ...content }, null, 2)}\n`;

/** An object in the ABAP file format, which is one file. */
export const structuredFiles = (
  type: string,
  name: string,
  content: object,
  description = `Object ${name}`,
): Files => [[`src/${name.toLowerCase()}.${type}.json`, structured(description, content)]];

/** A table type; of a dictionary type, or with `length` of a built-in one. */
export const tableTypeFiles = (
  name: string,
  rowType: string,
  options: { length?: number; decimals?: number; access?: string; key?: string } = {},
): Files => [
  [
    `src/${name.toLowerCase()}.ttyp.xml`,
    wrap(
      `   <DD40V>\n${tags({
        TYPENAME: name,
        DDLANGUAGE: 'E',
        ...(options.length === undefined
          ? { ROWTYPE: rowType, ROWKIND: 'S', DATATYPE: 'STRU' }
          : {
              DATATYPE: rowType,
              LENG: String(options.length).padStart(6, '0'),
              DECIMALS: String(options.decimals ?? 0).padStart(6, '0'),
            }),
        ACCESSMODE: options.access ?? 'T',
        KEYDEF: options.key ?? 'D',
        KEYKIND: 'N',
        DDTEXT: `Table type ${name}`,
      })}\n   </DD40V>`,
    ),
  ],
];

/** A lock object: its tables with their modes, and its parameters as `TABLE-FIELD`. */
export const lockObjectFiles = (
  name: string,
  tables: Record<string, string>,
  parameters: string[],
  remote = false,
): Files => [
  [
    `src/${name.toLowerCase()}.enqu.xml`,
    wrap(
      `   <DD25V>\n${tags({
        VIEWNAME: name,
        DDLANGUAGE: 'E',
        AGGTYPE: 'E',
        ROOTTAB: Object.keys(tables)[0] ?? '',
        DDTEXT: `Lock object ${name}`,
        ...(remote ? { GLOBALFLAG: 'X' } : {}),
      })}\n   </DD25V>\n   <DD26E_TABLE>\n${Object.entries(tables)
        .map(
          ([table, mode], index) =>
            `    <DD26E>\n${tags({ VIEWNAME: name, TABNAME: table, TABPOS: String(index + 1).padStart(4, '0'), FORTABNAME: table, ENQMODE: mode }, '     ')}\n    </DD26E>`,
        )
        .join('\n')}\n   </DD26E_TABLE>\n   <DD27P_TABLE>\n${parameters
        .map((parameter, index) => {
          const [table = '', fieldName = ''] = parameter.split('-');
          return `    <DD27P>\n${tags({ VIEWNAME: name, OBJPOS: String(index + 1).padStart(4, '0'), VIEWFIELD: fieldName, TABNAME: table, FIELDNAME: fieldName, KEYFLAG: 'X', ENQMODE: tables[table] ?? '' }, '     ')}\n    </DD27P>`;
        })
        .join('\n')}\n   </DD27P_TABLE>`,
    ),
  ],
];

/**
 * An enhancement with one implementation of a BAdI. Each list of `filters` is a group whose
 * conditions all have to hold, as name, comparison and value.
 */
export const enhancementFiles = (
  name: string,
  badi: { spot: string; badi: string; class: string; active?: boolean },
  filters: [string, string, string][][] = [],
  tool = 'BADI_IMPL',
): Files => [
  [
    `src/${name.toLowerCase()}.enho.xml`,
    wrap(`   <TOOL>${tool}</TOOL>
   <SHORTTEXT>Enhancement ${name}</SHORTTEXT>
   <SPOT_NAME>${badi.spot}</SPOT_NAME>
   <IMPL>
    <ENH_BADI_IMPL_DATA>
${tags({ SPOT_NAME: badi.spot, BADI_NAME: badi.badi, IMPL_NAME: `${name}_I`, IMPL_CLASS: badi.class, ...(badi.active ? { ACTIVE: 'X' } : {}) }, '     ')}
     <FILTERS>
${filters
  .flatMap((group, or) =>
    group.map(
      ([filter, compare, value], and) =>
        `      <ENH_BADI_FILTER_IMPL>\n${tags(
          {
            DISJ_IDX: String(or + 1),
            CONJ_IDX: String(and + 1),
            FILTER_NAME: filter,
            FILTER_TYPE: 'S',
            COMPARE: compare.replaceAll('<', '&lt;').replaceAll('>', '&gt;'),
            FILTER_STRING_VALUE1: value,
          },
          '       ',
        )}\n      </ENH_BADI_FILTER_IMPL>`,
    ),
  )
  .join('\n')}
     </FILTERS>
     <IMPL_SHORTTEXT>Implementation ${name}</IMPL_SHORTTEXT>
    </ENH_BADI_IMPL_DATA>
   </IMPL>`),
  ],
];

/** The documentation of an object: the texts of its nodes. */
export const documentFiles = (
  name: string,
  sections: Record<string, string>,
  type = 'DDLS/DF',
  more = '',
): Files => [
  [
    `src/${name.toLowerCase()}.sktd.xml`,
    wrap(`   <SKTD>
    <METADATA>
     <DESCRIPTION>Documentation for ${name}</DESCRIPTION>
    </METADATA>
    <REF_OBJECT>
     <TYPE>${type}</TYPE>
     <NAME>${name}</NAME>
    </REF_OBJECT>
    <ELEMENTS>
${Object.entries(sections)
  .map(
    ([id, text]) =>
      `     <item>\n      <ID>${id}</ID>\n      <TEXT>${Buffer.from(text).toString('base64')}</TEXT>${more}\n     </item>`,
  )
  .join('\n')}
    </ELEMENTS>
   </SKTD>`),
  ],
];

/** A CDS view entity. */
export const viewFiles = (name: string, source: string): Files => [
  [`src/${name.toLowerCase()}.ddls.asddls`, source],
  [
    `src/${name.toLowerCase()}.ddls.xml`,
    wrap(
      `   <DDLS>\n${tags({ DDLNAME: name, DDLANGUAGE: 'E', DDTEXT: `View ${name}`, SOURCE_TYPE: 'W' })}\n   </DDLS>`,
    ),
  ],
];

/** A behavior definition. */
export const behaviorFiles = (name: string, source: string): Files => [
  [`src/${name.toLowerCase()}.bdef.asbdef`, source],
  [
    `src/${name.toLowerCase()}.bdef.xml`,
    wrap(`   <BDEF>
    <METADATA>
     <NAME>${name}</NAME>
     <TYPE>BDEF/BDO</TYPE>
     <DESCRIPTION>Behavior ${name}</DESCRIPTION>
    </METADATA>
   </BDEF>`),
  ],
];

/** An object of a type no deployment writes: a transaction. */
export const transactionFiles = (name: string): Files => [
  [`src/${name.toLowerCase()}.tran.xml`, wrap(`   <TSTC>\n${tags({ TCODE: name })}\n   </TSTC>`)],
];

export const repository = (files: Files, rootPackage = 'ZPROMO') =>
  readRepository(new Map<string, string>([['.abapgit.xml', SETTINGS], ...files]), { rootPackage });

/** The plan that brings a system from the files of `base` to those of `head`. */
export function planOf(base: Files, head: Files): Plan {
  const headRepository = repository(head);
  const planned = planDeployment(changesBetween(repository(base), headRepository), headRepository);
  if ('problems' in planned) throw new Error(planned.problems.join('\n'));
  return planned.plan;
}

/**
 * The same plan, with what the change started from: the base, and further revisions the branch
 * took in since. With it the deployment looks before it writes over an object.
 */
/** The plan for a revision people approved, as a later one of the target branch holds it. */
export function planOnTop(base: Files, approved: Files, later: Files): Plan {
  const before = repository(base);
  const after = repository(later);
  const planned = planDeployment(
    changesBetween(before, after),
    after,
    [before],
    repository(approved),
  );
  if ('problems' in planned) throw new Error(planned.problems.join('\n'));
  return planned.plan;
}

export function planFrom(base: Files, head: Files, also: Files[] = []): Plan {
  const headRepository = repository(head);
  const baseRepository = repository(base);
  const planned = planDeployment(changesBetween(baseRepository, headRepository), headRepository, [
    baseRepository,
    ...also.map((files) => repository(files)),
  ]);
  if ('problems' in planned) throw new Error(planned.problems.join('\n'));
  return planned.plan;
}
