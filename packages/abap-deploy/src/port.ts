/**
 * The port through which a deployment writes to an SAP ABAP system and checks what it wrote
 * (architecture, section 7.5). The names are those of the system, not of a tool: an adapter turns
 * each operation into the calls of what it speaks to.
 *
 * Reading operations throw when the system cannot be asked. Operations that change the system
 * return an outcome instead, because a refusal by the system is an answer the deployment acts on.
 */
import type { DataElement, Domain, Include, MessageClass, ServiceBinding } from '@ecf/abapgit';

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
  | { readonly kind: 'serviceBinding'; readonly value: ServiceBinding };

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
}

/** One connection to the system, for one deployment. */
export interface AbapSession {
  state(ref: ObjectRef): Promise<ObjectState>;
  /** The source of one part as a developer sees it, or nothing when there is none. */
  source(ref: ObjectRef, part: Part): Promise<string | null>;
  /** The objects of which the system holds a version that is not active. */
  inactive(): Promise<readonly ObjectRef[]>;

  /** Creates the object: with its main source, its values, or as a package. */
  create(object: DeployObject, options: WriteOptions): Promise<Outcome>;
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
  /** Activates the objects together: all of them, or none. */
  activate(refs: readonly ObjectRef[]): Promise<ActivationOutcome>;
  delete(ref: ObjectRef, options: WriteOptions): Promise<Outcome>;
  users(ref: ObjectRef): Promise<UsersOutcome>;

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
  /** @throws When the system cannot be reached. */
  open(signal?: AbortSignal): Promise<AbapSession>;
}
