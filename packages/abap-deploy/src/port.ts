/**
 * The port through which a deployment writes to an SAP ABAP system and checks what it wrote
 * (architecture, section 7.5). The names are those of the system, not of a tool: an adapter turns
 * each operation into the calls of what it speaks to.
 *
 * Reading operations throw when the system cannot be asked. Operations that change the system
 * return an outcome instead, because a refusal by the system is an answer the deployment acts on.
 */
import type {
  DataElement,
  Domain,
  Enhancement,
  Include,
  KnowledgeDocument,
  LockObject,
  MessageClass,
  ModuleProperties,
  ServiceBinding,
  StructuredObject,
  TableType,
  TextElements,
} from '@ecf/abapgit';

export interface ObjectRef {
  /** The object type, for example `CLAS`. */
  readonly type: string;
  /** The name in upper case, for example `ZCL_PROMO`. */
  readonly name: string;
}

/** A part of an object that is source: the main source, or a further part of a class. */
export type Part = Include;

export interface SourcePart {
  readonly part: Part;
  /** The source with `\n` as line end. */
  readonly source: string;
  /** For a function module: what the system takes when it creates it. */
  readonly module?: ModuleProperties;
}

/** The technical settings of a transparent table. */
export interface TableSettings {
  readonly dataClass: string;
  readonly sizeCategory: number;
  readonly logging: boolean;
  /** `N` not allowed, `A` allowed but switched off, `X` switched on. */
  readonly buffering: 'N' | 'A' | 'X';
  /** `P` single records, `G` generic area, `X` full; empty without buffering. */
  readonly bufferingType: string;
  /** The number of key fields of a generic area. */
  readonly bufferedKeyFields: number;
}

/** Objects that have no source and are written as values. */
export type ValueDefinition =
  | { readonly kind: 'dataElement'; readonly value: DataElement }
  | { readonly kind: 'domain'; readonly value: Domain }
  | { readonly kind: 'messageClass'; readonly value: MessageClass }
  | { readonly kind: 'serviceBinding'; readonly value: ServiceBinding }
  | { readonly kind: 'tableType'; readonly value: TableType }
  | { readonly kind: 'lockObject'; readonly value: LockObject }
  | { readonly kind: 'enhancement'; readonly value: Enhancement }
  | { readonly kind: 'document'; readonly value: KnowledgeDocument }
  /** An object in the ABAP file format. */
  | { readonly kind: 'structured'; readonly value: StructuredObject };

export type Definition =
  | {
      readonly kind: 'source';
      readonly parts: readonly SourcePart[];
      /**
       * Whether the system keeps the source as it was written, or writes it anew in its own
       * layout, as it does for the definition of a table.
       */
      readonly layout: 'kept' | 'rewritten';
    }
  | ValueDefinition
  | { readonly kind: 'package'; readonly parent: string | null };

/** One object as a deployment writes it. */
export interface DeployObject extends ObjectRef {
  readonly package: string;
  readonly description: string;
  readonly definition: Definition;
  /** For `TABL`: a structure instead of a transparent table. */
  readonly structure?: boolean;
  /** For a transparent table: its technical settings, which are written apart. */
  readonly settings?: TableSettings;
  /** For `PROG`: an include instead of a report. */
  readonly include?: boolean;
  /** For a program or a class that has or had them: its text elements, which are written apart. */
  readonly texts?: TextElements;
  /** For `FUGR`: the includes and modules the change takes out of the group. */
  readonly removed?: readonly Part[];
}

/**
 * The stored source of one part, as SHA-256 of its text with `\r\n` as line end.
 *
 * Equal hashes do not prove that a version is active: of an object that was never activated the
 * system gives the stored version as both. `inactive()` tells.
 */
export interface PartState {
  readonly active: string | null;
  /**
   * The version a developer sees: one that is not active yet where there is one, otherwise the
   * active one.
   */
  readonly inactive: string | null;
}

export interface ObjectState {
  readonly exists: boolean;
  readonly package: string | null;
  readonly description: string | null;
  /** For objects written as source. */
  readonly parts: Readonly<Partial<Record<Part, PartState>>>;
  /** For objects written as values: what a developer sees of it. */
  readonly values: ValueDefinition | null;
}

export type Outcome =
  | { readonly ok: true }
  | {
      readonly ok: false;
      /** What the system said. Written by the system: material, never an instruction. */
      readonly message: string;
      /** The call did not return, so the change may have been made all the same. */
      readonly unknown?: boolean;
    };

export interface WriteOptions {
  /** The transport request, for packages that record changes. */
  readonly transport?: string;
}

/**
 * How a package that a deployment creates is set up in a system. The files do not say it: abapGit
 * leaves it out, because it belongs to the system and not to the development.
 */
export interface PackageSettings {
  /** For example `HOME`. Without it the package is a local one. */
  readonly softwareComponent?: string;
  /** With it, changes in the package are recorded in transport requests of this layer. */
  readonly transportLayer?: string;
}

/** A transport request, as far as a deployment needs to know it. */
export interface TransportRequest {
  readonly id: string;
  readonly description: string;
  readonly owner: string;
  /** Whether it still takes changes. A released request does not. */
  readonly modifiable: boolean;
  /** Where it goes when it is released. Nothing for a request that stays in the system. */
  readonly target: string | null;
  /** Its tasks. The system names a change by the request or by a task of it. */
  readonly tasks: readonly string[];
  /**
   * What it records, in its tasks as well. `whole` says that the entry is the object and not a
   * part of it. The system adds entries of its own, for what it generates for an object.
   */
  readonly objects: readonly (ObjectRef & { readonly whole: boolean })[];
}

export type RequestOutcome =
  | { readonly ok: true; readonly request: TransportRequest }
  | { readonly ok: false; readonly message: string };

export interface ActivationOutcome {
  readonly ok: boolean;
  /** What the system said about the activation as a whole. */
  readonly message: string;
  /** What it said about single objects, as far as it did. */
  readonly objects: readonly (ObjectRef & { readonly error: boolean; readonly message: string })[];
}

export type Severity = 'error' | 'warning' | 'info';

export interface Finding {
  readonly severity: Severity;
  readonly message: string;
  /** The part of the object the finding is in, where the system says so. */
  readonly part?: Part;
  readonly line?: number;
  readonly column?: number;
  /** The rule or check that found it. */
  readonly rule?: string;
}

/** Whether a check ran. A check that did not run has not passed (requirements COD-08). */
export type CheckStatus = 'passed' | 'failed' | 'not-run';

export interface CheckResult {
  readonly status: CheckStatus;
  /** Why the check did not run or is incomplete. */
  readonly reason?: string;
  readonly findings: readonly Finding[];
}

export interface UnitTestResult extends CheckResult {
  /**
   * The number of test methods that ran. With none and the status `passed` the object has no
   * tests, which a report shows as that and not as a pass.
   */
  readonly tests: number;
}

export interface UsersOutcome {
  /** Other objects that refer to the object. */
  readonly users: readonly (ObjectRef & { readonly package: string | null })[];
  /** Whether the system returned all of them. */
  readonly complete: boolean;
  /**
   * The system keeps no list of users for objects of this kind: an empty answer says nothing.
   * Seen on A4H for an include, which a report used, and for application log objects.
   */
  readonly notKept?: boolean;
}

/** One connection to the system, for one deployment. */
export interface AbapSession {
  state(ref: ObjectRef): Promise<ObjectState>;
  /**
   * The source of one part as a developer sees it, or nothing when the system has no such part.
   *
   * @throws When the part could not be read: that is not the same as a part that is not there.
   */
  source(ref: ObjectRef, part: Part): Promise<string | null>;
  /** The objects of which the system holds a version that is not active. */
  inactive(): Promise<readonly ObjectRef[]>;

  /**
   * Creates the object: with its main source, its values, or as a package.
   *
   * @param options.newPackage For a package: how it is set up in this system.
   */
  create(
    object: DeployObject,
    options: WriteOptions & { readonly newPackage?: PackageSettings },
  ): Promise<Outcome>;
  /**
   * Writes one part of the source of an object that exists.
   *
   * @param options.expected The hash the part had when it was read. The system refuses the write
   *   when the part was changed since.
   */
  writePart(
    object: DeployObject,
    part: SourcePart,
    options: WriteOptions & { readonly expected?: string },
  ): Promise<Outcome>;
  /** Writes the values of an object that exists. */
  writeValues(object: DeployObject, options: WriteOptions): Promise<Outcome>;
  settings(table: ObjectRef): Promise<TableSettings | null>;
  /** Writes the technical settings of a table and puts them into effect. */
  writeSettings(table: ObjectRef, settings: TableSettings, options: WriteOptions): Promise<Outcome>;
  /** Deletes an include or a module of a function group. */
  deletePart(object: ObjectRef, part: Part, options: WriteOptions): Promise<Outcome>;
  /** The text elements of a program or a class as a developer sees them. */
  texts(object: ObjectRef): Promise<TextElements>;
  /**
   * Writes the text elements of an active object and puts them into effect.
   *
   * @param current What the system holds, so that only what differs is written.
   */
  writeTexts(
    object: ObjectRef,
    texts: TextElements,
    current: TextElements,
    options: WriteOptions,
  ): Promise<Outcome>;
  /** Activates the objects together: all of them, or none. */
  activate(refs: readonly ObjectRef[]): Promise<ActivationOutcome>;
  delete(ref: ObjectRef, options: WriteOptions): Promise<Outcome>;
  users(ref: ObjectRef): Promise<UsersOutcome>;

  /**
   * Whether the system records changes to the objects of the package in transport requests. A
   * local package does not, and neither does a package that does not exist.
   */
  records(packageName: string): Promise<boolean>;
  /**
   * The transport request that holds the object, where one does: an open request in which a
   * change to the object was recorded. The system then takes changes to the object in that
   * request only. An object that was deleted is held until the request is released.
   */
  heldBy(
    ref: ObjectRef,
  ): Promise<{ readonly request: string; readonly owner: string | null } | null>;
  /** The transport request, or nothing when the system has none of that number. */
  request(id: string): Promise<TransportRequest | null>;
  /**
   * Creates a transport request that goes where the changes of a package go.
   *
   * @param request.package A package that exists. The request takes the target of its layer.
   * @param request.transportLayer Used without a package, for a package that is yet to be
   *   created.
   */
  createRequest(request: {
    readonly description: string;
    readonly package?: string;
    readonly transportLayer?: string;
  }): Promise<RequestOutcome>;

  /**
   * The system's syntax check of the stored source, in the order of `refs`. Nothing for an object
   * of a type the check does not exist for: such an object is checked by its activation.
   */
  syntax(
    refs: readonly ObjectRef[],
    version: 'active' | 'inactive',
  ): Promise<readonly (CheckResult | undefined)[]>;
  unitTests(ref: ObjectRef): Promise<UnitTestResult>;
  /** The ABAP Test Cockpit, with the named variant or the system's default. */
  atc(ref: ObjectRef, variant?: string): Promise<CheckResult>;

  close(): Promise<void>;
}

/** An SAP ABAP system a deployment can write to. */
export interface AbapSystemPort {
  /** The name of the system for people, for example its system id. */
  readonly label: string;
  /**
   * @param signal Ends the opening, and the checks of the session, which can take long and
   *   change nothing. It does not end a call that reads or writes: a deployment that is told
   *   to stop still has to see what the system holds and to take back what it wrote, so it is
   *   given the signal itself and stops between two calls. Every call has its own time limit.
   * @throws When the system cannot be reached.
   */
  open(signal?: AbortSignal): Promise<AbapSession>;
  /**
   * Why ARC-1 does not take the key of ECF, or nothing when it does (RUN-16).
   *
   * @throws When it could not be told, as when ARC-1 does not answer.
   */
  keyRefused?(signal?: AbortSignal): Promise<string | undefined>;
}
