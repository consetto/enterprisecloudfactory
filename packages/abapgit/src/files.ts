/**
 * The names of files in an abapGit repository.
 *
 * abapGit writes one object as several files in the folder of its package, all starting with the
 * object's name: `zcl_promo.clas.abap`, `zcl_promo.clas.locals_imp.abap`, `zcl_promo.clas.xml`.
 * The name is in lower case, `/` of a namespace becomes `#`, and characters a file system may not
 * take are written as `%xx`.
 */

/** One file of an object: what it is, read from its name. */
export interface ObjectFile {
  /** The object's name as the system knows it, in upper case, for example `/ABC/CL_X`. */
  readonly name: string;
  /** The object type, for example `CLAS`. */
  readonly type: string;
  /**
   * Which part of the object: `xml` for the metadata file, `main` for the main source, or the
   * name of a further source part, such as `locals_imp` or `testclasses` of a class.
   */
  readonly part: string;
  /** The extension of the file, for example `abap` or `asddls`. */
  readonly extension: string;
}

/** The name of an object from the start of its file name. */
export function decodeName(encoded: string): string {
  let decoded = encoded.replaceAll('#', '/');
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    // A `%` that starts no escape stays as it is.
  }
  return decoded.toUpperCase();
}

/** The start of a file name for an object name: the reverse of `decodeName`. */
export function encodeName(name: string): string {
  return name
    .toLowerCase()
    .replace(
      /[%<>?*"':|\\]/g,
      (character) => `%${character.charCodeAt(0).toString(16).padStart(2, '0')}`,
    )
    .replaceAll('/', '#');
}

/**
 * What a file is, from its name alone, or nothing for a file that is no part of an object.
 *
 * @param fileName The name without folder.
 */
export function parseFileName(fileName: string): ObjectFile | undefined {
  const parts = fileName.split('.');
  if (parts.length < 3) return undefined;
  const [encoded, type, ...rest] = parts as [string, string, ...string[]];
  if (encoded === '' || !/^[a-z0-9]{3,4}$/i.test(type)) return undefined;
  const extension = rest.at(-1) as string;
  if (extension === '') return undefined;
  const middle = rest.slice(0, -1);
  let part: string;
  if (middle.length === 0) part = extension === 'xml' ? 'xml' : 'main';
  else if (middle.length === 1) part = middle[0] as string;
  else return undefined;
  if (part === '') return undefined;
  return { name: decodeName(encoded), type: type.toUpperCase(), part, extension };
}
