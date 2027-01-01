/**
 * Programs and includes, and the text elements of programs and classes: from abapGit's metadata to
 * what is written for them (requirements, D85).
 *
 * abapGit keeps an include as a program (`PROG`) whose properties say that it is one. It keeps the
 * text elements of a program or a class in the metadata file, as the system stores them: one list
 * of rows, whose field ID says what a row is.
 */
import type { RepositoryObject } from './repository.ts';

/** A numbered text of the source, such as `'Name'(001)`. */
export interface TextSymbol {
  /** Three characters, for example `001`. */
  readonly key: string;
  readonly text: string;
  /** How long a translation of it may be. */
  readonly length: number;
}

/** The label of a field of the selection screen. */
export interface SelectionText {
  /** The name of the parameter or select option, in upper case. */
  readonly name: string;
  /** Empty for a label that is taken from the dictionary. */
  readonly text: string;
  readonly fromDictionary: boolean;
}

/** The text elements of a program or a class in its original language. */
export interface TextElements {
  readonly symbols: readonly TextSymbol[];
  readonly selections: readonly SelectionText[];
  /** The header of the list, then those of its columns. Empty ones are left out at the end. */
  readonly headings: readonly string[];
}

export const NO_TEXTS: TextElements = { symbols: [], selections: [], headings: [] };

type Row = Readonly<Record<string, unknown>>;

const field = (row: Row | undefined, name: string): string =>
  typeof row?.[name] === 'string' ? (row[name] as string) : '';

const isRow = (value: unknown): value is Row => typeof value === 'object' && value !== null;

function textRows(object: RepositoryObject): Row[] {
  const pool = object.values.TPOOL;
  const items = isRow(pool) ? pool.item : undefined;
  if (items === undefined) return [];
  return (Array.isArray(items) ? items : [items]).filter(isRow);
}

/** The title of a program, which is its description. */
export const programTitle = (values: Readonly<Record<string, unknown>>): string | null => {
  const rows = textRows({ values } as RepositoryObject);
  return (
    field(
      rows.find((row) => field(row, 'ID') === 'R'),
      'ENTRY',
    ).trim() || null
  );
};

/** The text elements in the metadata file of an object; empty where it has none. */
export function textElements(object: RepositoryObject): TextElements {
  const symbols: TextSymbol[] = [];
  const selections: SelectionText[] = [];
  const headings: string[] = [];
  for (const row of textRows(object)) {
    const key = field(row, 'KEY').trim().toUpperCase();
    const text = field(row, 'ENTRY').trimEnd();
    switch (field(row, 'ID')) {
      case 'I':
        symbols.push({
          key,
          text,
          length: Number.parseInt(field(row, 'LENGTH').trim() || '0', 10) || text.length,
        });
        break;
      case 'S': {
        // abapGit keeps the first eight characters of the stored text apart. Their first one
        // says whether the label comes from the dictionary.
        const fromDictionary = field(row, 'SPLIT').startsWith('D');
        selections.push({ name: key, text: fromDictionary ? '' : text.trim(), fromDictionary });
        break;
      }
      case 'T':
        headings[0] = text;
        break;
      case 'H':
        headings[Number.parseInt(key, 10) || 1] = text;
        break;
    }
  }
  return tidyTexts({ symbols, selections, headings: Array.from(headings, (text) => text ?? '') });
}

/** Text elements in a fixed order, without those that say nothing. */
export function tidyTexts(texts: TextElements): TextElements {
  const headings = [...texts.headings];
  while (headings.length > 0 && headings.at(-1) === '') headings.pop();
  const by = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return {
    symbols: [...texts.symbols].sort((a, b) => by(a.key, b.key)),
    selections: texts.selections
      .filter((selection) => selection.fromDictionary || selection.text !== '')
      .sort((a, b) => by(a.name, b.name)),
    headings,
  };
}

/** Whether an object of the type `PROG` is an include. */
export const isInclude = (object: RepositoryObject): boolean =>
  object.type === 'PROG' && field(object.values.PROGDIR as Row | undefined, 'SUBC') === 'I';

/** What the properties of a program say that the system sets by itself. */
const PROPERTIES_OF_COURSE = new Set([
  'NAME',
  'SUBC',
  'RSTAT',
  'FIXPT',
  'UCCHECK',
  'VARCL',
  'DBAPL',
]);

const KINDS: Readonly<Record<string, string>> = {
  M: 'a module pool',
  S: 'a subroutine pool',
  F: 'a function group',
  J: 'an interface pool',
  K: 'a class pool',
  T: 'a type pool',
};

/** The parts of the metadata that cannot be written, by the name abapGit gives them. */
const NOT_WRITTEN: readonly (readonly [string, string])[] = [
  ['DYNPROS', 'screens'],
  ['CUA', 'a GUI status'],
  ['VARIS', 'variants'],
];

/** Whether a value of the metadata holds anything. */
export const holds = (value: unknown): boolean => {
  if (typeof value === 'string') return !/^[\s0]*$/.test(value);
  if (Array.isArray(value)) return value.some(holds);
  return isRow(value) && Object.values(value).some(holds);
};

/** A value without its empty parts and in a fixed order, to compare two of them. */
const plain = (value: unknown): string =>
  JSON.stringify(value, (_key, entry: unknown) =>
    isRow(entry) && !Array.isArray(entry)
      ? Object.fromEntries(
          Object.entries(entry)
            .filter(([, each]) => holds(each))
            .sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : entry,
  ) ?? '';

/** The screens, GUI statuses and variants a change brings or touches, which cannot be written. */
export function notWrittenOfScreens(
  label: string,
  object: RepositoryObject,
  previous: RepositoryObject | undefined,
): string[] {
  const problems: string[] = [];
  for (const [name, said] of NOT_WRITTEN) {
    const now = object.values[name];
    const was = previous?.values[name];
    if ((!holds(now) && !holds(was)) || plain(now) === plain(was)) continue;
    problems.push(
      `${label}: the change ${previous === undefined ? 'brings' : 'touches'} ${said} (${name}), which cannot be written yet.`,
    );
  }
  return problems;
}

/**
 * What a change does to a program that cannot be written: screens, a GUI status, variants, and
 * properties beside its source. What the files held before already, and hold unchanged, is fine:
 * the system keeps it.
 *
 * @param previous The program as the change found it; nothing for a new one.
 */
export function notWrittenOfProgram(
  object: RepositoryObject,
  previous: RepositoryObject | undefined,
): string[] {
  const label = `PROG ${object.name}`;
  const problems = notWrittenOfScreens(label, object, previous);
  const properties = (object.values.PROGDIR ?? {}) as Row;
  const before = (previous?.values.PROGDIR ?? {}) as Row;
  const kind = field(properties, 'SUBC') || '1';
  if (previous !== undefined) {
    const was = field(before, 'SUBC') || '1';
    if (was !== kind) {
      problems.push(
        `${label}: the change makes another kind of program of it (${was} to ${kind}).`,
      );
    }
  } else if (kind !== '1' && kind !== 'I') {
    problems.push(
      `${label} is ${KINDS[kind] ?? `a program of the kind ${kind}`}; only reports and includes can be created.`,
    );
  }
  for (const name of new Set([...Object.keys(properties), ...Object.keys(before)])) {
    if (PROPERTIES_OF_COURSE.has(name) || field(properties, name) === field(before, name)) continue;
    problems.push(
      `${label}: the property ${name} is ${previous === undefined ? 'set' : 'changed'} in the files and cannot be written yet.`,
    );
  }
  return problems;
}
