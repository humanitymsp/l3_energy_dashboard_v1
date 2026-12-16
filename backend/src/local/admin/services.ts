// Service status and control for the admin console.
//
// TWO TIERS, deliberately separated:
//
//   1. IN-PROCESS SUBSYSTEMS (MQTT transports, schedulers). Safe to start and
//      stop from the console - they are just objects in this process.
//
//   2. CONTAINERS (postgres, mosquitto, nginx). Controlling these means
//      talking to the Docker daemon, and mounting /var/run/docker.sock into
//      this container grants effective ROOT ON THE HOST to anyone who can
//      reach this API. That is a genuine privilege-escalation path, so:
//        - the socket is not mounted by default
//        - with it mounted we expose READ-ONLY status
//        - restart/stop additionally require DOCKER_CONTROL_ENABLED=true
//      Default posture is therefore safe, and enabling control is a conscious
//      decision with the trade-off documented.
import http from 'http';
import { existsSync, statSync } from 'fs';
import os from 'os';
import { Logger } from '@aws-lambda-powertools/logger';
import { query } from '../../shared/database';
import {
  isConnected as laundryMqttConnected,
  startLaundryTransport,
  stopLaundryTransport,
} from '../laundry/transport';
import { startMqttIngestion, stopMqttIngestion } from '../mqtt-ingest';
import { getMigrationStatus } from '../migrate';

const logger = new Logger({ serviceName: 'admin-services' });

const DOCKER_SOCKET = process.env.DOCKER_SOCKET || '/var/run/docker.sock';

export class ServiceError extends Error {}

export type ServiceState = 'running' | 'stopped' | 'degraded' | 'unknown' | 'disabled';

export interface ServiceStatus {
  id: string;
  name: string;
  kind: 'subsystem' | 'container';
  state: ServiceState;
  detail: string;
  /** Which actions the console should offer. */
  actions: string[];
  critical: boolean;
}

// ---------------------------------------------------------------------------
// In-process subsystems
// ---------------------------------------------------------------------------

/** Tracked separately from "connected": stopped on purpose vs failed. */
const subsystemStopped = new Set<string>();

export function getSubsystemStatuses(): ServiceStatus[] {
  const laundryEnabled = process.env.ENABLE_LAUNDRY !== 'false';
  const brokerConfigured = !!process.env.MQTT_BROKER_URL;

  const laundryConnected = laundryMqttConnected();
  const laundryStoppedManually = subsystemStopped.has('laundry-mqtt');

  return [
    {
      id: 'laundry-mqtt',
      name: 'Laundry MQTT transport',
      kind: 'subsystem',
      critical: true,
      state: !laundryEnabled
        ? 'disabled'
        : laundryStoppedManually
          ? 'stopped'
          : !brokerConfigured
            ? 'disabled'
            : laundryConnected
              ? 'running'
              : 'degraded',
      detail: !laundryEnabled
        ? 'ENABLE_LAUNDRY is false'
        : !brokerConfigured
          ? 'MQTT_BROKER_URL is not set'
          : laundryStoppedManually
            ? 'Stopped from the admin console - no vends can be delivered'
            : laundryConnected
              ? `Connected to ${process.env.MQTT_BROKER_URL}`
              : `Not connected to ${process.env.MQTT_BROKER_URL} - retrying`,
      actions: laundryEnabled && brokerConfigured ? ['start', 'stop', 'restart'] : [],
    },
    {
      id: 'metering-mqtt',
      name: 'Metering ingestion (MQTT)',
      kind: 'subsystem',
      critical: false,
      state: subsystemStopped.has('metering-mqtt')
        ? 'stopped'
        : process.env.ENABLE_MQTT_INGESTION === 'false'
          ? 'disabled'
          : brokerConfigured
            ? 'running'
            : 'disabled',
      detail: brokerConfigured
        ? 'Subscribed to the metering topic prefix'
        : 'MQTT_BROKER_URL is not set',
      actions: brokerConfigured ? ['start', 'stop', 'restart'] : [],
    },
    {
      id: 'fleet-reporter',
      name: 'Fleet health reporting',
      kind: 'subsystem',
      critical: false,
      state: process.env.FLEET_HUB_URL ? 'running' : 'disabled',
      detail: process.env.FLEET_HUB_URL
        ? `Reporting to ${process.env.FLEET_HUB_URL}`
        : 'FLEET_HUB_URL is not set - this site does not report to a hub',
      // Restarting the cron schedule needs a process restart to be honest
      // about; the console should not imply otherwise.
      actions: [],
    },
    {
      id: 'schedulers',
      name: 'Rollups & vend reconciliation',
      kind: 'subsystem',
      critical: true,
      state: process.env.ENABLE_ROLLUP_SCHEDULER === 'false' ? 'disabled' : 'running',
      detail:
        process.env.ENABLE_ROLLUP_SCHEDULER === 'false'
          ? 'Disabled - expired vends will NOT be refunded automatically'
          : 'Vend reconciliation every minute; rollups nightly',
      actions: [],
    },
  ];
}

export async function controlSubsystem(id: string, action: string, actor: string): Promise<string> {
  const valid = ['start', 'stop', 'restart'];
  if (!valid.includes(action)) {
    throw new ServiceError(`Unknown action '${action}'`);
  }

  logger.warn('Subsystem control requested', { id, action, actor });

  switch (id) {
    case 'laundry-mqtt':
      if (action === 'stop' || action === 'restart') {
        stopLaundryTransport();
        subsystemStopped.add('laundry-mqtt');
      }
      if (action === 'start' || action === 'restart') {
        startLaundryTransport();
        subsystemStopped.delete('laundry-mqtt');
      }
      return `Laundry MQTT transport ${action}ed`;

    case 'metering-mqtt':
      if (action === 'stop' || action === 'restart') {
        stopMqttIngestion();
        subsystemStopped.add('metering-mqtt');
      }
      if (action === 'start' || action === 'restart') {
        startMqttIngestion();
        subsystemStopped.delete('metering-mqtt');
      }
      return `Metering ingestion ${action}ed`;

    default:
      throw new ServiceError(
        `'${id}' cannot be controlled at runtime. Restart the backend container to apply changes.`
      );
  }
}

// ---------------------------------------------------------------------------
// Containers (optional, via the Docker socket)
// ---------------------------------------------------------------------------

export function dockerAvailable(): boolean {
  try {
    return existsSync(DOCKER_SOCKET) && statSync(DOCKER_SOCKET).isSocket();
  } catch {
    return false;
  }
}

export function dockerControlEnabled(): boolean {
  return dockerAvailable() && process.env.DOCKER_CONTROL_ENABLED === 'true';
}

/** Minimal Docker Engine API client over the unix socket - no dependency. */
function dockerRequest(method: string, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      { socketPath: DOCKER_SOCKET, path, method, timeout: 10000 },
      (response) => {
        let body = '';
        response.on('data', (chunk) => (body += chunk));
        response.on('end', () => resolve({ status: response.statusCode || 0, body }));
      }
    );
    request.on('error', reject);
    request.on('timeout', () => {
      request.destroy();
      reject(new Error('Docker API timed out'));
    });
    request.end();
  });
}

export async function getContainerStatuses(): Promise<ServiceStatus[]> {
  if (!dockerAvailable()) {
    return [];
  }

  try {
    const { status, body } = await dockerRequest('GET', '/v1.41/containers/json?all=true');
    if (status !== 200) {
      logger.warn('Docker API returned an unexpected status', { status });
      return [];
    }

    const containers = JSON.parse(body) as any[];
    const controllable = dockerControlEnabled();

    return containers
      // Only this deployment's containers, never the whole host.
      .filter((container) => (container.Names?.[0] || '').startsWith('/sabin-'))
      .map((container) => {
        const name = (container.Names?.[0] || '').replace(/^\//, '');
        const running = container.State === 'running';
        const healthy = !/unhealthy/i.test(container.Status || '');

        return {
          id: name,
          name,
          kind: 'container' as const,
          state: (running ? (healthy ? 'running' : 'degraded') : 'stopped') as ServiceState,
          detail: container.Status || container.State || 'unknown',
          actions: controllable ? ['restart'] : [],
          critical: /db|backend/.test(name),
        };
      });
  } catch (error) {
    logger.warn('Could not read container status', { error });
    return [];
  }
}

export async function restartContainer(name: string, actor: string): Promise<string> {
  if (!dockerControlEnabled()) {
    throw new ServiceError(
      'Container control is disabled. It requires the Docker socket to be mounted AND ' +
        'DOCKER_CONTROL_ENABLED=true. Note that mounting the Docker socket grants ' +
        'root-equivalent access to the host from this API.'
    );
  }

  if (!/^sabin-[a-z0-9-]+$/.test(name)) {
    throw new ServiceError(`Refusing to act on container '${name}'.`);
  }
  if (name === 'sabin-backend') {
    throw new ServiceError(
      'This container cannot restart itself from here - the request would be cut off ' +
        'mid-flight. Use: docker compose restart backend'
    );
  }

  logger.warn('Container restart requested', { name, actor });
  const { status, body } = await dockerRequest('POST', `/v1.41/containers/${name}/restart`);

  if (status !== 204) {
    throw new ServiceError(`Docker refused the restart (${status}): ${body.slice(0, 200)}`);
  }
  return `${name} restarting`;
}

// ---------------------------------------------------------------------------
// System information
// ---------------------------------------------------------------------------

export interface SystemInfo {
  app: { version: string; nodeVersion: string; environment: string; uptimeSeconds: number };
  host: {
    platform: string;
    arch: string;
    hostname: string;
    cpus: number;
    loadAverage: number[];
    totalMemoryMb: number;
    freeMemoryMb: number;
    memoryUsedPercent: number;
    /** Undefined where statfs is unavailable. */
    diskTotalGb?: number;
    diskFreeGb?: number;
    diskUsedPercent?: number;
  };
  database: {
    connected: boolean;
    version?: string;
    sizeMb?: number;
    migrationsApplied: number;
    migrationsPending: number;
    pendingNames: string[];
  };
  deployment: {
    fleetRole: string;
    siteId?: string;
    tlsEnabled: boolean;
    paymentProvider: string;
    dockerVisible: boolean;
    dockerControl: boolean;
  };
}

export async function getSystemInfo(): Promise<SystemInfo> {
  const totalMemory = os.totalmem() / 1048576;
  const freeMemory = os.freemem() / 1048576;

  const info: SystemInfo = {
    app: {
      version: process.env.APP_VERSION || 'dev',
      nodeVersion: process.version,
      environment: process.env.NODE_ENV || 'development',
      uptimeSeconds: Math.round(process.uptime()),
    },
    host: {
      platform: os.platform(),
      arch: os.arch(),
      hostname: os.hostname(),
      cpus: os.cpus().length,
      loadAverage: os.loadavg().map((n) => Math.round(n * 100) / 100),
      totalMemoryMb: Math.round(totalMemory),
      freeMemoryMb: Math.round(freeMemory),
      memoryUsedPercent: Math.round(((totalMemory - freeMemory) / totalMemory) * 100),
    },
    database: {
      connected: false,
      migrationsApplied: 0,
      migrationsPending: 0,
      pendingNames: [],
    },
    deployment: {
      fleetRole: process.env.FLEET_ROLE || 'site',
      siteId: process.env.FLEET_SITE_ID,
      tlsEnabled: process.env.TLS_ENABLED === 'true',
      paymentProvider: process.env.LAUNDRY_PAYMENT_PROVIDER || 'test',
      dockerVisible: dockerAvailable(),
      dockerControl: dockerControlEnabled(),
    },
  };

  // Disk is the failure nobody watches until PostgreSQL stops accepting
  // writes. statfs landed in Node 18.15; guard for older runtimes.
  try {
    const { statfs } = await import('fs/promises');
    if (typeof statfs === 'function') {
      const stats = await statfs(process.cwd());
      const total = stats.blocks * stats.bsize;
      const free = stats.bavail * stats.bsize;
      info.host.diskTotalGb = Math.round((total / 1073741824) * 10) / 10;
      info.host.diskFreeGb = Math.round((free / 1073741824) * 10) / 10;
      info.host.diskUsedPercent = Math.round(((total - free) / total) * 100);
    }
  } catch {
    /* not fatal - the panel simply omits disk */
  }

  try {
    const version = await query('SHOW server_version');
    const size = await query('SELECT pg_database_size(current_database()) AS bytes');
    info.database.connected = true;
    info.database.version = version.rows[0].server_version;
    info.database.sizeMb = Math.round(Number(size.rows[0].bytes) / 1048576);

    const migrations = await getMigrationStatus();
    info.database.migrationsApplied = migrations.filter((m) => m.applied).length;
    const pending = migrations.filter((m) => !m.applied);
    info.database.migrationsPending = pending.length;
    info.database.pendingNames = pending.map((m) => m.name);
  } catch (error) {
    logger.warn('Could not collect database info', { error });
  }

  return info;
}

/** Endpoint inventory for the console's API status panel. */
export async function getApiStatus(): Promise<Array<{ group: string; path: string; ok: boolean; detail: string }>> {
  const checks: Array<{ group: string; path: string; ok: boolean; detail: string }> = [];

  const dbOk = await query('SELECT 1')
    .then(() => true)
    .catch(() => false);

  checks.push({
    group: 'Core',
    path: 'GET /health',
    ok: dbOk,
    detail: dbOk ? 'Database reachable' : 'Database unreachable',
  });

  const laundryOk = laundryMqttConnected();
  checks.push({
    group: 'Laundry',
    path: 'POST /api/laundry/vend',
    ok: laundryOk,
    detail: laundryOk ? 'Broker connected - vends deliverable' : 'Broker disconnected - vends will fail',
  });

  checks.push({
    group: 'Laundry',
    path: 'GET /api/laundry/public/machine/:qr',
    ok: dbOk,
    detail: 'Customer QR endpoint (unauthenticated by design)',
  });

  const apiKeySet = !!process.env.LAUNDRY_API_KEY;
  checks.push({
    group: 'Security',
    path: 'Laundry API key',
    ok: apiKeySet,
    detail: apiKeySet ? 'Configured' : 'NOT SET - laundry write endpoints are unprotected',
  });

  const adminKeySet = !!process.env.ADMIN_API_KEY;
  checks.push({
    group: 'Security',
    path: 'Admin console key',
    ok: adminKeySet,
    detail: adminKeySet ? 'Configured' : 'NOT SET - admin API refuses to serve',
  });

  const isHubRole = (process.env.FLEET_ROLE || 'site') === 'hub';
  checks.push({
    group: 'Fleet',
    path: 'GET /api/fleet/sites',
    ok: !isHubRole || !!process.env.FLEET_ADMIN_KEY,
    detail: isHubRole
      ? process.env.FLEET_ADMIN_KEY
        ? 'Hub active, admin key configured'
        : 'Hub active but FLEET_ADMIN_KEY unset - fails closed'
      : 'Not a hub (site role)',
  });

  const provider = process.env.LAUNDRY_PAYMENT_PROVIDER || 'test';
  checks.push({
    group: 'Payments',
    path: `Provider: ${provider}`,
    ok: provider !== 'test' || process.env.NODE_ENV !== 'production',
    detail:
      provider === 'test'
        ? 'TEST provider - authorizes without taking money'
        : `${provider} configured`,
  });

  return checks;
}
