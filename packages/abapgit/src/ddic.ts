/**
 * Data elements, domains and message classes: from abapGit's metadata to what is written for them
 * (architecture, section 10.3).
 *
 * These objects have no source. They are written as structured values, and those are given here
 * in plain names, independent of the tool that writes them. What the system would refuse and the
 * files do not show, such as a label longer than its declared length, is reported before anything
 * is written.
 */
import type { RepositoryObject } from './repository.ts';

export interface Labels {
  readonly short: string;
  readonly shortLength: number;
  readonly medium: string;
  readonly mediumLength: number;
  readonly long: string;
  readonly longLength: number;
  readonly heading: string;
  readonly headingLength: number;
}

export interface DataElement {
  readonly name: string;
  readonly description: string;
  /** Typed by a domain, or by a built-in type. */
  readonly type:
    | { readonly kind: 'domain'; readonly domain: string }
    | {
        readonly kind: 'builtIn';
        readonly dataType: string;
        readonly length: number;
        readonly decimals: number;
      };
  readonly labels: Labels;
  readonly searchHelp: string;
  readonly searchHelpParameter: string;
  readonly setGetParameter: string;
  readonly defaultComponentName: string;
  readonly changeDocument: boolean;
  readonly deactivateInputHistory: boolean;
}

export interface FixedValue {
  readonly low: string;
  readonly high: string;
  readonly description: string;
}

export interface Domain {
  readonly name: string;
  readonly description: string;
  readonly dataType: string;
  readonly length: number;
  readonly decimals: number;
  readonly outputLength: number;
  readonly conversionExit: string;
  readonly signed: boolean;
  readonly lowercase: boolean;
  readonly valueTable: string;
  readonly fixedValues: readonly FixedValue[];
}

export interface Message {
  /** Three digits, for example `001`. */
  readonly number: string;
  readonly text: string;
}

export interface MessageClass {
  readonly name: string;
  readonly description: string;
  /** The messages in the original language of the class. */
  readonly messages: readonly Message[];
  /** Languages with translations in the files, which are not written yet. */
  readonly untranslated: readonly string[];
}

export type Translation<T> = { readonly value: T } | { readonly problems: readonly string[] };

/** A structure of the metadata, by the names of its fields. */
export type Row = Readonly<Record<string, unknown>>;

/**
 * The dictionary keeps some built-in types under short internal codes, and abapGit writes those.
 * The development interface and the definition language use the long names.
 */
const LONG_NAMES: Readonly<Record<string, string>> = {
  STRG: 'STRING',
  RSTR: 'RAWSTRING',
  SSTR: 'SSTRING',
};

/** A built-in type by the name the development interface uses. */
export const dataTypeName = (code: string) => LONG_NAMES[code] ?? code;

export const field = (row: Row | undefined, name: string): string =>
  typeof row?.[name] === 'string' ? (row[name] as string).trim() : '';

export const number = (value: string) => Number.parseInt(value || '0', 10);

/** Notes the fields of a row that stand where a number belongs and hold none. */
export function checkNumbers(
  name: string,
  row: Row | undefined,
  fields: readonly string[],
  problems: string[],
): void {
  for (const each of fields) {
    const value = field(row, each);
    if (!/^\d*$/.test(value)) problems.push(`${name}: ${each} is "${value}", which is no number.`);
  }
}

export function rows(values: Readonly<Record<string, unknown>>, list: string, row: string): Row[] {
  const container = values[list] as Record<string, unknown> | undefined;
  const content = container?.[row];
  if (content === undefined) return [];
  return (Array.isArray(content) ? content : [content]) as Row[];
}

export function result<T>(value: T, problems: string[]): Translation<T> {
  return problems.length > 0 ? { problems } : { value };
}

export function dataElement(object: RepositoryObject): Translation<DataElement> {
  const header = object.values.DD04V as Row | undefined;
  const name = field(header, 'ROLLNAME') || object.name;
  const problems: string[] = [];
  const refKind = field(header, 'REFKIND');
  const domain = field(header, 'DOMNAME');
  let type: DataElement['type'];
  if (refKind === 'R') {
    return { problems: [`${name} is a reference type, which is not written yet.`] };
  }
  if (domain !== '' && (refKind === 'D' || refKind === '')) {
    type = { kind: 'domain', domain };
  } else {
    const dataType = field(header, 'DATATYPE');
    if (dataType === '') return { problems: [`${name} has neither a domain nor a built-in type.`] };
    type = {
      kind: 'builtIn',
      dataType: dataTypeName(dataType),
      length: number(field(header, 'LENG')),
      decimals: number(field(header, 'DECIMALS')),
    };
  }
  checkNumbers(
    name,
    header,
    ['LENG', 'DECIMALS', 'SCRLEN1', 'SCRLEN2', 'SCRLEN3', 'HEADLEN'],
    problems,
  );
  const labels: Labels = {
    short: field(header, 'SCRTEXT_S'),
    shortLength: number(field(header, 'SCRLEN1')),
    medium: field(header, 'SCRTEXT_M'),
    mediumLength: number(field(header, 'SCRLEN2')),
    long: field(header, 'SCRTEXT_L'),
    longLength: number(field(header, 'SCRLEN3')),
    heading: field(header, 'REPTEXT'),
    headingLength: number(field(header, 'HEADLEN')),
  };
  // The system refuses a label longer than its declared length (spike SP-2); the files allow it.
  for (const [label, text, length] of [
    ['short', labels.short, labels.shortLength],
    ['medium', labels.medium, labels.mediumLength],
    ['long', labels.long, labels.longLength],
    ['heading', labels.heading, labels.headingLength],
  ] as const) {
    if (text.length > length) {
      problems.push(
        `${name}: the ${label} label "${text}" has ${text.length} characters; its declared length is ${length}.`,
      );
    }
  }
  return result(
    {
      name,
      description: field(header, 'DDTEXT'),
      type,
      labels,
      searchHelp: field(header, 'SHLPNAME'),
      searchHelpParameter: field(header, 'SHLPFIELD'),
      setGetParameter: field(header, 'MEMORYID'),
      defaultComponentName: field(header, 'DEFFDNAME'),
      changeDocument: field(header, 'LOGFLAG') === 'X',
      deactivateInputHistory: field(header, 'NOHISTORY') === 'X',
    },
    problems,
  );
}

/** The system keeps the low and high value of a fixed value in ten characters each. */
const FIXED_VALUE_LENGTH = 10;
const FIXED_VALUE_TEXT_LENGTH = 60;

export function domain(object: RepositoryObject): Translation<Domain> {
  const header = object.values.DD01V as Row | undefined;
  const name = field(header, 'DOMNAME') || object.name;
  const problems: string[] = [];
  const dataType = field(header, 'DATATYPE');
  if (dataType === '') problems.push(`${name} has no data type.`);
  checkNumbers(name, header, ['LENG', 'DECIMALS', 'OUTPUTLEN'], problems);
  const values = rows(object.values, 'DD07V_TAB', 'DD07V')
    .slice()
    .sort((a, b) => number(field(a, 'VALPOS')) - number(field(b, 'VALPOS')));
  const fixedValues = values.map((row) => ({
    low: field(row, 'DOMVALUE_L'),
    high: field(row, 'DOMVALUE_H'),
    description: field(row, 'DDTEXT'),
  }));
  for (const value of fixedValues) {
    if (value.low.length > FIXED_VALUE_LENGTH || value.high.length > FIXED_VALUE_LENGTH) {
      problems.push(
        `${name}: the fixed value "${value.low}" is longer than ${FIXED_VALUE_LENGTH} characters.`,
      );
    }
    if (value.description.length > FIXED_VALUE_TEXT_LENGTH) {
      problems.push(
        `${name}: the text of the fixed value "${value.low}" is longer than ${FIXED_VALUE_TEXT_LENGTH} characters.`,
      );
    }
  }
  return result(
    {
      name,
      description: field(header, 'DDTEXT'),
      dataType: dataTypeName(dataType),
      length: number(field(header, 'LENG')),
      decimals: number(field(header, 'DECIMALS')),
      outputLength: number(field(header, 'OUTPUTLEN')),
      conversionExit: field(header, 'CONVEXIT'),
      signed: field(header, 'SIGNFLAG') === 'X',
      lowercase: field(header, 'LOWERCASE') === 'X',
      valueTable: field(header, 'ENTITYTAB'),
      fixedValues,
    },
    problems,
  );
}

const MESSAGE_LENGTH = 73;

export function messageClass(object: RepositoryObject): Translation<MessageClass> {
  const header = object.values.T100A as Row | undefined;
  const name = field(header, 'ARBGB') || object.name;
  const language = field(header, 'MASTERLANG') || 'E';
  const problems: string[] = [];
  const all = rows(object.values, 'T100', 'T100');
  const messages = all
    .filter((row) => (field(row, 'SPRSL') || language) === language)
    .map((row) => ({ number: field(row, 'MSGNR').padStart(3, '0'), text: field(row, 'TEXT') }))
    .sort((a, b) => a.number.localeCompare(b.number));
  for (const message of messages) {
    if (!/^\d{3}$/.test(message.number))
      problems.push(`${name}: "${message.number}" is no message number.`);
    if (message.text.length > MESSAGE_LENGTH) {
      problems.push(
        `${name} ${message.number}: the text is longer than ${MESSAGE_LENGTH} characters.`,
      );
    }
  }
  const untranslated = [
    ...new Set(
      all.map((row) => field(row, 'SPRSL')).filter((code) => code !== '' && code !== language),
    ),
  ].sort();
  return result({ name, description: field(header, 'STEXT'), messages, untranslated }, problems);
}
