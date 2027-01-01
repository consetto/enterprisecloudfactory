/**
 * Support for integration tests: the real backend on a real PostgreSQL.
 *
 * Every test file gets a database schema of its own, deployed by the same program a deployment
 * runs, and dropped afterwards. Files therefore do not see each other's data, and the audit
 * record, which the backend cannot empty, starts empty in each of them.
 *
 * The backend starts with nothing from outside connected, whatever the shell of the developer
 * has set: a test puts in the stand-ins it works with.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cds from '@sap/cds';
import pg from 'pg';
import { afterAll, beforeAll, expect } from 'vitest';
import { deployDatabase } from '../../db/deploy.ts';
import { CONNECTS } from '../environment.ts';
import { dropLeftOverSchemas, schemaName } from '../schemas.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

interface DatabaseCredentials {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  schema?: string;
}

export interface BackendOptions {
  /** Start-up schedules the verification of the audit record only when a test asks for it. */
  auditVerifyEvery?: string | false;
  /**
   * Has the test users checked for the projects they reach, as people with a real sign-in are.
   * Without it they reach every project, as on a developer's machine.
   */
  checkedAccess?: boolean;
  /** Further test users, beside those of the configuration file. */
  users?: Record<string, { roles: string[]; attr?: Record<string, string> }>;
}

/**
 * Takes the variables that connect the backend to something out of the environment of this
 * process, and returns what puts them back.
 */
function withoutConnections(): () => void {
  const taken = Object.entries(process.env).filter(([name]) => CONNECTS(name));
  for (const [name] of taken) delete process.env[name];
  return () => {
    for (const [name, value] of taken) process.env[name] = value;
  };
}

/** Runs statements on a connection of its own, outside the backend and its transactions. */
export type RunSql = (sql: string) => Promise<pg.QueryResult>;

/** The schemas of the integration tests: one for every file. */
const SCHEMA = 'ecf_test_';

/** What CAP itself sends side by side, which ECF cannot change. */
const OF_CAP = [
  // When a transaction begins: the variables of the session, the schema, the collation.
  /^(SELECT set_config\(|SET search_path |SELECT collname FROM pg_collation )/,
  // When the tables and views are made.
  /^(CREATE|DROP|ALTER) (TABLE|VIEW|INDEX) /,
  // The children of an entry, written together with it, and large values sent as a stream.
  /^INSERT INTO ecf_AgentToolCalls /,
  /\$\$PARAMETER_BUFFER\$\$/,
];

/**
 * Writes down every query that is sent while the connection still works on another one. The
 * driver puts it in a queue today and says that its next major version will not (architecture,
 * point 152).
 *
 * @param own The connection of the test itself, which is none of the backend's.
 * @returns The queries written down so far, and what ends the watch.
 */
function watchConnections(own: pg.Client): { overlapping: string[]; end: () => void } {
  const overlapping: string[] = [];
  const open = new WeakMap<object, number>();
  const client = pg.Client.prototype as unknown as { query(...all: unknown[]): unknown };
  const query = client.query;
  client.query = function (this: object, ...all: unknown[]) {
    if (this === own) return query.apply(this, all);
    const first = all[0] as string | { text?: string } | undefined;
    const text = (typeof first === 'string' ? first : first?.text) ?? '';
    const before = open.get(this) ?? 0;
    if (before > 0 && !OF_CAP.some((each) => each.test(text.trim())))
      overlapping.push(text.slice(0, 200));
    const result = query.apply(this, all);
    if (result instanceof Promise) {
      open.set(this, before + 1);
      const done = () => open.set(this, (open.get(this) ?? 1) - 1);
      result.then(done, done);
    }
    return result;
  };
  return {
    overlapping,
    end: () => {
      client.query = query;
    },
  };
}

export function backend(options: BackendOptions = {}) {
  const env = cds.env as unknown as {
    requires: {
      db: { credentials: DatabaseCredentials };
      auth?: { users?: Record<string, unknown> };
    };
    ecf?: {
      audit?: { verifyEvery?: string | false };
      cloudAlm?: {
        readEvery?: string | false;
        readTeamsEvery?: string | false;
        markEvery?: string | false;
      };
      access?: { testUsers?: string };
      git?: { readEvery?: string | false; readJobsEvery?: string | false };
      runs?: { sweepEvery?: string | false };
      tasks?: { watchEvery?: string | false };
    };
  };
  const schema = schemaName(SCHEMA);
  const credentials = env.requires.db.credentials;
  credentials.schema = schema;
  // Scheduled work runs only when a test starts it: a test decides when something is read. The
  // same holds for the watch over the scheduled tasks, which a test calls when it is about it.
  env.ecf = {
    audit: { verifyEvery: options.auditVerifyEvery ?? false },
    cloudAlm: { readEvery: false, readTeamsEvery: false, markEvery: false },
    ...(options.checkedAccess ? { access: { testUsers: 'checked' } } : {}),
    git: { readEvery: false, readJobsEvery: false },
    runs: { sweepEvery: false },
    tasks: { watchEvery: false },
  };

  if (options.users && env.requires.auth?.users)
    Object.assign(env.requires.auth.users, options.users);

  const admin = new pg.Client({
    host: credentials.host,
    port: credentials.port,
    user: credentials.user,
    password: credentials.password,
    database: credentials.database,
  });

  // Registered before the server's own hooks, so the schema exists before the server starts and
  // is dropped after the server has stopped. The same holds for the environment: start-up reads
  // it when the server starts.
  let restore = () => {};
  let connections: ReturnType<typeof watchConnections> | undefined;
  beforeAll(async () => {
    restore = withoutConnections();
    try {
      await admin.connect();
    } catch (error) {
      throw new Error(
        `No PostgreSQL at ${credentials.host}:${credentials.port}. Start it with: npm run db:up`,
        { cause: error },
      );
    }
    await dropLeftOverSchemas(admin, SCHEMA);
    await admin.query(`CREATE SCHEMA "${schema}"`);
    await deployDatabase({ silent: true });
    await admin.query(`SET search_path TO "${schema}"`);
    // From here on, not before: CAP creates the tables with queries side by side.
    connections = watchConnections(admin);
  });
  afterAll(async () => {
    restore();
    connections?.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
    expect(connections?.overlapping ?? [], 'queries sent while another one ran').toEqual([]);
  });

  const test = cds.test(root);
  const sql: RunSql = (statement) => admin.query(statement);
  return { test, sql, schema };
}

/**
 * Empties the audit record of the schema of a test file, with the outcomes of its verifications,
 * as only the owner of the table can: the protection against it is switched off for the moment.
 * So that every test of the record starts with an empty one, and none builds on another.
 */
export async function emptyAuditRecord(sql: RunSql): Promise<void> {
  await sql('ALTER TABLE ecf_AuditEvents DISABLE TRIGGER ecf_audit_events_no_truncate');
  try {
    await sql('TRUNCATE ecf_AuditEvents');
  } finally {
    await sql('ALTER TABLE ecf_AuditEvents ENABLE TRIGGER ecf_audit_events_no_truncate');
  }
  await sql('DELETE FROM ecf_AuditVerifications');
}

/** Basic authentication of a mocked user, as configured for development in package.json. */
export const as = (user: string) => ({ auth: { username: user, password: '' } });
