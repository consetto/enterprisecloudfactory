/**
 * Where process templates come from (requirement TPL-01).
 *
 * Today that is a folder of the installation: one folder per template, with the template in
 * `template.yaml` and the files it refers to beside it. Loading from a revision of a git
 * repository comes with the git provider adapter and implements the same interface.
 */
import { readdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

/** A template as its source holds it at the moment it is loaded. */
export interface LoadedTemplate {
  /** Where it is, for people. */
  readonly location: string;
  readonly text: string;
  /** A file next to the template by its path, or nothing when there is none. */
  file(path: string): Promise<string | undefined>;
}

export interface TemplateSource {
  /** The kind of source, stored with every version loaded from it. */
  readonly kind: string;
  /** The names of the templates the source has. */
  list(): Promise<string[]>;
  load(name: string): Promise<LoadedTemplate | undefined>;
}

const NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const TEMPLATE_FILE = 'template.yaml';
/** A file a template refers to is text for a person or an agent, not a data set. */
const MAX_FILE_BYTES = 256 * 1024;

const missing = (error: unknown) =>
  ['ENOENT', 'ENOTDIR', 'EISDIR'].includes((error as NodeJS.ErrnoException).code ?? '');

export class FolderTemplates implements TemplateSource {
  readonly kind = 'folder';
  private readonly folder: string;

  /** @param folder The folder that holds one folder per template. */
  constructor(folder: string) {
    this.folder = path.resolve(folder);
  }

  async list(): Promise<string[]> {
    let entries: import('node:fs').Dirent[];
    try {
      entries = await readdir(this.folder, { withFileTypes: true });
    } catch (error) {
      if (missing(error)) return [];
      throw error;
    }
    const names: string[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !NAME.test(entry.name)) continue;
      if ((await this.read(path.join(this.folder, entry.name), TEMPLATE_FILE)) !== undefined) {
        names.push(entry.name);
      }
    }
    return names.sort();
  }

  async load(name: string): Promise<LoadedTemplate | undefined> {
    // The name becomes part of a path: nothing but a template name gets that far.
    if (!NAME.test(name)) return undefined;
    const folder = path.join(this.folder, name);
    const text = await this.read(folder, TEMPLATE_FILE);
    if (text === undefined) return undefined;
    return {
      location: path.join(folder, TEMPLATE_FILE),
      text,
      file: (relative) => this.read(folder, relative),
    };
  }

  /** A file inside a folder, also when a link in the folder points somewhere else: then nothing. */
  private async read(folder: string, relative: string): Promise<string | undefined> {
    try {
      const root = await realpath(folder);
      const file = await realpath(path.resolve(root, relative));
      if (file !== root && !file.startsWith(root + path.sep)) return undefined;
      const content = await readFile(file);
      if (content.byteLength > MAX_FILE_BYTES) {
        throw new Error(`${relative} is larger than ${MAX_FILE_BYTES} bytes`);
      }
      return content.toString('utf8');
    } catch (error) {
      if (missing(error)) return undefined;
      throw error;
    }
  }
}
