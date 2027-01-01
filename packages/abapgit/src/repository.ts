/**
 * What an abapGit repository holds: its objects, the package of each, and what its metadata
 * files say about them (requirements TEC-01, GIT-09, D36).
 *
 * The repository is given as its files, by path. Nothing here reads a disk or a git object
 * store, so a revision of a checkout and a revision read through a git provider are read alike.
 */
import { createHash } from 'node:crypto';
import { XMLParser } from 'fast-xml-parser';
import { decodeName, parseFileName } from './files.ts';
import { programTitle } from './programs.ts';

/**
 * The object types that can be written (requirements TEC-01, D85), and packages. Others are
 * read and reported, so that a deployment can refuse them before it writes anything (DEP-04).
 */
export const SUPPORTED_TYPES: readonly string[] = [
  'DEVC',
  'DOMA',
  'DTEL',
  'TABL',
  'MSAG',
  'INTF',
  'PROG',
  'FUGR',
  'CLAS',
  'DDLS',
  'DCLS',
  'DDLX',
  'BDEF',
  'SRVD',
  'SRVB',
  'TTYP',
  'ENQU',
  'ENHO',
  'SKTD',
  'DRTY',
  'DSFD',
  'DTSC',
  'DTDC',
  'DESD',
  'EVTB',
  'COTA',
  'UIAD',
  'APLO',
  'SAJC',
  'SAJT',
  'RONT',
  'NONT',
  'SMBC',
];

/** The paths of all files of an object, its metadata first. */
export const filesOfObject = (object: RepositoryObject): string[] => [
  ...[object.xml, object.json].flatMap((file) => (file === undefined ? [] : [file.path])),
  ...object.sources.map((part) => part.path),
];

/** How abapGit maps folders to packages; see `.abapgit.xml`. */
export type FolderLogic = 'PREFIX' | 'FULL';

export interface RepositorySettings {
  /** The folder the objects are in, as `.abapgit.xml` names it, without leading and trailing `/`. */
  readonly startingFolder: string;
  readonly folderLogic: FolderLogic;
  /** The original language of the objects, for example `E`. */
  readonly masterLanguage: string | null;
}

export interface SourcePart {
  /** `main`, or the name of a further part, for example `locals_imp`. */
  readonly part: string;
  readonly path: string;
  readonly content: string;
}

/** One object of the repository. */
export interface RepositoryObject {
  readonly type: string;
  readonly name: string;
  /** The package the folder of the object stands for. */
  readonly package: string;
  readonly folder: string;
  readonly supported: boolean;
  /** The metadata file, when the object has one. */
  readonly xml?: { readonly path: string; readonly content: string };
  /**
   * The metadata file of a newer type, which abapGit writes in the ABAP file format. An object has
   * this one or `xml`.
   */
  readonly json?: { readonly path: string; readonly content: string };
  /** The values of the metadata file: below `asx:values`, or the whole of a JSON file. */
  readonly values: Readonly<Record<string, unknown>>;
  readonly sources: readonly SourcePart[];
  /** The short text of the object from its metadata, where the type has one. */
  readonly description: string | null;
  /** A fingerprint of all files of the object, to tell whether it changed. */
  readonly fingerprint: string;
}

/** A file of the repository that is no part of an object, or could not be read as one. */
export interface Remark {
  readonly path: string;
  readonly message: string;
}

export interface Repository {
  readonly settings: RepositorySettings;
  /** The objects, ordered by type and name. Packages are objects of type `DEVC`. */
  readonly objects: readonly RepositoryObject[];
  /** Files that are not read as part of an object, and why. */
  readonly ignored: readonly Remark[];
  /** What is wrong with the repository. A repository with problems is not deployed. */
  readonly problems: readonly Remark[];
}

export interface ReadOptions {
  /**
   * The package of the starting folder. abapGit keeps it in the system, not in the files, so the
   * manifest of the repository names it (GIT-09).
   */
  readonly rootPackage: string;
  /** Packages of folders that the manifest names, by folder below the starting folder. */
  readonly folders?: Readonly<Record<string, string>>;
  /**
   * The `.abapgit.xml` to read by, in place of the one among the files: that of the protected
   * branch. It says in which folder the objects are and how a folder stands for a package, so a
   * change that could write it could send its own objects anywhere.
   */
  readonly settings?: string;
  /**
   * Whether a folder may stand for a package of the project only: the root package, a package
   * whose name begins with the root's and `_`, or one the manifest names. With the folder logic
   * PREFIX every package is one of these by its making. With FULL the name of a folder is the
   * name of a package, of any package of the system, so a deployment asks for this.
   */
  readonly ownPackagesOnly?: boolean;
}

/**
 * The form of the name of an object or a package: letters, digits, `_` and `$`, after a
 * namespace in slashes where there is one. A name of another form is no name the system has,
 * and it may be an attempt to reach something else through the address it is put into.
 */
const NAME = /^(?:\/[A-Z0-9_]{1,10}\/)?[A-Z0-9_$]{1,40}$/;

export const SETTINGS_FILE = '.abapgit.xml';

const parser = new XMLParser({
  ignoreAttributes: true,
  parseTagValue: false,
  removeNSPrefix: true,
  trimValues: false,
});

/** A value without the whitespace between elements, which the parser keeps as text. */
function withoutLayout(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutLayout);
  if (typeof value !== 'object' || value === null) return value;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(
      ([key, entry]) => !(key === '#text' && typeof entry === 'string' && entry.trim() === ''),
    )
    .map(([key, entry]) => [key, withoutLayout(entry)]);
  return Object.fromEntries(entries);
}

/** The values of an abapGit XML file: what is below `asx:values`. */
export function readValues(xml: string): Record<string, unknown> {
  // abapGit writes its files with a byte order mark.
  const document = parser.parse(xml.replace(/^\uFEFF/, '')) as Record<string, unknown>;
  const outer = (document.abapGit ?? document) as Record<string, unknown>;
  const abap = outer.abap as Record<string, unknown> | undefined;
  const values = abap?.values;
  if (typeof values !== 'object' || values === null) {
    throw new Error('it holds no values of abapGit');
  }
  return withoutLayout(values) as Record<string, unknown>;
}

/** The content of a metadata file in the ABAP file format. */
function readJson(content: string): Record<string, unknown> {
  const value: unknown = JSON.parse(content.replace(/^\uFEFF/, ''));
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('it holds no object');
  }
  return value as Record<string, unknown>;
}

const text = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value : null;

/**
 * The short text of an object. abapGit writes it in a field whose name depends on the type, in
 * the first structure of the values.
 */
const DESCRIPTION_FIELDS: Readonly<Record<string, readonly [string, string]>> = {
  CLAS: ['VSEOCLASS', 'DESCRIPT'],
  INTF: ['VSEOINTERF', 'DESCRIPT'],
  DEVC: ['DEVC', 'CTEXT'],
  DOMA: ['DD01V', 'DDTEXT'],
  DTEL: ['DD04V', 'DDTEXT'],
  TABL: ['DD02V', 'DDTEXT'],
  MSAG: ['T100A', 'STEXT'],
  DDLS: ['DDLS', 'DDTEXT'],
  TTYP: ['DD40V', 'DDTEXT'],
  ENQU: ['DD25V', 'DDTEXT'],
};

function descriptionOf(type: string, values: Readonly<Record<string, unknown>>): string | null {
  if (type === 'PROG') return programTitle(values);
  if (type === 'FUGR') return text(values.AREAT);
  if (type === 'ENHO') return text(values.SHORTTEXT);
  const header = values.header as Record<string, unknown> | undefined;
  if (typeof header === 'object' && header !== null) return text(header.description);
  const field = DESCRIPTION_FIELDS[type];
  if (field) {
    const structure = values[field[0]] as Record<string, unknown> | undefined;
    return text(structure?.[field[1]]);
  }
  // Types written by newer serializers keep it in a field of their own name, some below a
  // structure METADATA; look for the usual names there.
  const names = ['DESCRIPTION', 'DDTEXT', 'DESCRIPT', 'CTEXT', 'TEXT'];
  for (const structure of Object.values(values)) {
    if (typeof structure !== 'object' || structure === null) continue;
    const record = structure as Record<string, unknown>;
    const metadata = (typeof record.METADATA === 'object' ? record.METADATA : {}) as Record<
      string,
      unknown
    >;
    for (const name of names) {
      const found = text(record[name]) ?? text(metadata[name]);
      if (found) return found;
    }
  }
  return null;
}

const trimSlashes = (path: string) => path.replace(/^\/+|\/+$/g, '');

function readSettings(xml: string | undefined, problems: Remark[]): RepositorySettings {
  const fallback: RepositorySettings = {
    startingFolder: 'src',
    folderLogic: 'PREFIX',
    masterLanguage: null,
  };
  if (xml === undefined) {
    problems.push({
      path: SETTINGS_FILE,
      message: 'The repository has no .abapgit.xml, so it is not in abapGit format.',
    });
    return fallback;
  }
  let data: Record<string, unknown>;
  try {
    data = (readValues(xml).DATA ?? {}) as Record<string, unknown>;
  } catch (error) {
    problems.push({
      path: SETTINGS_FILE,
      message: `It cannot be read: ${(error as Error).message}.`,
    });
    return fallback;
  }
  const logic = text(data.FOLDER_LOGIC) ?? 'PREFIX';
  if (logic !== 'PREFIX' && logic !== 'FULL') {
    problems.push({
      path: SETTINGS_FILE,
      message: `The folder logic ${logic} is not supported; use PREFIX or FULL.`,
    });
  }
  return {
    startingFolder: trimSlashes(text(data.STARTING_FOLDER) ?? '/src/'),
    folderLogic: logic === 'FULL' ? 'FULL' : 'PREFIX',
    masterLanguage: text(data.MASTER_LANGUAGE),
  };
}

/** The package of a folder below the starting folder, as abapGit derives it. */
function packageOfFolder(
  folder: string,
  settings: RepositorySettings,
  options: ReadOptions,
): string {
  const named = options.folders?.[folder];
  if (named) return named.toUpperCase();
  if (folder === '') return options.rootPackage.toUpperCase();
  const segments = folder.split('/');
  if (settings.folderLogic === 'FULL') return decodeName(segments.at(-1) as string);
  // PREFIX: each folder adds its name to the package of its parent, joined by `_`.
  let name = options.rootPackage.toUpperCase();
  for (const segment of segments) name = `${name}_${decodeName(segment)}`;
  return name;
}

/** Whether a folder stands for a package of the project: see `ReadOptions.ownPackagesOnly`. */
function ownPackage(folder: string, packageName: string, options: ReadOptions): boolean {
  const root = options.rootPackage.toUpperCase();
  return (
    packageName === root ||
    packageName.startsWith(`${root}_`) ||
    options.folders?.[folder]?.toUpperCase() === packageName
  );
}

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

/** Reads a revision of a repository from its files. */
export function readRepository(
  files: ReadonlyMap<string, string>,
  options: ReadOptions,
): Repository {
  const problems: Remark[] = [];
  const ignored: Remark[] = [];
  const settings = readSettings(options.settings ?? files.get(SETTINGS_FILE), problems);
  const prefix = settings.startingFolder === '' ? '' : `${settings.startingFolder}/`;

  interface Collected {
    type: string;
    name: string;
    folder: string;
    /** Every folder a file of the object was found in. More than one is a problem. */
    folders: Set<string>;
    xml?: { path: string; content: string };
    json?: { path: string; content: string };
    sources: SourcePart[];
  }
  const byKey = new Map<string, Collected>();

  for (const [path, content] of [...files].sort(([a], [b]) => a.localeCompare(b))) {
    if (path === SETTINGS_FILE) continue;
    if (!path.startsWith(prefix)) {
      ignored.push({ path, message: 'Outside the starting folder.' });
      continue;
    }
    const relative = path.slice(prefix.length);
    const slash = relative.lastIndexOf('/');
    const folder = slash < 0 ? '' : relative.slice(0, slash);
    const fileName = slash < 0 ? relative : relative.slice(slash + 1);
    const file = parseFileName(fileName);
    if (!file) {
      ignored.push({ path, message: 'Not a file of an object.' });
      continue;
    }
    // A package is written as `package.devc.xml` in its folder: its name comes from the folder.
    const name = file.type === 'DEVC' ? packageOfFolder(folder, settings, options) : file.name;
    const key = `${file.type}:${name}`;
    const collected = byKey.get(key) ?? {
      type: file.type,
      name,
      folder,
      folders: new Set<string>(),
      sources: [],
    };
    collected.folders.add(folder);
    if (file.part === 'xml') collected.xml = { path, content };
    else if (file.part === 'main' && file.extension === 'json') collected.json = { path, content };
    else collected.sources.push({ part: file.part, path, content });
    byKey.set(key, collected);
  }

  const pathOf = (of: Collected) => (of.xml ?? of.json)?.path ?? of.sources[0]?.path ?? of.folder;
  const objects: RepositoryObject[] = [];
  for (const collected of byKey.values()) {
    if (collected.folders.size > 1) {
      // Which package is meant cannot be told: the object is left out, and the repository is not
      // deployed.
      problems.push({
        path: pathOf(collected),
        message: `${collected.type} ${collected.name} has files in more than one folder: ${[
          ...collected.folders,
        ]
          .sort()
          .map((folder) => `"${folder}"`)
          .join(', ')}.`,
      });
      continue;
    }
    let values: Record<string, unknown> = {};
    const metadata = collected.xml ?? collected.json;
    if (metadata) {
      try {
        values = collected.xml ? readValues(metadata.content) : readJson(metadata.content);
      } catch (error) {
        problems.push({
          path: metadata.path,
          message: `The metadata of ${collected.type} ${collected.name} cannot be read: ${(error as Error).message}.`,
        });
      }
    } else {
      problems.push({
        path: collected.sources[0]?.path ?? collected.folder,
        message: `${collected.type} ${collected.name} has no metadata file; abapGit writes one for every object.`,
      });
    }
    const packageName = packageOfFolder(collected.folder, settings, options);
    const path = pathOf(collected);
    if (!NAME.test(collected.name)) {
      problems.push({
        path,
        message: `${collected.type} ${collected.name} has a name of a form that no name has.`,
      });
    } else if (!NAME.test(packageName)) {
      problems.push({
        path,
        message: `The folder "${collected.folder}" stands for the package ${packageName}, which has a name of a form that no name has.`,
      });
    }
    if (options.ownPackagesOnly && !ownPackage(collected.folder, packageName, options)) {
      problems.push({
        path,
        message: `The folder "${collected.folder}" stands for the package ${packageName}, which is not a package of ${options.rootPackage.toUpperCase()} by its name. The manifest of the repository has to name the folder with its package before objects in it are deployed.`,
      });
    }
    const fingerprint = sha256(
      [
        ...(collected.xml ? [`xml ${sha256(collected.xml.content)}`] : []),
        ...(collected.json ? [`json ${sha256(collected.json.content)}`] : []),
        ...collected.sources.map((source) => `${source.part} ${sha256(source.content)}`).sort(),
      ].join('\n'),
    );
    objects.push({
      type: collected.type,
      name: collected.name,
      package: packageName,
      folder: collected.folder,
      supported: SUPPORTED_TYPES.includes(collected.type),
      ...(collected.xml ? { xml: collected.xml } : {}),
      ...(collected.json ? { json: collected.json } : {}),
      values,
      sources: collected.sources,
      description: descriptionOf(collected.type, values),
      fingerprint,
    });
  }
  objects.sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name));
  return { settings, objects, ignored, problems };
}
