import express, { Request, Response } from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import dotenv from 'dotenv';
import { Logger } from '@aws-lambda-powertools/logger';
import * as queries from './local/queries';
import { ingestReading } from './local/ingest';
import { normalizePayload } from './local/normalize';
import { startPoller } from './local/poller';
import { startMqttIngestion } from './local/mqtt-ingest';
import { startRollupScheduler } from './local/scheduler';
import { startLaundry } from './local/laundry';
import { createLaundryRouter } from './local/laundry/routes';
import { createFleetRouter } from './local/fleet/routes';
import { createAdminRouter } from './local/admin/routes';
import { applyStoredSettings } from './local/admin/settings';
import { installLogCapture } from './local/admin/logs';
import { createAuthRouter } from './local/auth/routes';
import { attachUser } from './local/auth/middleware';
import { pruneSessions } from './local/auth/sessions';
import { startFleetReporter } from './local/fleet/reporter';
import { isHub, pruneHealthReports } from './local/fleet/hub';
import { runMigrations } from './local/migrate';
import { closePool, query, waitForDatabase } from './shared/database';
import { stopLaundry } from './local/laundry';
import { stopMqttIngestion } from './local/mqtt-ingest';

// Load environment variables
dotenv.config({ path: '.env.local' });

// Tee stdout/stderr into a ring buffer before anything logs, so the admin
// console's log viewer has the startup sequence too.
installLogCapture();

const logger = new Logger({ serviceName: 'local-server' });
const app = express();
const PORT = process.env.PORT || 4000;
const HOST = process.env.HOST || '0.0.0.0'; // bind to all interfaces so LAN devices can reach the dashboard

// CORS.
//
// A site server is reached on the property LAN from its own origin, so it
// needs no cross-origin access at all. A cloud-hosted frontend (Amplify) does,
// and then the allowed origins must be listed explicitly - a wildcard would
// let any website on the internet drive the vend and credit endpoints using a
// visitor's browser.
const allowedOrigins = (process.env.CORS_ALLOWED_ORIGINS || '')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

if (allowedOrigins.length > 0) {
  app.use(cors({ origin: allowedOrigins, credentials: true }));
  logger.info('CORS restricted', { allowedOrigins });
} else if (process.env.NODE_ENV === 'production') {
  // Same-origin only. nginx proxies /api on the site server, so this is the
  // correct default for an on-prem deployment.
  app.use(cors({ origin: false }));
  logger.info('CORS disabled (same-origin only) - set CORS_ALLOWED_ORIGINS to allow a remote frontend');
} else {
  app.use(cors());
  logger.warn('CORS is open - development default');
}

app.use(express.json());
app.use(cookieParser());

// Resolve the session cookie (if any) on every request so downstream handlers
// and the audit log can attribute actions to a person rather than a key.
app.use(attachUser);

// Root endpoint
app.get('/', (_req: Request, res: Response) => {
  res.json({
    name: 'Energy Dashboard API (local)',
    version: '1.0.0',
    status: 'running',
    endpoints: {
      health: '/health',
      ingest: 'POST /api/ingest',
      properties: '/api/properties',
      buildings: '/api/buildings/:propertyId',
      units: '/api/units',
      devices: '/api/devices',
      usage: '/api/usage',
      anomalies: '/api/anomalies',
      alerts: '/api/alerts',
      laundry: {
        overview: '/api/laundry/overview',
        machines: '/api/laundry/machines',
        models: '/api/laundry/models',
        cycles: '/api/laundry/cycles',
        vends: '/api/laundry/vends',
        revenue: '/api/laundry/revenue',
        accounts: '/api/laundry/accounts',
        purchase: 'POST /api/laundry/credits/purchase',
        vend: 'POST /api/laundry/vend',
      },
    },
    documentation: 'See LOCAL_DEVELOPMENT.md',
  });
});

// Liveness vs readiness are separated on purpose.
//
//   /health  - "is this process working?" Used by the container healthcheck
//              and by the autoheal watchdog, so it must return non-2xx when
//              the process is genuinely unable to serve.
//   /ready   - "should traffic be sent here?" Also false while shutting down,
//              so a load balancer or watchdog stops using us before we close.
let shuttingDown = false;

app.get('/health', async (_req: Request, res: Response) => {
  let dbConnected = false;
  try {
    await query('SELECT 1');
    dbConnected = true;
  } catch (error) {
    logger.warn('Database health check failed', { error });
  }

  // Non-2xx when the database is unreachable: a process that cannot reach its
  // database cannot do anything useful, and the watchdog should restart it
  // rather than leave it serving errors indefinitely.
  res.status(dbConnected && !shuttingDown ? 200 : 503).json({
    status: shuttingDown ? 'shutting_down' : dbConnected ? 'healthy' : 'degraded',
    database: dbConnected ? 'connected' : 'unreachable',
    uptime_seconds: Math.round(process.uptime()),
    timestamp: new Date().toISOString(),
    environment: process.env.NODE_ENV || 'development',
  });
});

app.get('/ready', async (_req: Request, res: Response) => {
  if (shuttingDown) {
    return res.status(503).json({ ready: false, reason: 'shutting_down' });
  }
  try {
    await query('SELECT 1');
    return res.json({ ready: true });
  } catch {
    return res.status(503).json({ ready: false, reason: 'database_unreachable' });
  }
});

// Ingestion endpoint for anything pushing data in (MQTT bridges, Home
// Assistant automations, Leviton webhooks, manual test readings, etc).
// Real Shelly/Ecodirect/UniFi devices are polled directly - see local/poller.ts.
app.post('/api/ingest', async (req: Request, res: Response) => {
  try {
    const reading = normalizePayload(req.body);
    await ingestReading(reading);
    res.status(201).json({ ingested: true });
  } catch (error) {
    logger.error('Ingestion failed', { error });
    res.status(400).json({ error: error instanceof Error ? error.message : 'Ingestion failed' });
  }
});

// Laundry: credit purchase -> vend signal -> cycle tracking.
// See local/laundry/routes.ts for the endpoint list.
app.use('/api/laundry', createLaundryRouter());

// Fleet health. On a site server this exposes /local-health only; on the admin
// hub (FLEET_ROLE=hub) it also serves the cross-property dashboard.
app.use('/api/fleet', createFleetRouter());

// Authentication and user management.
app.use('/api/auth', createAuthRouter());

// Admin console: configuration, certificates, services, audit.
// Fails closed when ADMIN_API_KEY is unset.
app.use('/api/admin', createAdminRouter());

app.get('/api/properties', async (_req: Request, res: Response) => {
  try {
    res.json(await queries.getProperties());
  } catch (error) {
    logger.error('Error fetching properties', { error });
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/properties/:propertyId', async (req: Request, res: Response) => {
  try {
    const property = await queries.getPropertyByExternalId(req.params.propertyId);
    if (!property) {
      return res.status(404).json({ error: 'Property not found' });
    }
    return res.json({ property });
  } catch (error) {
    logger.error('Error fetching property', { error });
    return res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/buildings/:propertyId', async (req: Request, res: Response) => {
  try {
    res.json({ buildings: await queries.getBuildings(req.params.propertyId) });
  } catch (error) {
    logger.error('Error fetching buildings', { error });
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/units', async (req: Request, res: Response) => {
  try {
    const { propertyId, buildingId } = req.query;
    res.json({ units: await queries.getUnits(propertyId as string, buildingId as string) });
  } catch (error) {
    logger.error('Error fetching units', { error });
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/devices', async (req: Request, res: Response) => {
  try {
    const { propertyId } = req.query;
    res.json(await queries.getDevices(propertyId as string));
  } catch (error) {
    logger.error('Error fetching devices', { error });
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/alerts', async (req: Request, res: Response) => {
  try {
    const { status, severity, propertyId, limit } = req.query;
    const alerts = await queries.getAlerts({
      status: status as string,
      severity: severity as string,
      propertyId: propertyId as string,
      limit: limit ? parseInt(limit as string) : undefined,
    });
    res.json({ alerts });
  } catch (error) {
    logger.error('Error fetching alerts', { error });
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.put('/api/alerts/:alertId', async (req: Request, res: Response) => {
  try {
    const alert = await queries.updateAlert(req.params.alertId, req.body);
    res.json({ alert });
  } catch (error) {
    logger.error('Error updating alert', { error });
    const notFound = error instanceof Error && error.message === 'Alert not found';
    res.status(notFound ? 404 : 500).json({ error: notFound ? error.message : 'Internal server error' });
  }
});

app.get('/api/anomalies', async (req: Request, res: Response) => {
  try {
    const { propertyId, severity, resolved, limit } = req.query;
    const anomalies = await queries.getAnomalies({
      propertyId: propertyId as string,
      severity: severity as string,
      resolved: resolved !== undefined ? resolved === 'true' : undefined,
      limit: limit ? parseInt(limit as string) : undefined,
    });
    res.json({ anomalies });
  } catch (error) {
    logger.error('Error fetching anomalies', { error });
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/usage', async (req: Request, res: Response) => {
  try {
    const { propertyId, buildingId, unitId, metricType, granularity } = req.query;
    if (!propertyId) {
      return res.status(400).json({ error: 'propertyId is required' });
    }
    const usage = await queries.getUsage({
      propertyId: propertyId as string,
      buildingId: buildingId as string,
      unitId: unitId as string,
      metricType: metricType as string,
      granularity: (granularity as 'hourly' | 'daily') || 'daily',
    });
    return res.json({ usage });
  } catch (error) {
    logger.error('Error fetching usage data', { error });
    return res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * Apply pending migrations before accepting traffic.
 *
 * Aborts startup on failure: serving requests against a half-migrated schema
 * is worse than being down, especially where money is involved.
 */
async function migrateIfEnabled(): Promise<void> {
  // Wait for the database before anything else. A container that starts a few
  // seconds ahead of PostgreSQL must wait, not die - otherwise the restart
  // policy turns a two-second race into an indefinite crash loop.
  await waitForDatabase();

  if (process.env.RUN_MIGRATIONS_ON_BOOT === 'false') {
    logger.info('Skipping migrations (RUN_MIGRATIONS_ON_BOOT=false)');
    return;
  }

  try {
    const applied = await runMigrations();
    if (applied.length > 0) {
      logger.info('Migrations applied at startup', { applied });
    }
  } catch (error) {
    logger.error('Migrations failed - refusing to start', { error });
    process.exit(1);
  }

  // Overrides saved from the admin console must land in process.env before
  // any subsystem reads its configuration, or a change would only take effect
  // on the second restart.
  await applyStoredSettings();
}

// Start server - bound to 0.0.0.0 so other devices on the property's local
// network (staff laptops, tablets) can load the dashboard via this
// machine's LAN IP, e.g. http://192.168.1.50:4000
const server = app.listen(Number(PORT), HOST);

/**
 * Graceful shutdown.
 *
 * Docker sends SIGTERM and waits (stop_grace_period) before SIGKILL. Draining
 * properly matters here: an abrupt kill can leave PostgreSQL recovering on next
 * boot, and can drop an in-flight vend between "charged" and "dispatched".
 */
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('Shutdown requested', { signal });

  // Stop reporting ready first so a watchdog stops sending traffic.
  const forceExit = setTimeout(() => {
    logger.error('Graceful shutdown timed out - exiting now');
    process.exit(1);
  }, parseInt(process.env.SHUTDOWN_TIMEOUT_MS || '15000'));
  forceExit.unref();

  try {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    logger.info('HTTP server closed');

    stopLaundry();
    stopMqttIngestion();
    logger.info('MQTT clients closed');

    await closePool();
  } catch (error) {
    logger.error('Error during shutdown', { error });
  }

  clearTimeout(forceExit);
  logger.info('Shutdown complete');
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

// An unhandled rejection is fatal in modern Node. Log it with context first so
// the restart is diagnosable, then exit non-zero and let the restart policy
// bring us back clean - preferable to limping on in an unknown state.
process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled promise rejection - exiting for a clean restart', {
    reason: reason instanceof Error ? reason.stack : String(reason),
  });
  void shutdown('unhandledRejection').finally(() => process.exit(1));
});

process.on('uncaughtException', (error) => {
  logger.error('Uncaught exception - exiting for a clean restart', { error: error.stack });
  void shutdown('uncaughtException').finally(() => process.exit(1));
});

migrateIfEnabled().then(() => {
  logger.info(`Local server running at http://${HOST}:${PORT}`);
  logger.info('Environment', {
    nodeEnv: process.env.NODE_ENV,
    dbHost: process.env.DB_HOST,
  });

  // Primary ingestion path per docs/PROPOSAL.md: 234 in-unit devices
  // publishing over MQTT (see docs/BUILD_PLAN.md Q1/Q2 - topic/payload
  // format still needs confirming against the actual chosen hardware).
  if (process.env.ENABLE_MQTT_INGESTION !== 'false') {
    startMqttIngestion();
  }
  // Fallback/optional path: HTTP-polled Shelly/Ecodirect devices, only used
  // if that's what ends up being deployed instead of MQTT-native hardware.
  if (process.env.ENABLE_HTTP_POLLER === 'true') {
    startPoller();
  }
  if (process.env.ENABLE_ROLLUP_SCHEDULER !== 'false') {
    startRollupScheduler();
  }
  // Laundry vend/monitoring over MQTT (separate client from metering ingest so
  // one subsystem reconnecting doesn't disturb the other).
  if (process.env.ENABLE_LAUNDRY !== 'false') {
    startLaundry();
  }

  // Fleet roles are not exclusive. The hub serves the admin API and prunes
  // history; anything with FLEET_HUB_URL set also reports its own health. An
  // instance can do both - a hub that also serves a property, or a single-box
  // dev setup reporting to itself.
  if (isHub()) {
    logger.info('Running as the fleet HUB - admin cross-property API is enabled');
    setInterval(() => {
      pruneHealthReports().catch(err => logger.error('Health report pruning failed', { err }));
    }, 24 * 60 * 60 * 1000);
  }

  // Expired and long-revoked sessions, daily.
  setInterval(() => {
    pruneSessions().catch(err => logger.error('Session pruning failed', { err }));
  }, 24 * 60 * 60 * 1000);
  startFleetReporter();
}).catch((error) => {
  // Startup failed after exhausting the database wait, or a migration failed.
  // Exit non-zero so the container restart policy retries with backoff rather
  // than leaving a half-initialised process listening.
  logger.error('Startup failed', { error: error instanceof Error ? error.stack : error });
  process.exit(1);
});

export default app;
