/**
 * The schemas of the database that tests make for themselves: one for every file of the
 * integration tests, one for every run of the kill test.
 *
 * A test drops its schema when it ends. A test process that is ended from outside does not come
 * to that, and its schema stays. So the name of a schema says when it was made, and every test
 * drops, before it makes its own, those that are older than any test runs.
 */
import { randomUUID } from 'node:crypto';
import type pg from 'pg';

/** No test runs as long as this: a schema that is older belongs to no test that still runs. */
const LEFT_OVER_AFTER_MS = 3_600_000;

/** The name of a new schema: the prefix, when it was made, and what makes it the only one. */
export function schemaName(prefix: string, now = Date.now()): string {
  return `${prefix}${now.toString(36)}_${randomUUID().replaceAll('-', '')}`;
}

/** When a schema of that prefix was made, in milliseconds; nothing when its name does not say. */
export function madeAt(prefix: string, name: string): number | undefined {
  if (!name.startsWith(prefix)) return undefined;
  const made = /^([0-9a-z]{8,9})_[0-9a-f]{32}$/.exec(name.slice(prefix.length))?.[1];
  return made === undefined ? undefined : Number.parseInt(made, 36);
}

/**
 * Drops the schemas of a prefix that earlier tests left behind. Only those older than an hour:
 * tests that run beside this one keep theirs. A schema whose name says no time is left alone,
 * for nobody can tell how old it is.
 *
 * @returns The names of the schemas that were dropped.
 */
export async function dropLeftOverSchemas(
  admin: pg.Client,
  prefix: string,
  now = Date.now(),
): Promise<string[]> {
  const found = await admin.query<{ name: string }>(
    'SELECT nspname AS name FROM pg_namespace WHERE starts_with(nspname, $1)',
    [prefix],
  );
  const dropped: string[] = [];
  for (const { name } of found.rows) {
    const made = madeAt(prefix, name);
    if (made === undefined || now - made < LEFT_OVER_AFTER_MS) continue;
    try {
      await admin.query(`DROP SCHEMA IF EXISTS "${name}" CASCADE`);
      dropped.push(name);
    } catch {
      // Another test that started at the same time is dropping it.
    }
  }
  return dropped;
}
