/**
 * What the agent changed in the working copy, against the commit it was given.
 *
 * The change is read with an index of the job and without the configuration of the user or the
 * machine, so that neither a commit of the agent nor what it staged changes what is returned.
 * The configuration of the working copy itself is kept read-only by the sandbox.
 */
import { spawnSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type ChangedFile,
  MAX_CHANGE_BYTES,
  MAX_CHANGED_FILES,
  MAX_PATCH_CHARACTERS,
} from './contract.ts';

export interface ChangeSet {
  readonly changes: ChangedFile[];
  /** Changed files that are no text file: binary content, a link, a submodule. */
  readonly binary: string[];
  readonly patch: string;
  readonly patchCut: boolean;
  /** Why the change cannot be returned, or nothing. */
  readonly refused: string | null;
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

/** The content of a file as text, or nothing when it is no text. */
function textOf(bytes: Uint8Array): string | undefined {
  if (bytes.includes(0)) return undefined;
  try {
    return utf8.decode(bytes);
  } catch {
    return undefined;
  }
}

/**
 * @param work The working copy.
 * @param head The commit the agent was given.
 * @param indexFile A path outside the working copy for the index of this reading.
 * @throws When git cannot be run or does not know the commit.
 */
export function readChangeSet(work: string, head: string, indexFile: string): ChangeSet {
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: '/nonexistent',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_INDEX_FILE: indexFile,
    GIT_TERMINAL_PROMPT: '0',
  };
  const git = (...args: string[]): string => {
    const done = spawnSync(
      'git',
      [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.quotePath=false',
        '-C',
        work,
        ...args,
      ],
      { env, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 },
    );
    if (done.status !== 0) {
      throw new Error(`git ${args[0]} failed: ${(done.stderr ?? '').trim().slice(0, 300)}`);
    }
    return done.stdout;
  };

  git('read-tree', head);
  git('add', '-A');
  const listed = git('diff', '--cached', '--name-status', '--no-renames', '-z', head)
    .split('\0')
    .filter((part) => part !== '');
  const full = git('diff', '--cached', '--no-renames', '--no-ext-diff', '--no-textconv', head);
  const patchCut = full.length > MAX_PATCH_CHARACTERS;
  const patch = patchCut
    ? `${full.slice(0, MAX_PATCH_CHARACTERS)}\n[cut: ${full.length - MAX_PATCH_CHARACTERS} more characters]\n`
    : full;

  const changes: ChangedFile[] = [];
  const binary: string[] = [];
  let bytes = 0;
  for (let index = 0; index + 1 < listed.length; index += 2) {
    const status = listed[index] as string;
    const path = listed[index + 1] as string;
    if (status === 'D') {
      changes.push({ path, content: null });
      continue;
    }
    const file = join(work, path);
    const content = lstatSync(file).isFile() ? textOf(readFileSync(file)) : undefined;
    if (content === undefined) {
      binary.push(path);
      continue;
    }
    bytes += Buffer.byteLength(content, 'utf8');
    changes.push({ path, content });
  }

  const refused =
    changes.length + binary.length > MAX_CHANGED_FILES
      ? `The agent changed ${changes.length + binary.length} files; a change may hold ${MAX_CHANGED_FILES}.`
      : bytes > MAX_CHANGE_BYTES
        ? `The files the agent changed hold ${bytes} bytes; a change may hold ${MAX_CHANGE_BYTES}.`
        : null;
  return { changes: refused === null ? changes : [], binary, patch, patchCut, refused };
}
