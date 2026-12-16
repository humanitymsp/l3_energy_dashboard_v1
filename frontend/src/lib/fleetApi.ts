// Fleet (cross-property) API client - ADMIN ONLY.
//
// The admin key is held in the browser's sessionStorage, entered by the
// operator, and sent as x-admin-key. It is deliberately NOT baked into the
// build: a key in a bundle is readable by anyone who loads the site, and this
// endpoint exposes every property at once.
//
// The server fails closed - if FLEET_ADMIN_KEY is unset it refuses to serve
// this data at all - so the gate is server-side, not just a hidden UI route.
const API_ROOT = (import.meta.env.VITE_API_ENDPOINT || '').replace(/\/+$/, '');
const BASE = `${API_ROOT}/api/fleet`;

const STORAGE_KEY = 'fleet-admin-key';

export function getAdminKey(): string {
  return sessionStorage.getItem(STORAGE_KEY) || '';
}

export function setAdminKey(key: string): void {
  sessionStorage.setItem(STORAGE_KEY, key);
}

export function clearAdminKey(): void {
  sessionStorage.removeItem(STORAGE_KEY);
}

export class FleetAuthError extends Error {}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      'x-admin-key': getAdminKey(),
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  const text = await response.text();
  const parsed = text ? JSON.parse(text) : {};

  if (response.status === 401) {
    throw new FleetAuthError(parsed.error || 'Admin key rejected');
  }
  if (!response.ok) {
    throw new Error(parsed.error || `${method} ${path} failed (${response.status})`);
  }
  return parsed as T;
}

export type HealthState = 'healthy' | 'degraded' | 'down' | 'unknown';

export interface FleetSite {
  site_id: string;
  name: string;
  property_external_id?: string;
  app_version?: string;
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

export interface FleetSummary {
  sites_total: number;
  sites_healthy: number;
  sites_degraded: number;
  sites_down: number;
  sites_stale: number;
  open_problems: number;
  controllers_total: number;
  controllers_online: number;
  cabinets_total: number;
  drums_running: number;
  cycles_today: number;
  revenue_today_cents: number;
  vends_today: number;
  vends_failed_today: number;
  unrefunded_stuck_vends: number;
  outstanding_credit_cents: number;
  ledger_drift_accounts: number;
  active_alerts: number;
}

export const fleetApi = {
  getSummary: () => request<FleetSummary>('GET', '/summary'),
  getSites: () => request<{ sites: FleetSite[] }>('GET', '/sites').then((r) => r.sites),
  getHistory: (siteId: string, limit = 50) =>
    request<{ history: Array<{ reported_at: string; state: HealthState; problems: string[] }> }>(
      'GET',
      `/sites/${encodeURIComponent(siteId)}/history?limit=${limit}`
    ).then((r) => r.history),
  setMonitored: (siteId: string, monitored: boolean) =>
    request<Record<string, unknown>>('PATCH', `/sites/${encodeURIComponent(siteId)}`, { monitored }),
  /** Health of a single server, available on sites and the hub alike. */
  getLocalHealth: () => request<Record<string, any>>('GET', '/local-health'),
};
