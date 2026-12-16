// Creates a throwaway test database and applies the real schema.
//
// Uses database/schema.sql verbatim rather than a hand-maintained test schema,
// so a constraint that exists in production also exists here - the CHECK and
// UNIQUE constraints are a large part of what these tests verify.
import { readFileSync } from 'fs';
import { join } from 'path';
import { Client } from 'pg';

const HOST = process.env.TEST_DB_HOST || 'localhost';
const PORT = parseInt(process.env.TEST_DB_PORT || '5432');
const USER = process.env.TEST_DB_USER || 'postgres';
const PASSWORD = process.env.TEST_DB_PASSWORD || 'postgres';
const TEST_DB = process.env.TEST_DB_NAME || 'energy_dashboard_test';

export default async function globalSetup(): Promise<void> {
  const admin = new Client({ host: HOST, port: PORT, user: USER, password: PASSWORD, database: 'postgres' });

  try {
    await admin.connect();
  } catch (error) {
    throw new Error(
      `Cannot reach PostgreSQL at ${HOST}:${PORT}. Start the dev stack first:\n` +
        `  node scripts/dev-stack.mjs\n\n${error instanceof Error ? error.message : error}`
    );
  }

  // Drop and recreate so every run starts from a known state.
  await admin.query(
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
     WHERE datname = $1 AND pid <> pg_backend_pid()`,
    [TEST_DB]
  );
  await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
  await admin.query(`CREATE DATABASE ${TEST_DB}`);
  await admin.end();

  const db = new Client({ host: HOST, port: PORT, user: USER, password: PASSWORD, database: TEST_DB });
  await db.connect();

  const schemaPath = join(__dirname, '..', '..', 'database', 'schema.sql');
  await db.query(readFileSync(schemaPath, 'utf8'));
  await db.end();

  // eslint-disable-next-line no-console
  console.log(`\n  test database '${TEST_DB}' created and schema applied\n`);
}
