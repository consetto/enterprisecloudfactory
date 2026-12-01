import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { configuredSystems } from '../../srv/systems/connection.ts';

const ROOT = join(import.meta.dirname, '..', '..');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (name === 'node_modules' || name === 'dist') return [];
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return path.endsWith('.ts') ? [path] : [];
  });
}

describe('the SAP systems agents may read (D44)', () => {
  it('are those whose ARC-1 has an address and a key, by name', () => {
    const systems = configuredSystems({
      ECF_ARC1_URL_A4H: 'http://127.0.0.1:8090/mcp',
      ECF_ARC1_KEY_A4H: 'key',
      // Half a connection is none.
      ECF_ARC1_URL_S4D: 'https://arc1.example.com/mcp',
      ECF_ARC1_KEY_QAS: 'key',
      ECF_ARC1_URL_: 'http://127.0.0.1:1/mcp',
      UNRELATED: 'x',
    });
    expect([...systems.keys()]).toEqual(['A4H']);
    expect(systems.get('A4H')?.label).toBe('A4H');
  });

  it('are none when nothing is configured', () => {
    expect(configuredSystems({}).size).toBe(0);
  });

  it('are reached by one package only: nothing else speaks to ARC-1', () => {
    const files = ['srv', 'db', 'packages'].flatMap((folder) => sourceFiles(join(ROOT, folder)));
    const importers = files
      .map((file) => relative(ROOT, file))
      .filter((file) =>
        /from\s+'@modelcontextprotocol\//.test(readFileSync(join(ROOT, file), 'utf8')),
      );
    expect(importers.length).toBeGreaterThan(0);
    expect(importers.filter((file) => !file.startsWith('packages/adapter-arc1/'))).toEqual([]);
  });
});
