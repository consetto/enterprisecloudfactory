/**
 * A system in memory for the tests of the deployment. It behaves as A4H was seen to behave
 * (architecture, section 12.4), including what a deployment has to guard against:
 *
 *   - an object whose source is refused on creation stays, with an empty template;
 *   - objects activated together are activated all or none;
 *   - a deletion is carried out whether or not something uses the object;
 *   - a package that records changes takes none without a transport request, and an object that
 *     an open request holds takes changes in that request only; a deleted object stays held.
 *
 * A source that contains `SYNTAX ERROR` cannot be activated; one that contains `REFUSED` cannot
 * be saved. An object uses another when its active source names it.
 */
import { createHash } from 'node:crypto';
import { NO_TEXTS, type TextElements } from '@ecf/abapgit';
import type {
  AbapSession,
  ActivationOutcome,
  CheckResult,
  DeployObject,
  ObjectRef,
  ObjectState,
  Outcome,
  PackageSettings,
  Part,
  PartState,
  RequestOutcome,
  SourcePart,
  TableSettings,
  TransportRequest,
  UnitTestResult,
  UsersOutcome,
  ValueDefinition,
  WriteOptions,
} from '../src/port.ts';

/** The system keeps ABAP source with `\r\n` as line end, and gives the hash of that. */
const hashOf = (source: string) =>
  createHash('sha256').update(source.replace(/\n/g, '\r\n'), 'utf8').digest('hex');

const TEMPLATE = '*"* empty';
const CLASS_PARTS: readonly Part[] = [
  'main',
  'definitions',
  'implementations',
  'macros',
  'testclasses',
];
const DEFAULT_SETTINGS: TableSettings = {
  dataClass: 'APPL0',
  sizeCategory: 0,
  logging: false,
  buffering: 'N',
  bufferingType: '',
  bufferedKeyFields: 0,
};

interface Stored {
  type: string;
  name: string;
  package: string;
  description: string;
  /** Source by part; `undefined` for an object without source. */
  active?: Map<Part, string>;
  draft?: Map<Part, string>;
  activeValues?: ValueDefinition;
  draftValues?: ValueDefinition;
  /** Whether the object was ever activated. */
  activated: boolean;
  settings?: TableSettings;
  include?: boolean;
  texts?: TextElements;
}

const key = (ref: ObjectRef) => `${ref.type} ${ref.name}`;
const ok: Outcome = { ok: true };
const refused = (message: string): Outcome => ({ ok: false, message });

export class FakeSystem implements AbapSession {
  readonly objects = new Map<string, Stored>();
  /** Every call that changes the system, in order. */
  readonly changes: string[] = [];
  /** Every call, in order. */
  readonly calls: string[] = [];
  /** Objects the system reports as activated without activating them. */
  readonly keptInactive = new Set<string>();
  /** Objects whose deletion the system refuses. */
  readonly undeletable = new Set<string>();
  /** Checks that cannot be run. */
  readonly broken = new Set<'syntax' | 'unit-tests' | 'atc' | 'state'>();
  /** Whether the where-used list is cut. */
  cutUsers = false;
  /** The transport request of each change, by call. */
  readonly transports: (string | undefined)[] = [];
  /** The packages that record changes in transport requests. */
  readonly recording = new Set<string>();
  /** The transport requests, by number. */
  readonly requests = new Map<
    string,
    { description: string; owner: string; released: boolean; target: string | null }
  >();
  /** The request that holds an object, by object. */
  readonly held = new Map<string, string>();
  /** Objects whose changes the system records as parts of them, as for a released object. */
  readonly inParts = new Set<string>();
  /** Objects the system holds for a request without listing them in it. */
  readonly unlisted = new Set<string>();
  /** The settings each package was created with. */
  readonly packageSettings = new Map<string, PackageSettings | undefined>();

  /** Puts an open transport request into the system. */
  open(id: string, owner = 'ECF'): void {
    this.requests.set(id, { description: `Request ${id}`, owner, released: false, target: 'QAS' });
  }

  /**
   * What the system does with a change to an object of a package: nothing for a package that
   * does not record, otherwise it records the change in the request or refuses it.
   */
  private record(ref: ObjectRef, packageName: string, options: WriteOptions): Outcome {
    if (!this.recording.has(packageName)) return ok;
    if (!options.transport) {
      return refused(`Package "${packageName}" requires a transport number.`);
    }
    const request = this.requests.get(options.transport);
    if (!request) return refused(`Request ${options.transport} does not exist.`);
    if (request.released) return refused(`Request ${options.transport} is released.`);
    const holder = this.held.get(key(ref));
    if (holder !== undefined && holder !== options.transport) {
      return refused(`Object ${key(ref)} is already locked in request ${holder}.`);
    }
    this.held.set(key(ref), options.transport);
    return ok;
  }

  /** Puts an active object into the system, as if it had always been there. */
  seed(object: DeployObject): void {
    const stored: Stored = {
      type: object.type,
      name: object.name,
      package: object.package,
      description: object.description,
      activated: true,
      ...(object.include ? { include: true } : {}),
      ...(object.texts ? { texts: object.texts } : {}),
    };
    if (object.definition.kind === 'source') {
      stored.active = new Map(
        object.type === 'CLAS' ? CLASS_PARTS.map((part) => [part, TEMPLATE]) : [],
      );
      for (const part of object.definition.parts) stored.active.set(part.part, part.source);
      if (object.type === 'TABL' && !object.structure) stored.settings = DEFAULT_SETTINGS;
    } else if (object.definition.kind !== 'package') {
      stored.activeValues = object.definition;
    }
    this.objects.set(key(object), stored);
  }

  private note(call: string, changing: boolean, options?: WriteOptions): void {
    this.calls.push(call);
    if (changing) {
      this.changes.push(call);
      this.transports.push(options?.transport);
    }
  }

  async state(ref: ObjectRef): Promise<ObjectState> {
    this.note(`state ${key(ref)}`, false);
    if (this.broken.has('state')) throw new Error('The system does not answer.');
    const stored = this.objects.get(key(ref));
    if (!stored)
      return { exists: false, package: null, description: null, parts: {}, values: null };
    const parts: Partial<Record<Part, PartState>> = {};
    const names = new Set([...(stored.active?.keys() ?? []), ...(stored.draft?.keys() ?? [])]);
    for (const part of names) {
      const seen = stored.draft?.get(part) ?? stored.active?.get(part);
      // Of a table that was never activated the system gives the stored version as the active one.
      const active = stored.type === 'TABL' && !stored.activated ? seen : stored.active?.get(part);
      parts[part] = {
        active: active === undefined ? null : hashOf(active),
        inactive: seen === undefined ? null : hashOf(seen),
      };
    }
    return {
      exists: true,
      package: stored.package,
      description: stored.description,
      parts,
      values: stored.draftValues ?? stored.activeValues ?? null,
    };
  }

  async source(ref: ObjectRef, part: Part): Promise<string | null> {
    this.note(`source ${key(ref)} ${part}`, false);
    const stored = this.objects.get(key(ref));
    if (!stored) return null;
    const text = stored.draft?.get(part) ?? stored.active?.get(part);
    // The system writes the definition of a table anew, in its own layout.
    return text === undefined
      ? null
      : stored.type === 'TABL'
        ? text.replace(/ : /g, '  :  ')
        : text;
  }

  async inactive(): Promise<readonly ObjectRef[]> {
    this.note('inactive', false);
    return [...this.objects.values()]
      .filter((stored) => stored.draft !== undefined || stored.draftValues !== undefined)
      .map(({ type, name }) => ({ type, name }));
  }

  async create(
    object: DeployObject,
    options: WriteOptions & { readonly newPackage?: PackageSettings },
  ): Promise<Outcome> {
    this.note(`create ${key(object)}`, true, options);
    if (this.objects.has(key(object))) return refused(`${object.name} does already exist.`);
    if (object.definition.kind === 'package') {
      this.packageSettings.set(object.name, options.newPackage);
      const settings = options.newPackage;
      if (settings?.transportLayer || (settings?.softwareComponent ?? 'LOCAL') !== 'LOCAL') {
        this.recording.add(object.name);
      }
    }
    const recorded = this.record(
      object,
      object.definition.kind === 'package' ? object.name : object.package,
      options,
    );
    if (!recorded.ok) return recorded;
    const stored: Stored = {
      type: object.type,
      name: object.name,
      package: object.package,
      description: object.description,
      activated: false,
      ...(object.include ? { include: true } : {}),
    };
    this.objects.set(key(object), stored);
    const { definition } = object;
    if (definition.kind === 'package') {
      stored.activated = true;
      return ok;
    }
    if (definition.kind !== 'source') {
      stored.draftValues = definition;
      return ok;
    }
    if (object.type === 'FUGR') {
      // A new group has the include for its global data, and nothing else.
      stored.active = new Map<Part, string>([[`include L${object.name}TOP`, TEMPLATE]]);
      return ok;
    }
    stored.active = new Map(
      object.type === 'CLAS' ? CLASS_PARTS.map((part) => [part, TEMPLATE]) : [['main', TEMPLATE]],
    );
    const main = definition.parts.find((part) => part.part === 'main')?.source ?? '';
    if (main.includes('REFUSED')) {
      // The object stays, with the template the system gave it.
      stored.draft = new Map([['main', TEMPLATE]]);
      return refused('The source could not be saved.');
    }
    stored.draft = new Map([['main', main]]);
    if (object.type === 'TABL' && !object.structure) stored.settings = DEFAULT_SETTINGS;
    return ok;
  }

  async writePart(
    object: DeployObject,
    part: SourcePart,
    options: WriteOptions & { readonly expected?: string },
  ): Promise<Outcome> {
    this.note(
      `write ${key(object)} ${part.part}${options.expected ? ' checked' : ''}`,
      true,
      options,
    );
    const stored = this.objects.get(key(object));
    if (!stored) return refused(`${object.name} does not exist.`);
    const recorded = this.record(object, stored.package, options);
    if (!recorded.ok) return recorded;
    const seen = stored.draft?.get(part.part) ?? stored.active?.get(part.part);
    if (
      options.expected !== undefined &&
      (seen === undefined || hashOf(seen) !== options.expected)
    ) {
      return refused('The source was changed since it was read.');
    }
    if (part.source.includes('REFUSED')) return refused('The source could not be saved.');
    // Writing what is active already leaves no version that is not active.
    if (stored.draft === undefined && stored.active?.get(part.part) === part.source) return ok;
    stored.draft ??= new Map();
    stored.draft.set(part.part, part.source);
    return ok;
  }

  async deletePart(ref: ObjectRef, part: Part, options: WriteOptions): Promise<Outcome> {
    this.note(`delete ${key(ref)} ${part}`, true, options);
    const stored = this.objects.get(key(ref));
    if (!stored) return refused(`${ref.name} does not exist.`);
    const recorded = this.record(ref, stored.package, options);
    if (!recorded.ok) return recorded;
    stored.draft?.delete(part);
    if (stored.draft?.size === 0) delete stored.draft;
    stored.active?.delete(part);
    return ok;
  }

  async writeValues(object: DeployObject, options: WriteOptions): Promise<Outcome> {
    this.note(`values ${key(object)}`, true, options);
    const stored = this.objects.get(key(object));
    if (!stored) return refused(`${object.name} does not exist.`);
    if (object.definition.kind === 'source' || object.definition.kind === 'package') {
      return refused('Not an object with values.');
    }
    if (object.description.includes('REFUSED')) return refused('The values could not be saved.');
    const recorded = this.record(object, stored.package, options);
    if (!recorded.ok) return recorded;
    stored.draftValues = object.definition;
    return ok;
  }

  async settings(table: ObjectRef): Promise<TableSettings | null> {
    this.note(`settings ${key(table)}`, false);
    return this.objects.get(key(table))?.settings ?? null;
  }

  async writeSettings(
    table: ObjectRef,
    settings: TableSettings,
    options: WriteOptions,
  ): Promise<Outcome> {
    this.note(`settings ${key(table)} written`, true, options);
    const stored = this.objects.get(key(table));
    if (!stored?.activated) return refused('The table is not active.');
    if (settings.dataClass === 'REFUSED') return refused('The data class is not known.');
    const recorded = this.record(table, stored.package, options);
    if (!recorded.ok) return recorded;
    stored.settings = settings;
    return ok;
  }

  async texts(object: ObjectRef): Promise<TextElements> {
    this.note(`texts ${key(object)}`, false);
    const stored = this.objects.get(key(object));
    if (!stored) throw new Error(`${object.name} does not exist.`);
    return stored.texts ?? NO_TEXTS;
  }

  async writeTexts(
    object: ObjectRef,
    texts: TextElements,
    _current: TextElements,
    options: WriteOptions,
  ): Promise<Outcome> {
    this.note(`texts ${key(object)} written`, true, options);
    const stored = this.objects.get(key(object));
    if (!stored?.activated) return refused('The object is not active.');
    if (texts.symbols.some(({ text }) => text.includes('REFUSED'))) {
      return refused('The text is too long.');
    }
    const recorded = this.record(object, stored.package, options);
    if (!recorded.ok) return recorded;
    stored.texts = texts;
    return ok;
  }

  async activate(refs: readonly ObjectRef[]): Promise<ActivationOutcome> {
    this.note(`activate ${refs.map(key).join(', ')}`, true);
    const wrong = refs.filter((ref) =>
      [...(this.objects.get(key(ref))?.draft?.values() ?? [])].some((source) =>
        source.includes('SYNTAX ERROR'),
      ),
    );
    if (wrong.length > 0) {
      return {
        ok: false,
        message: 'Activation was cancelled.',
        objects: wrong.map((ref) => ({ ...ref, error: true, message: 'The source has an error.' })),
      };
    }
    for (const ref of refs) {
      const stored = this.objects.get(key(ref));
      if (!stored || this.keptInactive.has(key(ref))) continue;
      if (stored.draft) {
        stored.active ??= new Map();
        for (const [part, source] of stored.draft) stored.active.set(part, source);
        delete stored.draft;
      }
      if (stored.draftValues) {
        stored.activeValues = stored.draftValues;
        delete stored.draftValues;
      }
      stored.activated = true;
    }
    return { ok: true, message: `Successfully activated ${refs.length} objects.`, objects: [] };
  }

  async delete(ref: ObjectRef, options: WriteOptions): Promise<Outcome> {
    this.note(`delete ${key(ref)}`, true, options);
    if (this.undeletable.has(key(ref))) return refused('The object is locked.');
    const stored = this.objects.get(key(ref));
    if (!stored) return refused(`${ref.name} does not exist.`);
    // The deletion is recorded as well, and the request goes on holding the object.
    const recorded = this.record(ref, stored.package, options);
    if (!recorded.ok) return recorded;
    this.objects.delete(key(ref));
    return ok;
  }

  async records(packageName: string): Promise<boolean> {
    this.note(`records ${packageName}`, false);
    return this.recording.has(packageName);
  }

  async heldBy(ref: ObjectRef): Promise<{ request: string; owner: string | null } | null> {
    this.note(`held ${key(ref)}`, false);
    const request = this.held.get(key(ref));
    if (request === undefined) return null;
    return { request, owner: this.requests.get(request)?.owner ?? null };
  }

  async request(id: string): Promise<TransportRequest | null> {
    this.note(`request ${id}`, false);
    const request = this.requests.get(id);
    if (!request) return null;
    return {
      id,
      description: request.description,
      owner: request.owner,
      modifiable: !request.released,
      target: request.target,
      tasks: [`${id}-TASK`],
      objects: [...this.held]
        .filter(([held, holder]) => holder === id && !this.unlisted.has(held))
        .map(([held]) => {
          const [type = '', name = ''] = held.split(' ');
          if (!this.inParts.has(held)) return { type, name, whole: true };
          // As the system names a method of a class, a message, and the settings of a table.
          if (type === 'CLAS') return { type: 'METH', name: `${name.padEnd(30)}RUN`, whole: false };
          if (type === 'MSAG') return { type: 'MESS', name: `${name}001`, whole: false };
          return { type: 'TABT', name, whole: false };
        }),
    };
  }

  async createRequest(request: {
    readonly description: string;
    readonly package?: string;
    readonly transportLayer?: string;
  }): Promise<RequestOutcome> {
    const id = `REQ${this.requests.size + 1}`;
    this.note(`request ${id} created`, true);
    this.requests.set(id, {
      description: request.description,
      owner: 'ECF',
      released: false,
      target: request.package || request.transportLayer ? 'QAS' : null,
    });
    return { ok: true, request: (await this.request(id)) as TransportRequest };
  }

  async users(ref: ObjectRef): Promise<UsersOutcome> {
    this.note(`users ${key(ref)}`, false);
    // The system names nobody for an include, whether or not a program uses it.
    if (this.objects.get(key(ref))?.include) return { users: [], complete: true, notKept: true };
    // A module is asked for by its name; a group by the names of its modules.
    const names =
      ref.type === 'FUGR'
        ? [...(this.objects.get(key(ref))?.active?.keys() ?? [])]
            .filter((part) => part.startsWith('module '))
            .map((part) => part.slice('module '.length).toLowerCase())
        : [ref.name.toLowerCase()];
    const users = [...this.objects.values()]
      .filter(
        (stored) =>
          key(stored) !== key(ref) &&
          [...(stored.active ?? [])].some(
            ([part, source]) =>
              !names.some((name) => part.toLowerCase() === `module ${name}`) &&
              names.some((name) => source.toLowerCase().includes(name)),
          ),
      )
      .map(({ type, name: user, package: devclass }) => ({ type, name: user, package: devclass }));
    return this.cutUsers ? { users: [], complete: false } : { users, complete: true };
  }

  async syntax(
    refs: readonly ObjectRef[],
    version: 'active' | 'inactive',
  ): Promise<readonly (CheckResult | undefined)[]> {
    this.note(`syntax ${version} ${refs.map(key).join(', ')}`, false);
    if (this.broken.has('syntax')) throw new Error('The check is not available.');
    return refs.map((ref) => {
      const stored = this.objects.get(key(ref));
      // There is no syntax check for an object without source.
      if (!stored?.active) return undefined;
      for (const part of stored.active.keys()) {
        const source =
          version === 'active'
            ? stored.active.get(part)
            : (stored.draft?.get(part) ?? stored.active.get(part));
        const line = (source ?? '').split('\n').findIndex((text) => text.includes('SYNTAX ERROR'));
        if (line >= 0) {
          return {
            status: 'failed',
            findings: [
              { severity: 'error', message: 'The statement is not known.', part, line: line + 1 },
            ],
          };
        }
      }
      return { status: 'passed', findings: [] };
    });
  }

  async unitTests(ref: ObjectRef): Promise<UnitTestResult> {
    this.note(`unit tests ${key(ref)}`, false);
    if (this.broken.has('unit-tests')) throw new Error('The test run is not available.');
    const tests = this.objects.get(key(ref))?.active?.get('testclasses') ?? '';
    const count = tests.split('FOR TESTING').length - 1;
    return tests.includes('FAILS')
      ? {
          status: 'failed',
          tests: count,
          findings: [{ severity: 'error', message: 'Expected 1, was 2.', part: 'testclasses' }],
        }
      : { status: 'passed', tests: count, findings: [] };
  }

  async atc(ref: ObjectRef, variant?: string): Promise<CheckResult> {
    this.note(`atc ${key(ref)}${variant ? ` ${variant}` : ''}`, false);
    if (this.broken.has('atc')) throw new Error('The check is not available.');
    const main = this.objects.get(key(ref))?.active?.get('main') ?? '';
    return main.includes('ATC FINDING')
      ? {
          status: 'failed',
          findings: [{ severity: 'error', message: 'Use of an API that is not released.' }],
        }
      : { status: 'passed', findings: [] };
  }

  async close(): Promise<void> {}
}
