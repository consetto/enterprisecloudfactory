/**
 * Deploys the database of Enterprise Cloud Factory: the schema of the data model, then the
 * PostgreSQL objects the model cannot express.
 *
 * Run as a program by the database deployer (`node db/deploy.ts`), and called by the integration
 * tests, so that tests run against exactly the database a deployment produces.
 */
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cds from '@sap/cds';

/** The parts of CAP this program uses that CAP's type definitions do not describe. */
interface CapDeployment {
  deploy(model: string, options: { silent: boolean }): { to(db: unknown): Promise<unknown> };
  db?: { disconnect?(): Promise<void> };
}
const cap = cds as unknown as CapDeployment;

const here = path.dirname(fileURLToPath(import.meta.url));
const STATEMENT_SEPARATOR = /^-- next\s*$/m;

/** The statements of the SQL files in db/postgres, in file name order. */
export async function postgresStatements(): Promise<string[]> {
  const folder = path.join(here, 'postgres');
  const files = (await readdir(folder)).filter((name) => name.endsWith('.sql')).sort();
  const statements: string[] = [];
  for (const file of files) {
    const text = await readFile(path.join(folder, file), 'utf8');
    for (const part of text.split(STATEMENT_SEPARATOR)) {
      const hasSql = part.split('\n').some((line) => line.trim() !== '' && !line.startsWith('--'));
      if (hasSql) statements.push(part.trim());
    }
  }
  return statements;
}

export async function deployDatabase(options: { silent?: boolean } = {}): Promise<void> {
  const db = await cds.connect.to('db');
  if (db.kind !== 'postgres') {
    throw new Error(`Enterprise Cloud Factory runs on PostgreSQL only, not on "${db.kind}"`);
  }
  await cap.deploy('*', { silent: options.silent ?? false }).to(db);
  const statements = await postgresStatements();
  await db.tx(async (tx) => {
    for (const statement of statements) await tx.run(statement);
  });
}

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    await deployDatabase();
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    await cap.db?.disconnect?.();
  }
}
