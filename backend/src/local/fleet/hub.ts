// Hub side of fleet monitoring: receives health reports from site servers and
// serves the admin cross-property view.
//
// Only active when FLEET_ROLE=hub. The hub is the one component that must be
// reachable from each property's outbound network - sites push to it, it never
// polls them, because an on-prem site server has no inbound route.
import { Logger } from '@aws-lambda-powertools/logger';
import { query } from '../../shared/database';
import { HealthState, SiteHealthReport } from './health';

const logger = new Logger({ serviceName: 'fleet-hub' });

/**
 * A site is considered stale after this long without a report. Sites report
 * every FLEET_REPORT_INTERVAL_SECONDS (default 60s), so the default of 5
 * minutes tolerates a few missed pushes before raising the alarm.
 */
const STALE_AFTER_SECONDS = parseInt(process.env.FLEET_STALE_AFTER_SECONDS || '300');

export function isHub(): boolean {
  return (process.env.FLEET_ROLE || 'site') === 'hub';
}

/** Store an inbound report and refresh the site's cached state. */
export async function ingestHealthReport(report: SiteHealthReport): Promise<void> {
  if (!report?.site_id) {
    throw new Error('Health report is missing site_id');
  }

  await query(
    `INSERT INTO fleet_sites (site_id, name, property_external_id, app_version, state,
                              last_report_at, last_summary)
     VALUES ($1, $2, $3, $4, $5::fleet_health_state, $6, $7)
     ON CONFLICT (site_id) DO UPDATE SET
       name = EXCLUDED.name,
       property_external_id = COALESCE(EXCLUDED.property_external_id, fleet_sites.property_external_id),
       app_version = EXCLUDED.app_version,
       state = EXCLUDED.state,
       last_report_at = EXCLUDED.last_report_at,
       last_summary = EXCLUDED.last_summary`,
    [
      report.site_id,
      report.site_name || report.site_id,
      report.property_external_id || null,
      report.app_version || null,
      report.state,
      report.reported_at || new Date().toISOString(),
      {
        components: report.components,
        problems: report.problems,
        metrics: report.metrics,
        uptime_seconds: report.uptime_seconds,
      },
    ]
  );

  await query(
    `INSERT INTO fleet_health_reports (site_id, reported_at, state, report)
     VALUES ($1, $2, $3::fleet_health_state, $4)`,
    [report.site_id, report.reported_at || new Date().toISOString(), report.state, report]
  );

  logger.info('Fleet health report ingested', {
    siteId: report.site_id,
    state: report.state,
    problems: report.problems?.length || 0,
  });
}

export interface FleetSiteView {
  site_id: string;
  name: string;
  property_external_id?: string;
  app_version?: string;
  /** Cached state, downgraded to 'down' when reports have stopped arriving. */
  state: HealthState;
  reported_state: HealthState;
  stale: boolean;
  monitored: boolean;
  last_report_at?: string;
  seconds_since_report?: number;
  problems: string[];
  components: Array<{ name: string; state: HealthState; detail: string }>;
  metrics: Record<string, number>;
}

/**
 * Every monitored site with its current state.
 *
 * A site that has stopped reporting is reported as 'down', not as whatever it
 * last said - a stale green is the most dangerous thing a fleet dashboard can
 * show, because the site could have been offline for days.
 */
export async function listFleetSites(): Promise<FleetSiteView[]> {
  const result = await query(
    `SELECT site_id, name, property_external_id, app_version, state, monitored,
            last_report_at, last_summary,
            EXTRACT(EPOCH FROM (NOW() - last_report_at))::int AS seconds_since_report
     FROM fleet_sites
     ORDER BY monitored DESC, name`
  );

  return result.rows.map((row: any) => {
    const age = row.seconds_since_report;
    const stale = row.last_report_at === null || age === null || age > STALE_AFTER_SECONDS;
    const summary = row.last_summary || {};

    return {
      site_id: row.site_id,
      name: row.name,
      property_external_id: row.property_external_id,
      app_version: row.app_version,
      state: stale ? 'down' : row.state,
      reported_state: row.state,
      stale,
      monitored: row.monitored,
      last_report_at: row.last_report_at,
      seconds_since_report: age,
      problems: stale
        ? [
            row.last_report_at
              ? `No health report for ${Math.round(age / 60)} minutes - site may be offline`
              : 'Site has never reported',
            ...(summary.problems || []),
          ]
        : summary.problems || [],
      components: summary.components || [],
      metrics: summary.metrics || {},
    };
  });
}

/** Roll-up counters for the admin dashboard header. */
export async function getFleetSummary(): Promise<Record<string, number | null>> {
  const sites = await listFleetSites();
  const monitored = sites.filter((s) => s.monitored);

  const sum = (key: string) =>
    monitored.reduce((total, site) => total + (Number(site.metrics?.[key]) || 0), 0);

  return {
    sites_total: monitored.length,
    sites_healthy: monitored.filter((s) => s.state === 'healthy').length,
    sites_degraded: monitored.filter((s) => s.state === 'degraded').length,
    sites_down: monitored.filter((s) => s.state === 'down').length,
    sites_stale: monitored.filter((s) => s.stale).length,
    open_problems: monitored.reduce((total, site) => total + site.problems.length, 0),
    controllers_total: sum('controllers_total'),
    controllers_online: sum('controllers_online'),
    cabinets_total: sum('cabinets_total'),
    drums_running: sum('drums_running'),
    cycles_today: sum('cycles_today'),
    revenue_today_cents: sum('revenue_today_cents'),
    vends_today: sum('vends_today'),
    vends_failed_today: sum('vends_failed_today'),
    unrefunded_stuck_vends: sum('unrefunded_stuck_vends'),
    outstanding_credit_cents: sum('outstanding_credit_cents'),
    ledger_drift_accounts: sum('balance_drift_accounts'),
    active_alerts: sum('active_alerts'),
  };
}

export async function getSiteHistory(siteId: string, limit = 100): Promise<any[]> {
  const result = await query(
    `SELECT reported_at, received_at, state,
            report->'problems' AS problems,
            report->'metrics' AS metrics
     FROM fleet_health_reports
     WHERE site_id = $1
     ORDER BY reported_at DESC
     LIMIT $2`,
    [siteId, limit]
  );
  return result.rows;
}

export async function setSiteMonitored(siteId: string, monitored: boolean): Promise<void> {
  const result = await query(
    'UPDATE fleet_sites SET monitored = $2 WHERE site_id = $1 RETURNING site_id',
    [siteId, monitored]
  );
  if (result.rows.length === 0) {
    throw new Error(`Site '${siteId}' not found`);
  }
}

/** Keep report history bounded; called from the scheduler. */
export async function pruneHealthReports(): Promise<number> {
  const days = parseInt(process.env.FLEET_REPORT_RETENTION_DAYS || '90');
  const result = await query(
    `DELETE FROM fleet_health_reports
     WHERE received_at < NOW() - ($1 * INTERVAL '1 day')
     RETURNING id`,
    [days]
  );
  return result.rows.length;
}
