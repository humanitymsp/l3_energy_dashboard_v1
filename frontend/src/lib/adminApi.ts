// Admin console API client.
//
// The admin key is entered by the operator and held in sessionStorage. It is
// never built into the bundle: this key can change configuration, replace TLS
// certificates and stop services, so baking it into a static asset would
// publish that capability to anyone who loads the page.
const API_ROOT = (import.meta.env.VITE_API_ENDPOINT || '').replace(/\/+$/, '');
const BASE = `${API_ROOT}/api/admin`;
const STORAGE_KEY = 'admin-console-key';
const USER_KEY = 'admin-console-user';

export function getAdminKey(): string {
  return sessionStorage.getItem(STORAGE_KEY) || '';
}
export function setAdminKey(key: string): void {
  sessionStorage.setItem(STORAGE_KEY, key);
}
export function clearAdminKey(): void {
  sessionStorage.removeItem(STORAGE_KEY);
}
export function getAdminUser(): string {
  return sessionStorage.getItem(USER_KEY) || '';
}
export function setAdminUser(name: string): void {
  sessionStorage.setItem(USER_KEY, name);
}

export class AdminAuthError extends Error {}
export class AdminDisabledError extends Error {}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      'x-admin-key': getAdminKey(),
      'x-admin-user': getAdminUser() || 'admin',
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  const text = await response.text();
  const parsed = text ? JSON.parse(text) : {};

  if (response.status === 503 && parsed.code === 'ADMIN_DISABLED') {
    throw new AdminDisabledError(parsed.error);
  }
  if (response.status === 401 || response.status === 429) {
    throw new AdminAuthError(parsed.error || 'Rejected');
  }
  if (!response.ok) {
    throw new Error(parsed.error || `${method} ${path} failed (${response.status})`);
  }
  return parsed as T;
}

export interface ServiceStatus {
  id: string;
  name: string;
  kind: 'subsystem' | 'container';
  state: 'running' | 'stopped' | 'degraded' | 'unknown' | 'disabled';
  detail: string;
  actions: string[];
  critical: boolean;
}

export interface SettingView {
  key: string;
  label: string;
  category: string;
  type: 'string' | 'number' | 'boolean' | 'secret' | 'enum' | 'url';
  help: string;
  options?: string[];
  min?: number;
  max?: number;
  requiresRestart: boolean;
  danger?: string;
  secret: boolean;
  value?: string;
  isSet: boolean;
  masked?: string;
  source: 'database' | 'environment' | 'default';
  updatedAt?: string;
  updatedBy?: string;
}

export interface CertificateInfo {
  name: string;
  present: boolean;
  subject?: string;
  issuer?: string;
  selfSigned?: boolean;
  validFrom?: string;
  validTo?: string;
  daysRemaining?: number;
  expired?: boolean;
  expiringSoon?: boolean;
  subjectAltNames?: string;
  fingerprint?: string;
  keyPresent?: boolean;
  updatedAt?: string;
  warnings: string[];
}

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

export interface LogEntry {
  seq: number;
  at: string;
  level: string;
  service?: string;
  message: string;
  raw: string;
}

export interface ApiCheck {
  group: string;
  path: string;
  ok: boolean;
  detail: string;
}

export interface AuditEntry {
  id: number;
  at: string;
  actor: string;
  action: string;
  target?: string;
  detail: Record<string, unknown>;
  success: boolean;
  error?: string;
  source_ip?: string;
}

export const adminApi = {
  publicStatus: () =>
    fetch(`${BASE}/status`).then((r) => r.json() as Promise<{ enabled: boolean; fleetRole: string; siteId?: string }>),

  overview: () =>
    request<{
      system: SystemInfo;
      api: ApiCheck[];
      services: ServiceStatus[];
      certificates: CertificateInfo[];
    }>('GET', '/overview'),

  services: () =>
    request<{
      services: ServiceStatus[];
      docker: { visible: boolean; controlEnabled: boolean; note: string };
    }>('GET', '/services'),

  controlService: (id: string, action: string) =>
    request<{ message: string }>('POST', `/services/${encodeURIComponent(id)}/${action}`),

  settings: () => request<{ settings: SettingView[] }>('GET', '/settings').then((r) => r.settings),

  updateSetting: (key: string, value: string) =>
    request<{ key: string; requiresRestart: boolean; appliedLive: boolean }>(
      'PUT',
      `/settings/${encodeURIComponent(key)}`,
      { value }
    ),

  resetSetting: (key: string) =>
    request<{ key: string }>('DELETE', `/settings/${encodeURIComponent(key)}`),

  certificates: () =>
    request<{ certificates: CertificateInfo[] }>('GET', '/certificates').then((r) => r.certificates),

  previewCertificate: (certificate: string) =>
    request<{ certificate: CertificateInfo }>('POST', '/certificates/preview', { certificate }),

  installCertificate: (name: string, body: { certificate: string; privateKey: string; chain?: string }) =>
    request<{ info: CertificateInfo; backedUp: boolean; restartRequired: string[] }>(
      'POST',
      `/certificates/${name}`,
      body
    ),

  rollbackCertificate: (name: string) =>
    request<{ certificate: CertificateInfo }>('POST', `/certificates/${name}/rollback`),

  migrations: () =>
    request<{ migrations: Array<{ name: string; applied: boolean; appliedAt?: string; checksumMismatch: boolean }> }>(
      'GET',
      '/migrations'
    ).then((r) => r.migrations),

  runMigrations: () => request<{ applied: string[] }>('POST', '/migrations/run'),

  logs: (level = 'ALL', limit = 200) =>
    request<{ entries: LogEntry[]; counts: { errors: number; warnings: number; total: number } }>(
      'GET',
      `/logs?level=${level}&limit=${limit}`
    ),

  audit: (limit = 100) =>
    request<{ entries: AuditEntry[] }>('GET', `/audit?limit=${limit}`).then((r) => r.entries),
};
