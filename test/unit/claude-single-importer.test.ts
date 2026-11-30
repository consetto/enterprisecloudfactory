import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * One package talks to the Claude API (architecture, sections 5.2 and 7.3). Everything else
 * reaches a model through the agent port, so that the cost limit, the single sending of a request
 * and the absence of tools cannot be bypassed by a second client built somewhere else.
 */
const ROOT = join(import.meta.dirname, '..', '..');
const ADAPTER = 'packages/adapter-claude/';

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (name === 'node_modules' || name === 'dist') return [];
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return path.endsWith('.ts') ? [path] : [];
  });
}

describe('the Claude SDK', () => {
  it('is imported by the Claude adapter only', () => {
    const files = ['srv', 'db', 'packages'].flatMap((folder) => sourceFiles(join(ROOT, folder)));
    const importers = files
      .map((file) => relative(ROOT, file))
      .filter((file) => /from\s+'@anthropic-ai\//.test(readFileSync(join(ROOT, file), 'utf8')));
    expect(importers.length).toBeGreaterThan(0);
    expect(importers.filter((file) => !file.startsWith(ADAPTER))).toEqual([]);
  });
});
