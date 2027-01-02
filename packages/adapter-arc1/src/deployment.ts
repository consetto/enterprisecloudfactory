/**
 * An SAP ABAP system as a deployment of ECF writes to it and checks in it, through ARC-1
 * (architecture, section 7.5 and AD-13).
 *
 * ECF calls ARC-1's server with a key of its own for deployment. ARC-1 holds the credentials of
 * the SAP system and limits that key to the packages of the project; the limit is set there and
 * not here, so that nothing ECF sends can widen it. This key is not the one agents read with:
 * an agent step never gets a session of this kind.
 *
 * Each operation of the port is one or two calls of ARC-1's tools. What ARC-1 answers as JSON is
 * read as JSON. Where it answers in sentences only, as for an activation, ECF relies on whether
 * the call failed and reads the state of the objects afterwards; the sentences are passed on as
 * what the system said.
 */
import { createHash } from 'node:crypto';
import type {
  AbapSession,
  AbapSystemPort,
  ActivationOutcome,
  CheckResult,
  DeployObject,
  Finding,
  ObjectRef,
  ObjectState,
  Outcome,
  PackageSettings,
  Part,
  PartState,
  RequestOutcome,
  Severity,
  SourcePart,
  TableSettings,
  TransportRequest,
  UnitTestResult,
  UsersOutcome,
  ValueDefinition,
  WriteOptions,
} from '@ecf/abap-deploy';
import {
  isGeneratedInclude,
  type LockObject,
  readFilter,
  STRUCTURED_TYPES,
  showFilter,
  sizeOf,
  type TextElements,
  tidyTexts,
} from '@ecf/abapgit';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  type Arc1Connection,
  checkConnection,
  connect,
  keyRefused,
  lostConnection,
  NO_ANSWER_SAID,
  reasonOf,
  refusalOf,
  saysNoAnswer,
  saysNotFound,
  whenTaken,
} from './connection.ts';
import { readDocument, writeDocument } from './documents.ts';
import { comparable, DEFINITION_TYPES, partArguments } from './parts.ts';

/**
 * The tools of ARC-1 a deployment uses. Packages are created with `SAPManage`. `SAPTransport`
 * says whether a package records changes and which request holds an object, and creates requests.
 */
export const DEPLOYMENT_TOOLS: readonly string[] = [
  'SAPSearch',
  'SAPRead',
  'SAPWrite',
  'SAPActivate',
  'SAPDiagnose',
  'SAPNavigate',
  'SAPTransport',
  'SAPManage',
];

/** A deployment can run without creating packages. */
const OPTIONAL_TOOLS = new Set(['SAPManage']);

const READ_TIMEOUT_MS = 120_000;
const WRITE_TIMEOUT_MS = 300_000;
const CHECK_TIMEOUT_MS = 900_000;

/** How much of what the system said is kept, in characters. */
const MESSAGE_LENGTH = 2_000;

const PARTS: readonly Part[] = ['main', 'definitions', 'implementations', 'macros', 'testclasses'];

/** Objects that are written as source, and whose stored source ARC-1 gives a hash of. */
const SOURCE_TYPES = new Set([
  'CLAS',
  'INTF',
  'PROG',
  'DDLS',
  'DCLS',
  'DDLX',
  'BDEF',
  'SRVD',
  'TABL',
]);

/**
 * The types ARC-1's syntax check of several objects takes. Its description of the tool lists
 * more; the server refuses them (seen with ARC-1 1.11.0).
 */
const SYNTAX_TYPES = new Set(['CLAS', 'INTF', 'PROG', 'DDLS']);
const SYNTAX_BATCH = 20;

type Json = Readonly<Record<string, unknown>>;

const text = (row: Json | undefined, name: string): string =>
  typeof row?.[name] === 'string' ? (row[name] as string) : '';
const number = (row: Json | undefined, name: string): number =>
  Number.parseInt(String(row?.[name] ?? '0') || '0', 10) || 0;
const flag = (row: Json | undefined, name: string): boolean =>
  row?.[name] === true || row?.[name] === 'true';
const list = (value: unknown): Json[] => (Array.isArray(value) ? (value as Json[]) : []);
/** The type of an object as abapGit and the transport requests name it: an include is a `PROG`. */
const mainType = (type: string) => {
  const main = (type.split('/')[0] ?? type).toUpperCase();
  return main === 'INCL' ? 'PROG' : main;
};

/** The name of the function group an address of the system lies in, or nothing. */
const groupOf = (uri: string): string | undefined => {
  const name = /\/functions\/groups\/([^/#?]+)/.exec(uri)?.[1];
  return name === undefined ? undefined : decodeURIComponent(name).toUpperCase();
};

/**
 * What ARC-1 answered, as JSON.
 *
 * @throws When the answer is no JSON: ECF then does not know what the system holds.
 */
export function jsonOf(answer: string): unknown {
  const body = answer.replace(/^\[cached[^\]]*\]\n?/, '').trim();
  for (const candidate of [body, body.split('\n\n')[0] ?? '']) {
    try {
      return JSON.parse(candidate);
    } catch {
      // The next form.
    }
  }
  throw new Error('ARC-1 answered in a form ECF does not know.');
}

const said = (answer: string) => answer.trim().slice(0, MESSAGE_LENGTH);

/** What ARC-1 said to a call it refused: that the system gave no answer comes first, in words. */
const refused = (answer: string) =>
  saysNoAnswer(answer) ? `${NO_ANSWER_SAID} ARC-1 said: ${said(answer)}` : said(answer);

/** The part of an object a position in ARC-1's answer points into. */
function partOf(uri: unknown): Part | undefined {
  if (typeof uri !== 'string') return undefined;
  if (/\/source\/main(\b|$)/.test(uri)) return 'main';
  const include = /\/includes\/([a-z]+)/.exec(uri)?.[1];
  return PARTS.find((part) => part === include);
}

const severityOf = (value: unknown): Severity =>
  value === 'error' || value === 'warning' ? value : 'info';

function valuesOf(ref: ObjectRef, row: Json): ValueDefinition {
  const description = text(row, 'description');
  if (ref.type === 'DTEL') {
    return {
      kind: 'dataElement',
      value: {
        name: ref.name,
        description,
        type:
          text(row, 'typeKind') === 'domain'
            ? { kind: 'domain', domain: text(row, 'typeName') }
            : {
                kind: 'builtIn',
                dataType: text(row, 'dataType'),
                length: number(row, 'length'),
                decimals: number(row, 'decimals'),
              },
        labels: {
          short: text(row, 'shortLabel'),
          shortLength: number(row, 'shortLength'),
          medium: text(row, 'mediumLabel'),
          mediumLength: number(row, 'mediumLength'),
          long: text(row, 'longLabel'),
          longLength: number(row, 'longLength'),
          heading: text(row, 'headingLabel'),
          headingLength: number(row, 'headingLength'),
        },
        searchHelp: text(row, 'searchHelp'),
        searchHelpParameter: text(row, 'searchHelpParameter'),
        setGetParameter: text(row, 'setGetParameter'),
        defaultComponentName: text(row, 'defaultComponentName'),
        changeDocument: flag(row, 'changeDocument'),
        deactivateInputHistory: flag(row, 'deactivateInputHistory'),
      },
    };
  }
  if (ref.type === 'DOMA') {
    return {
      kind: 'domain',
      value: {
        name: ref.name,
        description,
        dataType: text(row, 'dataType'),
        length: number(row, 'length'),
        decimals: number(row, 'decimals'),
        outputLength: number(row, 'outputLength'),
        conversionExit: text(row, 'conversionExit'),
        signed: flag(row, 'signExists'),
        lowercase: flag(row, 'lowercase'),
        valueTable: text(row, 'valueTable'),
        fixedValues: list(row.fixedValues).map((value) => ({
          low: text(value, 'low'),
          high: text(value, 'high'),
          description: text(value, 'description'),
        })),
      },
    };
  }
  if (ref.type === 'MSAG') {
    return {
      kind: 'messageClass',
      value: {
        name: ref.name,
        description,
        messages: list(row.messages).map((message) => ({
          number: text(message, 'number').padStart(3, '0'),
          text: text(message, 'shortText'),
        })),
        untranslated: [],
      },
    };
  }
  if (ref.type === 'TTYP') {
    const rowType = text(row, 'rowType');
    const builtIn = text(row, 'rowTypeKind') === 'predefinedAbapType';
    return {
      kind: 'tableType',
      value: {
        name: ref.name,
        description,
        rowType,
        builtIn,
        ...(builtIn
          ? sizeOf(rowType, number(row, 'rowTypeLength'), number(row, 'rowTypeDecimals'))
          : { length: 0, decimals: 0 }),
        plain: flag(row, 'plainStandardTable'),
      },
    };
  }
  if (ref.type === 'ENQU') {
    const primary = row.primaryTable as Json | undefined;
    return {
      kind: 'lockObject',
      value: {
        name: ref.name,
        description,
        remote: flag(row, 'allowRFC'),
        tables: [...(primary ? [primary] : []), ...list(row.secondaryTables)].map((table) => ({
          table: text(table, 'tableName'),
          mode: text(table, 'lockMode'),
        })),
        parameters: list(row.lockParameters)
          .filter((parameter) => flag(parameter, 'parameterWanted'))
          .map((parameter) => ({
            name: text(parameter, 'parameterName'),
            table: text(parameter, 'tableName'),
            field: text(parameter, 'fieldName'),
          })),
      },
    };
  }
  if (ref.type === 'ENHO') {
    const implementations = list(row.badiImplementations);
    return {
      kind: 'enhancement',
      value: {
        name: ref.name,
        description,
        spot: text(implementations[0], 'enhancementSpot'),
        implementations: implementations.map((entry) => ({
          name: text(entry, 'name'),
          text: text(entry, 'shortText'),
          badi: text(entry, 'badiDefinition'),
          class: text(entry, 'implementingClass'),
          active: flag(entry, 'active'),
          isDefault: flag(entry, 'default'),
          filter: readFilter(text(entry, 'filter')),
        })),
      },
    };
  }
  if (STRUCTURED_TYPES.includes(ref.type)) {
    // A maintenance object is given as its content alone, the others with their properties.
    const content = (ref.type === 'SMBC' ? row : (row.source as Json | undefined)) ?? {};
    return {
      kind: 'structured',
      value: {
        type: ref.type,
        name: ref.name,
        description: text(content.header as Json | undefined, 'description') || description,
        content,
      },
    };
  }
  return {
    kind: 'serviceBinding',
    value: {
      type: 'SRVB',
      name: ref.name,
      description,
      odataVersion: text(row, 'odataVersion') === 'V4' ? 'V4' : 'V2',
      category: text(row, 'bindingCategory').toUpperCase() === 'UI' ? 'ui' : 'webApi',
      serviceName: text(row, 'serviceName'),
      serviceVersion: text(row, 'serviceVersion'),
      serviceDefinition: text(row, 'serviceDefinition'),
      published: flag(row, 'published'),
    },
  };
}

/** The parts of the text elements as ARC-1 names them, each written as a whole. */
const TEXT_PARTS = ['symbols', 'selections', 'headings'] as const;
type TextPart = (typeof TEXT_PARTS)[number];

/** The system lists four headings for columns, also where nobody wrote one. */
const COLUMN_HEADINGS = 4;

/** One part of the text elements in the form the development interface takes. */
export function textPartSource(texts: TextElements, part: TextPart): string {
  if (part === 'symbols') {
    return texts.symbols
      .map((symbol) => `@MaxLength:${symbol.length}\n${symbol.key}=${symbol.text}\n`)
      .join('\n');
  }
  if (part === 'selections') {
    return texts.selections
      .map((selection) =>
        selection.fromDictionary
          ? `@DDICReference\n${selection.name}=\n`
          : `${selection.name}=${selection.text}\n`,
      )
      .join('\n');
  }
  const columns = Math.max(COLUMN_HEADINGS, texts.headings.length - 1);
  return `listHeader=${texts.headings[0] ?? ''}\n\n${Array.from(
    { length: columns },
    (_, index) => `columnHeader_${index + 1}=${texts.headings[index + 1] ?? ''}\n`,
  ).join('')}`;
}

/** Reads one part of the text elements from the form the development interface gives. */
export function readTextPart(part: TextPart, source: string): Partial<TextElements> {
  const symbols: TextElements['symbols'][number][] = [];
  const selections: TextElements['selections'][number][] = [];
  const headings: string[] = [];
  let marks: string[] = [];
  for (const line of source.replace(/\r\n?/g, '\n').split('\n')) {
    if (line.startsWith('@')) {
      marks.push(line);
      continue;
    }
    const at = line.indexOf('=');
    if (at < 0) continue;
    const key = line.slice(0, at).trim().toUpperCase();
    const text = line.slice(at + 1).trimEnd();
    if (part === 'symbols') {
      const length = marks.map((mark) => /^@MaxLength:\s*(\d+)/i.exec(mark)?.[1]).find(Boolean);
      symbols.push({ key, text, length: Number(length ?? text.length) });
    } else if (part === 'selections') {
      const fromDictionary = marks.some((mark) => /^@DDICReference/i.test(mark));
      // `?...` is what the system shows for a field nobody wrote a label for.
      if (fromDictionary || !text.startsWith('?...')) {
        selections.push({ name: key, text: fromDictionary ? '' : text.trim(), fromDictionary });
      }
    } else if (key === 'LISTHEADER') headings[0] = text;
    else {
      const column = /^COLUMNHEADER_(\d+)$/.exec(key)?.[1];
      if (column) headings[Number(column)] = text;
    }
    marks = [];
  }
  if (part === 'symbols') return { symbols };
  if (part === 'selections') return { selections };
  return { headings: Array.from(headings, (text) => text ?? '') };
}

/** The values of an object as `SAPWrite` takes them. */
function valueArguments(definition: ValueDefinition): Record<string, unknown> {
  switch (definition.kind) {
    case 'dataElement': {
      const { value } = definition;
      return {
        ...(value.type.kind === 'domain'
          ? { typeKind: 'domain', typeName: value.type.domain }
          : {
              typeKind: 'predefinedAbapType',
              dataType: value.type.dataType,
              length: value.type.length,
              decimals: value.type.decimals,
            }),
        shortLabel: value.labels.short,
        shortLength: value.labels.shortLength,
        mediumLabel: value.labels.medium,
        mediumLength: value.labels.mediumLength,
        longLabel: value.labels.long,
        longLength: value.labels.longLength,
        headingLabel: value.labels.heading,
        headingLength: value.labels.headingLength,
        searchHelp: value.searchHelp,
        searchHelpParameter: value.searchHelpParameter,
        setGetParameter: value.setGetParameter,
        defaultComponentName: value.defaultComponentName,
        changeDocument: value.changeDocument,
        deactivateInputHistory: value.deactivateInputHistory,
      };
    }
    case 'domain': {
      const { value } = definition;
      return {
        dataType: value.dataType,
        length: value.length,
        decimals: value.decimals,
        outputLength: value.outputLength,
        conversionExit: value.conversionExit,
        signExists: value.signed,
        lowercase: value.lowercase,
        valueTable: value.valueTable,
        fixedValues: value.fixedValues.map((fixed) => ({
          low: fixed.low,
          ...(fixed.high === '' ? {} : { high: fixed.high }),
          description: fixed.description,
        })),
      };
    }
    case 'messageClass':
      return {
        messages: definition.value.messages.map((message) => ({
          number: message.number,
          shortText: message.text,
        })),
      };
    case 'serviceBinding': {
      const { value } = definition;
      return {
        serviceDefinition: value.serviceDefinition,
        odataVersion: value.odataVersion,
        category: value.category === 'ui' ? '0' : '1',
        version: value.serviceVersion,
      };
    }
    case 'tableType': {
      const { value } = definition;
      return {
        rowType: value.rowType,
        rowTypeKind: value.builtIn ? 'builtin' : 'structure',
        ...(value.length > 0
          ? { rowTypeLength: value.length, rowTypeDecimals: value.decimals }
          : {}),
      };
    }
    case 'lockObject':
      return { source: lockSource(definition.value) };
    case 'enhancement': {
      const { value } = definition;
      return {
        source: JSON.stringify({
          enhancementSpot: value.spot,
          badiImplementations: value.implementations.map((entry) => ({
            name: entry.name,
            shortText: entry.text,
            badiDefinition: entry.badi,
            implementingClass: entry.class,
            active: entry.active,
            default: entry.isDefault,
            filter: entry.filter === null ? '' : showFilter(entry.filter),
          })),
        }),
      };
    }
    case 'document':
      // Which nodes there are is known when there is a document. `writeValues` gives the texts.
      return { source: 'To be written.\n' };
    case 'structured':
      return { source: JSON.stringify(definition.value.content) };
  }
}

/** @param left Key fields that are to be no parameter, as the system proposes them. */
function lockSource(value: LockObject, left: LockObject['parameters'] = []): string {
  const [primary, ...secondary] = value.tables.map((entry) => ({
    tableName: entry.table,
    lockMode: entry.mode,
  }));
  const parameter = (parameterWanted: boolean) => (entry: LockObject['parameters'][number]) => ({
    parameterName: entry.name,
    tableName: entry.table,
    fieldName: entry.field,
    parameterWanted,
  });
  return JSON.stringify({
    primaryTable: primary,
    secondaryTables: secondary,
    allowRFC: value.remote,
    lockParameters: [...value.parameters.map(parameter(true)), ...left.map(parameter(false))],
  });
}

/** How a call is made. A call that changes the system is neither ended nor made again. */
interface How {
  /**
   * Whether the call ends with the signal of the session. For checks only: they take long and
   * change nothing. A call that reads or writes is never ended from outside, because a
   * deployment that is told to stop still has to take back what it wrote.
   */
  readonly stops?: boolean;
  /**
   * Whether the call is made once more, on a new connection, when the connection was lost.
   * For calls that only read: a change that did not return may have arrived.
   */
  readonly again?: boolean;
}

const READS: How = { again: true };
const CHECKS: How = { again: true, stops: true };

class Arc1Session implements AbapSession {
  private client: Client;
  private readonly connection: Arc1Connection;
  private readonly offered: ReadonlySet<string>;
  private readonly signal: AbortSignal | undefined;
  /** Which programs are includes, as far as the system was asked: ARC-1 wants to be told. */
  private readonly includes = new Map<string, boolean>();
  /** ARC-1's own hash of the source of a module, by the hash it is compared with. */
  private readonly stored = new Map<string, string>();

  constructor(
    connection: Arc1Connection,
    client: Client,
    offered: ReadonlySet<string>,
    signal: AbortSignal | undefined,
  ) {
    this.connection = connection;
    this.client = client;
    this.offered = offered;
    this.signal = signal;
  }

  /** @throws When the call did not return. */
  private async call(
    tool: string,
    input: Record<string, unknown>,
    timeout: number,
    how: How = {},
  ): Promise<{ failed: boolean; text: string }> {
    const signal = how.stops ? this.signal : undefined;
    const ask = () =>
      whenTaken(
        this.connection,
        () =>
          this.client.callTool({ name: tool, arguments: input }, undefined, {
            timeout,
            ...(signal ? { signal } : {}),
          }),
        signal,
      );
    let result: Awaited<ReturnType<typeof ask>>;
    try {
      result = await ask();
    } catch (error) {
      if (!how.again || signal?.aborted || !lostConnection(error)) throw error;
      // ARC-1 was started anew, or something on the way dropped the connection. What was asked
      // changes nothing, so it is asked once more on a new connection; after that the failure
      // stands.
      await this.client.close().catch(() => {});
      this.client = (await connect(this.connection, signal)).client;
      result = await ask();
    }
    const parts = Array.isArray(result.content) ? result.content : [];
    return {
      failed: result.isError === true,
      text: parts
        .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
        .map((part) => part.text)
        .join('\n'),
    };
  }

  /** @throws When the system could not be asked. */
  private async read(tool: string, input: Record<string, unknown>, how = READS): Promise<string> {
    const answer = await this.call(tool, input, READ_TIMEOUT_MS, how);
    if (answer.failed) throw new Error(`${tool} failed: ${refusalOf(answer.text)}`);
    return answer.text;
  }

  /**
   * The type of an object as ARC-1 takes it. An include is a program for abapGit and in a
   * transport request, and a type of its own for ARC-1.
   */
  private async typeOf(ref: ObjectRef): Promise<string> {
    if (ref.type !== 'PROG') return ref.type;
    if (!this.includes.has(ref.name)) await this.found(ref);
    return this.includes.get(ref.name) ? 'INCL' : 'PROG';
  }

  /** The entry of the object in the system's own list of its objects, or nothing. */
  private async found(ref: ObjectRef): Promise<Json | undefined> {
    const hits = list(
      jsonOf(
        await this.read('SAPSearch', { query: ref.name, objectType: ref.type, maxResults: 50 }),
      ),
    );
    const hit = hits.find(
      (candidate) =>
        text(candidate, 'objectName').toUpperCase() === ref.name.toUpperCase() &&
        mainType(text(candidate, 'objectType')) === ref.type,
    );
    if (hit && ref.type === 'PROG') {
      this.includes.set(ref.name, text(hit, 'objectType').toUpperCase() === 'PROG/I');
    }
    return hit;
  }

  /** A call that changes the system. A call that did not return may still have arrived. */
  private async change(tool: string, input: Record<string, unknown>): Promise<Outcome> {
    try {
      const answer = await this.call(tool, input, WRITE_TIMEOUT_MS);
      return answer.failed ? { ok: false, message: refused(answer.text) } : { ok: true };
    } catch (error) {
      return { ok: false, message: `The call did not return: ${reasonOf(error)}`, unknown: true };
    }
  }

  async state(ref: ObjectRef): Promise<ObjectState> {
    const hit = await this.found(ref);
    if (!hit) return { exists: false, package: null, description: null, parts: {}, values: null };
    const found = {
      exists: true,
      package: text(hit, 'packageName') || null,
      description: text(hit, 'description'),
    };
    if (ref.type === 'DEVC') return { ...found, parts: {}, values: null };
    if (ref.type === 'FUGR')
      return { ...found, parts: await this.groupParts(ref.name), values: null };

    if (DEFINITION_TYPES.has(ref.type)) {
      const row = jsonOf(await this.read('SAPRead', { type: ref.type, name: ref.name })) as Json;
      const source = text(row, 'source').replace(/\r\n?/g, '\n');
      const inactive = createHash('sha256').update(source).digest('hex');
      const active = text(row, 'version') === 'active' ? inactive : null;
      return { ...found, parts: { main: { active, inactive } }, values: null };
    }
    if (SOURCE_TYPES.has(ref.type)) {
      const state = jsonOf(
        await this.read('SAPDiagnose', {
          action: 'object_state',
          type: await this.typeOf(ref),
          name: ref.name,
        }),
      ) as Json;
      const parts: Partial<Record<Part, PartState>> = {};
      for (const section of list(state.sections)) {
        const part = PARTS.find((candidate) => candidate === section.section);
        if (!part) continue;
        const hash = (version: unknown): string | null => {
          const row = version as Json | undefined;
          return row?.available === true && typeof row.sha256 === 'string' ? row.sha256 : null;
        };
        const active = hash(section.active);
        parts[part] = { active, inactive: hash(section.inactive) ?? active };
      }
      return { ...found, parts, values: null };
    }
    const values = await this.valuesIn(ref);
    if (ref.type === 'SKTD') return { ...found, parts: {}, values };
    return {
      ...found,
      description: ('description' in values.value && values.value.description) || found.description,
      parts: {},
      values,
    };
  }

  /** A document as a developer sees it, with the nodes that can have a text. */
  private async document(name: string) {
    return readDocument(
      name,
      await this.read('SAPRead', { type: 'SKTD', name, version: 'inactive' }),
    );
  }

  /** The values of an object as a developer sees them. */
  private async valuesIn(ref: ObjectRef): Promise<ValueDefinition> {
    if (ref.type === 'SKTD') {
      const { sections } = await this.document(ref.name);
      const of = { type: '', name: ref.name };
      return { kind: 'document', value: { name: ref.name, of, sections, withShortText: [] } };
    }
    return valuesOf(
      ref,
      jsonOf(await this.read('SAPRead', { type: ref.type, name: ref.name })) as Json,
    );
  }

  /** The includes and modules of a function group, without what the system writes itself. */
  private async membersOf(group: string): Promise<Part[]> {
    const said = await this.read('SAPRead', { type: 'FUGR', name: group });
    // ARC-1 adds a line of its own about enhancements to what the system holds.
    const answer = jsonOf(said.split('\n[extensions]')[0] ?? '') as Json;
    const names = (value: unknown) =>
      (Array.isArray(value) ? value : []).map((name) => String(name).toUpperCase());
    return [
      ...names(answer.includes)
        .filter((name) => !isGeneratedInclude(name))
        .map((name): Part => `include ${name}`),
      ...names(answer.functions).map((name): Part => `module ${name}`),
    ];
  }

  private async groupParts(group: string): Promise<Partial<Record<Part, PartState>>> {
    const drafts = new Set((await this.drafts()).map(({ name }) => name));
    const parts: Partial<Record<Part, PartState>> = {};
    for (const part of await this.membersOf(group)) {
      const { source, hash } = (await this.editable({ type: 'FUGR', name: group }, part)) ?? {};
      if (source === undefined) continue;
      // The system gives no hash of a module. Its source is read, and the list of what is not
      // active says whether that is the active version.
      const inactive = createHash('sha256').update(source.replace(/\n/g, '\r\n')).digest('hex');
      if (hash) this.stored.set(`${group} ${part} ${inactive}`, hash);
      const name = part.slice(part.indexOf(' ') + 1);
      parts[part] = { active: drafts.has(name) ? null : inactive, inactive };
    }
    return parts;
  }

  async source(ref: ObjectRef, part: Part): Promise<string | null> {
    // A module that is not there is answered as an error of the server, not as one not found.
    if (ref.type === 'FUGR' && !(await this.membersOf(ref.name)).includes(part)) return null;
    return (await this.editable(ref, part))?.source ?? null;
  }

  /** The source a developer sees, in the form it is compared in, with ARC-1's hash of it. */
  private async editable(
    ref: ObjectRef,
    part: Part,
  ): Promise<{ source: string; hash: string } | null> {
    const answer = await this.call(
      'SAPRead',
      {
        ...partArguments(await this.typeOf(ref), ref.name, part),
        ...(DEFINITION_TYPES.has(ref.type) ? {} : { format: 'editable' }),
      },
      READ_TIMEOUT_MS,
      READS,
    );
    if (answer.failed) {
      // Only a part that is not there has no source. A read that failed says nothing about it.
      if (saysNotFound(answer.text)) return null;
      throw new Error(
        `Reading ${ref.type} ${ref.name} (${part}) failed: ${refusalOf(answer.text)}`,
      );
    }
    const row = jsonOf(answer.text) as Json;
    return typeof row.source === 'string'
      ? { source: comparable(ref.type, part, row.source), hash: text(row, 'sourceHash') }
      : null;
  }

  async inactive(): Promise<readonly ObjectRef[]> {
    const seen = new Map<string, ObjectRef>();
    for (const { ref } of await this.drafts()) seen.set(`${ref.type} ${ref.name}`, ref);
    return [...seen.values()];
  }

  /** What is not active, by the name the system lists it under, with the object it is part of. */
  private async drafts(): Promise<{ name: string; ref: ObjectRef }[]> {
    const answer = jsonOf(await this.read('SAPRead', { type: 'INACTIVE_OBJECTS' })) as Json;
    return list(answer.objects).map((row) => {
      const name = text(row, 'name').toUpperCase();
      const type = mainType(text(row, 'type'));
      const group = type === 'FUGR' ? groupOf(text(row, 'uri')) : undefined;
      return { name, ref: { type, name: group ?? name } };
    });
  }

  async create(
    object: DeployObject,
    options: WriteOptions & { readonly newPackage?: PackageSettings },
  ): Promise<Outcome> {
    const { definition } = object;
    const transport = options.transport ? { transport: options.transport } : {};
    if (definition.kind === 'package') {
      if (!this.offered.has('SAPManage')) {
        return { ok: false, message: 'ARC-1 does not offer ECF the tool that creates packages.' };
      }
      return this.change('SAPManage', {
        action: 'create_package',
        name: object.name,
        description: object.description,
        ...(definition.parent ? { superPackage: definition.parent } : {}),
        ...(options.newPackage?.softwareComponent
          ? { softwareComponent: options.newPackage.softwareComponent }
          : {}),
        ...(options.newPackage?.transportLayer
          ? { transportLayer: options.newPackage.transportLayer }
          : {}),
        ...transport,
      });
    }
    const common = {
      action: 'create',
      name: object.name,
      package: object.package,
      description: object.description,
      ...transport,
    };
    if (object.type === 'FUGR') {
      // The group alone, with the include for its global data. Its parts are written after it.
      return this.change('SAPWrite', { ...common, type: 'FUGR' });
    }
    if (definition.kind === 'source') {
      const main = definition.parts.find((part) => part.part === 'main');
      if (!main) return { ok: false, message: 'The object has no main source.' };
      if (object.type === 'PROG') this.includes.set(object.name, object.include === true);
      return this.change('SAPWrite', {
        ...common,
        type: object.type === 'TABL' && object.structure ? 'TABL/DS' : await this.typeOf(object),
        source: main.source,
        // The system judges the source. ARC-1's own checks before a write are left out, so that
        // there is one judge.
        lintBeforeWrite: false,
        preflightBeforeWrite: false,
      });
    }
    const created = await this.change('SAPWrite', {
      ...common,
      type: object.type,
      ...valueArguments(definition),
      ...(definition.kind === 'document'
        ? { refObjectType: definition.value.of.type, refObjectName: definition.value.of.name }
        : {}),
    });
    if (!created.ok) return created;
    if (definition.kind === 'document') return this.writeValues(object, options);
    return this.leaveOut(object, options);
  }

  /**
   * The system makes every key field of the locked tables a parameter that it was not told about.
   * Those the files do not have are switched off again.
   */
  private async leaveOut(object: DeployObject, options: WriteOptions): Promise<Outcome> {
    const { definition } = object;
    if (definition.kind !== 'lockObject') return { ok: true };
    let left: LockObject['parameters'];
    try {
      const held = await this.valuesIn({ type: object.type, name: object.name });
      const wanted = new Set(definition.value.parameters.map((parameter) => parameter.name));
      left =
        held.kind === 'lockObject'
          ? held.value.parameters.filter((parameter) => !wanted.has(parameter.name))
          : [];
    } catch (error) {
      return { ok: false, message: `The lock parameters could not be read: ${reasonOf(error)}` };
    }
    if (left.length === 0) return { ok: true };
    return this.change('SAPWrite', {
      action: 'update',
      type: object.type,
      name: object.name,
      source: lockSource(definition.value, left),
      ...(options.transport ? { transport: options.transport } : {}),
    });
  }

  async writePart(
    object: DeployObject,
    part: SourcePart,
    options: WriteOptions & { readonly expected?: string },
  ): Promise<Outcome> {
    const isNew =
      object.type === 'FUGR' && !(await this.membersOf(object.name)).includes(part.part);
    const { module } = part;
    const expected =
      options.expected && object.type === 'FUGR'
        ? this.stored.get(`${object.name} ${part.part} ${options.expected}`)
        : options.expected;
    return this.change('SAPWrite', {
      action: isNew ? 'create' : 'update',
      ...partArguments(await this.typeOf(object), object.name, part.part),
      source: part.source,
      ...(isNew
        ? { package: object.package, description: module?.description ?? object.description }
        : {}),
      ...(isNew && module && module.processing !== 'normal'
        ? {
            processingType: module.processing,
            ...(module.updateKind ? { updateTaskKind: module.updateKind } : {}),
          }
        : {}),
      // ARC-1 takes the hash for source only.
      ...(expected && !isNew && !DEFINITION_TYPES.has(object.type)
        ? { expectedSourceHash: expected }
        : {}),
      ...(options.transport ? { transport: options.transport } : {}),
      lintBeforeWrite: false,
      preflightBeforeWrite: false,
    });
  }

  async deletePart(object: ObjectRef, part: Part, options: WriteOptions): Promise<Outcome> {
    return this.change('SAPWrite', {
      action: 'delete',
      ...partArguments(object.type, object.name, part),
      ...(options.transport ? { transport: options.transport } : {}),
    });
  }

  async writeValues(object: DeployObject, options: WriteOptions): Promise<Outcome> {
    const { definition } = object;
    if (definition.kind === 'source' || definition.kind === 'package') {
      return { ok: false, message: 'The object is not written as values.' };
    }
    let removed: string[] = [];
    if (definition.kind === 'messageClass') {
      // ARC-1 merges messages by number. What the files no longer hold is named for deletion.
      try {
        const current = jsonOf(
          await this.read('SAPRead', { type: object.type, name: object.name }),
        ) as Json;
        const kept = new Set(definition.value.messages.map((message) => message.number));
        removed = list(current.messages)
          .map((message) => text(message, 'number').padStart(3, '0'))
          .filter((existing) => !kept.has(existing));
      } catch (error) {
        return { ok: false, message: `The messages could not be read: ${reasonOf(error)}` };
      }
    }
    let source: { source?: string } = {};
    try {
      if (definition.kind === 'tableType') {
        const held = await this.valuesIn(object);
        // ARC-1 would write it anew as a plain table, and the keys would be gone.
        if (held.kind === 'tableType' && !held.value.plain) {
          return {
            ok: false,
            message:
              'The system holds a sorted or hashed table type, or one with further keys. Writing it would remove them.',
          };
        }
      }
      if (definition.kind === 'document') {
        const { sections } = definition.value;
        const held = await this.document(object.name);
        const kept = new Set(sections.map((section) => section.node.toUpperCase()));
        const emptied = held.sections
          .map((section) => section.node)
          .filter((node) => !kept.has(node.toUpperCase()));
        source = { source: writeDocument(sections, held.nodes, emptied) };
      }
    } catch (error) {
      return { ok: false, message: `The object could not be read: ${reasonOf(error)}` };
    }
    const written = await this.change('SAPWrite', {
      action: 'update',
      type: object.type,
      name: object.name,
      // The description of a document is the system's own.
      ...(definition.kind === 'document' ? {} : { description: object.description }),
      ...valueArguments(definition),
      ...source,
      ...(removed.length > 0 ? { deleteMessages: removed } : {}),
      ...(options.transport ? { transport: options.transport } : {}),
    });
    return written.ok ? this.leaveOut(object, options) : written;
  }

  async settings(table: ObjectRef): Promise<TableSettings | null> {
    const answer = await this.call(
      'SAPRead',
      { type: 'TABL/DTT', name: table.name },
      READ_TIMEOUT_MS,
      READS,
    );
    if (answer.failed) {
      if (saysNotFound(answer.text)) return null;
      throw new Error(`Reading the settings of ${table.name} failed: ${refusalOf(answer.text)}`);
    }
    const source = (jsonOf(answer.text) as Json).source as Json | undefined;
    const buffering = source?.buffering as Json | undefined;
    if (!source || !buffering) return null;
    const allowed = text(buffering, 'allowed');
    return {
      dataClass: text(source, 'dataClass'),
      sizeCategory: number(source, 'sizeCategory'),
      logging: flag(source, 'loggingEnabled'),
      buffering: allowed === 'A' || allowed === 'X' ? allowed : 'N',
      bufferingType: text(buffering, 'type'),
      bufferedKeyFields: number(buffering, 'areaKeyFields'),
    };
  }

  async writeSettings(
    table: ObjectRef,
    settings: TableSettings,
    options: WriteOptions,
  ): Promise<Outcome> {
    const written = await this.change('SAPWrite', {
      action: 'update',
      type: 'TABL/DTT',
      name: table.name,
      source: JSON.stringify({
        dataClass: settings.dataClass,
        sizeCategory: settings.sizeCategory,
        loggingEnabled: settings.logging,
        buffering: {
          allowed: settings.buffering,
          type: settings.bufferingType,
          areaKeyFields: settings.bufferedKeyFields,
        },
      }),
      ...(options.transport ? { transport: options.transport } : {}),
    });
    if (!written.ok) return written;
    return this.change('SAPActivate', { type: 'TABL/DTT', name: table.name });
  }

  async texts(object: ObjectRef): Promise<TextElements> {
    const found: { -readonly [name in TextPart]: TextElements[name] } = {
      symbols: [],
      selections: [],
      headings: [],
    };
    // A class has numbered texts only.
    for (const part of object.type === 'CLAS' ? (['symbols'] as const) : TEXT_PARTS) {
      const answer = await this.read('SAPRead', {
        type: 'TEXT_ELEMENTS',
        name: object.name,
        objectType: object.type,
        include: part,
      });
      Object.assign(found, readTextPart(part, answer));
    }
    return tidyTexts(found);
  }

  async writeTexts(
    object: ObjectRef,
    texts: TextElements,
    current: TextElements,
    options: WriteOptions,
  ): Promise<Outcome> {
    for (const part of TEXT_PARTS) {
      const source = textPartSource(texts, part);
      if (source === textPartSource(current, part)) continue;
      const written = await this.change('SAPWrite', {
        action: 'edit_text_symbols',
        type: object.type,
        name: object.name,
        textPart: part,
        source,
        ...(options.transport ? { transport: options.transport } : {}),
      });
      if (!written.ok) return written;
    }
    return { ok: true };
  }

  async activate(given: readonly ObjectRef[]): Promise<ActivationOutcome> {
    const refs: (ObjectRef & { readonly group?: string })[] = [];
    const groupOfPart = new Map<string, string>();
    for (const ref of given) {
      refs.push({ type: await this.typeOf(ref), name: ref.name });
      if (ref.type !== 'FUGR') continue;
      // The group alone would leave its parts as they are: what is not active of them goes along.
      const drafts = new Set((await this.drafts()).map(({ name }) => name));
      for (const part of await this.membersOf(ref.name)) {
        const { type, name } = partArguments('FUGR', ref.name, part) as unknown as ObjectRef;
        if (!drafts.has(name)) continue;
        refs.push({ type, name, group: ref.name });
        groupOfPart.set(name, ref.name);
      }
    }
    const [only] = refs;
    let answer: { failed: boolean; text: string };
    try {
      answer = await this.call(
        'SAPActivate',
        refs.length === 1 && only ? { type: only.type, name: only.name } : { objects: refs },
        WRITE_TIMEOUT_MS,
      );
    } catch (error) {
      return { ok: false, message: `The call did not return: ${reasonOf(error)}`, objects: [] };
    }
    // ARC-1 lists the objects of a batch as `- NAME (TYPE): status — message`. The lines are
    // read where they have this form; nothing depends on them but the wording of the report.
    const objects: (ObjectRef & { error: boolean; message: string })[] = [];
    for (const line of answer.text.split('\n')) {
      const match = /^- (\S+) \(([A-Z/]+)\): ([a-z]+)(?: — (.*))?$/.exec(line.trim());
      if (!match) continue;
      const name = (match[1] as string).toUpperCase();
      const group = groupOfPart.get(name);
      objects.push({
        type: group ? 'FUGR' : mainType(match[2] as string),
        name: group ?? name,
        error: match[3] === 'error',
        message: (match[4] ?? match[3] ?? '').slice(0, MESSAGE_LENGTH),
      });
    }
    return {
      ok: !answer.failed,
      message: answer.failed ? refused(answer.text) : said(answer.text),
      objects,
    };
  }

  async delete(ref: ObjectRef, options: WriteOptions): Promise<Outcome> {
    return this.change('SAPWrite', {
      action: 'delete',
      type: await this.typeOf(ref),
      name: ref.name,
      ...(options.transport ? { transport: options.transport } : {}),
    });
  }

  async users(ref: ObjectRef): Promise<UsersOutcome> {
    // The where-used list of an include was seen empty on A4H while a report used it.
    if ((await this.typeOf(ref)) === 'INCL') return { users: [], complete: true, notKept: true };
    if (ref.type === 'FUGR') {
      // The list of the group is empty also where its modules are called: each one is asked for.
      const all = new Map<string, ObjectRef & { package: string | null }>();
      let complete = true;
      for (const part of await this.membersOf(ref.name)) {
        const [kind, name = ''] = part.split(' ');
        if (kind !== 'module') continue;
        const found = await this.users({ type: 'FUNC', name });
        complete &&= found.complete;
        for (const user of found.users) {
          if (user.type !== 'FUGR' || user.name !== ref.name.toUpperCase()) {
            all.set(`${user.type} ${user.name}`, user);
          }
        }
      }
      return { users: [...all.values()], complete };
    }
    if (ref.type === 'COTA') {
      // Programs use the class the system generated for the target, and it goes with the target.
      const found = await this.users({ type: 'CLAS', name: ref.name });
      const others = found.users.filter((user) => user.type !== 'COTA' || user.name !== ref.name);
      return { ...found, users: others };
    }
    const found = jsonOf(
      await this.read('SAPNavigate', {
        action: 'references',
        type: ref.type,
        name: ref.name,
        maxResults: 1000,
      }),
    ) as Json;
    if (/not supported/i.test(text(found, 'searchedFor'))) {
      return { users: [], complete: true, notKept: true };
    }
    const users = new Map<string, ObjectRef & { package: string | null }>();
    for (const usage of list(found.references)) {
      // The list is a tree: packages, the objects in them, and places inside the objects. The
      // objects are the entries directly below a package.
      if (!text(usage, 'parentUri').startsWith('/sap/bc/adt/packages/')) continue;
      const type = mainType(text(usage, 'type'));
      const name =
        (type === 'FUGR' ? groupOf(text(usage, 'uri')) : undefined) ??
        text(usage, 'name').toUpperCase();
      if (type === '' || type === 'DEVC' || name === '') continue;
      if (type === ref.type && name === ref.name.toUpperCase()) continue;
      users.set(`${type} ${name}`, { type, name, package: text(usage, 'packageName') || null });
    }
    return { users: [...users.values()], complete: found.truncated !== true };
  }

  async records(packageName: string): Promise<boolean> {
    const answer = jsonOf(
      await this.read('SAPTransport', {
        action: 'check',
        type: 'DEVC',
        name: packageName,
        package: packageName,
      }),
    ) as Json;
    return flag(answer, 'transportRequired');
  }

  async heldBy(ref: ObjectRef): Promise<{ request: string; owner: string | null } | null> {
    // The action is named `history` in ARC-1 and gives the request that holds the object now.
    const answer = jsonOf(
      await this.read('SAPTransport', {
        action: 'history',
        type: await this.typeOf(ref),
        name: ref.name,
      }),
    ) as Json;
    const request = text(answer, 'lockedTransport');
    if (request === '') return null;
    const row = list(answer.relatedTransports).find((related) => text(related, 'id') === request);
    return { request, owner: text(row, 'owner') || null };
  }

  async request(id: string): Promise<TransportRequest | null> {
    const answer = await this.call('SAPTransport', { action: 'get', id }, READ_TIMEOUT_MS, READS);
    if (answer.failed) {
      if (saysNotFound(answer.text)) return null;
      throw new Error(`SAPTransport failed: ${refusalOf(answer.text)}`);
    }
    const row = jsonOf(answer.text) as Json;
    const tasks = list(row.tasks);
    const objects = new Map<string, ObjectRef & { whole: boolean }>();
    // Entries are in the tasks while those are open, and in the request once a task is released.
    for (const holder of [row, ...tasks]) {
      for (const entry of [...list(holder.requestObjects), ...list(holder.objects)]) {
        const whole = text(entry, 'pgmid') === 'R3TR';
        if (!whole && text(entry, 'pgmid') !== 'LIMU') continue;
        const ref = { type: text(entry, 'type'), name: text(entry, 'name'), whole };
        objects.set(`${text(entry, 'pgmid')} ${ref.type} ${ref.name}`, ref);
      }
    }
    return {
      id: text(row, 'id') || id,
      description: text(row, 'description'),
      owner: text(row, 'owner'),
      // `D` modifiable, `L` modifiable and protected; everything else is being released or is.
      modifiable: ['D', 'L'].includes(text(row, 'status')),
      target: text(row, 'target') || null,
      tasks: tasks.map((task) => text(task, 'id')).filter((task) => task !== ''),
      objects: [...objects.values()],
    };
  }

  async createRequest(request: {
    readonly description: string;
    readonly package?: string;
    readonly transportLayer?: string;
  }): Promise<RequestOutcome> {
    const input: Record<string, unknown> = { action: 'create', description: request.description };
    if (request.package) {
      input.package = request.package;
    } else if (request.transportLayer) {
      // A request made for a layer alone gets no target (seen with ARC-1 1.11.0 on A4H), and the
      // system refuses a request without target for a package of that layer. So the target of
      // the layer is looked up and given.
      const layers = list(
        (jsonOf(await this.read('SAPTransport', { action: 'layers' })) as Json).transportLayers,
      );
      const layer = layers.find(
        (candidate) =>
          text(candidate, 'name').toUpperCase() === request.transportLayer?.toUpperCase(),
      );
      if (!layer) {
        return {
          ok: false,
          message: `The system has no transport layer ${request.transportLayer}.`,
        };
      }
      if (text(layer, 'target') !== '') input.target = text(layer, 'target');
    }
    let answer: { failed: boolean; text: string };
    try {
      answer = await this.call('SAPTransport', input, WRITE_TIMEOUT_MS);
    } catch (error) {
      return { ok: false, message: `The call did not return: ${reasonOf(error)}` };
    }
    if (answer.failed) return { ok: false, message: refused(answer.text) };
    const id = /Created transport request:\s*([A-Z0-9]+)/i.exec(answer.text)?.[1];
    if (!id) {
      return {
        ok: false,
        message: `ARC-1 answered in a form ECF does not know: ${said(answer.text)}`,
      };
    }
    // The request exists from here on. Its number is returned whatever the read after it does:
    // a caller that lost it would create another request the next time.
    const created = await this.request(id).catch(() => null);
    return {
      ok: true,
      request: created ?? {
        id,
        description: request.description,
        owner: '',
        modifiable: true,
        target: null,
        tasks: [],
        objects: [],
      },
    };
  }

  async syntax(
    refs: readonly ObjectRef[],
    version: 'active' | 'inactive',
  ): Promise<readonly (CheckResult | undefined)[]> {
    const results = new Map<string, CheckResult>();
    // An include is no unit the system checks alone: the program that uses it is.
    const checkable: ObjectRef[] = [];
    for (const ref of refs) {
      if (SYNTAX_TYPES.has(ref.type) && (await this.typeOf(ref)) !== 'INCL') checkable.push(ref);
    }
    for (let start = 0; start < checkable.length; start += SYNTAX_BATCH) {
      const batch = checkable.slice(start, start + SYNTAX_BATCH);
      const answer = jsonOf(
        await this.read(
          'SAPDiagnose',
          {
            action: 'syntax',
            objects: batch.map((ref) => ({ type: ref.type, name: ref.name })),
            version,
          },
          CHECKS,
        ),
      ) as Json;
      for (const result of list(answer.results)) {
        const findings: Finding[] = list(result.messages).map((message) => {
          const part = partOf(message.uri);
          return {
            severity: severityOf(message.severity),
            message: text(message, 'text'),
            ...(part ? { part } : {}),
            ...(typeof message.line === 'number' ? { line: message.line } : {}),
            ...(typeof message.column === 'number' ? { column: message.column } : {}),
            ...(text(message, 'code') ? { rule: text(message, 'code') } : {}),
          };
        });
        const status = text(result, 'status');
        results.set(
          `${mainType(text(result, 'type'))} ${text(result, 'name').toUpperCase()}`,
          status === 'passed' || status === 'failed'
            ? { status, findings }
            : {
                status: 'not-run',
                reason: text(result, 'statusText') || 'The system did not check the object.',
                findings,
              },
        );
      }
    }
    // ARC-1 checks a function group alone, not together with others.
    for (const ref of refs) {
      if (ref.type !== 'FUGR') continue;
      checkable.push(ref);
      const input = { action: 'syntax', type: ref.type, name: ref.name, version };
      const answer = jsonOf(await this.read('SAPDiagnose', input, CHECKS)) as Json;
      const findings: Finding[] = list(answer.messages).map((message) => ({
        severity: severityOf(message.severity),
        message: text(message, 'text'),
        ...(typeof message.line === 'number' ? { line: message.line } : {}),
      }));
      results.set(
        `${ref.type} ${ref.name.toUpperCase()}`,
        answer.checked === true
          ? { status: flag(answer, 'hasErrors') ? 'failed' : 'passed', findings }
          : {
              status: 'not-run',
              reason: text(answer, 'statusText') || 'The system did not check the object.',
              findings,
            },
      );
    }
    return refs.map((ref) =>
      checkable.includes(ref)
        ? (results.get(`${ref.type} ${ref.name.toUpperCase()}`) ?? {
            status: 'not-run',
            reason: 'The system returned no result for the object.',
            findings: [],
          })
        : undefined,
    );
  }

  async unitTests(ref: ObjectRef): Promise<UnitTestResult> {
    // Tests in an include run with the program that uses it.
    if ((await this.typeOf(ref)) === 'INCL') return { status: 'passed', tests: 0, findings: [] };
    const answer = await this.call(
      'SAPDiagnose',
      { action: 'unittest', type: ref.type, name: ref.name, resultFormat: 'structured' },
      CHECK_TIMEOUT_MS,
      CHECKS,
    );
    if (answer.failed)
      throw new Error(`The unit tests could not be run: ${refusalOf(answer.text)}`);
    const result = jsonOf(answer.text) as Json;
    const findings: Finding[] = [];
    const alertOf = (alert: Json, where: string): Finding => {
      const lines = Array.isArray(alert.details) ? (alert.details as unknown[]).map(String) : [];
      return {
        severity: text(alert, 'severity') === 'tolerable' ? 'warning' : 'error',
        message: [`${where}${text(alert, 'title') || text(alert, 'message')}`, ...lines]
          .join(' ')
          .slice(0, MESSAGE_LENGTH),
        part: 'testclasses',
        ...(text(alert, 'kind') ? { rule: text(alert, 'kind') } : {}),
      };
    };
    for (const test of list(result.tests)) {
      if (text(test, 'status') === 'passed') continue;
      const where = `${text(test, 'testClass')}=>${text(test, 'testMethod')}: `;
      const alerts = list(test.alerts);
      if (alerts.length === 0) {
        findings.push({
          severity: text(test, 'status') === 'skipped' ? 'warning' : 'error',
          message: `${where}${text(test, 'status')}`,
          part: 'testclasses',
        });
      }
      for (const alert of alerts) findings.push(alertOf(alert, where));
    }
    // An alert of a test method is listed with its test above; the rest concerns the run.
    for (const alert of list(result.alerts)) {
      if (text(alert, 'scope') !== 'method') findings.push(alertOf(alert, ''));
    }
    const evidence = result.sourceSelectionEvidence as Json | undefined;
    for (const omitted of list(evidence?.omittedTestClasses)) {
      findings.push({
        severity: 'warning',
        message: `The test class ${text(omitted, 'testClass')} was not run: its risk level is ${text(omitted, 'riskLevel') || 'not harmless'}.`,
        part: 'testclasses',
      });
    }
    const outcome = text(result, 'outcome');
    const tests = number(result.summary as Json | undefined, 'tests');
    if (outcome === 'passed' || outcome === 'no_tests') {
      return { status: 'passed', tests: outcome === 'no_tests' ? 0 : tests, findings };
    }
    if (outcome === 'failed') return { status: 'failed', tests, findings };
    return {
      status: 'not-run',
      reason: `The test run ended as "${outcome || 'unknown'}".`,
      tests,
      findings,
    };
  }

  async atc(ref: ObjectRef, variant?: string): Promise<CheckResult> {
    const answer = await this.call(
      'SAPDiagnose',
      {
        action: 'atc',
        type: await this.typeOf(ref),
        name: ref.name,
        resultFormat: 'structured',
        ...(variant ? { variant } : {}),
      },
      CHECK_TIMEOUT_MS,
      CHECKS,
    );
    if (answer.failed) throw new Error(`The ATC could not be run: ${refusalOf(answer.text)}`);
    const result = jsonOf(answer.text) as Json;
    const findings: Finding[] = list(result.findings).map((finding) => {
      const priority = number(finding, 'priority');
      const part = partOf(finding.uri);
      return {
        severity: priority === 1 ? 'error' : priority === 2 ? 'warning' : 'info',
        message: [text(finding, 'checkTitle'), text(finding, 'messageTitle')]
          .filter((piece) => piece !== '')
          .join(': '),
        ...(part ? { part } : {}),
        ...(typeof finding.line === 'number' && finding.line > 0 ? { line: finding.line } : {}),
        ...(text(result, 'variant') ? { rule: text(result, 'variant') } : {}),
      };
    });
    if (result.complete !== true) {
      const reasons = Array.isArray(result.incompleteReasons)
        ? (result.incompleteReasons as unknown[]).map(String).join('; ')
        : '';
      return {
        status: 'not-run',
        reason: `The ATC run is not complete${reasons ? `: ${reasons}` : '.'}`.slice(
          0,
          MESSAGE_LENGTH,
        ),
        findings,
      };
    }
    return {
      status: findings.some((finding) => finding.severity === 'error') ? 'failed' : 'passed',
      findings,
    };
  }

  close(): Promise<void> {
    return this.client.close();
  }
}

export class Arc1Deployment implements AbapSystemPort {
  readonly label: string;
  private readonly connection: Arc1Connection;

  constructor(connection: Arc1Connection) {
    checkConnection(connection);
    this.label = connection.label;
    this.connection = connection;
  }

  keyRefused(signal?: AbortSignal): Promise<string | undefined> {
    return keyRefused(this.connection, signal);
  }

  async open(signal?: AbortSignal): Promise<AbapSession> {
    const { client, tools } = await connect(this.connection, signal);
    const offered = new Set(tools.map((tool) => tool.name));
    const missing = DEPLOYMENT_TOOLS.filter(
      (tool) => !offered.has(tool) && !OPTIONAL_TOOLS.has(tool),
    );
    if (missing.length > 0) {
      await client.close().catch(() => {});
      throw new Error(
        `ARC-1 does not offer ECF the tools a deployment to the SAP system ${this.label} needs: ${missing.join(', ')}. Check the profile of ECF's deployment key at ARC-1.`,
      );
    }
    return new Arc1Session(this.connection, client, offered, signal);
  }
}
