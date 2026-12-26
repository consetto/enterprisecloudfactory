/**
 * Tables and structures: from abapGit's metadata to the definition source the system takes
 * (architecture, section 10.3).
 *
 * abapGit keeps a table as metadata only (DD02V, DD03P, DD09L). Tools that write tables through
 * the development interface take the source of the table definition language instead. This
 * module writes that source from the metadata, foreign keys included (DD08V, DD05M). What it
 * cannot carry over, it reports, and writes nothing for that table: indexes, appends, and kinds of
 * table other than transparent tables and structures. The technical settings (DD09L) are not part
 * of the source; they are returned apart, as the system takes them as a write of their own.
 */
import { dataTypeName } from './ddic.ts';
import type { RepositoryObject } from './repository.ts';

/** What the generator needs to know about data elements the fields refer to. */
export interface DataElementTypes {
  /** The built-in type of a data element, for example `CURR`, or nothing when it is not known. */
  dataTypeOf(rollname: string): string | undefined;
}

export interface TableDefinition {
  readonly source: string;
  /** The technical settings, as abapGit keeps them; empty for a structure. */
  readonly technicalSettings: Readonly<Record<string, string>>;
}

export type TableTranslation = TableDefinition | { readonly problems: readonly string[] };

const ENHANCEMENT: Readonly<Record<string, string>> = {
  '0': '#NOT_CLASSIFIED',
  '1': '#NOT_EXTENSIBLE',
  '2': '#EXTENSIBLE_CHARACTER',
  '3': '#EXTENSIBLE_CHARACTER_NUMERIC',
  '4': '#EXTENSIBLE_ANY',
};

const MAINTENANCE: Readonly<Record<string, string>> = {
  '': '#RESTRICTED',
  X: '#ALLOWED',
  N: '#NOT_ALLOWED',
};

/** Built-in types that take no length, those that take one, and those that take decimals too. */
const WITHOUT_LENGTH = new Set([
  'CLNT',
  'DATS',
  'TIMS',
  'CUKY',
  'INT1',
  'INT2',
  'INT4',
  'INT8',
  'FLTP',
  'LANG',
  'ACCP',
  'PREC',
  'DATN',
  'TIMN',
  'UTCL',
  'D16N',
  'D34N',
]);
const WITH_LENGTH = new Set(['CHAR', 'NUMC', 'RAW', 'UNIT', 'SSTRING', 'STRING', 'RAWSTRING']);
const WITH_DECIMALS = new Set(['DEC', 'CURR', 'QUAN']);

type Row = Readonly<Record<string, unknown>>;

const field = (row: Row, name: string): string =>
  typeof row[name] === 'string' ? (row[name] as string).trim() : '';

/**
 * A value of the files that cannot be written into a definition as it stands. The definition is
 * text the system reads: a value that is no number, or a name that holds a quote or a line end,
 * would be read as something else than was meant.
 */
class Unwritable extends Error {}

const number = (value: string) => {
  if (!/^\d*$/.test(value)) throw new Unwritable(`"${value}" stands where a number belongs`);
  return String(Number.parseInt(value || '0', 10));
};

/** A name that goes into the definition as it is, in lower case. */
const plain = (name: string) => {
  if (/["'\\\s;{}@:]/.test(name)) {
    throw new Unwritable(`"${name}" stands where a name belongs`);
  }
  return name.toLowerCase();
};

/** A name as the definition language writes it: plain where it can, in quotes otherwise. */
const nameOf = (name: string) => {
  const lower = plain(name);
  return /^[a-z_/][a-z0-9_/]*$/.test(lower) ? lower : `"${lower}"`;
};

/** A text literal: the definition language doubles a quote and takes a backslash as it is (2026-12-02). */
const label = (text: string) => `'${text.replaceAll("'", "''")}'`;

/** The rows of a list in the values: abapGit writes one row as an object and several as a list. */
function rows(values: Readonly<Record<string, unknown>>, list: string, row: string): Row[] {
  const container = values[list] as Record<string, unknown> | undefined;
  const content = container?.[row];
  if (content === undefined) return [];
  return (Array.isArray(content) ? content : [content]) as Row[];
}

function builtInType(row: Row): string | undefined {
  const type = dataTypeName(field(row, 'DATATYPE'));
  if (WITHOUT_LENGTH.has(type)) return `abap.${type.toLowerCase()}`;
  if (WITH_LENGTH.has(type)) return `abap.${type.toLowerCase()}(${number(field(row, 'LENG'))})`;
  if (WITH_DECIMALS.has(type)) {
    return `abap.${type.toLowerCase()}(${number(field(row, 'LENG'))},${number(field(row, 'DECIMALS'))})`;
  }
  return undefined;
}

/** A foreign key as the definition language writes it on its field. */
interface ForeignKeySource {
  readonly annotations: readonly string[];
  /** `with foreign key …` and its `where` lines, without indentation. */
  readonly clause: readonly string[];
}

/**
 * The cardinality of a foreign key: abapGit keeps the side of the foreign key table in CARD and
 * the side of the check table in CARDLEFT; the definition language writes them in that order.
 */
const CARDINALITY: Readonly<Record<string, string>> = {
  '1': '1',
  C: '0..1',
  N: '1..*',
  CN: '0..*',
};

/** The type of the foreign key fields. The system keeps non-key fields as `REF` (spike, 2026-12-02). */
const KEY_TYPE: Readonly<Record<string, string>> = {
  KEY: '#KEY',
  REF: '#NON_KEY',
  TEXT: '#TEXT_KEY',
};

/**
 * The foreign keys of a table, by the field that carries them. A generic field of the check table
 * is left out of the condition, as the system writes it; a constant is written as a literal.
 */
function foreignKeysOf(
  values: Readonly<Record<string, unknown>>,
  table: string,
  problems: string[],
): Map<string, ForeignKeySource> {
  const conditions = rows(values, 'DD05M_TABLE', 'DD05M');
  const keys = new Map<string, ForeignKeySource>();
  for (const header of rows(values, 'DD08V_TABLE', 'DD08V')) {
    const fieldName = field(header, 'FIELDNAME');
    const checkTable = field(header, 'CHECKTABLE');
    const where: string[] = [];
    const fields = conditions
      .filter((row) => field(row, 'FIELDNAME') === fieldName)
      .sort((a, b) => Number(field(a, 'PRIMPOS')) - Number(field(b, 'PRIMPOS')));
    for (const row of fields) {
      const checkField = nameOf(field(row, 'CHECKFIELD'));
      const ownTable = field(row, 'FORTABLE');
      const ownField = field(row, 'FORKEY');
      if (ownTable === '*') continue;
      if (ownTable === table && ownField !== '') {
        where.push(`${checkField} = ${nameOf(table)}.${nameOf(ownField)}`);
      } else if (ownTable === '' && ownField !== '') {
        const literal = /^'.*'$/.test(ownField) ? ownField.slice(1, -1) : ownField;
        where.push(`${checkField} = ${label(literal)}`);
      } else {
        problems.push(
          `${table}-${fieldName}: the foreign key field ${field(row, 'CHECKFIELD')} refers to ${ownTable || 'nothing'}-${ownField}, which is not written yet.`,
        );
      }
    }
    if (where.length === 0) {
      problems.push(`${table}-${fieldName}: the foreign key to ${checkTable} has no fields.`);
      continue;
    }
    const card = field(header, 'CARD');
    const cardLeft = field(header, 'CARDLEFT');
    let cardinality = '';
    if (card !== '' || cardLeft !== '') {
      const own = CARDINALITY[card];
      const check = cardLeft === '1' || cardLeft === 'C' ? CARDINALITY[cardLeft] : undefined;
      if (own === undefined || check === undefined) {
        problems.push(
          `${table}-${fieldName}: the cardinality ${cardLeft || 'none'}:${card || 'none'} is not known.`,
        );
      } else cardinality = `[${own},${check}] `;
    }
    const annotations: string[] = [];
    const text = field(header, 'DDTEXT');
    if (text !== '') annotations.push(`@AbapCatalog.foreignKey.label : ${label(text)}`);
    const kind = field(header, 'FRKART');
    if (kind !== '') {
      const keyType = KEY_TYPE[kind];
      if (keyType === undefined) {
        problems.push(`${table}-${fieldName}: the foreign key type ${kind} is not known.`);
      } else annotations.push(`@AbapCatalog.foreignKey.keyType : ${keyType}`);
    }
    // abapGit writes only what is set; CHECKFLAG X is the input check the system offers by default.
    annotations.push(
      `@AbapCatalog.foreignKey.screenCheck : ${field(header, 'CHECKFLAG') === 'X' ? 'true' : 'false'}`,
    );
    const messageClass = field(header, 'ARBGB');
    const messageNumber = field(header, 'MSGNR');
    if (messageClass !== '') {
      annotations.push(
        `@AbapCatalog.foreignKey.messageClass : ${label(messageClass.toLowerCase())}`,
      );
    }
    if (messageNumber !== '') {
      annotations.push(`@AbapCatalog.foreignKey.messageNumber : ${label(messageNumber)}`);
    }
    keys.set(fieldName, {
      annotations,
      clause: [
        `with foreign key ${cardinality}${nameOf(checkTable)}`,
        `  where ${where[0]}`,
        ...where.slice(1).map((condition) => `    and ${condition}`),
      ],
    });
  }
  const headers = new Set(
    rows(values, 'DD08V_TABLE', 'DD08V').map((header) => field(header, 'FIELDNAME')),
  );
  for (const fieldName of new Set(conditions.map((row) => field(row, 'FIELDNAME')))) {
    if (!headers.has(fieldName)) {
      problems.push(`${table}-${fieldName} has foreign key fields but no foreign key header.`);
    }
  }
  return keys;
}

export function tableSource(
  object: RepositoryObject,
  dataElements: DataElementTypes = { dataTypeOf: () => undefined },
): TableTranslation {
  try {
    return tableSourceOf(object, dataElements);
  } catch (error) {
    if (!(error instanceof Unwritable)) throw error;
    return { problems: [`${object.name}: ${error.message}, which cannot be written.`] };
  }
}

function tableSourceOf(object: RepositoryObject, dataElements: DataElementTypes): TableTranslation {
  const problems: string[] = [];
  const header = (object.values.DD02V ?? {}) as Row;
  const name = field(header, 'TABNAME') || object.name;
  const kind = field(header, 'TABCLASS');
  if (kind !== 'TRANSP' && kind !== 'INTTAB') {
    return {
      problems: [
        kind === 'APPEND'
          ? `${name} is an append structure; appends are not written yet.`
          : `${name} is a table of the kind ${kind || 'none'}; only transparent tables and structures are written.`,
      ],
    };
  }
  const foreignKeys = foreignKeysOf(object.values, name, problems);
  if (rows(object.values, 'DD12V_TABLE', 'DD12V').length > 0) {
    problems.push(`${name} has secondary indexes, which are not written yet.`);
  }

  const fields = rows(object.values, 'DD03P_TABLE', 'DD03P');
  const byName = new Map(fields.map((row) => [field(row, 'FIELDNAME'), row]));
  /** The built-in type of a field, from the field or its data element. */
  const typeOf = (row: Row | undefined) =>
    row === undefined
      ? undefined
      : field(row, 'DATATYPE') || dataElements.dataTypeOf(field(row, 'ROLLNAME'));

  const lines: string[] = [];
  for (const row of fields) {
    const fieldName = field(row, 'FIELDNAME');
    const key = field(row, 'KEYFLAG') === 'X' ? 'key ' : '';
    const notNull = field(row, 'NOTNULL') === 'X' ? ' not null' : '';
    const kindOfComponent = field(row, 'COMPTYPE');

    if (fieldName === '.INCLUDE') {
      const included = field(row, 'PRECFIELD');
      const group = field(row, 'GROUPNAME');
      const suffix = field(row, 'SUFFIX');
      const target = `include ${nameOf(included)}${suffix ? ` with suffix ${plain(suffix)}` : ''}`;
      lines.push(`  ${key}${group ? `${nameOf(group)} : ` : ''}${target}${notNull};`);
      continue;
    }
    if (fieldName.startsWith('.')) {
      problems.push(`${name} has a component ${fieldName}, which is not written yet.`);
      continue;
    }

    let type: string | undefined;
    if (field(row, 'ROLLNAME') !== '' && ['E', 'S', 'L', ''].includes(kindOfComponent)) {
      type = nameOf(field(row, 'ROLLNAME'));
    } else if (kindOfComponent === 'R') {
      problems.push(`${name}-${fieldName} is a reference, which is not written yet.`);
      continue;
    } else {
      type = builtInType(row);
    }
    if (type === undefined) {
      problems.push(
        `${name}-${fieldName} has a type that is not known here: ${field(row, 'DATATYPE') || 'none'}.`,
      );
      continue;
    }

    // An amount refers to its currency, a quantity to its unit.
    const referenceTable = field(row, 'REFTABLE');
    const referenceField = field(row, 'REFFIELD');
    if (referenceTable !== '' && referenceField !== '') {
      const own = typeOf(row);
      const reference = referenceTable === name ? typeOf(byName.get(referenceField)) : undefined;
      const amount = own === 'CURR' || (own === undefined && reference === 'CUKY');
      const quantity = own === 'QUAN' || (own === undefined && reference === 'UNIT');
      if (amount === quantity) {
        problems.push(
          `${name}-${fieldName} refers to ${referenceTable}-${referenceField}, but whether it is an amount or a quantity cannot be told: the type of its data element is not known.`,
        );
        continue;
      }
      const semantics = amount ? 'amount.currencyCode' : 'quantity.unitOfMeasure';
      lines.push(`  @Semantics.${semantics} : '${plain(referenceTable)}.${plain(referenceField)}'`);
    }
    const foreignKey = foreignKeys.get(fieldName);
    foreignKeys.delete(fieldName);
    if (foreignKey === undefined) {
      lines.push(`  ${key}${nameOf(fieldName)} : ${type}${notNull};`);
    } else {
      lines.push(
        ...foreignKey.annotations.map((annotation) => `  ${annotation}`),
        `  ${key}${nameOf(fieldName)} : ${type}${notNull}`,
        ...foreignKey.clause.map((line) => `    ${line}`),
      );
      lines[lines.length - 1] += ';';
    }
  }
  for (const fieldName of foreignKeys.keys()) {
    problems.push(
      `${name} has a foreign key on ${fieldName}, which is no field of the table itself; foreign keys on included fields are not written yet.`,
    );
  }
  const deliveryClass = field(header, 'CONTFLAG') || 'A';
  if (!/^[A-Z]$/.test(deliveryClass)) {
    problems.push(`${name}: the delivery class ${deliveryClass} is not known.`);
  }
  if (problems.length > 0) return { problems };

  const annotations = [
    `@EndUserText.label : ${label(field(header, 'DDTEXT'))}`,
    `@AbapCatalog.enhancement.category : ${ENHANCEMENT[field(header, 'EXCLASS')] ?? '#NOT_CLASSIFIED'}`,
  ];
  if (kind === 'TRANSP') {
    annotations.push(
      '@AbapCatalog.tableCategory : #TRANSPARENT',
      `@AbapCatalog.deliveryClass : #${deliveryClass}`,
      `@AbapCatalog.dataMaintenance : ${MAINTENANCE[field(header, 'MAINFLAG')] ?? '#RESTRICTED'}`,
    );
  }
  const source = [
    ...annotations,
    `define ${kind === 'TRANSP' ? 'table' : 'structure'} ${nameOf(name)} {`,
    '',
    ...lines,
    '',
    '}',
    '',
  ].join('\n');
  const settings = (object.values.DD09L ?? {}) as Row;
  const technicalSettings =
    kind === 'TRANSP'
      ? Object.fromEntries(
          Object.entries(settings).filter(
            (entry): entry is [string, string] => typeof entry[1] === 'string',
          ),
        )
      : {};
  return { source, technicalSettings };
}

/** The built-in types of the data elements of a repository, for `tableSource`. */
export function dataElementsOf(objects: readonly RepositoryObject[]): DataElementTypes {
  const types = new Map<string, string>();
  for (const object of objects) {
    if (object.type !== 'DTEL') continue;
    const header = (object.values.DD04V ?? {}) as Row;
    const type = field(header, 'DATATYPE');
    if (type !== '') types.set(object.name, type);
  }
  return { dataTypeOf: (rollname) => types.get(rollname.toUpperCase()) };
}
