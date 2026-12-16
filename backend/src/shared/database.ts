import { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg';
import { SecretsManagerClient, GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { Logger } from '@aws-lambda-powertools/logger';

const logger = new Logger({ serviceName: 'database' });

let pool: Pool | null = null;
let dbCredentials: any = null;

interface DBCredentials {
  username: string;
  password: string;
  host: string;
  port: number;
  dbname: string;
}

async function getDBCredentials(): Promise<DBCredentials> {
  if (dbCredentials) {
    return dbCredentials;
  }

  // Local/on-prem deployments configure the DB directly via env vars and never
  // set DB_SECRET_ARN. Only reach out to AWS Secrets Manager when it's present,
  // so this module works fully offline without any AWS dependency.
  if (!process.env.DB_SECRET_ARN) {
    dbCredentials = {
      username: process.env.DB_USER || 'postgres',
      password: process.env.DB_PASSWORD || 'postgres',
      host: process.env.DB_HOST || 'localhost',
      port: parseInt(process.env.DB_PORT || '5432'),
      dbname: process.env.DB_NAME || 'energy_dashboard',
    };

    return dbCredentials;
  }

  const secretsManager = new SecretsManagerClient({});
  const secretArn = process.env.DB_SECRET_ARN;

  try {
    const response = await secretsManager.send(
      new GetSecretValueCommand({ SecretId: secretArn })
    );

    const secret = JSON.parse(response.SecretString!);
    
    dbCredentials = {
      username: secret.username,
      password: secret.password,
      host: process.env.DB_HOST!,
      port: parseInt(process.env.DB_PORT || '5432'),
      dbname: process.env.DB_NAME || 'energydashboard',
    };

    return dbCredentials;
  } catch (error) {
    logger.error('Failed to retrieve database credentials', { error });
    throw error;
  }
}

export async function getPool(): Promise<Pool> {
  if (pool) {
    return pool;
  }

  const credentials = await getDBCredentials();
  const useSsl = process.env.DB_SSL === 'true';

  pool = new Pool({
    user: credentials.username,
    password: credentials.password,
    host: credentials.host,
    port: credentials.port,
    database: credentials.dbname,
    max: parseInt(process.env.DB_POOL_MAX || '10'),
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
    // Recycle connections so a long-lived process cannot accumulate sockets
    // that the database or an intervening firewall has silently dropped.
    maxUses: 7500,
    keepAlive: true,
    ssl: useSsl ? { rejectUnauthorized: false } : false,
  });

  // An idle client erroring (database restarted, network blip) must NOT be
  // fatal. node-postgres emits this on the pool rather than the query, and an
  // unhandled 'error' event here would take the whole process down - which is
  // exactly how a brief database restart turned into a crash loop before.
  pool.on('error', (err: Error) => {
    logger.error('Idle database client errored - discarding pool', { error: err.message });
    // Drop the pool so the next call builds a fresh one. The old pool's
    // sockets are released by node-postgres itself.
    const dead = pool;
    pool = null;
    dead?.end().catch(() => undefined);
  });

  logger.info('Database pool created', {
    host: credentials.host,
    port: credentials.port,
    database: credentials.dbname,
  });
  return pool;
}

/**
 * Wait for the database to accept a query, retrying with exponential backoff.
 *
 * Called at startup. Without this, a backend that boots a few seconds before
 * PostgreSQL is ready dies immediately, and under a container restart policy
 * that becomes a crash loop that can outlast the database's own recovery.
 */
export async function waitForDatabase(options: { timeoutMs?: number } = {}): Promise<void> {
  const timeoutMs = options.timeoutMs ?? parseInt(process.env.DB_WAIT_TIMEOUT_MS || '120000');
  const deadline = Date.now() + timeoutMs;
  let delay = 500;
  let attempt = 0;

  // eslint-disable-next-line no-constant-condition
  while (true) {
    attempt++;
    try {
      const active = await getPool();
      await active.query('SELECT 1');
      if (attempt > 1) {
        logger.info('Database became available', { attempt });
      }
      return;
    } catch (error) {
      // Discard whatever half-built pool we have so the next attempt is clean.
      const dead = pool;
      pool = null;
      dead?.end().catch(() => undefined);

      if (Date.now() + delay > deadline) {
        logger.error('Database did not become available before the timeout', {
          attempt,
          timeoutMs,
          error: error instanceof Error ? error.message : error,
        });
        throw error;
      }

      logger.warn('Database not ready, retrying', {
        attempt,
        retryInMs: delay,
        error: error instanceof Error ? error.message : error,
      });
      await new Promise((resolve) => setTimeout(resolve, delay));
      delay = Math.min(delay * 2, 10000);
    }
  }
}

/** Close the pool during graceful shutdown. */
export async function closePool(): Promise<void> {
  if (!pool) return;
  const active = pool;
  pool = null;
  try {
    await active.end();
    logger.info('Database pool closed');
  } catch (error) {
    logger.warn('Error closing database pool', { error });
  }
}

export async function query<T extends QueryResultRow = any>(
  text: string,
  params?: any[]
): Promise<QueryResult<T>> {
  const pool = await getPool();
  const start = Date.now();

  try {
    const result = await pool.query<T>(text, params);
    const duration = Date.now() - start;
    
    logger.debug('Query executed', {
      duration,
      rows: result.rowCount,
      query: text.substring(0, 100),
    });

    return result;
  } catch (error) {
    logger.error('Query failed', {
      error,
      query: text.substring(0, 100),
      params,
    });
    throw error;
  }
}

export async function getClient(): Promise<PoolClient> {
  const pool = await getPool();
  return pool.connect();
}

export async function transaction<T>(
  callback: (client: PoolClient) => Promise<T>
): Promise<T> {
  const client = await getClient();

  try {
    await client.query('BEGIN');
    const result = await callback(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    logger.error('Transaction failed', { error });
    throw error;
  } finally {
    client.release();
  }
}
