import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** The configuration CAP reads for the backend under a profile, in a process of its own. */
function configuration(profile: string): {
  index: unknown;
  auth: { kind?: string; users?: unknown };
  log: unknown;
  database: unknown;
} {
  const script =
    "const cds = require('@sap/cds');" +
    'console.log(JSON.stringify({ index: cds.env.server.index, auth: cds.env.requires.auth,' +
    ' log: cds.env.log.format, database: cds.env.requires.db.credentials ?? null }));';
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: profile };
  delete env.CDS_ENV;
  delete env.CDS_CONFIG;
  return JSON.parse(execFileSync(process.execPath, ['-e', script], { cwd: root, env }).toString());
}

describe('the backend as a platform runs it', () => {
  const production = configuration('production');

  it('signs people in through the identity service, and knows no user of its own', () => {
    expect(production.auth.kind).toBe('xsuaa');
    expect(production.auth.users).toBeUndefined();
  });

  it('serves no page that lists its services, and carries no database password', () => {
    expect(production.index).toBe(false);
    expect(production.database).toBeNull();
    expect(production.log).toBe('json');
  });

  it('differs in that from a developer machine, so that the test proves something', () => {
    const development = configuration('development');
    expect(development.auth.kind).toBe('mocked');
    expect(development.index).toBe(true);
  });
});
