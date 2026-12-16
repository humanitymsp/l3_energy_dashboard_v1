// Schema migration runner.
//
// database/schema.sql is applied by Postgres only on an EMPTY data directory,
// i.e. the first boot of a brand-new site. Every change after that has to be a
// migration, or each property drifts to its own private schema - which gets
// worse with every site added.
//
// Design choices:
//   * Plain .sql files in database/migrations, applied in filename order.
//     No ORM, no DSL; the thing you review is the thing that runs.
//   * Each migration runs inside a transaction, and the ledger row is written
//     in that same transaction. A failed migration leaves no trace.
//   * An advisory lock means two containers starting at once cannot both
//     apply the same migration.
//   * Checksums detect an already-applied file being edited after the fact,
//     which is the usual cause of "it works on site A but not site B".
import { createHash } from 'crypto';
import { readdirSync, readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { Logger } from '@aws-lambda-powertools/logger';
import { getClient, query } from '../shared/database';

const logger = new Logger({ serviceName: 'migrate' });

/** Shared constant so concurrent starts serialise on the same lock. */
const ADVISORY_LOCK_KEY = 4820197355;

function migrationsDir(): string {
  // dist/local/migrate.js -> ../../database/migrations in the image,
  // src/local/migrate.ts  -> ../../../database/migrations in dev.
  const candidates = [
    join(__dirname, '..', '..', 'database', 'migrations'),
    join(__dirname, '..', '..', '..', 'database', 'migrations'),
  ];
  return candidates.find((path) => existsSync(path)) || candidates[0];
}

export interface MigrationFile {
  name: string;
  sql: string;
  checksum: string;
}

function loadMigrations(): MigrationFile[] {
  const dir = migrationsDir();
  if (!existsSync(dir)) {
    return [];
  }

  return readdirSync(dir)
    .filter((file) => file.endsWith('.sql'))
    .sort() // zero-padded numeric prefixes give a deterministic order
    .map((name) => {
      const sql = readFileSync(join(dir, name), 'utf8');
      return { name, sql, checksum: createHash('sha256').update(sql).digest('hex').slice(0, 16) };
    });
}

async function ensureLedger(): Promise<void> {
  await query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name VARCHAR(255) PRIMARY KEY,
      checksum VARCHAR(64) NOT NULL,
      applied_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
      duration_ms INTEGER
    )
  `);
}

export interface MigrationStatus {
  name: string;
  applied: boolean;
  appliedAt?: Date;
  checksumMismatch: boolean;
}

export async function getMigrationStatus(): Promise<MigrationStatus[]> {
  await ensureLedger();
  const applied = await query('SELECT name, checksum, applied_at FROM schema_migrations');
  const appliedByName = new Map(applied.rows.map((row: any) => [row.name, row]));

  return loadMigrations().map((migration) => {
    const record: any = appliedByName.get(migration.name);
    return {
      name: migration.name,
      applied: !!record,
      appliedAt: record?.applied_at,
      checksumMismatch: !!record && record.checksum !== migration.checksum,
    };
  });
}

/**
 * Apply any pending migrations. Safe to call on every boot.
 *
 * Returns the names applied in this run.
 */
export async function runMigrations(): Promise<string[]> {
  await ensureLedger();

  const migrations = loadMigrations();
  if (migrations.length === 0) {
    logger.info('No migrations found');
    return [];
  }

  const client = await getClient();
  const appliedNow: string[] = [];

  try {
    // Blocks until any other starting instance has finished.
    await client.query('SELECT pg_advisory_lock($1)', [ADVISORY_LOCK_KEY]);

    const applied = await client.query('SELECT name, checksum FROM schema_migrations');
    const appliedByName = new Map(applied.rows.map((row: any) => [row.name, row.checksum]));

    // Refuse to run if a previously applied file has been edited: the database
    // no longer matches the file, and silently continuing hides that.
    for (const migration of migrations) {
      const previous = appliedByName.get(migration.name);
      if (previous && previous !== migration.checksum) {
        throw new Error(
          `Migration '${migration.name}' has been modified after it was applied ` +
            `(recorded ${previous}, file ${migration.checksum}). Applied migrations are ` +
            `immutable - add a new migration instead.`
        );
      }
    }

    for (const migration of migrations) {
      if (appliedByName.has(migration.name)) {
        continue;
      }

      const started = Date.now();
      logger.info('Applying migration', { name: migration.name });

      try {
        await client.query('BEGIN');
        await client.query(migration.sql);
        await client.query(
          `INSERT INTO schema_migrations (name, checksum, duration_ms) VALUES ($1, $2, $3)`,
          [migration.name, migration.checksum, Date.now() - started]
        );
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        logger.error('Migration failed - rolled back', { name: migration.name, error });
        throw new Error(
          `Migration '${migration.name}' failed: ${error instanceof Error ? error.message : error}`
        );
      }

      appliedNow.push(migration.name);
      logger.info('Migration applied', { name: migration.name, ms: Date.now() - started });
    }

    if (appliedNow.length === 0) {
      logger.info('Schema is up to date', { migrations: migrations.length });
    }

    return appliedNow;
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [ADVISORY_LOCK_KEY]).catch(() => undefined);
    client.release();
  }
}

/** `npm run migrate` / `npm run migrate:status` entry point. */
if (require.main === module) {
  const statusOnly = process.argv.includes('--status');

  (async () => {
    if (statusOnly) {
      const status = await getMigrationStatus();
      if (status.length === 0) {
        console.log('No migrations found.');
      }
      for (const item of status) {
        const state = item.checksumMismatch
          ? 'MODIFIED AFTER APPLY'
          : item.applied
            ? `applied ${new Date(item.appliedAt!).toISOString()}`
            : 'pending';
        console.log(`${item.applied && !item.checksumMismatch ? '  ' : '* '}${item.name.padEnd(50)} ${state}`);
      }
      process.exit(0);
    }

    const applied = await runMigrations();
    console.log(
      applied.length > 0 ? `Applied ${applied.length}:\n  ${applied.join('\n  ')}` : 'Already up to date.'
    );
    process.exit(0);
  })().catch((error) => {
    console.error(`\nMigration error: ${error.message}\n`);
    process.exit(1);
  });
}
