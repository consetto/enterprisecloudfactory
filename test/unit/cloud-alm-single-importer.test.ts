import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * One package talks to Cloud ALM (architecture, sections 5.2 and 5.4). Everything else reaches
 * Cloud ALM through it, so that ECF's request share and its read-only default cannot be bypassed
 * by a second client built somewhere else.
 */
const ROOT = join(import.meta.dirname, '..', '..');
const ADAPTER = 'packages/adapter-cloud-alm/';

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (name === 'node_modules' || name === 'dist') return [];
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return path.endsWith('.ts') ? [path] : [];
  });
}

describe('the shared Cloud ALM client', () => {
  it('is imported by the Cloud ALM adapter only', () => {
    const files = ['srv', 'db', 'packages'].flatMap((folder) => sourceFiles(join(ROOT, folder)));
    const importers = files
      .map((file) => relative(ROOT, file))
      .filter((file) =>
        /from\s+'@consetto\/calm-client/.test(readFileSync(join(ROOT, file), 'utf8')),
      );
    expect(importers.length).toBeGreaterThan(0);
    expect(importers.filter((file) => !file.startsWith(ADAPTER))).toEqual([]);
  });

  it('is installed from a released tarball whose hash the lock file pins', () => {
    const adapter = JSON.parse(readFileSync(join(ROOT, ADAPTER, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>;
    };
    const source = adapter.dependencies['@consetto/calm-client'] as string;
    expect(source).toMatch(
      /^https:\/\/github\.com\/consetto\/calmcp\/releases\/download\/calm-client-v(\d+\.\d+\.\d+)\/consetto-calm-client-\1\.tgz$/,
    );
    const lock = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8')) as {
      packages: Record<string, { resolved?: string; integrity?: string }>;
    };
    const locked = lock.packages['node_modules/@consetto/calm-client'];
    expect(locked?.resolved).toBe(source);
    expect(locked?.integrity).toMatch(/^sha512-/);
  });
});
