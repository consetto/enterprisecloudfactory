/**
 * What the agent changed in the working copy, against the commit it was given.
 *
 * git is a program that does what its directory tells it: a filter named there is a command git
 * runs for every file it adds. The change is therefore never read with the git directory of the
 * working copy, which the agent had in its hands. It is read with a copy of that directory taken
 * before the agent started, kept outside the working copy, and with the attributes of the commit
 * instead of those in the files. So neither a commit of the agent, nor what it staged, nor what
 * it wrote into `.git` or `.gitattributes` changes what is returned or what runs here.
 */
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, readFileSync, rmSync } from 'node:fs';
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

/** The files of a git directory that say what git runs or how it converts files. */
export const GIT_STEERING = ['config', 'config.worktree', 'hooks', 'info/attributes'] as const;

/**
 * Takes the copy of the git directory the change is read with later. Called before the agent
 * starts, while the working copy is as the job checked it out.
 *
 * @param gitDirectory A path outside the working copy. What is there is replaced.
 * @throws When the working copy has no git directory of its own.
 */
export function keepGitDirectory(work: string, gitDirectory: string): void {
  const own = join(work, '.git');
  if (!existsSync(own) || !lstatSync(own).isDirectory()) {
    throw new Error('The working copy has no git directory of its own.');
  }
  rmSync(gitDirectory, { recursive: true, force: true });
  cpSync(own, gitDirectory, { recursive: true });
}

/**
 * @param work The working copy.
 * @param head The commit the agent was given.
 * @param gitDirectory The copy `keepGitDirectory` took before the agent started.
 * @throws When git cannot be run or does not know the commit.
 */
export function readChangeSet(work: string, head: string, gitDirectory: string): ChangeSet {
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: '/nonexistent',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
  };
  const git = (...args: string[]): string => {
    const done = spawnSync(
      'git',
      [
        `--git-dir=${gitDirectory}`,
        `--work-tree=${work}`,
        // The attributes of the commit, as the checkout applied them. A `.gitattributes` the
        // agent wrote is a changed file and nothing more.
        `--attr-source=${head}`,
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.quotePath=false',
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
