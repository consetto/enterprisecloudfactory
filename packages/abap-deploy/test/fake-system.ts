/**
 * A system in memory for the tests of the deployment. It behaves as A4H was seen to behave
 * (architecture, section 12.4), including what a deployment has to guard against:
 *
 *   - an object whose source is refused on creation stays, with an empty template;
 *   - objects activated together are activated all or none;
 *   - a deletion is carried out whether or not something uses the object.
 *
 * A source that contains `SYNTAX ERROR` cannot be activated; one that contains `REFUSED` cannot
 * be saved. An object uses another when its active source names it.
 */
import { createHash } from 'node:crypto';
import type {
  AbapSession,
  ActivationOutcome,
  CheckResult,
  DeployObject,
  ObjectRef,
  ObjectState,
  Outcome,
  Part,
  PartState,
  SourcePart,
  TableSettings,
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

  /** Puts an active object into the system, as if it had always been there. */
  seed(object: DeployObject): void {
    const stored: Stored = {
      type: object.type,
      name: object.name,
      package: object.package,
      description: object.description,
      activated: true,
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

  async create(object: DeployObject, options: WriteOptions): Promise<Outcome> {
    this.note(`create ${key(object)}`, true, options);
    if (this.objects.has(key(object))) return refused(`${object.name} does already exist.`);
    const stored: Stored = {
      type: object.type,
      name: object.name,
      package: object.package,
      description: object.description,
      activated: false,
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

  async writeValues(object: DeployObject, options: WriteOptions): Promise<Outcome> {
    this.note(`values ${key(object)}`, true, options);
    const stored = this.objects.get(key(object));
    if (!stored) return refused(`${object.name} does not exist.`);
    if (object.definition.kind === 'source' || object.definition.kind === 'package') {
      return refused('Not an object with values.');
    }
    if (object.description.includes('REFUSED')) return refused('The values could not be saved.');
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
    stored.settings = settings;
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
    if (!this.objects.delete(key(ref))) return refused(`${ref.name} does not exist.`);
    return ok;
  }

  async users(ref: ObjectRef): Promise<UsersOutcome> {
    this.note(`users ${key(ref)}`, false);
    const name = ref.name.toLowerCase();
    const users = [...this.objects.values()]
      .filter(
        (stored) =>
          key(stored) !== key(ref) &&
          [...(stored.active?.values() ?? [])].some((source) =>
            source.toLowerCase().includes(name),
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
