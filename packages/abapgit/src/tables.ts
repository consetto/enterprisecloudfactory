/**
 * Tables and structures: from abapGit's metadata to the definition source the system takes
 * (architecture, section 10.3).
 *
 * abapGit keeps a table as metadata only (DD02V, DD03P, DD09L). Tools that write tables through
 * the development interface take the source of the table definition language instead. This
 * module writes that source from the metadata. What it cannot carry over, it reports, and writes
 * nothing for that table: foreign keys, indexes, appends, and kinds of table other than
 * transparent tables and structures. The technical settings (DD09L) are not part of the source;
 * they are returned apart, as the system takes them as a write of their own.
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

const number = (value: string) => String(Number.parseInt(value || '0', 10));

/** A name as the definition language writes it: plain where it can, in quotes otherwise. */
const nameOf = (name: string) => {
  const lower = name.toLowerCase();
  return /^[a-z_/][a-z0-9_/]*$/.test(lower) ? lower : `"${lower}"`;
};

const label = (text: string) => `'${text.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;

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

export function tableSource(
  object: RepositoryObject,
  dataElements: DataElementTypes = { dataTypeOf: () => undefined },
): TableTranslation {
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
  if (
    rows(object.values, 'DD05M_TABLE', 'DD05M').length > 0 ||
    rows(object.values, 'DD08V_TABLE', 'DD08V').length > 0
  ) {
    problems.push(`${name} has foreign keys, which are not written yet.`);
  }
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
      const target = `include ${nameOf(included)}${suffix ? ` with suffix ${suffix.toLowerCase()}` : ''}`;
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
      lines.push(
        `  @Semantics.${semantics} : '${referenceTable.toLowerCase()}.${referenceField.toLowerCase()}'`,
      );
    }
    lines.push(`  ${key}${nameOf(fieldName)} : ${type}${notNull};`);
  }
  if (problems.length > 0) return { problems };

  const annotations = [
    `@EndUserText.label : ${label(field(header, 'DDTEXT'))}`,
    `@AbapCatalog.enhancement.category : ${ENHANCEMENT[field(header, 'EXCLASS')] ?? '#NOT_CLASSIFIED'}`,
  ];
  if (kind === 'TRANSP') {
    annotations.push(
      '@AbapCatalog.tableCategory : #TRANSPARENT',
      `@AbapCatalog.deliveryClass : #${field(header, 'CONTFLAG') || 'A'}`,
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
