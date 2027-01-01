/**
 * Function groups: from abapGit's files to the parts that are written for them (requirements,
 * D85).
 *
 * abapGit keeps a group as its includes, its function modules, and the main program. The modules
 * carry their interface twice: as a comment in the source, and as values in the metadata, which
 * count. The development interface takes the interface as a statement at the head of the source
 * instead. So the statement is made from the values, and the comment is left out.
 *
 * The main program is not written: the system keeps its list of includes itself when an include
 * is created or deleted (seen on A4H, as
 * are the forms of a parameter below).
 */
import { decodeName } from './files.ts';
import { holds, notWrittenOfScreens, type TextElements, textElements } from './programs.ts';
import { type RepositoryObject, readValues, type SourcePart } from './repository.ts';

/** How a function module is called, which the system takes only when it creates the module. */
export interface ModuleProperties {
  readonly description: string;
  readonly processing: 'normal' | 'rfc' | 'update';
  /** For an update module. */
  readonly updateKind?: 'startImmediate' | 'immediateStartNoRestart' | 'startDelayed';
}

/** A part of a function group, named as in `Include`. */
export interface GroupPart {
  readonly include: `include ${string}` | `module ${string}`;
  readonly source: string;
  readonly module?: ModuleProperties;
}

type Row = Readonly<Record<string, unknown>>;

const isRow = (value: unknown): value is Row => typeof value === 'object' && value !== null;
const field = (row: unknown, name: string): string => {
  const value = isRow(row) ? row[name] : undefined;
  return typeof value === 'string' ? value.trim() : '';
};
/** The rows of a table in the metadata, below the name of their structure. */
const rows = (container: unknown, name: string): Row[] => {
  const content = isRow(container) ? container[name] : undefined;
  return content === undefined ? [] : (Array.isArray(content) ? content : [content]).filter(isRow);
};

/** A name of a program of the group, with the prefix after its namespace. */
function programOf(group: string, prefix: string): string {
  const slash = group.lastIndexOf('/');
  return `${group.slice(0, slash + 1)}${prefix}${group.slice(slash + 1)}`;
}

/** The main program of a group: `SAPLZPROMO` of `ZPROMO`. */
export const mainProgramOf = (group: string): string => programOf(group, 'SAPL');

/** The function group a program belongs to by its name, or nothing. */
export function groupOfProgram(program: string): string | undefined {
  const match = /^(\/[^/]+\/)?(?:SAPL(.+)|L(.+).{3})$/.exec(program.toUpperCase());
  const name = match?.[2] ?? match?.[3];
  // Only the names of a customer's or a partner's groups: others begin with an L by chance.
  return name !== undefined && (match?.[1] || /^[ZY$]/.test(name))
    ? `${match?.[1] ?? ''}${name}`
    : undefined;
}

/** The includes with the code of the modules, which the system writes itself. */
export const isGeneratedInclude = (name: string): boolean => /(?:\$..|[UV]\d\d|UXX)$/i.test(name);

/** Upper case and single blanks, except within quotation marks. */
const plainLine = (line: string): string =>
  line
    .trim()
    .split(/('(?:[^']|'')*'|`(?:[^`]|``)*`)/)
    .map((piece, index) => (index % 2 === 1 ? piece : piece.toUpperCase().replace(/\s+/g, ' ')))
    .join('');

/** Where the first statement of a source ends: the place of its full stop, or -1. */
function endOfStatement(source: string): number {
  let quote = '';
  let atStart = true;
  for (let at = 0; at < source.length; at += 1) {
    const character = source[at] as string;
    if (character === '\n') {
      quote = '';
      atStart = true;
      continue;
    }
    if (quote !== '') {
      if (character === quote) quote = '';
    } else if (character === '"' || (atStart && character === '*')) {
      const end = source.indexOf('\n', at);
      if (end < 0) return -1;
      at = end - 1;
    } else if (character === "'" || character === '`') quote = character;
    else if (character === '.' && !/\w/.test(source[at + 1] ?? '')) return at;
    atStart = false;
  }
  return -1;
}

/** A source without the comment that repeats the interface, and without empty lines around it. */
const bodyOf = (source: string): string =>
  source
    .replace(/^[^\n]*\n?/, '')
    .replace(/^(?:[ \t]*(?:\*".*)?(?:\n|$))*/, '')
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/\n+$/, '');

/**
 * The source of a function module in one form, whoever wrote it: the statement with its interface
 * in upper case, an empty line, and the code as it is.
 */
export function moduleInOneForm(source: string): string {
  const text = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const end = endOfStatement(text);
  if (end < 0) return text;
  const lines = text
    .slice(0, end)
    .split('\n')
    .filter((line) => !/^\s*(?:"|$)/.test(line) && !line.startsWith('*'))
    .map((line) =>
      plainLine(line)
        .replace(/^!/, '')
        .replace(/^REFERENCE\(([^)]+)\)/, '$1'),
    );
  const sections = /^(?:IMPORTING|EXPORTING|CHANGING|TABLES|EXCEPTIONS|RAISING)$/;
  const statement = lines
    .map((line, index) => (index === 0 ? line : `${sections.test(line) ? '  ' : '    '}${line}`))
    .join('\n');
  return `${statement}.\n\n${bodyOf(text.slice(end + 1))}\n`;
}

/** A parameter of a module as the development interface writes it. */
function parameter(row: Row, table: boolean, problems: string[], label: string): string {
  const name = field(row, 'PARAMETER').toUpperCase();
  const like = field(row, 'DBFIELD') || field(row, 'DBSTRUCT');
  const typed = field(row, 'TYP');
  if (field(row, 'LINE_OF') || field(row, 'TABLE_OF')) {
    problems.push(
      `${label}: the parameter ${name} is typed with LINE OF or TABLE OF, which cannot be written yet.`,
    );
  }
  const type = like
    ? `LIKE ${like}`
    : field(row, 'CLASS') || field(row, 'REF_CLASS')
      ? `TYPE REF TO ${typed}`
      : `TYPE ${typed || (table ? 'STANDARD TABLE' : 'ANY')}`;
  const preset = field(row, 'DEFAULT');
  return [
    table || field(row, 'REFERENCE') ? name : `VALUE(${name})`,
    type,
    preset ? `DEFAULT ${preset}` : field(row, 'OPTIONAL') ? 'OPTIONAL' : '',
    like || typed ? '' : '##ADT_PARAMETER_UNTYPED',
  ]
    .filter((piece) => piece !== '')
    .join(' ');
}

const UPDATE_KINDS: Readonly<Record<string, ModuleProperties['updateKind']>> = {
  '1': 'startImmediate',
  '2': 'startDelayed',
  '3': 'immediateStartNoRestart',
};

const functionsOf = (object: RepositoryObject): Row[] => rows(object.values.FUNCTIONS, 'item');
const nameOf = (row: Row): string => field(row, 'FUNCNAME').toUpperCase();
const isScreen = (part: SourcePart): boolean => /^screen_\d+$/i.test(part.part);

/** One module as it is written. */
function moduleOf(row: Row, code: string, problems: string[], label: string): GroupPart {
  const section = (keyword: string, lines: string[]) =>
    lines.length === 0 ? [] : [keyword, ...lines];
  const parameters = (container: string, structure: string) =>
    rows(row[container], structure).map((each) =>
      parameter(each, container === 'TABLES', problems, label),
    );
  const exceptions = rows(row.EXCEPTION, 'RSEXC').map((each) => {
    const name = field(each, 'EXCEPTION');
    return field(each, 'IS_RESUMABLE') ? `RESUMABLE(${name})` : name;
  });
  const source = code.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const end = endOfStatement(source);
  const head = source.slice(0, Math.max(end, 0));
  if (end < 0 || !/^\s*function\s+\S+\s*$/i.test(head)) {
    problems.push(
      `${label}: its source does not begin with "FUNCTION ${nameOf(row)}." as abapGit writes it.`,
    );
  }
  const statement = [
    `FUNCTION ${nameOf(row)}`,
    ...section('IMPORTING', parameters('IMPORT', 'RSIMP')),
    ...section('EXPORTING', parameters('EXPORT', 'RSEXP')),
    ...section('CHANGING', parameters('CHANGING', 'RSCHA')),
    ...section('TABLES', parameters('TABLES', 'RSTBL')),
    ...section(field(row, 'EXCEPTION_CLASSES') ? 'RAISING' : 'EXCEPTIONS', exceptions),
  ].join('\n');
  const update = field(row, 'UPDATE_TASK');
  const updateKind = UPDATE_KINDS[update];
  if (update !== '' && updateKind === undefined) {
    problems.push(`${label} is an update module of the kind ${update}, which is not known.`);
  }
  return {
    include: `module ${nameOf(row)}`,
    source: moduleInOneForm(`${statement}.${source.slice(end + 1)}`),
    module: {
      description: field(row, 'SHORT_TEXT') || nameOf(row),
      processing: updateKind ? 'update' : field(row, 'REMOTE_CALL') === 'R' ? 'rfc' : 'normal',
      ...(updateKind ? { updateKind } : {}),
    },
  };
}

/** The includes and modules of a group, in the order they are written. */
export function groupParts(object: RepositoryObject, problems: string[]): GroupPart[] {
  const label = `FUGR ${object.name}`;
  const main = mainProgramOf(object.name);
  const modules = new Map(functionsOf(object).map((row) => [nameOf(row), row]));
  const code = new Map<string, string>();
  const includes: GroupPart[] = [];
  for (const part of object.sources) {
    const name = decodeName(part.part);
    if (!part.path.endsWith('.abap') || name === main || isScreen(part)) continue;
    if (modules.has(name)) {
      code.set(name, part.content);
    } else if (!name.startsWith(programOf(object.name, 'L'))) {
      problems.push(
        `${label}: ${part.path} is no function module of the group, and no include named for it.`,
      );
    } else if (!isGeneratedInclude(name)) {
      includes.push({
        include: `include ${name}`,
        source: part.content.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n'),
      });
    }
  }
  const written: GroupPart[] = [];
  for (const [name, row] of modules) {
    const source = code.get(name);
    if (source === undefined) problems.push(`${label}: the function module ${name} has no source.`);
    else written.push(moduleOf(row, source, problems, `${label}, function module ${name}`));
  }
  return [...includes, ...written];
}

/** The text elements of a group, which abapGit keeps with its main program. */
export function groupTexts(object: RepositoryObject): TextElements {
  const main = mainProgramOf(object.name);
  const file = object.sources.find(
    (part) => part.path.endsWith('.xml') && decodeName(part.part) === main,
  );
  return textElements({ ...object, values: file ? readValues(file.content) : {} });
}

/** What the main program of a group holds besides its includes. */
function mainProgram(object: RepositoryObject | undefined): { includes: string[]; code: string[] } {
  const main = object && mainProgramOf(object.name);
  const source = object?.sources.find(
    (part) => part.path.endsWith('.abap') && decodeName(part.part) === main,
  );
  const includes: string[] = [];
  const code: string[] = [];
  for (const line of (source?.content ?? '').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (/^\s*(?:"|$)/.test(line) || line.startsWith('*')) continue;
    const include = /^\s*include\s+(\S+)\s*\.\s*(?:".*)?$/i.exec(line)?.[1];
    if (include) includes.push(include.toUpperCase());
    else code.push(line.trim());
  }
  return { includes, code };
}

/**
 * What a change does to a function group that cannot be written: screens, a GUI status, variants,
 * code in the main program, and how an existing module is called.
 *
 * @param previous The group as the change found it; nothing for a new one.
 */
export function notWrittenOfGroup(
  object: RepositoryObject,
  previous: RepositoryObject | undefined,
): { problems: string[]; notes: string[] } {
  const label = `FUGR ${object.name}`;
  const notes: string[] = [];
  const problems = notWrittenOfScreens(label, object, previous);
  const screens = (of: RepositoryObject | undefined) =>
    (of?.sources ?? [])
      .filter(isScreen)
      .map((part) => `${part.part} ${part.content.trim()}`)
      .join('\n');
  if (screens(object) !== screens(previous) && !problems.some((said) => said.includes('DYNPRO'))) {
    problems.push(
      `${label}: the change touches the flow logic of a screen, which cannot be written yet.`,
    );
  }
  const main = mainProgram(object);
  if (main.code.join('\n') !== mainProgram(previous).code.join('\n')) {
    problems.push(
      `${label}: the change touches the code of the main program ${mainProgramOf(object.name)}. The system writes that program itself; put the code into an include of the group.`,
    );
  }
  const had = new Set(previous ? groupParts(previous, []).map((part) => part.include) : []);
  for (const part of groupParts(object, [])) {
    const [kind, name = ''] = part.include.split(' ');
    if (kind !== 'include' || had.has(part.include) || main.includes.includes(name)) continue;
    problems.push(
      `${label}: the new include ${name} is not named in the main program. The system names every new include there, so one that belongs inside another include cannot be created yet.`,
    );
  }
  const before = new Map((previous ? functionsOf(previous) : []).map((row) => [nameOf(row), row]));
  for (const row of functionsOf(object)) {
    const was = before.get(nameOf(row));
    for (const name of ['REMOTE_CALL', 'UPDATE_TASK'] as const) {
      if (was && field(row, name) !== field(was, name)) {
        problems.push(
          `${label}: the change makes another kind of module of ${nameOf(row)} (${name}), which the system takes only when a module is created.`,
        );
      }
    }
    for (const name of ['GLOBAL_FLAG', 'REMOTE_BASXML', 'RFCSCOPE', 'RFCVERS']) {
      if (field(row, name) === field(was, name) || !holds(row[name] ?? was?.[name])) continue;
      problems.push(
        `${label}: the property ${name} of the module ${nameOf(row)} is ${was ? 'changed' : 'set'} in the files and cannot be written yet.`,
      );
    }
    if (was && field(row, 'SHORT_TEXT') !== field(was, 'SHORT_TEXT')) {
      notes.push(`${label}: the short text of the module ${nameOf(row)} is not changed yet.`);
    }
    if (JSON.stringify(row.DOCUMENTATION) !== JSON.stringify(was?.DOCUMENTATION)) {
      notes.push(
        `${label}: the short texts of the parameters of ${nameOf(row)} are in the files and are not written.`,
      );
    }
  }
  return { problems, notes };
}
