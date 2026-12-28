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

export const programFiles = (name: string): Files => [
  [`src/${name.toLowerCase()}.prog.abap`, `REPORT ${name.toLowerCase()}.\n`],
  [
    `src/${name.toLowerCase()}.prog.xml`,
    wrap(`   <PROGDIR>\n${tags({ NAME: name, SUBC: '1' })}\n   </PROGDIR>`),
  ],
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
