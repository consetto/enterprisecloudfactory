import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { postgresStatements } from '../../db/deploy.ts';

/**
 * The audit record has one writer (architecture, section 8.4). Every other module records through
 * `recordAuditEvent`, so that sequence, hashes and the lock are applied in one place.
 */
const ROOT = join(import.meta.dirname, '..', '..');
const WRITER = 'srv/audit/audit-store.ts';

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (name === 'node_modules' || name === 'dist') return [];
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return path.endsWith('.ts') ? [path] : [];
  });
}

describe('audit record', () => {
  it('is named in the backend by the audit store only', () => {
    const files = [...sourceFiles(join(ROOT, 'srv')), ...sourceFiles(join(ROOT, 'packages'))]
      .map((file) => relative(ROOT, file))
      .filter((file) => !file.includes('/test/'));
    expect(files).toContain(WRITER);
    const others = files.filter(
      (file) =>
        file !== WRITER && /ecf[._]AuditEvents/i.test(readFileSync(join(ROOT, file), 'utf8')),
    );
    expect(others).toEqual([]);
  });

  it('is protected by statements the deployment can repeat', async () => {
    const statements = await postgresStatements();
    expect(statements.length).toBeGreaterThanOrEqual(9);
    for (const statement of statements) {
      const sql = statement.replace(/^--.*$/gm, '').trim();
      expect(sql, statement).toMatch(
        /^(CREATE OR REPLACE FUNCTION|DROP TRIGGER IF EXISTS|CREATE TRIGGER|INSERT INTO .* ON CONFLICT .* DO NOTHING|CREATE INDEX IF NOT EXISTS)/s,
      );
    }
    // A trigger that is created is dropped first, so a second deployment does not fail.
    const created = statements.flatMap((s) =>
      [...s.matchAll(/CREATE TRIGGER (\w+)/g)].map((m) => m[1]),
    );
    const dropped = statements.flatMap((s) =>
      [...s.matchAll(/DROP TRIGGER IF EXISTS (\w+)/g)].map((m) => m[1]),
    );
    expect(created.length).toBe(3);
    expect(dropped).toEqual(created);
  });
});
