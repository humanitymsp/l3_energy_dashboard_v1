// Local health assessment for one site server.
//
// Served at GET /api/fleet/local-health on every site, and pushed to the admin
// hub by ./reporter.ts. Deliberately cheap: it runs on a timer on a small
// on-prem box, so no table scans.
import { Logger } from '@aws-lambda-powertools/logger';
import { query } from '../../shared/database';
import { isConnected } from '../laundry/transport';

const logger = new Logger({ serviceName: 'fleet-health' });

export type HealthState = 'healthy' | 'degraded' | 'down' | 'unknown';

export interface ComponentCheck {
  name: string;
  state: HealthState;
  detail: string;
}

export interface SiteHealthReport {
  site_id: string;
  site_name: string;
  property_external_id?: string;
  app_version: string;
  reported_at: string;
  state: HealthState;
  uptime_seconds: number;
  components: ComponentCheck[];
  /** Things a human should act on, worst first. */
  problems: string[];
  metrics: {
    controllers_total: number;
    controllers_online: number;
    cabinets_total: number;
    drums_total: number;
    drums_running: number;
    drums_out_of_order: number;
    cycles_today: number;
    revenue_today_cents: number;
    vends_today: number;
    vends_failed_today: number;
    unrefunded_stuck_vends: number;
    outstanding_credit_cents: number;
    balance_drift_accounts: number;
    active_alerts: number;
    devices_total: number;
    devices_offline: number;
  };
}

/** Worst state wins. */
function worst(states: HealthState[]): HealthState {
  if (states.includes('down')) return 'down';
  if (states.includes('degraded')) return 'degraded';
  if (states.includes('unknown')) return 'unknown';
  return 'healthy';
}

export async function collectSiteHealth(): Promise<SiteHealthReport> {
  const siteId = process.env.FLEET_SITE_ID || 'unconfigured-site';
  const siteName = process.env.FLEET_SITE_NAME || siteId;
  const components: ComponentCheck[] = [];
  const problems: string[] = [];

  // --- database -----------------------------------------------------------
  let dbOk = false;
  try {
    await query('SELECT 1');
    dbOk = true;
    components.push({ name: 'database', state: 'healthy', detail: 'connected' });
  } catch (error) {
    components.push({
      name: 'database',
      state: 'down',
      detail: error instanceof Error ? error.message : 'unreachable',
    });
    problems.push('Database is unreachable');
  }

  // Without the database nothing else can be measured.
  if (!dbOk) {
    return {
      site_id: siteId,
      site_name: siteName,
      app_version: process.env.APP_VERSION || 'dev',
      reported_at: new Date().toISOString(),
      state: 'down',
      uptime_seconds: Math.round(process.uptime()),
      components,
      problems,
      metrics: {
        controllers_total: 0,
        controllers_online: 0,
        cabinets_total: 0,
        drums_total: 0,
        drums_running: 0,
        drums_out_of_order: 0,
        cycles_today: 0,
        revenue_today_cents: 0,
        vends_today: 0,
        vends_failed_today: 0,
        unrefunded_stuck_vends: 0,
        outstanding_credit_cents: 0,
        balance_drift_accounts: 0,
        active_alerts: 0,
        devices_total: 0,
        devices_offline: 0,
      },
    };
  }

  // --- MQTT ---------------------------------------------------------------
  const mqttConnected = isConnected();
  components.push({
    name: 'mqtt',
    state: mqttConnected ? 'healthy' : 'down',
    detail: mqttConnected ? 'connected to broker' : 'not connected to broker',
  });
  if (!mqttConnected) {
    problems.push('MQTT broker is not connected - no vends can be delivered');
  }

  const offlineSeconds = parseInt(process.env.LAUNDRY_OFFLINE_AFTER_SECONDS || '300');

  const stats = await query(
    `SELECT
       (SELECT COUNT(*) FROM laundry_controllers)::int AS controllers_total,
       (SELECT COUNT(*) FROM laundry_controllers
          WHERE last_seen > NOW() - ($1 * INTERVAL '1 second'))::int AS controllers_online,
       (SELECT COUNT(*) FROM laundry_machines)::int AS cabinets_total,
       (SELECT COUNT(*) FROM laundry_pockets)::int AS drums_total,
       (SELECT COUNT(*) FROM laundry_pockets WHERE is_running)::int AS drums_running,
       (SELECT COUNT(*) FROM laundry_pockets WHERE out_of_order)::int AS drums_out_of_order,
       (SELECT COUNT(*) FROM laundry_cycles WHERE started_at >= CURRENT_DATE)::int AS cycles_today,
       (SELECT COALESCE(SUM(revenue_cents), 0) FROM laundry_cycles
          WHERE started_at >= CURRENT_DATE)::int AS revenue_today_cents,
       (SELECT COUNT(*) FROM laundry_vend_commands WHERE created_at >= CURRENT_DATE)::int AS vends_today,
       (SELECT COUNT(*) FROM laundry_vend_commands
          WHERE created_at >= CURRENT_DATE
            AND status IN ('failed','expired','refunded'))::int AS vends_failed_today,
       -- Money taken where the customer may not have got a cycle AND we have
       -- not refunded. This is the metric that matters most to a resident.
       (SELECT COUNT(*) FROM laundry_vend_commands
          WHERE status IN ('pending','dispatched','acked')
            AND expires_at < NOW() - INTERVAL '5 minutes'
            AND refunded_at IS NULL)::int AS unrefunded_stuck_vends,
       (SELECT COALESCE(SUM(balance_cents), 0) FROM laundry_accounts)::int AS outstanding_credit_cents,
       (SELECT COUNT(*) FROM (
          SELECT a.id FROM laundry_accounts a
          LEFT JOIN laundry_credit_txns t ON t.account_id = a.id
          GROUP BY a.id, a.balance_cents
          HAVING a.balance_cents <> COALESCE(SUM(t.amount_cents), 0)
        ) drift)::int AS balance_drift_accounts,
       (SELECT COUNT(*) FROM alerts WHERE status = 'active')::int AS active_alerts,
       (SELECT COUNT(*) FROM devices)::int AS devices_total,
       (SELECT COUNT(*) FROM devices WHERE status = 'offline')::int AS devices_offline`,
    [offlineSeconds]
  );

  const metrics = stats.rows[0];

  // --- controllers --------------------------------------------------------
  if (metrics.controllers_total === 0) {
    components.push({ name: 'controllers', state: 'unknown', detail: 'none registered' });
  } else if (metrics.controllers_online === 0) {
    components.push({
      name: 'controllers',
      state: 'down',
      detail: `0 of ${metrics.controllers_total} online`,
    });
    problems.push(`All ${metrics.controllers_total} laundry controllers are offline`);
  } else if (metrics.controllers_online < metrics.controllers_total) {
    const missing = metrics.controllers_total - metrics.controllers_online;
    components.push({
      name: 'controllers',
      state: 'degraded',
      detail: `${metrics.controllers_online} of ${metrics.controllers_total} online`,
    });
    problems.push(`${missing} laundry controller${missing > 1 ? 's' : ''} offline`);
  } else {
    components.push({
      name: 'controllers',
      state: 'healthy',
      detail: `${metrics.controllers_online} online`,
    });
  }

  // --- money integrity ----------------------------------------------------
  if (metrics.balance_drift_accounts > 0) {
    components.push({
      name: 'ledger',
      state: 'down',
      detail: `${metrics.balance_drift_accounts} account balance(s) disagree with the ledger`,
    });
    problems.push(
      `LEDGER DRIFT: ${metrics.balance_drift_accounts} account(s) have a balance that does not match their transactions`
    );
  } else {
    components.push({ name: 'ledger', state: 'healthy', detail: 'balances reconcile' });
  }

  if (metrics.unrefunded_stuck_vends > 0) {
    components.push({
      name: 'vend_reconciliation',
      state: 'degraded',
      detail: `${metrics.unrefunded_stuck_vends} expired vend(s) not yet refunded`,
    });
    problems.push(
      `${metrics.unrefunded_stuck_vends} customer payment(s) past deadline without a refund`
    );
  } else {
    components.push({ name: 'vend_reconciliation', state: 'healthy', detail: 'no stuck vends' });
  }

  // --- vend success rate --------------------------------------------------
  if (metrics.vends_today >= 5) {
    const failureRate = metrics.vends_failed_today / metrics.vends_today;
    if (failureRate > 0.25) {
      components.push({
        name: 'vend_success',
        state: 'degraded',
        detail: `${Math.round(failureRate * 100)}% of today's vends failed`,
      });
      problems.push(`High vend failure rate: ${Math.round(failureRate * 100)}% today`);
    } else {
      components.push({
        name: 'vend_success',
        state: 'healthy',
        detail: `${Math.round((1 - failureRate) * 100)}% success today`,
      });
    }
  }

  // --- out of order drums -------------------------------------------------
  if (metrics.drums_total > 0 && metrics.drums_out_of_order > 0) {
    components.push({
      name: 'machines',
      state: 'degraded',
      detail: `${metrics.drums_out_of_order} of ${metrics.drums_total} drums out of order`,
    });
    problems.push(`${metrics.drums_out_of_order} drum(s) marked out of order`);
  }

  const state = worst(components.map((c) => c.state));

  return {
    site_id: siteId,
    site_name: siteName,
    property_external_id: process.env.FLEET_SITE_PROPERTY_ID,
    app_version: process.env.APP_VERSION || 'dev',
    reported_at: new Date().toISOString(),
    state,
    uptime_seconds: Math.round(process.uptime()),
    components,
    problems,
    metrics,
  };
}

export async function logSiteHealth(): Promise<void> {
  const report = await collectSiteHealth();
  if (report.state !== 'healthy') {
    logger.warn('Site health is not green', { state: report.state, problems: report.problems });
  }
}
