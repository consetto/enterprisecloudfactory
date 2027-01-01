/**
 * Brings the changes of a revision into an SAP ABAP system (architecture, section 7.5;
 * requirements DEP-04, DEP-05, DEP-21).
 *
 * A deployment works towards a state: it reads what the system has, writes what differs,
 * activates what it wrote together, and reads again to see that the active version is the one it
 * wrote. Carried out a second time it finds nothing to do. It follows what the system was seen to
 * do (architecture, section 12.4):
 *
 *   - the system keeps an object whose source it refused, as an empty template, and activates that
 *     template without complaint. So nothing is activated after a write that failed, and what an
 *     activation reports is not believed until the active version was read;
 *   - objects that are activated together are activated all or none. So one activation carries
 *     the whole revision, and the object with the error is reported as the cause;
 *   - the system activates a catalog entry for jobs only when its class is active, creates a
 *     template only for a catalog entry that is active, and lets a document describe the parts of
 *     an object, such as an action, only when the object is active. So these follow one by one
 *     when all else is active;
 *   - the system deletes an object others still use. So the users are asked for before a
 *     deletion.
 *
 * When a deployment fails after it began to write, it takes back what it wrote: it removes the
 * objects it created, and writes the objects it changed back as they were. Leaving its versions
 * behind without activating them would do harm later: the where-used list of the system follows
 * the version that was saved last, not the active one, so such a version can hide from a later
 * deployment that an object is still in use.
 */
import { createHash } from 'node:crypto';
import {
  groupOfProgram,
  NO_TEXTS,
  type StructuredObject,
  showFilter,
  type TextElements,
  tidyTexts,
} from '@ecf/abapgit';
import type { Plan } from './plan.ts';
import type {
  AbapSession,
  CheckStatus,
  DeployObject,
  Finding,
  ObjectRef,
  ObjectState,
  PackageSettings,
  Part,
  SourcePart,
  TableSettings,
  TransportRequest,
  ValueDefinition,
  WriteOptions,
} from './port.ts';
import { bringsOnly, containsChangesOf } from './taken-over.ts';

export interface DeployOptions {
  /** The transport request for packages that record changes. */
  readonly transport?: string;
  /** How the packages are set up that the deployment creates. Local packages without it. */
  readonly newPackages?: PackageSettings;
  /** The checks to run after a deployment that succeeded. All but the ATC by default. */
  readonly checks?: {
    readonly syntax?: boolean;
    readonly unitTests?: boolean;
    /**
     * `true` for the system's default variant. Or the variant to use, and the object types the
     * ATC is left out for: those are reported as `left-out` and the system is not asked.
     */
    readonly atc?: boolean | { readonly variant?: string; readonly except?: readonly string[] };
  };
  /**
   * Ends the deployment where ending it leaves the system in order: before anything is written,
   * between two objects while it writes, and before the activation. What was written by then is
   * taken back. From the activation on the deployment goes on to its end, because the system
   * has changed for everyone; only the checks are left out.
   *
   * The calls of the session must not end with this signal: taking back needs them.
   */
  readonly signal?: AbortSignal;
}

export type ObjectResult =
  /** Did not exist; is active as written. */
  | 'created'
  /** Existed; is active as written. */
  | 'changed'
  /** Was stored as written and not active; is active now. */
  | 'activated'
  /** Was active as written already. */
  | 'unchanged'
  | 'deleted'
  /** Was to be deleted and was not there. */
  | 'absent'
  /** What the deployment failed on. */
  | 'failed'
  /** Created by this deployment and removed again, because the deployment failed. */
  | 'withdrawn'
  /** Changed by this deployment and written back as it was, because the deployment failed. */
  | 'restored'
  /** The system holds a version of it that is not active. */
  | 'draft'
  | 'not-written'
  | 'not-deleted';

export interface ObjectReport extends ObjectRef {
  readonly package: string;
  result: ObjectResult;
  /** What the system said, and what the deployment found. */
  readonly messages: string[];
  /** Where the system pointed to in the source. */
  readonly findings: Finding[];
}

export type CheckKind = 'syntax' | 'unit-tests' | 'atc';

export interface CheckReport extends ObjectRef {
  readonly check: CheckKind;
  /**
   * `no-tests`: the unit tests ran and the object has none. That is no pass. `left-out`: the
   * caller asked to leave the check out for objects of this type. That is no pass either, and
   * nothing that failed to run.
   */
  readonly status: CheckStatus | 'no-tests' | 'left-out';
  readonly reason?: string;
  readonly findings: readonly Finding[];
}

export interface DeploymentReport {
  /**
   * `refused`: stopped before anything was written. `failed`: stopped after writing began; the
   * objects say what the system holds now.
   */
  readonly outcome: 'deployed' | 'unchanged' | 'refused' | 'failed';
  /** Why it was refused or failed. */
  readonly problems: readonly string[];
  readonly objects: readonly ObjectReport[];
  /** Empty unless the deployment succeeded: nothing is checked that is not active as written. */
  readonly checks: readonly CheckReport[];
  readonly notes: readonly string[];
  readonly transport: string | null;
  /**
   * Objects the deployment wrote or deleted in a package that records changes, and that the
   * transport request does not hold afterwards. Such an object would not travel with the request.
   */
  readonly notRecorded: readonly ObjectRef[];
  /**
   * Objects the deployment was refused for because the system holds them in a version the
   * change did not start from and does not contain. Not there when nothing was compared.
   */
  readonly unexpected?: readonly ObjectRef[];
  /**
   * Objects the deployment was refused for because it would have brought more than the approved
   * change. Not there when the plan does not say what was approved.
   */
  readonly notApproved?: readonly ObjectRef[];
}

/** What helps when the system holds a version the change did not start from, while it is open. */
export const UPDATE_THE_BRANCH =
  'If another change was deployed since the branch started, update the branch from its target and have the change approved again. If the object was changed in the system directly, bring that version into git first, or take what was done there over into the change.';

const keyOf = (ref: ObjectRef) => `${ref.type} ${ref.name}`;

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/**
 * The hashes the system may give for a source that it stored as it was written.
 *
 * It was seen to keep ABAP source with `\r\n` as line end and CDS source with `\n`, and to drop
 * the line end after the last line of every source but the main source of a class
 * (architecture, section 12.4).
 */
export function hashesOf(source: string): ReadonlySet<string> {
  const lines = source.replace(/\r\n?/g, '\n');
  const open = lines.replace(/\n+$/, '');
  return new Set(
    [lines, open].flatMap((text) => [sha256(text), sha256(text.replace(/\n/g, '\r\n'))]),
  );
}

/** A source without what editors and tools write differently: line ends and blanks at the end. */
const tidy = (source: string) =>
  source
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/\n+$/, '');

/** A source the system writes anew in its own layout, without the layout. */
const withoutLayout = (source: string) =>
  source
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) =>
      line
        .trim()
        .replace(/\s*:\s*/g, ' : ')
        .replace(/\s+/g, ' '),
    )
    .filter((line) => line !== '')
    .join('\n');

/**
 * The content of an object in the ABAP file format as it is compared: without the order of its
 * names and without what says nothing. Its language is left out as for every other object: the
 * system gives an object that of the logon, and the version of ABAP that of its package.
 */
function contentOf({ type, content }: StructuredObject): unknown {
  const plain = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.length === 0 ? undefined : value.map(plain);
    // A maintenance object is given back with what it was not told, as nothing or as `false`.
    if (value === '' || (value === false && type === 'SMBC')) return undefined;
    if (typeof value !== 'object' || value === null) return value;
    const entries = Object.entries(value)
      .map(([name, entry]) => [name, plain(entry)] as const)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return entries.length === 0 ? undefined : Object.fromEntries(entries);
  };
  const { originalLanguage, abapLanguageVersion, ...header } = (content.header ?? {}) as Record<
    string,
    unknown
  >;
  return plain({ ...content, header });
}

/** What two contents differ in, by the names that lead to it. */
function differencesOf(a: unknown, b: unknown, at = ''): string[] {
  const isPlain = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null;
  if (JSON.stringify(a) === JSON.stringify(b)) return [];
  if (!isPlain(a) || !isPlain(b)) return [at || 'the whole'];
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap((name) =>
    differencesOf(a[name], b[name], at === '' ? name : `${at}.${name}`),
  );
}

/** Where the system keeps other values than it was given, for a person to look. */
function notKept(stored: ValueDefinition | null, written: ValueDefinition): string {
  if (stored?.kind !== 'structured' || written.kind !== 'structured') return '';
  const names = differencesOf(contentOf(stored.value), contentOf(written.value));
  return names.length === 0 ? '' : ` It keeps others for: ${names.slice(0, 10).join(', ')}.`;
}

/** The values of an object in a fixed order, for comparison. */
function canonical(definition: ValueDefinition): string {
  switch (definition.kind) {
    case 'dataElement': {
      const v = definition.value;
      return JSON.stringify([
        v.description,
        v.type.kind === 'domain'
          ? ['domain', v.type.domain]
          : ['builtIn', v.type.dataType, v.type.length, v.type.decimals],
        [v.labels.short, v.labels.shortLength, v.labels.medium, v.labels.mediumLength],
        [v.labels.long, v.labels.longLength, v.labels.heading, v.labels.headingLength],
        [v.searchHelp, v.searchHelpParameter, v.setGetParameter, v.defaultComponentName],
        [v.changeDocument, v.deactivateInputHistory],
      ]);
    }
    case 'domain': {
      const v = definition.value;
      return JSON.stringify([
        v.description,
        [v.dataType, v.length, v.decimals, v.outputLength],
        [v.conversionExit, v.signed, v.lowercase, v.valueTable],
        v.fixedValues.map((value) => [value.low, value.high, value.description]),
      ]);
    }
    case 'messageClass': {
      const v = definition.value;
      return JSON.stringify([
        v.description,
        v.messages
          .map((message) => [message.number, message.text])
          .sort(([a], [b]) => (a as string).localeCompare(b as string)),
      ]);
    }
    case 'serviceBinding': {
      const v = definition.value;
      return JSON.stringify([
        v.description,
        [v.odataVersion, v.category, v.serviceName, v.serviceVersion, v.serviceDefinition],
      ]);
    }
    case 'tableType': {
      const v = definition.value;
      return JSON.stringify([
        v.description,
        [v.rowType.toUpperCase(), v.builtIn, v.length, v.decimals, v.plain],
      ]);
    }
    case 'lockObject': {
      const v = definition.value;
      return JSON.stringify([
        v.description,
        v.remote,
        v.tables.map((table) => [table.table, table.mode]),
        v.parameters.map((parameter) => [parameter.name, parameter.table, parameter.field]).sort(),
      ]);
    }
    case 'enhancement': {
      const v = definition.value;
      return JSON.stringify([
        v.description,
        v.spot,
        v.implementations
          .map((entry) => [
            ...[entry.name, entry.text, entry.badi, entry.class, entry.active, entry.isDefault],
            entry.filter === null ? '' : showFilter(entry.filter),
          ])
          .sort(([a], [b]) => String(a).localeCompare(String(b))),
      ]);
    }
    case 'document': {
      const v = definition.value;
      return JSON.stringify(
        v.sections
          .filter((section) => section.text.trim() !== '')
          .map((section) => [section.node.toUpperCase(), tidy(section.text.trim())])
          .sort(([a], [b]) => (a as string).localeCompare(b as string)),
      );
    }
    case 'structured': {
      const v = definition.value;
      return JSON.stringify([v.type, contentOf(v)]);
    }
  }
}

/** Whether two objects that are written as values hold the same, whatever the order. */
export function sameValues(a: ValueDefinition, b: ValueDefinition): boolean {
  return a.kind === b.kind && canonical(a) === canonical(b);
}

/** Whether two sources are the same but for the layout the system gives a source it rewrites. */
export function sameRewritten(a: string, b: string): boolean {
  return withoutLayout(a) === withoutLayout(b);
}

const sameSettings = (a: TableSettings, b: TableSettings) =>
  a.dataClass === b.dataClass &&
  a.sizeCategory === b.sizeCategory &&
  a.logging === b.logging &&
  a.buffering === b.buffering &&
  a.bufferingType === b.bufferingType &&
  a.bufferedKeyFields === b.bufferedKeyFields;

/** Whether two objects have the same text elements, whatever the order. */
export const sameTexts = (a: TextElements, b: TextElements): boolean =>
  JSON.stringify(tidyTexts(a)) === JSON.stringify(tidyTexts(b));

const reasonOf = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').slice(0, 500);

/**
 * Whether a package that is created with these settings records changes: one in a software
 * component other than the local one, or with a transport layer.
 */
const recordsWhenNew = (settings: PackageSettings | undefined): boolean =>
  (settings?.transportLayer ?? '') !== '' ||
  !['', 'LOCAL'].includes((settings?.softwareComponent ?? '').toUpperCase());

/**
 * The object a part belongs to, by the type the system gives the part in a transport request.
 * Seen on A4H: `METH`, `CINC`, `MESS`, `TABT`. The others are the system's further parts of the
 * same objects.
 */
const PART_OF: Readonly<Record<string, string>> = {
  METH: 'CLAS',
  CINC: 'CLAS',
  CPUB: 'CLAS',
  CPRO: 'CLAS',
  CPRI: 'CLAS',
  CLSD: 'CLAS',
  INTD: 'INTF',
  MESS: 'MSAG',
  TABD: 'TABL',
  TABT: 'TABL',
  INDX: 'TABL',
  DOMD: 'DOMA',
  DTED: 'DTEL',
  TTYD: 'TTYP',
  ENQD: 'ENQU',
  REPS: 'PROG',
  REPT: 'PROG',
  REPO: 'PROG',
};

/**
 * Whether an entry of a transport request stands for the object: the object itself, or a part of
 * it. A change to an object that came with an earlier request is recorded as parts: a method, an
 * include of a class, a single message (architecture, section 12.4). The system names a part by
 * the name of the object, filled up with blanks or `=` where a further name follows, or followed
 * by the number of the message.
 */
function standsFor(
  entry: TransportRequest['objects'][number],
  ref: ObjectRef & { readonly modules?: readonly string[] },
): boolean {
  const name = entry.name.toUpperCase();
  if (ref.type === 'FUGR' && !entry.whole) {
    return entry.type === 'FUNC'
      ? (ref.modules ?? []).includes(name.trim())
      : groupOfProgram(name.trim()) === ref.name;
  }
  if (entry.whole) return entry.type === ref.type && name === ref.name;
  const owner = PART_OF[entry.type];
  if ((owner !== undefined && owner !== ref.type) || !name.startsWith(ref.name)) return false;
  const rest = name.slice(ref.name.length);
  return rest === '' || /^[ =]/.test(rest) || (ref.type === 'MSAG' && /^\d{3}$/.test(rest));
}

/**
 * What a transport request holds, as objects: each object once, whether the request records
 * it as a whole or by its parts. An entry ECF cannot name the object of, such as a single
 * function module, is returned as it stands, so that nobody takes it for checked.
 */
export function objectsOfRequest(request: Pick<TransportRequest, 'objects'>): {
  objects: ObjectRef[];
  other: string[];
} {
  const objects = new Map<string, ObjectRef>();
  const other = new Set<string>();
  for (const entry of request.objects) {
    const name = entry.name.toUpperCase();
    let ref: ObjectRef | undefined;
    if (entry.whole) ref = { type: entry.type, name: name.trim() };
    else {
      const owner = PART_OF[entry.type];
      // The name of the object, before the blanks or `=` that fill it up, or before the
      // number of a message.
      const of = owner === 'MSAG' ? name.replace(/\d{3}$/, '') : (name.split(/[ =]/)[0] ?? '');
      if (owner !== undefined && of !== '') ref = { type: owner, name: of };
      // A program of a function group is recorded under its own name.
      const group = owner === 'PROG' ? groupOfProgram(of) : undefined;
      if (group !== undefined) ref = { type: 'FUGR', name: group };
    }
    if (ref === undefined || ref.name === '') {
      other.add(`${entry.whole ? 'R3TR' : 'LIMU'} ${entry.type} ${name.trim()}`);
      continue;
    }
    objects.set(`${ref.type} ${ref.name}`, ref);
  }
  return { objects: [...objects.values()], other: [...other] };
}

/** What is written and activated one by one when all else is active, in the order of writing. */
const FOLLOWING: ReadonlySet<string> = new Set(['SAJC', 'SAJT', 'SKTD']);

type Action = 'create' | 'change' | 'activate' | 'none';

interface Looked {
  readonly object: DeployObject;
  readonly state: ObjectState;
  readonly action: Action;
  /** For a change of source: the parts that are not stored as they are to be. */
  readonly parts: readonly SourcePart[];
  /** Whether the system held a version of it that is not active when it was read. */
  readonly draft: boolean;
  /** For a function group: the parts the change takes out and the system has. */
  readonly removed: readonly Part[];
}

/** An object this deployment changed, with what it was before as far as it was overwritten. */
interface Changed {
  readonly entry: Looked;
  /** The parts that were written, as they were before. */
  readonly parts: SourcePart[];
  /** The parts that were written and were not there before: nothing can be written back for them. */
  readonly added: Part[];
  values?: { readonly description: string; readonly definition: ValueDefinition };
}

/** Thrown inside a deployment to end it; the report carries the reason. */
class Stopped extends Error {}

const STOPPED = 'The deployment was stopped: the step was cancelled, or its time was over.';

/** Whether a part holds nothing anybody wrote: no source, or the lines the system puts there. */
const unwritten = (source: string | null): boolean =>
  source === null ||
  source
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .every((line) => line.trim() === '' || line.startsWith('*"*'));

/**
 * Carries out a plan in a system.
 *
 * @returns The report. It is returned for a deployment that failed as well: failing is an
 *   answer, and the report says what the system holds.
 */
export async function deploy(
  plan: Plan,
  session: AbapSession,
  options: DeployOptions = {},
): Promise<DeploymentReport> {
  const write: WriteOptions = options.transport ? { transport: options.transport } : {};
  const problems: string[] = [];
  const notes: string[] = [...plan.notes];
  const reports = new Map<string, ObjectReport>();
  for (const object of plan.writes) {
    reports.set(keyOf(object), {
      type: object.type,
      name: object.name,
      package: object.package,
      result: 'not-written',
      messages: [],
      findings: [],
    });
  }
  const deletionReports = new Map<string, ObjectReport>();
  for (const ref of plan.deletions) {
    deletionReports.set(keyOf(ref), {
      type: ref.type,
      name: ref.name,
      package: ref.package,
      result: 'not-deleted',
      messages: [],
      findings: [],
    });
  }
  const reportOf = (ref: ObjectRef) => reports.get(keyOf(ref)) as ObjectReport;
  const finish = (
    outcome: DeploymentReport['outcome'],
    checks: readonly CheckReport[] = [],
  ): DeploymentReport => ({
    outcome,
    problems,
    objects: [...reports.values(), ...deletionReports.values()],
    checks,
    notes,
    transport: options.transport ?? null,
    notRecorded,
    ...(plan.earlier === undefined ? {} : { unexpected }),
    ...(plan.approved === undefined ? {} : { notApproved }),
  });

  /**
   * Whether the part a developer sees is the part that is to be written.
   *
   * @param hash The hash of what a developer sees, as the state gave it.
   */
  const partIs = async (
    object: DeployObject,
    part: SourcePart,
    hash: string | null | undefined,
  ): Promise<boolean> => {
    if (object.definition.kind !== 'source' || hash === null || hash === undefined) return false;
    const kept = object.definition.layout === 'kept';
    if (kept && hashesOf(part.source).has(hash)) return true;
    const stored = await session.source(object, part.part);
    if (stored === null) return false;
    return kept
      ? tidy(stored) === tidy(part.source)
      : withoutLayout(stored) === withoutLayout(part.source);
  };

  /** The versions of each object the change started from, where the plan carries them. */
  const earlier = new Map<string, DeployObject[]>();
  for (const object of plan.earlier ?? []) {
    earlier.set(keyOf(object), [...(earlier.get(keyOf(object)) ?? []), object]);
  }

  /**
   * Whether the system holds an object as one revision has it that the change started from, or
   * the change took over what was done to it in the system since: then writing over it loses
   * nothing (requirements TEC-06, D48). Compared as everywhere here, so that the layout of a
   * source alone never makes a difference.
   *
   * @param was The object as the earlier revision has it.
   * @param parts For a change of source: the parts that are written. Without it, for a
   *   deletion, every part the earlier revision had is compared.
   */
  const startedFrom = async (
    was: DeployObject,
    state: ObjectState,
    parts?: readonly SourcePart[],
  ): Promise<boolean> => {
    const { definition } = was;
    if (definition.kind === 'package') return true;
    if (definition.kind !== 'source') {
      return state.values !== null && canonical(state.values) === canonical(definition);
    }
    const plain = definition.layout === 'kept' ? tidy : withoutLayout;
    for (const name of (parts ?? definition.parts).map((part) => part.part)) {
      const had = definition.parts.find((part) => part.part === name);
      if (had !== undefined && (await partIs(was, had, state.parts[name]?.inactive))) continue;
      const stored = await session.source(was, name);
      // A part the earlier revision did not have, and nobody wrote in the system either.
      if (had === undefined && unwritten(stored)) continue;
      const now = parts?.find((part) => part.part === name);
      if (
        stored !== null &&
        now !== undefined &&
        containsChangesOf(plain(had?.source ?? ''), plain(stored), plain(now.source))
      ) {
        continue;
      }
      return false;
    }
    return true;
  };

  /**
   * A program this revision changes or deletes that used the include before. Read from the files:
   * the system does not say who uses an include.
   */
  const usedInRevision = (include: ObjectRef): DeployObject | undefined => {
    const statement = new RegExp(
      `^\\s*include[\\s:][^.]*(?<![\\w/])${include.name.replace(/[$/]/g, '\\$&')}(?![\\w/])`,
      'im',
    );
    return (plan.earlier ?? []).find(
      ({ definition, ...object }) =>
        keyOf(object) !== keyOf(include) &&
        definition.kind === 'source' &&
        definition.parts.some((entry) => statement.test(entry.source)),
    );
  };

  /** Objects the system holds in a version the change did not start from. */
  const unexpected: ObjectRef[] = [];
  /**
   * Looks at an object that is about to be written over or deleted, where the plan says what the
   * change started from.
   */
  const look = async (
    report: ObjectReport,
    state: ObjectState,
    parts?: readonly SourcePart[],
  ): Promise<void> => {
    if (plan.earlier === undefined) return;
    const versions = earlier.get(keyOf(report));
    if (versions === undefined) {
      notes.push(
        `${keyOf(report)}: the system holds an object of that name already, and the revisions the change started from do not have it. It is written over.`,
      );
      return;
    }
    for (const was of versions) {
      if (await startedFrom(was, state, parts)) return;
    }
    unexpected.push({ type: report.type, name: report.name });
    report.messages.push(
      'The system holds a version of it that this change did not start from, and that the change does not contain.',
    );
  };

  /**
   * Whether the text elements the system holds are those the change started from, or those it
   * brings. Text elements are written as a whole, so others would be lost.
   */
  const textsStartedFrom = async (object: DeployObject): Promise<boolean> => {
    const versions = earlier.get(keyOf(object));
    if (object.texts === undefined || versions === undefined) return true;
    const held = await session.texts(object);
    return [object, ...versions].some((was) => sameTexts(held, was.texts ?? NO_TEXTS));
  };

  const approved = new Map((plan.approved ?? []).map((object) => [keyOf(object), object]));
  /** Objects of which the revision holds more than the approved change and the system. */
  const notApproved: ObjectRef[] = [];
  /**
   * Looks at an object that is about to be created or changed, where the plan writes a later
   * revision than the one people approved: what that brings has to be the approved change.
   */
  const lookForMore = async (
    object: DeployObject,
    exists: boolean,
    parts: readonly SourcePart[] = [],
  ): Promise<void> => {
    if (plan.approved === undefined) return;
    const agreed = approved.get(keyOf(object));
    const { definition } = object;
    const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
    const keeps = (part: Part) =>
      agreed?.definition.kind === 'source' &&
      agreed.definition.parts.some((kept) => kept.part === part);
    let only =
      agreed !== undefined &&
      !(object.removed ?? []).some(keeps) &&
      agreed.definition.kind === definition.kind &&
      agreed.description === object.description &&
      agreed.structure === object.structure &&
      agreed.include === object.include &&
      same(agreed.texts, object.texts) &&
      same(agreed.settings, object.settings);
    if (only && agreed !== undefined) {
      if (definition.kind === 'source' && agreed.definition.kind === 'source') {
        const plain = definition.layout === 'kept' ? tidy : withoutLayout;
        const from = earlier.get(keyOf(object))?.[0]?.definition;
        const sourceIn = (of: DeployObject['definition'] | undefined, part: Part) =>
          plain(
            (of?.kind === 'source' && of.parts.find((entry) => entry.part === part)?.source) || '',
          );
        for (const part of parts) {
          const stored = exists ? await session.source(object, part.part) : null;
          only =
            only &&
            bringsOnly(
              { from: sourceIn(from, part.part), to: sourceIn(agreed.definition, part.part) },
              unwritten(stored) ? '' : plain(stored ?? ''),
              plain(part.source),
            );
        }
      } else if (definition.kind !== 'source' && definition.kind !== 'package') {
        only =
          agreed.definition.kind !== 'source' &&
          agreed.definition.kind !== 'package' &&
          sameValues(agreed.definition, definition);
      } else {
        only = same(agreed.definition, definition);
      }
    }
    if (!only) notApproved.push({ type: object.type, name: object.name });
  };
  const stopIfAsked = (said: string) => {
    if (!options.signal?.aborted) return;
    problems.push(said);
    throw new Stopped(said);
  };

  // What the system has, and what is to be done about each object.

  const looked: Looked[] = [];
  const deletable: (ObjectRef & { readonly package: string })[] = [];
  /** What is written or deleted in packages that record changes. */
  const recorded: (ObjectRef & {
    readonly package: string;
    readonly modules?: readonly string[];
  })[] = [];
  const notRecorded: ObjectRef[] = [];
  try {
    const inactive = new Set((await session.inactive()).map(keyOf));
    for (const object of plan.writes) {
      stopIfAsked(`${STOPPED} Nothing was written.`);
      const state = await session.state(object);
      const { definition } = object;
      if (!state.exists) {
        await lookForMore(object, false, definition.kind === 'source' ? definition.parts : []);
        looked.push({ object, state, action: 'create', parts: [], draft: false, removed: [] });
        continue;
      }
      if (
        definition.kind !== 'package' &&
        state.package !== null &&
        state.package.toUpperCase() !== object.package.toUpperCase()
      ) {
        problems.push(
          `${keyOf(object)} is in the package ${state.package} in the system, and in ${object.package} in the files.`,
        );
        continue;
      }
      if (definition.kind === 'package') {
        looked.push({ object, state, action: 'none', parts: [], draft: false, removed: [] });
      } else if (definition.kind === 'source') {
        if (state.description !== null && state.description !== object.description) {
          notes.push(
            `${keyOf(object)}: the description in the system differs from the files; a description is not changed yet.`,
          );
        }
        const parts: SourcePart[] = [];
        let active = true;
        for (const part of definition.parts) {
          const stored = state.parts[part.part];
          if (!(await partIs(object, part, stored?.inactive))) parts.push(part);
          else if (stored?.active !== stored?.inactive) active = false;
        }
        const removed = (object.removed ?? []).filter((part) => state.parts[part] !== undefined);
        const action: Action =
          parts.length > 0 || removed.length > 0
            ? 'change'
            : !active || inactive.has(keyOf(object))
              ? 'activate'
              : 'none';
        const draft =
          inactive.has(keyOf(object)) ||
          Object.values(state.parts).some((part) => part?.active !== part?.inactive);
        if (action === 'change') {
          // A part that is taken out is looked at like one that is written: with nothing in it.
          await look(reportOf(object), state, [
            ...parts,
            ...removed.map((part) => ({ part, source: '' })),
          ]);
        }
        if (object.texts !== undefined && !(await textsStartedFrom(object))) {
          const report = reportOf(object);
          if (!unexpected.some((ref) => keyOf(ref) === keyOf(object))) {
            unexpected.push({ type: object.type, name: object.name });
          }
          report.messages.push(
            'The system holds text elements of it that this change did not start from.',
          );
        }
        // The technical settings of a table and text elements are written apart from the source.
        if (action === 'change' || object.settings !== undefined || object.texts !== undefined) {
          await lookForMore(object, true, parts);
        }
        looked.push({ object, state, action, parts, draft, removed });
      } else {
        const same = state.values !== null && canonical(state.values) === canonical(definition);
        const action: Action = !same ? 'change' : inactive.has(keyOf(object)) ? 'activate' : 'none';
        if (action === 'change') {
          await look(reportOf(object), state);
          await lookForMore(object, true);
        }
        const draft = inactive.has(keyOf(object));
        looked.push({ object, state, action, parts: [], draft, removed: [] });
      }
    }

    // A new object needs its package. A package the revision does not create has to exist.
    const created = new Set(
      looked
        .filter((entry) => entry.object.definition.kind === 'package' && entry.action === 'create')
        .map((entry) => entry.object.name),
    );
    const needed = new Set(
      looked
        .filter((entry) => entry.action === 'create' && entry.object.definition.kind !== 'package')
        .map((entry) => entry.object.package),
    );
    for (const name of [...needed].sort()) {
      if (created.has(name)) continue;
      if (!(await session.state({ type: 'DEVC', name })).exists) {
        problems.push(
          `The package ${name} does not exist in the system, and the revision does not create it.`,
        );
      }
    }

    // A deletion that would leave an object the revision does not touch without what it uses.
    const going = new Set(plan.deletions.map(keyOf));
    const touched = new Set(plan.writes.map(keyOf));
    for (const { object, removed } of looked) {
      for (const part of removed) {
        const [kind, name = ''] = part.split(' ');
        if (kind !== 'module') continue;
        const { users, complete } = await session.users({ type: 'FUNC', name });
        for (const user of users) {
          if (going.has(keyOf(user)) || touched.has(keyOf(user))) continue;
          problems.push(
            `The function module ${name} of ${keyOf(object)} cannot be deleted: ${keyOf(user)}${user.package ? ` in the package ${user.package}` : ''} uses it, and the revision does not change that object.`,
          );
        }
        if (!complete) {
          problems.push(
            `The function module ${name} of ${keyOf(object)} cannot be deleted: the system returned only a part of the list of objects that use it.`,
          );
        }
      }
    }
    for (const ref of plan.deletions) {
      const report = deletionReports.get(keyOf(ref)) as ObjectReport;
      if (ref.type === 'DEVC') {
        notes.push(`The package ${ref.name} is not deleted; deleting packages is not built yet.`);
        continue;
      }
      stopIfAsked(`${STOPPED} Nothing was written.`);
      const state = await session.state(ref);
      if (!state.exists) {
        report.result = 'absent';
        continue;
      }
      await look(report, state);
      const { users, complete, notKept: unknownUsers } = await session.users(ref);
      if (unknownUsers && ref.type !== 'PROG') {
        notes.push(
          `${keyOf(ref)}: the system keeps no list of what uses an object of this type; whether something uses it is not known.`,
        );
      } else if (unknownUsers) {
        const user = usedInRevision(ref);
        if (user === undefined) {
          problems.push(
            `${keyOf(ref)} cannot be deleted: the system keeps no list of the programs that use an include, and no program this revision changes or deletes used it. Delete it in the system, where a person can look.`,
          );
        } else {
          notes.push(
            `${keyOf(ref)}: the system keeps no list of the programs that use an include. ${keyOf(user)} used it, and this revision changes or deletes that program; whether others use it is not known.`,
          );
        }
      }
      const left = users.filter((user) => !going.has(keyOf(user)) && !touched.has(keyOf(user)));
      for (const user of left) {
        problems.push(
          `${keyOf(ref)} cannot be deleted: ${keyOf(user)}${user.package ? ` in the package ${user.package}` : ''} uses it, and the revision does not change that object.`,
        );
      }
      if (left.length === 0 && !complete) {
        problems.push(
          `${keyOf(ref)} cannot be deleted: the system returned only a part of the list of objects that use it.`,
        );
      }
      deletable.push(ref);
    }
    if (unexpected.length > 0) {
      problems.push(
        `The system holds ${unexpected.map(keyOf).join(', ')} in a version that is neither the one this change started from nor the one it brings, and the deployment would write over it. ${UPDATE_THE_BRANCH}`,
      );
    }

    if (notApproved.length > 0) {
      problems.push(
        `The revision holds more of ${notApproved.map(keyOf).join(', ')} than the approved change and what the system holds.`,
      );
    }

    // A package that records changes takes them in a transport request only, and an object that
    // an open request holds in that request only (requirements DEP-07, RUN-13).
    const newPackages = new Map(
      looked
        .filter((entry) => entry.object.definition.kind === 'package' && entry.action === 'create')
        .map((entry) => [entry.object.name, entry.object.definition] as const),
    );
    const known = new Map<string, boolean>();
    const records = async (name: string): Promise<boolean> => {
      let answer = known.get(name);
      if (answer === undefined) {
        answer = newPackages.has(name)
          ? recordsWhenNew(options.newPackages)
          : await session.records(name);
        known.set(name, answer);
      }
      return answer;
    };
    for (const [name, definition] of newPackages) {
      const parent = definition.kind === 'package' ? definition.parent : null;
      if (parent !== null && !recordsWhenNew(options.newPackages) && (await records(parent))) {
        problems.push(
          `The package ${name} would be created as a local package in ${parent}, which records changes in transport requests. The deployment has to be told the software component and the transport layer of new packages.`,
        );
      }
    }
    for (const { object, action } of looked) {
      const packageName = object.definition.kind === 'package' ? object.name : object.package;
      if (!(await records(packageName))) continue;
      let writes = action === 'create' || action === 'change';
      if (!writes && object.texts !== undefined) {
        writes = !sameTexts(await session.texts(object), object.texts);
      }
      if (!writes && object.type === 'TABL' && object.settings !== undefined) {
        const current = await session.settings(object);
        writes = current === null || !sameSettings(current, object.settings);
      }
      if (!writes) continue;
      const modules =
        object.definition.kind === 'source'
          ? [...object.definition.parts.map(({ part }) => part), ...(object.removed ?? [])]
              .filter((part) => part.startsWith('module '))
              .map((part) => part.slice('module '.length))
          : [];
      recorded.push({
        type: object.type,
        name: object.name,
        package: packageName,
        ...(modules.length > 0 ? { modules } : {}),
      });
    }
    for (const ref of deletable) {
      if (await records(ref.package)) recorded.push(ref);
    }
    if (recorded.length > 0) {
      const packages = [...new Set(recorded.map((ref) => ref.package))].sort();
      const named =
        packages.length === 1
          ? `The package ${packages[0]} records`
          : `The packages ${packages.join(', ')} record`;
      const request = options.transport ? await session.request(options.transport) : null;
      if (!options.transport) {
        problems.push(
          `${named} changes in transport requests, and the deployment was given no transport request.`,
        );
      } else if (request === null) {
        problems.push(`The transport request ${options.transport} does not exist in the system.`);
      } else if (!request.modifiable) {
        problems.push(
          `The transport request ${options.transport} is released and takes no more changes.`,
        );
      } else {
        const own = new Set([request.id, ...request.tasks].map((id) => id.toUpperCase()));
        for (const ref of recorded) {
          const held = await session.heldBy(ref);
          if (held === null || own.has(held.request.toUpperCase())) continue;
          problems.push(
            `${keyOf(ref)} is held by the transport request ${held.request}${held.owner ? ` of ${held.owner}` : ''}, and the system takes changes to it in that request only.`,
          );
        }
      }
    }
  } catch (error) {
    if (!(error instanceof Stopped)) {
      problems.push(`The system could not be read: ${reasonOf(error)}`);
    }
  }
  if (problems.length > 0) return finish('refused');

  for (const entry of looked) {
    if (entry.action === 'none') reportOf(entry.object).result = 'unchanged';
  }

  // Writing. From here on the system changes.

  const createdHere: DeployObject[] = [];
  const changedHere: Changed[] = [];
  const fail = (ref: ObjectRef, message: string): never => {
    const report = reportOf(ref);
    report.result = 'failed';
    report.messages.push(message);
    problems.push(`${keyOf(ref)}: ${message}`);
    throw new Stopped(message);
  };

  /** Takes back what can be taken back, and says what stays. */
  const withdraw = async () => {
    for (const object of [...createdHere].reverse()) {
      const report = reportOf(object);
      if (object.definition.kind === 'package') {
        report.result = report.result === 'failed' ? 'failed' : 'created';
        report.messages.push('The package was created and is kept.');
        continue;
      }
      let removed = false;
      let said = '';
      try {
        const outcome = await session.delete(object, write);
        removed = outcome.ok;
        if (!outcome.ok) said = outcome.message;
      } catch (error) {
        said = reasonOf(error);
      }
      if (removed) {
        if (report.result !== 'failed') report.result = 'withdrawn';
        report.messages.push('It was created by this deployment and removed again.');
      } else {
        if (report.result !== 'failed') report.result = 'draft';
        report.messages.push(
          `It was created by this deployment and could not be removed again: ${said}`,
        );
      }
    }
    // What was changed is written back as it was. An object that had no other version than its
    // active one is activated again, which leaves it without one; an object that had one keeps it.
    const reactivate: DeployObject[] = [];
    for (const changed of [...changedHere].reverse()) {
      const { object } = changed.entry;
      // Nothing of it was written: there is nothing to put back, and nothing to activate.
      if (changed.parts.length === 0 && changed.added.length === 0 && !changed.values) continue;
      const report = reportOf(object);
      let said = '';
      try {
        for (const part of changed.parts) {
          const outcome = await session.writePart(object, part, write);
          if (!outcome.ok) said = outcome.message;
        }
        if (changed.values) {
          const outcome = await session.writeValues({ ...object, ...changed.values }, write);
          if (!outcome.ok) said = outcome.message;
        }
        // What was added to a function group can be taken out again, unlike a part of a class.
        for (const part of object.type === 'FUGR' ? [...changed.added].reverse() : []) {
          const outcome = await session.deletePart(object, part, write);
          if (!outcome.ok) said = outcome.message;
          else changed.added.splice(changed.added.indexOf(part), 1);
        }
      } catch (error) {
        said = reasonOf(error);
      }
      if (said !== '') {
        if (report.result !== 'failed') report.result = 'draft';
        report.messages.push(
          `The system holds the version that was written. It is not active, and could not be put back: ${said}`,
        );
      } else if (changed.added.length > 0) {
        // Activating the object again would make the new part live: the opposite of taking it back.
        if (report.result !== 'failed') report.result = 'draft';
        report.messages.push(
          `The active version is as it was. The system also holds a version that is not active, with what this deployment added and could not take away again: ${changed.added.join(', ')}.`,
        );
      } else if (changed.entry.draft) {
        if (report.result !== 'failed') report.result = 'restored';
        report.messages.push(
          'It was put back as it was: with a version that is not active, which it had before.',
        );
      } else {
        reactivate.push(object);
      }
    }
    if (reactivate.length > 0) {
      let said = '';
      try {
        const activation = await session.activate(reactivate);
        if (!activation.ok) said = activation.message.replace(/\s+/g, ' ').slice(0, 500);
      } catch (error) {
        said = reasonOf(error);
      }
      for (const object of reactivate) {
        const report = reportOf(object);
        if (said === '') {
          if (report.result !== 'failed') report.result = 'restored';
          report.messages.push('It was put back as it was.');
        } else {
          if (report.result !== 'failed') report.result = 'draft';
          report.messages.push(
            `Its source was put back as it was, but the system lists it as not active: ${said}`,
          );
        }
      }
    }
    for (const entry of looked) {
      if (entry.action !== 'activate') continue;
      const report = reportOf(entry.object);
      if (report.result !== 'failed') report.result = 'draft';
      report.messages.push(
        'The system held a version that is not active before this deployment, and still does.',
      );
    }
  };

  const following = looked.filter(
    (entry) => entry.action !== 'none' && FOLLOWING.has(entry.object.type),
  );
  const together = looked.filter((entry) => !FOLLOWING.has(entry.object.type));
  const toActivate = together.filter(
    (entry) => entry.action !== 'none' && entry.object.definition.kind !== 'package',
  );

  /**
   * Writes and activates an object that needs others to be active. What was activated before it
   * stays; the object itself is taken back when the system refuses it.
   *
   * @returns Why it failed, or nothing.
   */
  const follow = async ({ object, state, action }: Looked): Promise<string> => {
    const isAsWritten = (values: ValueDefinition | null) =>
      values !== null &&
      object.definition.kind !== 'source' &&
      object.definition.kind !== 'package' &&
      canonical(values) === canonical(object.definition);
    const attempt = async (): Promise<string> => {
      if (action !== 'activate') {
        const outcome =
          action === 'create'
            ? await session.create(object, write)
            : await session.writeValues(object, write);
        if (!outcome.ok) return `The system refused it: ${outcome.message}`;
        if (!isAsWritten((await session.state(object)).values)) {
          return 'The system did not store the values as they were written.';
        }
      }
      const activation = await session.activate([object]);
      if (!activation.ok) return activation.message.replace(/\s+/g, ' ').slice(0, 1000);
      const open = (await session.inactive()).map(keyOf).includes(keyOf(object));
      return open || !isAsWritten((await session.state(object)).values)
        ? 'The active version is not the one that was written.'
        : '';
    };
    const said = await attempt().catch(reasonOf);
    if (said === '' || action === 'activate') return said;
    const back = async (): Promise<string> => {
      if (action === 'create') {
        if (!(await session.state(object)).exists) return '';
        const outcome = await session.delete(object, write);
        return outcome.ok ? 'It was removed again.' : `It is still there: ${outcome.message}`;
      }
      if (state.values === null) return '';
      const before = { description: state.description ?? '', definition: state.values };
      const outcome = await session.writeValues({ ...object, ...before }, write);
      const activation = outcome.ok ? await session.activate([object]) : outcome;
      return activation.ok
        ? 'It was put back as it was.'
        : `It could not be put back: ${activation.message}`;
    };
    return `${said} ${await back().catch((error) => `It could not be taken back: ${reasonOf(error)}`)}`.trim();
  };

  // Asked between two objects, never inside one: an object is written whole or not at all.
  const taken = `${STOPPED} What it had written was taken back as far as the objects say.`;
  try {
    for (const entry of together) {
      if (entry.action !== 'none') stopIfAsked(taken);
      const { object } = entry;
      const { definition } = object;
      if (entry.action === 'create') {
        const outcome = await session.create(
          object,
          definition.kind === 'package' && options.newPackages
            ? { ...write, newPackage: options.newPackages }
            : write,
        );
        if (!outcome.ok) {
          // The system may have kept the object without what was refused. Then it is this
          // deployment's to remove.
          const after = await session.state(object).catch(() => undefined);
          if (after?.exists) createdHere.push(object);
          fail(object, `The system refused to create it: ${outcome.message}`);
        }
        createdHere.push(object);
        if (definition.kind === 'package') {
          reportOf(object).result = 'created';
          continue;
        }
        if (definition.kind === 'source') {
          for (const part of definition.parts) {
            if (part.part === 'main') continue;
            const written = await session.writePart(object, part, write);
            if (!written.ok) {
              fail(object, `The system refused the part ${part.part}: ${written.message}`);
            }
          }
        }
      } else if (entry.action === 'change') {
        const changed: Changed = { entry, parts: [], added: [] };
        changedHere.push(changed);
        if (definition.kind === 'source') {
          for (const part of entry.parts) {
            // What the part was, so that it can be written back.
            const before = await session.source(object, part.part);
            const expected = entry.state.parts[part.part]?.inactive;
            const written = await session.writePart(object, part, {
              ...write,
              ...(expected ? { expected } : {}),
            });
            if (written.ok || written.unknown) {
              if (before === null) changed.added.push(part.part);
              else changed.parts.push({ part: part.part, source: before });
            }
            if (!written.ok) {
              fail(object, `The system refused the part ${part.part}: ${written.message}`);
            }
          }
        } else {
          const written = await session.writeValues(object, write);
          if ((written.ok || written.unknown) && entry.state.values) {
            changed.values = {
              description: entry.state.description ?? object.description,
              definition: entry.state.values,
            };
          }
          if (!written.ok) fail(object, `The system refused the change: ${written.message}`);
        }
      }
    }

    // What was written has to be what the system stored: it keeps an empty template of an object
    // whose source it refused.
    for (const entry of toActivate) {
      if (entry.action === 'activate') continue;
      stopIfAsked(taken);
      const { object } = entry;
      const state = await session.state(object);
      if (object.definition.kind === 'source') {
        for (const part of object.definition.parts) {
          if (!(await partIs(object, part, state.parts[part.part]?.inactive))) {
            fail(object, `The system did not store the part ${part.part} as it was written.`);
          }
        }
      } else if (object.definition.kind !== 'package') {
        if (state.values === null || canonical(state.values) !== canonical(object.definition)) {
          fail(
            object,
            `The system did not store the values as they were written.${notKept(state.values, object.definition)}`,
          );
        }
      }
    }

    if (toActivate.length > 0) {
      // The last moment to stop: an activation is not taken back.
      stopIfAsked(taken);
      const refs = toActivate.map((entry) => entry.object);
      const activation = await session.activate(refs);
      if (!activation.ok) {
        // The system names the object with the error where it can; its syntax check of what is
        // stored says where in the source.
        const named = activation.objects.filter((object) => object.error);
        let checked: Awaited<ReturnType<AbapSession['syntax']>> = [];
        try {
          checked = await session.syntax(refs, 'inactive');
        } catch {
          // The activation has failed either way; the check would only have added the place.
        }
        const causes = new Set<string>();
        for (const object of named) {
          if (!reports.has(keyOf(object))) continue;
          causes.add(keyOf(object));
          reportOf(object).messages.push(object.message);
        }
        refs.forEach((ref, index) => {
          const result = checked[index];
          if (result?.status !== 'failed') return;
          causes.add(keyOf(ref));
          reportOf(ref).findings.push(...result.findings);
        });
        const [only] = refs;
        if (causes.size === 0 && refs.length === 1 && only) {
          // One object was activated: whatever the system said, it said it about this one.
          causes.add(keyOf(only));
          reportOf(only).messages.push(activation.message.replace(/\s+/g, ' ').slice(0, 1000));
        }
        for (const ref of refs) {
          if (causes.has(keyOf(ref))) reportOf(ref).result = 'failed';
        }
        problems.push(
          causes.size > 0
            ? `The activation failed on ${[...causes].sort().join(', ')}. No object of the revision was activated.`
            : `The activation failed, and the system named no object: ${activation.message.replace(/\s+/g, ' ').slice(0, 500)}`,
        );
        throw new Stopped('activation');
      }
    }
  } catch (error) {
    if (!(error instanceof Stopped)) {
      problems.push(`The deployment was interrupted: ${reasonOf(error)}`);
    }
    await withdraw();
    return finish('failed');
  }

  // After the activation nothing is taken back: the system has changed for everyone.

  try {
    let verified = true;
    const inactive = new Set((await session.inactive()).map(keyOf));
    for (const entry of toActivate) {
      const { object } = entry;
      const report = reportOf(object);
      const state = await session.state(object);
      let active = state.exists && !inactive.has(keyOf(object));
      const { definition } = object;
      if (active && definition.kind === 'source') {
        for (const part of definition.parts) {
          const stored = state.parts[part.part];
          if (
            stored?.active !== stored?.inactive ||
            !(await partIs(object, part, stored?.inactive))
          ) {
            active = false;
          }
        }
      }
      if (active && definition.kind !== 'source' && definition.kind !== 'package') {
        active = state.values !== null && canonical(state.values) === canonical(definition);
      }
      if (active) {
        report.result =
          entry.action === 'create'
            ? 'created'
            : entry.action === 'change'
              ? 'changed'
              : 'activated';
      } else {
        verified = false;
        report.result = 'failed';
        report.messages.push(
          'The system reported the activation as done, but the active version is not the one that was written.',
        );
        problems.push(`${keyOf(object)}: the active version is not the one that was written.`);
      }
    }
    if (!verified) return finish('failed');

    for (const entry of following) {
      const report = reportOf(entry.object);
      const said = await follow(entry);
      if (said !== '') {
        report.result = 'failed';
        report.messages.push(said);
        problems.push(
          `${keyOf(entry.object)}: it could not be brought after the other objects of the revision, which are active.`,
        );
        return finish('failed');
      }
      report.result =
        entry.action === 'create' ? 'created' : entry.action === 'change' ? 'changed' : 'activated';
    }

    for (const entry of looked) {
      const { object } = entry;
      if (object.type !== 'TABL' || object.settings === undefined) continue;
      const current = await session.settings(object);
      if (current !== null && sameSettings(current, object.settings)) continue;
      const report = reportOf(object);
      const outcome = await session.writeSettings(object, object.settings, write);
      const stored = outcome.ok ? await session.settings(object) : null;
      if (!outcome.ok || stored === null || !sameSettings(stored, object.settings)) {
        report.result = 'failed';
        const said = outcome.ok ? 'The system did not keep them as written.' : outcome.message;
        report.messages.push(`The technical settings could not be written: ${said}`);
        problems.push(`${keyOf(object)}: the technical settings could not be written.`);
        return finish('failed');
      }
      if (report.result === 'unchanged') report.result = 'changed';
    }

    for (const { object } of looked) {
      if (object.texts === undefined) continue;
      const current = await session.texts(object);
      if (sameTexts(current, object.texts)) continue;
      const report = reportOf(object);
      const outcome = await session.writeTexts(object, object.texts, current, write);
      if (!outcome.ok || !sameTexts(await session.texts(object), object.texts)) {
        report.result = 'failed';
        const said = outcome.ok ? 'The system did not keep them as written.' : outcome.message;
        report.messages.push(`The text elements could not be written: ${said}`);
        problems.push(`${keyOf(object)}: the text elements could not be written.`);
        return finish('failed');
      }
      if (report.result === 'unchanged') report.result = 'changed';
    }

    for (const { object, removed } of looked) {
      if (removed.length === 0) continue;
      const report = reportOf(object);
      let said = '';
      for (const part of removed) {
        const outcome = await session.deletePart(object, part, write);
        if (!outcome.ok) said = `The system refused to delete the ${part}: ${outcome.message}`;
      }
      // The system changes the main program of the group with each include that goes.
      if (said === '') {
        const activation = await session.activate([object]);
        if (!activation.ok) said = activation.message.replace(/\s+/g, ' ').slice(0, 500);
      }
      if (said === '') {
        const { parts } = await session.state(object);
        const left = removed.filter((part) => parts[part] !== undefined);
        if (left.length > 0) said = `The system still has the ${left.join(', ')}.`;
      }
      if (said !== '') {
        report.result = 'failed';
        report.messages.push(said);
        problems.push(`${keyOf(object)}: what the change takes out could not be deleted.`);
        return finish('failed');
      }
    }

    const going = new Set(plan.deletions.map(keyOf));
    for (const ref of deletable) {
      const report = deletionReports.get(keyOf(ref)) as ObjectReport;
      // Asked again: the objects of the revision that used it are active in their new version now.
      const { users, complete } = await session.users(ref);
      const left = users.filter((user) => !going.has(keyOf(user)));
      if (left.length > 0) {
        report.messages.push(`Still used by ${left.map(keyOf).join(', ')}.`);
        problems.push(`${keyOf(ref)} was not deleted: ${left.map(keyOf).join(', ')} still use it.`);
        return finish('failed');
      }
      if (!complete) {
        // A list that was cut says nothing about what it left out.
        report.messages.push('The system returned only a part of the list of objects that use it.');
        problems.push(
          `${keyOf(ref)} was not deleted: the system returned only a part of the list of objects that use it.`,
        );
        return finish('failed');
      }
      const outcome = await session.delete(ref, write);
      if (!outcome.ok) {
        report.result = 'failed';
        report.messages.push(`The system refused to delete it: ${outcome.message}`);
        problems.push(`${keyOf(ref)} could not be deleted.`);
        return finish('failed');
      }
      if ((await session.state(ref)).exists) {
        report.result = 'failed';
        report.messages.push('The system reported it as deleted, and still has it.');
        problems.push(`${keyOf(ref)} is still in the system after its deletion.`);
        return finish('failed');
      }
      report.result = 'deleted';
    }
  } catch (error) {
    problems.push(`The deployment was interrupted: ${reasonOf(error)}`);
    // What was not read again is in the system all the same: written, and activated as far as
    // the system said. It is not reported as not written.
    for (const entry of toActivate) {
      const report = reportOf(entry.object);
      if (report.result !== 'not-written') continue;
      report.result = 'failed';
      report.messages.push(
        'It was written, and the system reported the activation as done. Whether the active version is the one that was written could not be read.',
      );
    }
    return finish('failed');
  }

  // What the transport request holds now. The system is done at this point, so what is missing
  // is reported and nothing is taken back.
  if (options.transport && recorded.length > 0) {
    const done = recorded.filter((ref) =>
      ['created', 'changed', 'deleted'].includes(
        (reports.get(keyOf(ref)) ?? deletionReports.get(keyOf(ref)))?.result ?? '',
      ),
    );
    try {
      const request = done.length > 0 ? await session.request(options.transport) : null;
      for (const ref of done) {
        if (request?.objects.some((entry) => standsFor(entry, ref))) continue;
        notRecorded.push({ type: ref.type, name: ref.name });
        notes.push(
          `${keyOf(ref)} is not in the transport request ${options.transport} after the deployment.`,
        );
      }
    } catch (error) {
      notes.push(
        `What the transport request ${options.transport} holds could not be read: ${reasonOf(error)}`,
      );
    }
  }

  const changed = [...reports.values(), ...deletionReports.values()].some(
    (report) => report.result !== 'unchanged' && report.result !== 'absent',
  );
  return finish(changed ? 'deployed' : 'unchanged', await check(plan, session, options));
}

/** The system checks of the objects of a plan. They are run on what is active. */
async function check(
  plan: Plan,
  session: AbapSession,
  options: DeployOptions,
): Promise<CheckReport[]> {
  const objects = plan.writes.filter((object) => object.definition.kind !== 'package');
  const source = new Set(
    objects
      .filter((object) => object.definition.kind === 'source')
      .map((object) => `${object.type} ${object.name}`),
  );
  return checkObjects(
    session,
    objects,
    options.checks ?? {},
    (ref) => source.has(`${ref.type} ${ref.name}`),
    options.signal,
  );
}

/**
 * The system checks of objects as the system holds them now: nothing is written. For objects
 * a deployment brought, and for objects that got into the system another way (COD-18).
 *
 * @param hasSource Whether an object is written as source: the ATC is run for those.
 * @param signal Ends the checks between two of them. What did not run is reported as that.
 */
export async function checkObjects(
  session: AbapSession,
  objects: readonly ObjectRef[],
  checks: NonNullable<DeployOptions['checks']>,
  hasSource: (ref: ObjectRef) => boolean,
  signal?: AbortSignal,
): Promise<CheckReport[]> {
  const wanted = { syntax: true, unitTests: true, atc: false, ...checks };
  const reports: CheckReport[] = [];
  const notRun = (check: CheckKind, ref: ObjectRef, error: unknown): CheckReport => ({
    check,
    type: ref.type,
    name: ref.name,
    status: 'not-run',
    reason: reasonOf(error),
    findings: [],
  });
  const stopIfAsked = () => {
    if (signal?.aborted) throw new Error('The step ended before the check ran.');
  };

  if (wanted.syntax && objects.length > 0) {
    try {
      stopIfAsked();
      const results = await session.syntax(objects, 'active');
      objects.forEach((object, index) => {
        const result = results[index];
        if (result)
          reports.push({ check: 'syntax', type: object.type, name: object.name, ...result });
      });
    } catch (error) {
      for (const object of objects) reports.push(notRun('syntax', object, error));
    }
  }
  if (wanted.unitTests) {
    for (const object of objects.filter(({ type }) => ['CLAS', 'PROG', 'FUGR'].includes(type))) {
      try {
        stopIfAsked();
        const { tests, ...result } = await session.unitTests(object);
        reports.push({
          check: 'unit-tests',
          type: object.type,
          name: object.name,
          ...result,
          status: result.status === 'passed' && tests === 0 ? 'no-tests' : result.status,
        });
      } catch (error) {
        reports.push(notRun('unit-tests', object, error));
      }
    }
  }
  if (wanted.atc) {
    const variant = typeof wanted.atc === 'object' ? wanted.atc.variant : undefined;
    const except = typeof wanted.atc === 'object' ? (wanted.atc.except ?? []) : [];
    for (const object of objects.filter(hasSource)) {
      if (except.includes(object.type)) {
        reports.push({
          check: 'atc',
          type: object.type,
          name: object.name,
          status: 'left-out',
          reason: `The ATC is left out for objects of type ${object.type}.`,
          findings: [],
        });
        continue;
      }
      try {
        stopIfAsked();
        const result = await session.atc(object, variant);
        reports.push({ check: 'atc', type: object.type, name: object.name, ...result });
      } catch (error) {
        reports.push(notRun('atc', object, error));
      }
    }
  }
  return reports;
}
