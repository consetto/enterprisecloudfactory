import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** The configuration CAP reads for the backend under a profile, in a process of its own. */
function configuration(
  profile: string,
  services?: object,
): {
  index: unknown;
  auth: { kind?: string; users?: unknown };
  log: unknown;
  database: unknown;
  connections: Record<string, Record<string, string> | null>;
} {
  const script =
    "const cds = require('@sap/cds'); const r = cds.env.requires;" +
    'console.log(JSON.stringify({ index: cds.env.server.index, auth: r.auth,' +
    ' log: cds.env.log.format, database: r.db.credentials ?? null, connections: {' +
    ' cloudAlm: r.cloudAlm?.credentials ?? null, github: r.github?.credentials ?? null,' +
    ' claude: r.claude?.credentials ?? null } }));';
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: profile };
  delete env.CDS_ENV;
  delete env.CDS_CONFIG;
  delete env.VCAP_SERVICES;
  if (services) env.VCAP_SERVICES = JSON.stringify(services);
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

  it('takes its connections from the services bound to it, each by its name', () => {
    const provided = (name: string, credentials: object) => ({
      name,
      label: 'user-provided',
      tags: [],
      credentials,
    });
    const bound = configuration('production', {
      'user-provided': [
        provided('ecf-cloud-alm', {
          tenant: 't',
          region: 'eu20',
          clientId: 'c',
          clientSecret: 's',
        }),
        provided('ecf-github', { appId: '42', privateKey: 'key', webhookSecret: 'w' }),
        provided('ecf-model', { apiKey: 'k', workspaceId: 'wrkspc_1' }),
        // A service of another name is nobody's connection.
        provided('something-else', { apiKey: 'other' }),
      ],
      'postgresql-db': [
        {
          name: 'ecf-db',
          label: 'postgresql-db',
          tags: ['postgresql'],
          credentials: { hostname: 'h', port: '5432', dbname: 'd', username: 'u', password: 'p' },
        },
      ],
    }).connections;
    expect(bound.cloudAlm).toEqual({
      tenant: 't',
      region: 'eu20',
      clientId: 'c',
      clientSecret: 's',
    });
    expect(bound.github).toEqual({ appId: '42', privateKey: 'key', webhookSecret: 'w' });
    // The workspace of the key is beside the key.
    expect(bound.claude).toEqual({ apiKey: 'k', workspaceId: 'wrkspc_1' });
    // Without a binding there is no connection, and none is made up.
    expect(production.connections).toEqual({ cloudAlm: null, github: null, claude: null });
  });

  it('differs in that from a developer machine, so that the test proves something', () => {
    const development = configuration('development');
    expect(development.auth.kind).toBe('mocked');
    expect(development.index).toBe(true);
  });
});
