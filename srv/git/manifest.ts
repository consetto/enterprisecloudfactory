/**
 * The manifest of an ABAP repository (requirement GIT-09): what the files in abapGit format do
 * not say, because it belongs to the systems and not to the development.
 *
 * It is the file `.ecf/manifest.yaml` and is read from the protected branch of the project, never
 * from the branch of a change: a change cannot redirect its own deployment to another package.
 *
 *     schema: ecf/manifest/v1
 *     abap:
 *       package: ZPROJECT                 # the package of the starting folder
 *       packageIn: { sandbox: $PROJECT }  # another root package in systems of that role
 *       folders: { util: ZPROJECT_UTIL }  # packages of folders the folder logic would name otherwise
 *       newPackages:                      # how packages are set up that ECF creates, per role
 *         development: { softwareComponent: HOME, transportLayer: ZDEV }
 *
 * Without `newPackages` for a role, a package ECF creates in a system of that role is a local one.
 */
import { parseDocument } from 'yaml';

export const MANIFEST_PATH = '.ecf/manifest.yaml';
export const MANIFEST_SCHEMA = 'ecf/manifest/v1';

export type SystemRole = 'sandbox' | 'development';
const ROLES: readonly SystemRole[] = ['sandbox', 'development'];

export interface Manifest {
  /** The package of the starting folder of the repository. */
  readonly package: string;
  /** Another root package in systems of a role. */
  readonly packageIn: Readonly<Partial<Record<SystemRole, string>>>;
  /** Packages of folders below the starting folder, by folder. */
  readonly folders: Readonly<Record<string, string>>;
  readonly newPackages: Readonly<
    Partial<Record<SystemRole, { softwareComponent?: string; transportLayer?: string }>>
  >;
}

/** A package name as the system takes it: local (`$...`), customer (`Z...`, `Y...`) or with a namespace. */
const PACKAGE = /^(\$[A-Z0-9_]{1,29}|[A-Z][A-Z0-9_]{0,29}|\/[A-Z0-9_]{1,10}\/[A-Z0-9_]{1,20})$/;
const NAME = /^[A-Z0-9_/]{1,30}$/;
const FOLDER = /^[a-z0-9_#$.-]+(\/[a-z0-9_#$.-]+)*$/;
const MAX_BYTES = 64 * 1024;

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Reads the manifest.
 *
 * @returns The manifest, or what is wrong with the file, in words for the person who wrote it.
 */
export function readManifest(text: string): { manifest: Manifest } | { problems: string[] } {
  if (Buffer.byteLength(text, 'utf8') > MAX_BYTES) {
    return { problems: [`The manifest is larger than ${MAX_BYTES} bytes.`] };
  }
  const document = parseDocument(text, {
    version: '1.2',
    schema: 'core',
    strict: true,
    uniqueKeys: true,
    merge: false,
  });
  if (document.errors.length > 0) {
    return {
      problems: document.errors.map((error) => `The manifest is not valid YAML: ${error.message}`),
    };
  }
  const content: unknown = document.toJS({ maxAliasCount: 0 });
  const problems: string[] = [];
  const unknown = (value: Json, keys: readonly string[], where: string) => {
    for (const key of Object.keys(value)) {
      if (!keys.includes(key)) problems.push(`${where} has an unknown key "${key}".`);
    }
  };
  if (!isObject(content)) return { problems: ['The manifest is not a mapping of keys to values.'] };
  unknown(content, ['schema', 'abap'], 'The manifest');
  if (content.schema !== MANIFEST_SCHEMA) problems.push(`schema must be "${MANIFEST_SCHEMA}".`);
  const abap = content.abap;
  if (!isObject(abap)) return { problems: [...problems, 'abap is missing.'] };
  unknown(abap, ['package', 'packageIn', 'folders', 'newPackages'], 'abap');

  const packageOf = (value: unknown, where: string): string => {
    const name = typeof value === 'string' ? value.toUpperCase() : '';
    if (!PACKAGE.test(name)) problems.push(`${where} is not the name of a package.`);
    return name;
  };
  const root = packageOf(abap.package, 'abap.package');

  const packageIn: Partial<Record<SystemRole, string>> = {};
  if (abap.packageIn !== undefined) {
    if (!isObject(abap.packageIn)) problems.push('abap.packageIn is not a mapping.');
    else {
      unknown(abap.packageIn, ROLES, 'abap.packageIn');
      for (const role of ROLES) {
        if (abap.packageIn[role] !== undefined) {
          packageIn[role] = packageOf(abap.packageIn[role], `abap.packageIn.${role}`);
        }
      }
    }
  }

  const folders: Record<string, string> = {};
  if (abap.folders !== undefined) {
    if (!isObject(abap.folders)) problems.push('abap.folders is not a mapping.');
    else {
      for (const [folder, value] of Object.entries(abap.folders)) {
        if (!FOLDER.test(folder) || folder.split('/').some((part) => /^\.+$/.test(part))) {
          problems.push(`abap.folders: "${folder}" is not a folder below the starting folder.`);
          continue;
        }
        folders[folder] = packageOf(value, `abap.folders.${folder}`);
      }
    }
  }

  const newPackages: Manifest['newPackages'] = {};
  if (abap.newPackages !== undefined) {
    if (!isObject(abap.newPackages)) problems.push('abap.newPackages is not a mapping.');
    else {
      unknown(abap.newPackages, ROLES, 'abap.newPackages');
      for (const role of ROLES) {
        const settings = abap.newPackages[role];
        if (settings === undefined) continue;
        if (!isObject(settings)) {
          problems.push(`abap.newPackages.${role} is not a mapping.`);
          continue;
        }
        unknown(settings, ['softwareComponent', 'transportLayer'], `abap.newPackages.${role}`);
        const read: { softwareComponent?: string; transportLayer?: string } = {};
        for (const key of ['softwareComponent', 'transportLayer'] as const) {
          const value = settings[key];
          if (value === undefined) continue;
          if (typeof value !== 'string' || !NAME.test(value.toUpperCase())) {
            problems.push(`abap.newPackages.${role}.${key} is not a name the system takes.`);
          } else {
            read[key] = value.toUpperCase();
          }
        }
        if (read.transportLayer !== undefined && read.softwareComponent === undefined) {
          problems.push(
            `abap.newPackages.${role} names a transport layer without a software component.`,
          );
        }
        (newPackages as Record<string, unknown>)[role] = read;
      }
    }
  }
  if (problems.length > 0) return { problems };
  return { manifest: { package: root, packageIn, folders, newPackages } };
}

/** The package of the starting folder in a system of a role. */
export function rootPackageIn(manifest: Manifest, role: SystemRole): string {
  return manifest.packageIn[role] ?? manifest.package;
}
