import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readChangeSet } from '../src/changes.ts';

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
const read = () => readChangeSet(work, head, join(root, 'index'));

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
});
