#!/usr/bin/env node
// Local dev stack: PostgreSQL + MQTT broker, no Docker required.
//
// docker-compose.yml is still the real deployment path (TimescaleDB +
// Mosquitto). This script exists so the stack can be stood up on a machine
// without Docker:
//
//   * PostgreSQL - real PostgreSQL 17 binaries via `embedded-postgres`, served
//     on a TCP port so the backend's normal `pg` Pool connects unchanged.
//     TimescaleDB is NOT present here; database/schema.sql detects that and
//     skips the hypertable/compression steps.
//   * MQTT - `aedes` broker in-process on 1883, anonymous (dev only; the
//     production broker uses auth + TLS, see config/mosquitto.prod.conf).
//
// Usage:
//   node scripts/dev-stack.mjs          # start, applying schema if needed
//   node scripts/dev-stack.mjs --reset  # wipe the data dir and start fresh
import { createConnection, createServer } from 'node:net';
import { existsSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import EmbeddedPostgres from 'embedded-postgres';
import Aedes from 'aedes';
import pg from 'pg';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = join(ROOT, '.devdata', 'pg');

const DB_PORT = Number(process.env.DB_PORT || 5432);
const DB_NAME = process.env.DB_NAME || 'energy_dashboard';
const DB_USER = process.env.DB_USER || 'postgres';
const DB_PASSWORD = process.env.DB_PASSWORD || 'postgres';
const MQTT_PORT = Number(process.env.MQTT_PORT || 1883);

const reset = process.argv.includes('--reset');

function log(scope, message) {
  console.log(`[${new Date().toISOString().slice(11, 19)}] ${scope.padEnd(8)} ${message}`);
}

async function applySqlFile(client, relativePath) {
  const sql = await readFile(join(ROOT, relativePath), 'utf8');
  // node-postgres sends a parameterless query over the simple query protocol,
  // which executes the whole multi-statement file (DO blocks included).
  await client.query(sql);
  log('db', `applied ${relativePath}`);
}

/** True when something is already serving on the Postgres port. */
async function postgresAlreadyRunning() {
  const client = new pg.Client({
    host: 'localhost',
    port: DB_PORT,
    user: DB_USER,
    password: DB_PASSWORD,
    database: DB_NAME,
    connectionTimeoutMillis: 1500,
  });
  try {
    await client.connect();
    await client.end();
    return true;
  } catch {
    return false;
  }
}

async function startPostgres() {
  if (reset && existsSync(DATA_DIR)) {
    log('db', `--reset: removing ${DATA_DIR}`);
    rmSync(DATA_DIR, { recursive: true, force: true });
  }

  const isFresh = !existsSync(DATA_DIR);
  const postgres = new EmbeddedPostgres({
    databaseDir: DATA_DIR,
    user: DB_USER,
    password: DB_PASSWORD,
    port: DB_PORT,
    persistent: true,
    // Must stay false: this option shells out to `groupadd`/`useradd`, which
    // only exist on Linux. The cluster runs as the current user instead.
    createPostgresUser: false,
  });

  if (isFresh) {
    log('db', 'initialising a new PostgreSQL cluster (first run downloads binaries)...');
    await postgres.initialise();
  }

  log('db', `starting PostgreSQL on port ${DB_PORT}...`);
  await postgres.start();

  if (isFresh) {
    await postgres.createDatabase(DB_NAME);
    log('db', `created database '${DB_NAME}'`);
  }

  const client = new pg.Client({
    host: 'localhost',
    port: DB_PORT,
    user: DB_USER,
    password: DB_PASSWORD,
    database: DB_NAME,
  });
  await client.connect();

  const { rows } = await client.query(
    `SELECT EXISTS (
       SELECT 1 FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name = 'laundry_machines'
     ) AS ready`
  );

  if (!rows[0].ready) {
    log('db', 'schema not present - applying schema.sql + seed.sql');
    await applySqlFile(client, 'database/schema.sql');
    try {
      await applySqlFile(client, 'database/seed.sql');
    } catch (error) {
      // Seed data is convenience, not correctness - keep the stack up.
      log('db', `WARNING: seed.sql failed (${error.message.split('\n')[0]})`);
    }
  } else {
    log('db', 'schema already present - leaving data alone');
  }

  await client.end();
  log('db', `ready: postgresql://${DB_USER}@localhost:${DB_PORT}/${DB_NAME}`);
  return postgres;
}

/** True when something already answers on the MQTT port. */
function portInUse(port) {
  return new Promise((resolve) => {
    const probe = createConnection({ host: '127.0.0.1', port, timeout: 1500 });
    probe.once('connect', () => {
      probe.destroy();
      resolve(true);
    });
    probe.once('error', () => resolve(false));
    probe.once('timeout', () => {
      probe.destroy();
      resolve(false);
    });
  });
}

function startBroker() {
  const broker = new Aedes({ id: 'energy-dash-dev-broker' });
  const server = createServer(broker.handle);

  broker.on('client', (client) => log('mqtt', `client connected: ${client.id}`));
  broker.on('clientDisconnect', (client) => log('mqtt', `client disconnected: ${client.id}`));
  broker.on('publish', (packet, client) => {
    if (client && packet.topic.startsWith('laundry/')) {
      // Vend traffic is the interesting bit when testing; state is noisy.
      if (!packet.topic.endsWith('/state')) {
        log('mqtt', `${client.id} -> ${packet.topic} ${packet.payload.toString().slice(0, 160)}`);
      }
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(MQTT_PORT, () => {
      log('mqtt', `broker listening on mqtt://localhost:${MQTT_PORT} (anonymous, dev only)`);
      resolve({ broker, server });
    });
  });
}

// A previous run can leave the PostgreSQL server process alive (it is a child
// of the OS, not of this script). Reuse it instead of failing on a port clash.
let postgres = null;
if (!reset && (await postgresAlreadyRunning())) {
  log('db', `reusing the PostgreSQL already serving on port ${DB_PORT}`);
} else {
  postgres = await startPostgres();
}

// Same reasoning as PostgreSQL above: a previous run can leave the broker
// alive. Reuse it rather than dying on EADDRINUSE - which would otherwise
// take down the PostgreSQL we just started as a child of this process.
let broker = null;
let server = null;
if (await portInUse(MQTT_PORT)) {
  log('mqtt', `reusing the broker already listening on port ${MQTT_PORT}`);
} else {
  ({ broker, server } = await startBroker());
}

console.log('');
log('stack', 'dev stack is up. Next:');
log('stack', '  1. cd backend && npm run dev');
log('stack', '  2. node scripts/seed-laundry.mjs      (register Maytag machines + accounts)');
log('stack', '  3. node scripts/laundry-sim.mjs       (simulate the edge controllers)');
log('stack', '  4. cd frontend && npm run dev');
console.log('');

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  log('stack', 'shutting down...');
  if (server) await new Promise((resolve) => server.close(resolve));
  if (broker) await new Promise((resolve) => broker.close(resolve));
  if (postgres) {
    try {
      await postgres.stop();
    } catch (error) {
      log('db', `stop failed: ${error.message}`);
    }
  }
  log('stack', 'stopped');
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
