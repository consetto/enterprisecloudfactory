/**
 * Table types, lock objects, BAdI implementations, knowledge transfer documents and the objects in
 * the ABAP file format: from abapGit's metadata to what is written for them (requirements TEC-01,
 * D85).
 *
 * As with data elements, they are given as values in plain names. What the files hold and the
 * development interface cannot take is a problem, and never left out without a word.
 */
import {
  checkNumbers,
  dataTypeName,
  field,
  number,
  type Row,
  result,
  rows,
  type Translation,
} from './ddic.ts';
import type { RepositoryObject } from './repository.ts';

export interface TableType {
  readonly name: string;
  readonly description: string;
  /** A built-in type such as `CHAR`, or the name of a dictionary type. */
  readonly rowType: string;
  readonly builtIn: boolean;
  /** For a built-in type whose length can be chosen; otherwise nought. */
  readonly length: number;
  readonly decimals: number;
  /**
   * Whether it is a standard table with the standard key and no further keys. Only such a table
   * type is written; the system may hold another one.
   */
  readonly plain: boolean;
}

/** The built-in types whose length the definition chooses. The system gives the others theirs. */
const WITH_LENGTH = new Set([
  'CHAR',
  'NUMC',
  'RAW',
  'DEC',
  'CURR',
  'QUAN',
  'LCHR',
  'LRAW',
  'SSTRING',
]);

/** The length and decimals of a built-in type, as far as its definition chooses them. */
export const sizeOf = (type: string, length: number, decimals: number) =>
  WITH_LENGTH.has(type) ? { length, decimals } : { length: 0, decimals: 0 };

export function tableType(object: RepositoryObject): Translation<TableType> {
  const header = object.values.DD40V as Row | undefined;
  const { name } = object;
  const problems: string[] = [];
  const description = field(header, 'DDTEXT');
  if (description === '') problems.push(`TTYP ${name} has no description.`);
  const kind = field(header, 'ROWKIND');
  if (!['', 'E', 'S', 'L', 'V'].includes(kind)) {
    problems.push(`TTYP ${name} has rows that are references or ranges, which are not written.`);
  }
  const plain =
    field(header, 'ACCESSMODE') === 'T' &&
    field(header, 'KEYDEF') === 'D' &&
    field(header, 'KEYKIND') === 'N' &&
    field(header, 'KEYFDCOUNT').replace(/^0+/, '') === '' &&
    field(header, 'OCCURS').replace(/^0+/, '') === '' &&
    rows(object.values, 'DD42V', 'DD42V').length === 0 &&
    rows(object.values, 'DD43V', 'DD43V').length === 0;
  if (!plain) {
    problems.push(
      `TTYP ${name} is no standard table with the standard key alone; sorted and hashed tables and further keys are not written.`,
    );
  }
  const builtIn = kind === '';
  const rowType = builtIn ? dataTypeName(field(header, 'DATATYPE')) : field(header, 'ROWTYPE');
  if (rowType === '') problems.push(`TTYP ${name} names no type for its rows.`);
  checkNumbers(name, header, ['LENG', 'DECIMALS'], problems);
  const size = builtIn
    ? sizeOf(rowType, number(field(header, 'LENG')), number(field(header, 'DECIMALS')))
    : { length: 0, decimals: 0 };
  return result({ name, description, rowType, builtIn, ...size, plain: true }, problems);
}

export interface LockedTable {
  readonly table: string;
  /** `E` write, `S` read, `X` exclusive, or empty for a table that only links others. */
  readonly mode: string;
}

export interface LockObject {
  readonly name: string;
  readonly description: string;
  readonly remote: boolean;
  /** The primary table first. */
  readonly tables: readonly LockedTable[];
  /** The parameters of the lock modules. A key field that is none of them is locked as a whole. */
  readonly parameters: readonly {
    readonly name: string;
    readonly table: string;
    readonly field: string;
  }[];
}

export function lockObject(object: RepositoryObject): Translation<LockObject> {
  const header = object.values.DD25V as Row | undefined;
  const { name } = object;
  const problems: string[] = [];
  const description = field(header, 'DDTEXT');
  if (description === '') problems.push(`ENQU ${name} has no description.`);
  const root = field(header, 'ROOTTAB');
  const byPosition = (fieldName: string) => (a: Row, b: Row) =>
    number(field(a, fieldName)) - number(field(b, fieldName));
  const tables = rows(object.values, 'DD26E_TABLE', 'DD26E')
    .slice()
    .sort(byPosition('TABPOS'))
    .map((row) => ({ table: field(row, 'TABNAME'), mode: field(row, 'ENQMODE') }));
  const primary = tables.find((entry) => entry.table === root);
  if (primary === undefined) {
    problems.push(`ENQU ${name} does not list its primary table ${root || '(none)'}.`);
  }
  for (const entry of tables) {
    if (!['E', 'S', 'X', ''].includes(entry.mode)) {
      problems.push(`ENQU ${name} locks ${entry.table} in the mode ${entry.mode}, which is none.`);
    }
  }
  const parameters = rows(object.values, 'DD27P_TABLE', 'DD27P')
    .slice()
    .sort(byPosition('OBJPOS'))
    .map((row) => ({
      name: field(row, 'VIEWFIELD'),
      table: field(row, 'TABNAME'),
      field: field(row, 'FIELDNAME'),
    }));
  if (parameters.length === 0) problems.push(`ENQU ${name} has no lock parameter.`);
  if (primary === undefined) return { problems };
  return result(
    {
      name,
      description,
      remote: field(header, 'GLOBALFLAG') === 'X',
      tables: [primary, ...tables.filter((entry) => entry !== primary)],
      parameters,
    },
    problems,
  );
}

/** When an implementation is called: every condition holds, or any of them. */
export interface BadiFilter {
  readonly join: 'AND' | 'OR';
  /** Such as `COUNTRY = 'BE'`, in alphabetical order. */
  readonly terms: readonly string[];
}

export interface BadiImplementation {
  readonly name: string;
  readonly text: string;
  readonly badi: string;
  readonly class: string;
  readonly active: boolean;
  readonly isDefault: boolean;
  readonly filter: BadiFilter | null;
}

export interface Enhancement {
  readonly name: string;
  readonly description: string;
  readonly spot: string;
  readonly implementations: readonly BadiImplementation[];
}

const COMPARISONS = new Set(['=', '<>', '<', '<=', '>', '>=', 'CP', 'NP']);

const ordered = (join: BadiFilter['join'], terms: readonly string[]): BadiFilter => ({
  // One condition alone is the same with either word.
  join: terms.length === 1 ? 'AND' : join,
  terms: [...terms].sort(),
});

/** A filter condition from the form the development interface shows. */
export function readFilter(shown: string): BadiFilter | null {
  const text = shown.trim();
  if (text === '') return null;
  // Words inside a value are no words of the condition.
  const values: string[] = [];
  const bare = text.replace(/'(?:[^']|'')*'/g, (value) => `\u0000${values.push(value) - 1}\u0000`);
  const back = (part: string) =>
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the mark is put in just above.
    part.trim().replace(/\u0000(\d+)\u0000/g, (_, index) => values[Number(index)] ?? '');
  for (const join of ['AND', 'OR'] as const) {
    const other = join === 'AND' ? /\bOR\b|[()]/ : /\bAND\b|[()]/;
    if (!other.test(bare)) return ordered(join, bare.split(new RegExp(`\\b${join}\\b`)).map(back));
  }
  // A condition with brackets is never written by ECF. It is kept as it is, so that it differs.
  return { join: 'AND', terms: [text] };
}

export const showFilter = (filter: BadiFilter): string => filter.terms.join(` ${filter.join} `);

function filterOf(name: string, implementation: Row, problems: string[]): BadiFilter | null {
  const conditions = rows(implementation, 'FILTERS', 'ENH_BADI_FILTER_IMPL');
  if (conditions.length === 0) {
    if (rows(implementation, 'FILTER_VALUES', 'ENH_BADIIMPL_FILTER_VALUE').length > 0) {
      problems.push(`${name} has filter values without the conditions they belong to.`);
    }
    return null;
  }
  const groups = new Map<string, string[]>();
  for (const condition of conditions) {
    const compare = field(condition, 'COMPARE');
    const type = field(condition, 'FILTER_TYPE');
    const value =
      type === 'S'
        ? field(condition, 'FILTER_STRING_VALUE1')
        : type === 'C'
          ? field(condition, 'FILTER_CHAR_VALUE1')
          : null;
    if (value === null || !COMPARISONS.has(compare)) {
      problems.push(
        `${name} has a filter on ${field(condition, 'FILTER_NAME')} of a kind that is not written.`,
      );
      continue;
    }
    const group = field(condition, 'DISJ_IDX');
    groups.set(group, [
      ...(groups.get(group) ?? []),
      `${field(condition, 'FILTER_NAME')} ${compare} '${value.replaceAll("'", "''")}'`,
    ]);
  }
  const all = [...groups.values()];
  if (all.length === 1) return ordered('AND', all[0] ?? []);
  if (all.every((terms) => terms.length === 1)) return ordered('OR', all.flat());
  problems.push(`${name} has a filter that mixes AND and OR, which is not written.`);
  return null;
}

export function enhancement(object: RepositoryObject): Translation<Enhancement> {
  const { name, values } = object;
  const label = `ENHO ${name}`;
  const tool = field(values, 'TOOL');
  if (tool !== 'BADI_IMPL') {
    return {
      problems: [
        `${label} is an enhancement of the kind ${tool || 'unknown'}; only implementations of BAdIs are written.`,
      ],
    };
  }
  const problems: string[] = [];
  const description = field(values, 'SHORTTEXT');
  if (description === '') problems.push(`${label} has no description.`);
  const spot = field(values, 'SPOT_NAME');
  if (spot === '') problems.push(`${label} names no enhancement spot.`);
  const implementations = rows(values, 'IMPL', 'ENH_BADI_IMPL_DATA').map((row) => {
    const own = `${label}, implementation ${field(row, 'IMPL_NAME')}`;
    const at = field(row, 'SPOT_NAME');
    if (at !== '' && at !== spot) {
      problems.push(`${own} belongs to the enhancement spot ${at} and not to ${spot}.`);
    }
    return {
      name: field(row, 'IMPL_NAME'),
      text: field(row, 'IMPL_SHORTTEXT'),
      badi: field(row, 'BADI_NAME'),
      class: field(row, 'IMPL_CLASS'),
      active: field(row, 'ACTIVE') === 'X',
      isDefault: field(row, 'IS_DEFAULT') === 'X',
      filter: filterOf(own, row, problems),
    };
  });
  if (implementations.length === 0) problems.push(`${label} implements no BAdI.`);
  return result({ name, description, spot, implementations }, problems);
}

/** The text of one node of the documented object: of the object itself, or of a field of it. */
export interface DocumentSection {
  readonly node: string;
  /** Markdown. */
  readonly text: string;
}

export interface KnowledgeDocument {
  readonly name: string;
  /** The documented object, with its type as the development interface names it. */
  readonly of: { readonly type: string; readonly name: string };
  /** The nodes that have a text. */
  readonly sections: readonly DocumentSection[];
  /** Nodes with a short text, which is not written. */
  readonly withShortText: readonly string[];
}

/** The objects whose documentation the development interface creates. */
const DOCUMENTED = new Set([
  'DDLS/DF',
  'BDEF/BDO',
  'SRVD/SRV',
  'SRVB/SVB',
  'DEVC/K',
  'SMBC/TYP',
  'RONT/ROT',
]);

export function knowledgeDocument(object: RepositoryObject): Translation<KnowledgeDocument> {
  const { name } = object;
  const label = `SKTD ${name}`;
  const problems: string[] = [];
  const document = object.values.SKTD as Row | undefined;
  const reference = document?.REF_OBJECT as Row | undefined;
  const of = { type: field(reference, 'TYPE'), name: field(reference, 'NAME') };
  if (!DOCUMENTED.has(of.type)) {
    problems.push(
      `${label} documents an object of the type ${of.type || 'unknown'}, for which no document can be created.`,
    );
  }
  const elements = rows((document ?? {}) as Row, 'ELEMENTS', 'item');
  const sections = elements
    .map((row) => ({
      node: field(row, 'ID'),
      text: Buffer.from(field(row, 'TEXT'), 'base64')
        .toString('utf8')
        .replace(/\r\n?/g, '\n')
        .trim(),
    }))
    .filter((section) => section.text !== '');
  if (sections.length === 0) problems.push(`${label} holds no text.`);
  const withShortText = elements
    .filter((row) => Object.keys(row).some((key) => /^SHORT_?TEXT$/.test(key) && field(row, key)))
    .map((row) => field(row, 'ID'));
  return result({ name, of, sections, withShortText }, problems);
}

/** The types whose file is JSON in the ABAP file format and holds the whole object. */
export const STRUCTURED_TYPES: readonly string[] = [
  'DESD',
  'EVTB',
  'COTA',
  'UIAD',
  'APLO',
  'SAJC',
  'SAJT',
  'RONT',
  'NONT',
  'SMBC',
];

/** An object in the ABAP file format. */
export interface StructuredObject {
  readonly type: string;
  readonly name: string;
  readonly description: string;
  /** The file as it is, with its header. */
  readonly content: Readonly<Record<string, unknown>>;
}

export function structuredObject(object: RepositoryObject): Translation<StructuredObject> {
  const label = `${object.type} ${object.name}`;
  const problems: string[] = [];
  if (object.json === undefined) problems.push(`${label} has no file in the ABAP file format.`);
  for (const source of object.sources) {
    problems.push(`${source.path} is no part of ${label} that is written.`);
  }
  const description = object.description?.trim() ?? '';
  if (description === '') problems.push(`${label} has no description.`);
  return result(
    { type: object.type, name: object.name, description, content: object.values },
    problems,
  );
}
