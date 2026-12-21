import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { keepGitDirectory, readChangeSet } from '../src/changes.ts';

let root: string;
let work: string;
let head: string;

const git = (...args: string[]) =>
  execFileSync('git', ['-C', work, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
  }).trim();
const write = (path: string, content: string | Uint8Array) => {
  mkdirSync(join(work, path, '..'), { recursive: true });
  writeFileSync(join(work, path), content);
};
const read = () => readChangeSet(work, head, join(root, 'git'));

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ecf-changes-'));
  work = join(root, 'work');
  mkdirSync(work);
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  write('src/zcl_a.clas.abap', 'CLASS zcl_a DEFINITION.\nENDCLASS.\n');
  write('src/zcl_old.clas.abap', 'CLASS zcl_old DEFINITION.\nENDCLASS.\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  head = git('rev-parse', 'HEAD');
  // What the step program does before the agent starts.
  keepGitDirectory(work, join(root, 'git'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('what the agent changed in the working copy', () => {
  it('is every file that differs from the commit, with its whole new content', () => {
    write('src/zcl_a.clas.abap', 'CLASS zcl_a DEFINITION.\n  " changed\nENDCLASS.\n');
    write('src/new/zcl_b.clas.abap', 'CLASS zcl_b DEFINITION.\nENDCLASS.\n');
    rmSync(join(work, 'src/zcl_old.clas.abap'));
    const change = read();
    expect(change.changes).toEqual([
      { path: 'src/new/zcl_b.clas.abap', content: 'CLASS zcl_b DEFINITION.\nENDCLASS.\n' },
      {
        path: 'src/zcl_a.clas.abap',
        content: 'CLASS zcl_a DEFINITION.\n  " changed\nENDCLASS.\n',
      },
      { path: 'src/zcl_old.clas.abap', content: null },
    ]);
    expect(change.binary).toEqual([]);
    expect(change.refused).toBeNull();
    expect(change.patch).toContain('+  " changed');
    expect(change.patch).toContain('deleted file mode');
  });

  it('is empty when nothing changed', () => {
    expect(read()).toEqual({ changes: [], binary: [], patch: '', patchCut: false, refused: null });
  });

  it('is the same whether the agent staged or committed its work or not', () => {
    write('src/zcl_a.clas.abap', 'CLASS zcl_a DEFINITION.\n  " committed\nENDCLASS.\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'the agent committed');
    write('src/zcl_c.clas.abap', 'CLASS zcl_c DEFINITION.\nENDCLASS.\n');
    git('add', '-A');
    write('src/zcl_d.clas.abap', 'CLASS zcl_d DEFINITION.\nENDCLASS.\n');
    expect(read().changes.map((change) => change.path)).toEqual([
      'src/zcl_a.clas.abap',
      'src/zcl_c.clas.abap',
      'src/zcl_d.clas.abap',
    ]);
  });

  it('names files that are no text instead of returning them', () => {
    write('src/logo.bin', new Uint8Array([1, 2, 0, 3]));
    write('src/latin.txt', new Uint8Array([0x66, 0xfc, 0x72]));
    symlinkSync('/etc/passwd', join(work, 'src/link'));
    write('src/ok.abap', 'REPORT zok.\n');
    const change = read();
    expect(change.binary.sort()).toEqual(['src/latin.txt', 'src/link', 'src/logo.bin']);
    expect(change.changes.map((entry) => entry.path)).toEqual(['src/ok.abap']);
  });

  it('keeps paths as they are, also with blanks and letters beyond ASCII', () => {
    write('src/mit leerzeichen/größe.abap', 'REPORT z.\n');
    expect(read().changes.map((change) => change.path)).toEqual(['src/mit leerzeichen/größe.abap']);
  });

  it('refuses a change with more files than a change may hold', () => {
    for (let index = 0; index < 301; index += 1) write(`src/gen/f${index}.abap`, 'x\n');
    const change = read();
    expect(change.refused).toBe('The agent changed 301 files; a change may hold 300.');
    expect(change.changes).toEqual([]);
  });

  it('runs no command the agent named as a filter in the git directory of the working copy', () => {
    const ran = join(root, 'ran');
    appendFileSync(join(work, '.git/config'), `[filter "x"]\n\tclean = "touch '${ran}'; cat"\n`);
    mkdirSync(join(work, '.git/info'), { recursive: true });
    writeFileSync(join(work, '.git/info/attributes'), '* filter=x\n');
    write('.gitattributes', '* filter=x\n');
    write('src/zcl_a.clas.abap', 'CLASS zcl_a DEFINITION.\n  " changed\nENDCLASS.\n');
    const change = read();
    expect(existsSync(ran)).toBe(false);
    expect(change.changes.map((entry) => entry.path)).toEqual([
      '.gitattributes',
      'src/zcl_a.clas.abap',
    ]);
  });

  it('runs no hook and no file watcher the agent set up there', () => {
    const ran = join(root, 'ran');
    const program = join(work, '.git/hooks/watch');
    mkdirSync(join(work, '.git/hooks'), { recursive: true });
    writeFileSync(program, `#!/bin/sh\ntouch '${ran}'\n`, { mode: 0o755 });
    appendFileSync(join(work, '.git/config'), `[core]\n\tfsmonitor = ${program}\n`);
    write('src/zcl_a.clas.abap', 'CLASS zcl_a DEFINITION.\n  " changed\nENDCLASS.\n');
    expect(read().changes.map((entry) => entry.path)).toEqual(['src/zcl_a.clas.abap']);
    expect(existsSync(ran)).toBe(false);
  });

  it('runs nothing of a repository the agent made inside the working copy, and returns no file of it', () => {
    // The sandbox lets a command create a folder of its own with a git directory in it (seen
    // on a runner). Its settings name programs as those of the working copy could.
    const sub = join(work, 'sub');
    const ran = (name: string) => join(root, `ran-${name}`);
    const inner = (...args: string[]) =>
      execFileSync('git', ['-C', sub, '-c', 'core.fsmonitor=false', ...args], {
        encoding: 'utf8',
        env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
      });
    mkdirSync(sub);
    inner('init', '-q', '-b', 'main');
    writeFileSync(join(sub, 'inner.abap'), 'inner\n');
    inner('add', '-A');
    inner('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'in');
    appendFileSync(
      join(sub, '.git/config'),
      `[core]\n\tfsmonitor = "touch '${ran('watcher')}'; true"\n[filter "x"]\n\tclean = "touch '${ran('filter')}'; cat"\n`,
    );
    for (const hook of ['post-index-change', 'reference-transaction', 'pre-commit']) {
      writeFileSync(join(sub, '.git/hooks', hook), `#!/bin/sh\ntouch '${ran(hook)}'\n`, {
        mode: 0o755,
      });
    }
    writeFileSync(join(sub, '.gitattributes'), '* filter=x\n');
    writeFileSync(join(sub, 'inner.abap'), 'inner, changed\n');
    write('src/zcl_a.clas.abap', 'CLASS zcl_a DEFINITION.\n  " changed\nENDCLASS.\n');
    const change = read();
    expect(readdirSync(root).filter((name) => name.startsWith('ran-'))).toEqual([]);
    expect(change.changes.map((entry) => entry.path)).toEqual(['src/zcl_a.clas.abap']);
    // The folder is named as something that is no text, which ECF refuses a change for.
    expect(change.binary).toEqual(['sub']);
  });

  it('reads files with the attributes of the commit, not with those the agent wrote', () => {
    // The commit says that these files are text: a line end of Windows is no change then.
    write('.gitattributes', '*.txt text\n');
    write('src/windows.txt', 'one\ntwo\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'with attributes');
    head = git('rev-parse', 'HEAD');
    keepGitDirectory(work, join(root, 'git'));
    write('src/windows.txt', 'one\r\ntwo\r\n');
    expect(read().changes).toEqual([]);
    // Taking the attribute away would make the file a change, and so hide nothing and add noise.
    write('.gitattributes', '*.txt -text\n');
    expect(read().changes.map((entry) => entry.path)).toEqual(['.gitattributes']);
  });

  it('is read the same when the agent took the git directory of the working copy away', () => {
    write('src/zcl_a.clas.abap', 'CLASS zcl_a DEFINITION.\n  " changed\nENDCLASS.\n');
    renameSync(join(work, '.git'), join(root, 'gone'));
    expect(read().changes.map((entry) => entry.path)).toEqual(['src/zcl_a.clas.abap']);
  });

  it('is not read from a working copy whose git directory lies elsewhere', () => {
    renameSync(join(work, '.git'), join(root, 'elsewhere'));
    writeFileSync(join(work, '.git'), `gitdir: ${join(root, 'elsewhere')}\n`);
    expect(() => keepGitDirectory(work, join(root, 'git2'))).toThrow(
      'The working copy has no git directory of its own.',
    );
  });
});
