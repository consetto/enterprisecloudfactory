/**
 * Support for integration tests: the real backend on a real PostgreSQL.
 *
 * Every test file gets a database schema of its own, deployed by the same program a deployment
 * runs, and dropped afterwards. Files therefore do not see each other's data, and the audit
 * record, which cannot be emptied, starts empty in each of them.
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cds from '@sap/cds';
import pg from 'pg';
import { afterAll, beforeAll } from 'vitest';
import { deployDatabase } from '../../db/deploy.ts';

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

/** Runs statements on a connection of its own, outside the backend and its transactions. */
export type RunSql = (sql: string) => Promise<pg.QueryResult>;

export function backend(options: BackendOptions = {}) {
  const env = cds.env as unknown as {
    requires: {
      db: { credentials: DatabaseCredentials };
      auth?: { users?: Record<string, unknown> };
    };
    ecf?: {
      audit?: { verifyEvery?: string | false };
      cloudAlm?: { readEvery?: string | false; readTeamsEvery?: string | false };
      access?: { testUsers?: string };
      git?: { readEvery?: string | false };
      runs?: { sweepEvery?: string | false };
    };
  };
  const schema = `ecf_test_${randomUUID().replaceAll('-', '')}`;
  const credentials = env.requires.db.credentials;
  credentials.schema = schema;
  // Scheduled work runs only when a test starts it: a test decides when something is read.
  env.ecf = {
    audit: { verifyEvery: options.auditVerifyEvery ?? false },
    cloudAlm: { readEvery: false, readTeamsEvery: false },
    ...(options.checkedAccess ? { access: { testUsers: 'checked' } } : {}),
    git: { readEvery: false },
    runs: { sweepEvery: false },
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
  // is dropped after the server has stopped.
  beforeAll(async () => {
    try {
      await admin.connect();
    } catch (error) {
      throw new Error(
        `No PostgreSQL at ${credentials.host}:${credentials.port}. Start it with: npm run db:up`,
        { cause: error },
      );
    }
    await admin.query(`CREATE SCHEMA "${schema}"`);
    await deployDatabase({ silent: true });
    await admin.query(`SET search_path TO "${schema}"`);
  });
  afterAll(async () => {
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  });

  const test = cds.test(root);
  const sql: RunSql = (statement) => admin.query(statement);
  return { test, sql, schema };
}

/** Basic authentication of a mocked user, as configured for development in package.json. */
export const as = (user: string) => ({ auth: { username: user, password: '' } });
