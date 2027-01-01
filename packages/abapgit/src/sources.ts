/**
 * Classes, interfaces, CDS objects, behaviour and service definitions, and service bindings: from
 * abapGit's files to what is written for them (architecture, section 10.3).
 *
 * Most of these objects are source. The files carry it as it is written; what the metadata adds
 * is the description and a few attributes the system takes when it creates the object. Which
 * files make up an object depends on its type, and a file the type does not have is reported,
 * since it would otherwise be left out without notice. A service binding has no source: it is
 * written from its metadata alone.
 */

import type { Translation } from './ddic.ts';
import { encodeName } from './files.ts';
import { groupParts, type ModuleProperties } from './functions.ts';
import type { RepositoryObject } from './repository.ts';

/**
 * The parts of an object that is source: the main source, the further parts of a class as the
 * development interface names them, and the includes and modules of a function group by name.
 */
export type Include =
  | 'main'
  | 'definitions'
  | 'implementations'
  | 'macros'
  | 'testclasses'
  | `include ${string}`
  | `module ${string}`;

export interface SourceInclude {
  readonly include: Include;
  readonly source: string;
  /** For a function module: what the system takes when it creates it. */
  readonly module?: ModuleProperties;
}

interface SourceBase {
  readonly name: string;
  readonly description: string;
  /** The main source first, then the further parts of a class. */
  readonly includes: readonly SourceInclude[];
}

export type ClassCategory =
  | 'general'
  | 'exitClass'
  | 'testClass'
  | 'behaviourPool'
  | 'exceptionClass'
  | { readonly code: string };

export interface ClassObject extends SourceBase {
  readonly type: 'CLAS';
  readonly category: ClassCategory;
  /** For a behaviour pool: the behaviour definition it implements. */
  readonly behaviourDefinition: string | null;
}

export interface OtherSourceObject extends SourceBase {
  readonly type:
    | 'PROG'
    | 'FUGR'
    | 'INTF'
    | 'DDLS'
    | 'DCLS'
    | 'DDLX'
    | 'BDEF'
    | 'SRVD'
    | 'DRTY'
    | 'DSFD'
    | 'DTSC'
    | 'DTDC';
  /**
   * The kind of source as the metadata gives it, for a CDS definition (for example `W` for a
   * view entity) or a service definition; the source itself says the same.
   */
  readonly sourceType: string | null;
}

export type SourceObject = ClassObject | OtherSourceObject;

export interface ServiceBinding {
  readonly type: 'SRVB';
  readonly name: string;
  readonly description: string;
  readonly odataVersion: 'V2' | 'V4';
  readonly category: 'ui' | 'webApi';
  readonly serviceName: string;
  /** Four digits, for example `0001`. */
  readonly serviceVersion: string;
  readonly serviceDefinition: string;
  /** Whether the service was published in the system the files come from. */
  readonly published: boolean;
}

export const SOURCE_TYPES: readonly string[] = [
  'CLAS',
  'INTF',
  'PROG',
  'FUGR',
  'DDLS',
  'DCLS',
  'DDLX',
  'BDEF',
  'SRVD',
  'DRTY',
  'DSFD',
  'DTSC',
  'DTDC',
];

/** The file extension of the main source, by type. */
const MAIN_EXTENSION: Readonly<Record<string, string>> = {
  CLAS: 'abap',
  INTF: 'abap',
  PROG: 'abap',
  DDLS: 'asddls',
  DCLS: 'asdcls',
  DDLX: 'asddlxs',
  BDEF: 'asbdef',
  SRVD: 'srvdsrv',
  DRTY: 'acds',
  DSFD: 'acds',
  DTSC: 'acds',
  DTDC: 'asdtdc',
};

/** The further parts of a class, by abapGit's name. */
const CLASS_PARTS: Readonly<Record<string, Include>> = {
  locals_def: 'definitions',
  locals_imp: 'implementations',
  macros: 'macros',
  testclasses: 'testclasses',
};

/**
 * The file abapGit keeps a part of the source of an object in, such as
 * `zcl_order.clas.testclasses.abap`, without a folder. Nothing for an object that is not
 * written as source, or for a part its type does not have.
 */
export function sourceFileName(type: string, name: string, part: Include): string | undefined {
  if (type === 'FUGR') {
    const named = /^(?:include|module) (.+)$/.exec(part)?.[1];
    return named && `${encodeName(name)}.fugr.${encodeName(named)}.abap`;
  }
  const extension = MAIN_EXTENSION[type];
  if (extension === undefined) return undefined;
  const base = `${encodeName(name.toLowerCase())}.${type.toLowerCase()}`;
  if (part === 'main') return `${base}.${extension}`;
  if (type !== 'CLAS') return undefined;
  const named = Object.entries(CLASS_PARTS).find(([, include]) => include === part)?.[0];
  return named === undefined ? undefined : `${base}.${named}.${extension}`;
}

/** Files abapGit writes that the system derives itself, by type and extension. */
const DERIVED: Readonly<Record<string, string>> = { DDLS: 'baseinfo' };

const CATEGORIES: Readonly<Record<string, ClassCategory>> = {
  '00': 'general',
  '01': 'exitClass',
  '05': 'testClass',
  '06': 'behaviourPool',
  '40': 'exceptionClass',
};

/** The system keeps the description of these objects in sixty characters. */
const DESCRIPTION_LENGTH = 60;

type Row = Readonly<Record<string, unknown>>;

const field = (row: unknown, name: string): string => {
  const value = (row as Row | undefined)?.[name];
  return typeof value === 'string' ? value.trim() : '';
};

const list = (container: unknown): Row[] => {
  const content = (container as Row | undefined)?.item;
  if (content === undefined) return [];
  return (Array.isArray(content) ? content : [content]) as Row[];
};

const extensionOf = (path: string) => path.slice(path.lastIndexOf('.') + 1);

/** Line ends as the system keeps them. */
const normalise = (source: string) => source.replace(/^﻿/, '').replace(/\r\n?/g, '\n');

function describe(object: RepositoryObject, problems: string[]): string {
  // An include often has no title: its name stands for it, as the system shows it.
  const description =
    (object.description?.trim() ?? '') || (object.type === 'PROG' ? object.name : '');
  if (description === '') problems.push(`${object.type} ${object.name} has no description.`);
  else if (description.length > DESCRIPTION_LENGTH) {
    problems.push(
      `${object.type} ${object.name}: the description has ${description.length} characters; the system keeps ${DESCRIPTION_LENGTH}.`,
    );
  }
  return description;
}

export function sourceObject(object: RepositoryObject): Translation<SourceObject> {
  if (object.type === 'FUGR') {
    const problems: string[] = [];
    const description = describe(object, problems);
    const includes = groupParts(object, problems);
    if (problems.length > 0) return { problems };
    return {
      value: { type: 'FUGR', name: object.name, description, includes, sourceType: null },
    };
  }
  const main = MAIN_EXTENSION[object.type];
  if (main === undefined) {
    return { problems: [`${object.type} ${object.name} is not written from source.`] };
  }
  const problems: string[] = [];
  const description = describe(object, problems);

  const includes: SourceInclude[] = [];
  for (const part of object.sources) {
    const extension = extensionOf(part.path);
    if (part.part === 'main' && extension === DERIVED[object.type]) continue;
    const include: Include | undefined =
      part.part === 'main'
        ? extension === main
          ? 'main'
          : undefined
        : object.type === 'CLAS' && extension === 'abap'
          ? CLASS_PARTS[part.part]
          : undefined;
    if (include === undefined) {
      problems.push(`${part.path} is no part of ${object.type} ${object.name} that is written.`);
      continue;
    }
    includes.push({ include, source: normalise(part.content) });
  }
  if (!includes.some((include) => include.include === 'main')) {
    problems.push(`${object.type} ${object.name} has no source file (.${main}).`);
  }
  const order: readonly Include[] = [
    'main',
    'definitions',
    'implementations',
    'macros',
    'testclasses',
  ];
  includes.sort((a, b) => order.indexOf(a.include) - order.indexOf(b.include));

  if (object.type === 'CLAS') {
    const header = object.values.VSEOCLASS;
    const code = field(header, 'CATEGORY') || '00';
    const category = CATEGORIES[code] ?? { code };
    const behaviourDefinition = field(header, 'CLSDEFINT') || null;
    if (category === 'behaviourPool' && behaviourDefinition === null) {
      problems.push(`CLAS ${object.name} is a behaviour pool, but names no behaviour definition.`);
    }
    if (problems.length > 0) return { problems };
    return {
      value: {
        type: 'CLAS',
        name: object.name,
        description,
        includes,
        category,
        behaviourDefinition,
      },
    };
  }
  if (problems.length > 0) return { problems };
  const sourceType =
    object.type === 'DDLS'
      ? field(object.values.DDLS, 'SOURCE_TYPE')
      : object.type === 'SRVD'
        ? field(object.values.SRVD, 'SRVD_SOURCE_TYPE')
        : '';
  return {
    value: {
      type: object.type as OtherSourceObject['type'],
      name: object.name,
      description,
      includes,
      sourceType: sourceType || null,
    },
  };
}

export function serviceBinding(object: RepositoryObject): Translation<ServiceBinding> {
  const problems: string[] = [];
  const description = describe(object, problems);
  const binding = object.values.SRVB as Row | undefined;
  const content = binding?.CONTENT as Row | undefined;
  const type = field(content, 'BIND_TYPE');
  const version = field(content, 'BIND_TYPE_VERSION');
  if (type !== 'ODATA') {
    problems.push(
      `SRVB ${object.name} is a binding of the type ${type || 'none'}; only OData is written.`,
    );
  }
  if (version !== 'V2' && version !== 'V4') {
    problems.push(
      `SRVB ${object.name} has the OData version ${version || 'none'}; V2 and V4 are written.`,
    );
  }
  const categoryCode = field(content, 'BIND_TYPE_CATEGORY') || '0';
  if (categoryCode !== '0' && categoryCode !== '1') {
    problems.push(
      `SRVB ${object.name} has the binding category ${categoryCode}, which is not known.`,
    );
  }

  const services = list(content?.SERVICES);
  const versions = services.flatMap((service) =>
    list(service.SERVICE_CONTENT).map((entry) => ({ service, entry })),
  );
  if (versions.length !== 1) {
    problems.push(
      versions.length === 0
        ? `SRVB ${object.name} binds no service.`
        : `SRVB ${object.name} binds ${versions.length} service versions; only one is written yet.`,
    );
  }
  const only = versions[0];
  const serviceDefinition = field(only?.entry.SRVD_REF, 'NAME');
  if (only !== undefined && serviceDefinition === '') {
    problems.push(`SRVB ${object.name} names no service definition.`);
  }
  if (problems.length > 0 || only === undefined) return { problems };
  return {
    value: {
      type: 'SRVB',
      name: object.name,
      description,
      odataVersion: version as 'V2' | 'V4',
      category: categoryCode === '1' ? 'webApi' : 'ui',
      serviceName: field(only.service, 'SERVICE_NAME') || object.name,
      serviceVersion: field(only.entry, 'SERVICE_VERSION') || '0001',
      serviceDefinition,
      published: field(binding, 'PUBLISHED') === 'true',
    },
  };
}
