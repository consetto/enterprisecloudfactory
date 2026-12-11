import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
/** The pipelines ECF delivers to the repositories of projects, and the one of ECF itself. */
const FOLDERS = ['runner/github/workflows', '.github/workflows'];

describe('the pipelines', () => {
  it('name every action of others by its commit, in the pipelines ECF delivers and in its own', () => {
    const used: string[] = [];
    const moving: string[] = [];
    for (const folder of FOLDERS) {
      for (const file of readdirSync(path.join(root, folder))) {
        const text = readFileSync(path.join(root, folder, file), 'utf8');
        for (const [, action, version] of text.matchAll(/^\s*-?\s*uses:\s*([^\s@#]+)@(\S+)/gm)) {
          used.push(`${folder}/${file}: ${action}`);
          // The pipeline ECF calls in the repository of the project: the installation writes
          // the commit there (README), and ECF refuses a job whose pipeline was not pinned.
          if (action?.startsWith('OWNER/REPOSITORY/') && version === 'COMMIT') continue;
          // A tag or a branch can be moved to other code. A commit cannot.
          if (!/^[0-9a-f]{40}$/.test(version ?? '')) {
            moving.push(`${folder}/${file}: ${action}@${version}`);
          }
        }
      }
    }
    expect(used.length).toBeGreaterThan(5);
    expect(moving).toEqual([]);
  });
});
