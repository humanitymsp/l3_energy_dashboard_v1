// Platform admin console.
//
// Laid out like an operations tool rather than a dashboard: persistent left
// nav, dense tables, monospace for machine values, and a single consistent
// status vocabulary (dot + word) everywhere. Nothing decorative.
//
// Access is enforced server-side: the API fails closed when ADMIN_API_KEY is
// unset, rate-limits failures, and audits every mutating call. The key is
// entered by the operator and held in sessionStorage - never built into the
// bundle, since it can change config and replace TLS certificates.
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Database,
  FileText,
  Gauge,
  Loader2,
  Lock,
  Play,
  RefreshCw,
  RotateCcw,
  ScrollText,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  Square,
  Upload,
} from 'lucide-react';
import {
  AdminAuthError,
  AdminDisabledError,
  ApiCheck,
  AuditEntry,
  CertificateInfo,
  LogEntry,
  ServiceStatus,
  SettingView,
  SystemInfo,
  adminApi,
  clearAdminKey,
  getAdminKey,
  getAdminUser,
  setAdminKey,
  setAdminUser,
} from '../lib/adminApi';

type Section = 'overview' | 'services' | 'config' | 'certificates' | 'database' | 'logs' | 'audit';

const NAV: Array<{ id: Section; label: string; icon: any; group: string }> = [
  { id: 'overview', label: 'Overview', icon: Gauge, group: 'Monitor' },
  { id: 'services', label: 'Services', icon: Activity, group: 'Monitor' },
  { id: 'logs', label: 'Logs', icon: ScrollText, group: 'Monitor' },
  { id: 'config', label: 'Configuration', icon: Sliders, group: 'Manage' },
  { id: 'certificates', label: 'Certificates', icon: ShieldCheck, group: 'Manage' },
  { id: 'database', label: 'Database', icon: Database, group: 'Manage' },
  { id: 'audit', label: 'Audit log', icon: FileText, group: 'Manage' },
];

// ---------------------------------------------------------------------------
// Shared primitives
// ---------------------------------------------------------------------------

const DOT: Record<string, string> = {
  running: 'bg-emerald-500',
  ok: 'bg-emerald-500',
  degraded: 'bg-amber-500',
  warn: 'bg-amber-500',
  stopped: 'bg-red-500',
  error: 'bg-red-500',
  disabled: 'bg-slate-400',
  unknown: 'bg-slate-400',
};

function Status({ state, label }: { state: string; label?: string }) {
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
      <span className={`h-1.5 w-1.5 rounded-full ${DOT[state] || DOT.unknown}`} />
      <span className="text-xs text-foreground">{label ?? state}</span>
    </span>
  );
}

function Section_({
  title,
  description,
  actions,
  children,
}: {
  title: string;
  description?: string;
  actions?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className="border border-border rounded-md bg-card">
      <header className="flex items-start justify-between gap-4 px-4 py-2.5 border-b border-border">
        <div className="min-w-0">
          <h2 className="text-[13px] font-semibold text-foreground">{title}</h2>
          {description && <p className="text-xs text-muted-foreground mt-0.5">{description}</p>}
        </div>
        {actions && <div className="flex items-center gap-2 flex-shrink-0">{actions}</div>}
      </header>
      {/* Panels scroll their own content horizontally. Wide tables are
          legitimate here; what is not acceptable is them widening the page. */}
      <div className="p-4 overflow-x-auto">{children}</div>
    </section>
  );
}

function Field({ label, value, mono = true }: { label: string; value: React.ReactNode; mono?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-1 border-b border-border/50 last:border-0">
      <dt className="text-xs text-muted-foreground whitespace-nowrap">{label}</dt>
      <dd className={`text-xs text-foreground text-right break-all ${mono ? 'font-mono' : ''}`}>
        {value}
      </dd>
    </div>
  );
}

function Meter({ label, percent, detail }: { label: string; percent: number; detail: string }) {
  const tone = percent >= 90 ? 'bg-red-500' : percent >= 75 ? 'bg-amber-500' : 'bg-emerald-500';
  return (
    <div>
      <div className="flex items-baseline justify-between text-xs mb-1">
        <span className="text-muted-foreground">{label}</span>
        <span className="font-mono text-foreground">{percent}%</span>
      </div>
      <div className="h-1.5 rounded-full bg-muted overflow-hidden">
        <div className={`h-full ${tone}`} style={{ width: `${Math.min(percent, 100)}%` }} />
      </div>
      <div className="text-[11px] text-muted-foreground mt-1 font-mono">{detail}</div>
    </div>
  );
}

function Btn({
  children,
  onClick,
  variant = 'default',
  disabled,
  title,
}: {
  children: React.ReactNode;
  onClick?: () => void;
  variant?: 'default' | 'primary' | 'danger';
  disabled?: boolean;
  title?: string;
}) {
  const styles = {
    default: 'border border-border text-foreground hover:bg-accent',
    primary: 'bg-primary text-primary-foreground hover:opacity-90',
    danger: 'border border-red-500/40 text-red-500 hover:bg-red-500/10',
  }[variant];

  return (
    <button
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={`px-2.5 py-1 text-xs rounded inline-flex items-center gap-1.5 disabled:opacity-40 disabled:cursor-not-allowed transition-colors ${styles}`}
    >
      {children}
    </button>
  );
}

function Alert({ tone, children }: { tone: 'ok' | 'warn' | 'error'; children: React.ReactNode }) {
  const styles = {
    ok: 'border-emerald-500/30 bg-emerald-500/5 text-foreground',
    warn: 'border-amber-500/30 bg-amber-500/5 text-foreground',
    error: 'border-red-500/30 bg-red-500/5 text-foreground',
  }[tone];
  const Icon = tone === 'ok' ? CheckCircle2 : AlertTriangle;
  const iconTone = tone === 'ok' ? 'text-emerald-500' : tone === 'warn' ? 'text-amber-500' : 'text-red-500';

  return (
    <div className={`border rounded-md px-3 py-2 text-xs flex items-start gap-2 ${styles}`}>
      <Icon className={`h-3.5 w-3.5 mt-0.5 flex-shrink-0 ${iconTone}`} />
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

function Spinner() {
  return (
    <div className="flex items-center justify-center py-12 text-muted-foreground text-xs">
      <Loader2 className="h-4 w-4 animate-spin mr-2" />
      Loading
    </div>
  );
}

function uptime(seconds: number): string {
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return d > 0 ? `${d}d ${h}h ${m}m` : h > 0 ? `${h}h ${m}m` : `${m}m`;
}

// ---------------------------------------------------------------------------
// Shell
// ---------------------------------------------------------------------------

export default function AdminConsole() {
  const [authed, setAuthed] = useState(!!getAdminKey());
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [section, setSection] = useState<Section>('overview');
  const [toast, setToast] = useState<{ tone: 'ok' | 'warn' | 'error'; text: string } | null>(null);
  const [restartNeeded, setRestartNeeded] = useState<string[]>([]);

  useEffect(() => {
    adminApi
      .publicStatus()
      .then((s) => setEnabled(s.enabled))
      .catch(() => setEnabled(false));
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 6000);
    return () => clearTimeout(timer);
  }, [toast]);

  const handleError = useCallback((err: unknown) => {
    if (err instanceof AdminDisabledError) {
      setEnabled(false);
      return;
    }
    if (err instanceof AdminAuthError) {
      clearAdminKey();
      setAuthed(false);
      return;
    }
    setToast({ tone: 'error', text: err instanceof Error ? err.message : String(err) });
  }, []);

  const notify = useCallback((text: string) => setToast({ tone: 'ok', text }), []);

  if (enabled === false) {
    return (
      <Gate>
        <ShieldAlert className="h-8 w-8 text-red-500 mx-auto mb-3" />
        <h1 className="text-sm font-semibold text-foreground">Admin console disabled</h1>
        <p className="text-xs text-muted-foreground mt-2">
          The server has no <code className="font-mono">ADMIN_API_KEY</code> configured and refuses
          to serve administrative data.
        </p>
        <p className="text-[11px] text-muted-foreground mt-3">
          Set it in <code className="font-mono">deploy/.env</code>, then restart the backend.
        </p>
      </Gate>
    );
  }

  if (!authed) {
    return <Unlock onUnlocked={() => setAuthed(true)} />;
  }

  const groups = [...new Set(NAV.map((item) => item.group))];

  return (
    <div className="flex flex-col lg:flex-row gap-5 -mt-1">
      {/* Left rail */}
      <aside className="lg:w-52 flex-shrink-0">
        <div className="flex items-center justify-between mb-3">
          <div className="min-w-0">
            <h1 className="text-sm font-semibold text-foreground">Platform</h1>
            <p className="text-[11px] text-muted-foreground font-mono truncate">
              {getAdminUser() || 'admin'}
            </p>
          </div>
          <Btn
            onClick={() => {
              clearAdminKey();
              setAuthed(false);
            }}
            title="Lock console"
          >
            <Lock className="h-3 w-3" />
          </Btn>
        </div>

        <nav className="flex lg:flex-col gap-0.5 overflow-x-auto lg:overflow-visible">
          {groups.map((group) => (
            <div key={group} className="lg:mb-3 flex lg:block gap-0.5">
              <div className="hidden lg:block text-[10px] uppercase tracking-wider text-muted-foreground px-2 mb-1">
                {group}
              </div>
              {NAV.filter((item) => item.group === group).map((item) => {
                const Icon = item.icon;
                const active = section === item.id;
                return (
                  <button
                    key={item.id}
                    onClick={() => setSection(item.id)}
                    className={`w-full text-left px-2 py-1.5 rounded text-xs inline-flex items-center gap-2 whitespace-nowrap transition-colors ${
                      active
                        ? 'bg-primary/10 text-primary font-medium'
                        : 'text-muted-foreground hover:bg-accent hover:text-foreground'
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5 flex-shrink-0" />
                    {item.label}
                  </button>
                );
              })}
            </div>
          ))}
        </nav>
      </aside>

      {/* Content */}
      <div className="flex-1 min-w-0 space-y-4">
        {toast && <Alert tone={toast.tone}>{toast.text}</Alert>}

        {restartNeeded.length > 0 && (
          <Alert tone="warn">
            <strong>Restart required</strong> for:{' '}
            <span className="font-mono">{restartNeeded.join(', ')}</span>. Saved, but not yet
            active.
            <div className="font-mono text-[11px] mt-1 text-muted-foreground">
              docker compose --env-file deploy/.env -f deploy/docker-compose.site.yml restart backend
            </div>
          </Alert>
        )}

        {section === 'overview' && <Overview onError={handleError} />}
        {section === 'services' && <Services onError={handleError} onNotify={notify} />}
        {section === 'logs' && <Logs onError={handleError} />}
        {section === 'config' && (
          <Config
            onError={handleError}
            onNotify={notify}
            onRestart={(key) => setRestartNeeded((prev) => [...new Set([...prev, key])])}
          />
        )}
        {section === 'certificates' && <Certificates onError={handleError} onNotify={notify} />}
        {section === 'database' && <DatabasePanel onError={handleError} onNotify={notify} />}
        {section === 'audit' && <Audit onError={handleError} />}
      </div>
    </div>
  );
}

function Gate({ children }: { children: React.ReactNode }) {
  return (
    <div className="max-w-sm mx-auto mt-16">
      <div className="border border-border rounded-md bg-card p-6 text-center">{children}</div>
    </div>
  );
}

function Unlock({ onUnlocked }: { onUnlocked: () => void }) {
  const [key, setKey] = useState('');
  const [user, setUser] = useState(getAdminUser());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setAdminKey(key.trim());
    setAdminUser(user.trim() || 'admin');
    try {
      await adminApi.overview();
      onUnlocked();
    } catch (err) {
      clearAdminKey();
      setError(err instanceof Error ? err.message : 'Rejected');
    } finally {
      setBusy(false);
      setKey('');
    }
  }

  return (
    <Gate>
      <Lock className="h-6 w-6 text-primary mx-auto mb-3" />
      <h1 className="text-sm font-semibold text-foreground">Platform administration</h1>
      <p className="text-xs text-muted-foreground mt-1 mb-5">
        Changes configuration, certificates and service state.
      </p>

      <form onSubmit={submit} className="space-y-2.5 text-left">
        <input
          value={user}
          onChange={(e) => setUser(e.target.value)}
          placeholder="Your name (for the audit log)"
          className="w-full px-2.5 py-1.5 border border-border rounded bg-background text-foreground text-xs"
        />
        <input
          type="password"
          value={key}
          onChange={(e) => setKey(e.target.value)}
          placeholder="Admin key"
          className="w-full px-2.5 py-1.5 border border-border rounded bg-background text-foreground text-xs font-mono"
          autoFocus
        />
        <button
          type="submit"
          disabled={!key.trim() || busy}
          className="w-full py-1.5 rounded bg-primary text-primary-foreground text-xs font-medium disabled:opacity-40"
        >
          {busy ? 'Verifying…' : 'Unlock'}
        </button>
      </form>

      {error && <p className="text-xs text-red-500 mt-3">{error}</p>}
      <p className="text-[11px] text-muted-foreground mt-4">
        8 failed attempts locks this address for 15 minutes.
      </p>
    </Gate>
  );
}

// ---------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------

function Overview({ onError }: { onError: (e: unknown) => void }) {
  const [data, setData] = useState<{
    system: SystemInfo;
    api: ApiCheck[];
    services: ServiceStatus[];
    certificates: CertificateInfo[];
  } | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await adminApi.overview());
    } catch (err) {
      onError(err);
    }
  }, [onError]);

  useEffect(() => {
    load();
    const timer = setInterval(load, 15000);
    return () => clearInterval(timer);
  }, [load]);

  if (!data) return <Spinner />;
  const { system, api, services, certificates } = data;

  const failing = api.filter((c) => !c.ok);
  const badServices = services.filter((s) => s.state === 'stopped' || s.state === 'degraded');
  const certIssues = certificates.flatMap((c) => c.warnings.map((w) => `${c.name}: ${w}`));
  const allClear = failing.length === 0 && badServices.length === 0 && certIssues.length === 0;

  return (
    <div className="space-y-4">
      {allClear ? (
        <Alert tone="ok">All checks passing.</Alert>
      ) : (
        <Alert tone={failing.length || badServices.length ? 'error' : 'warn'}>
          <strong>{failing.length + badServices.length + certIssues.length} issue(s)</strong>
          <ul className="mt-1 space-y-0.5">
            {failing.map((c) => (
              <li key={c.path}>
                <span className="font-mono">{c.path}</span> — {c.detail}
              </li>
            ))}
            {badServices.map((s) => (
              <li key={s.id}>
                {s.name} is {s.state} — {s.detail}
              </li>
            ))}
            {certIssues.map((w, i) => (
              <li key={i}>{w}</li>
            ))}
          </ul>
        </Alert>
      )}

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <Section_ title="Site">
          <dl>
            <Field label="Site ID" value={system.deployment.siteId || '—'} />
            <Field label="Role" value={system.deployment.fleetRole} />
            <Field label="Version" value={system.app.version} />
            <Field label="Environment" value={system.app.environment} />
            <Field label="Uptime" value={uptime(system.app.uptimeSeconds)} />
            <Field label="Host" value={system.host.hostname} />
          </dl>
        </Section_>

        <Section_ title="Resources">
          <div className="space-y-3">
            <Meter
              label="Memory"
              percent={system.host.memoryUsedPercent}
              detail={`${system.host.freeMemoryMb} MB free / ${system.host.totalMemoryMb} MB`}
            />
            {system.host.diskUsedPercent !== undefined ? (
              <Meter
                label="Disk"
                percent={system.host.diskUsedPercent}
                detail={`${system.host.diskFreeGb} GB free / ${system.host.diskTotalGb} GB`}
              />
            ) : (
              <div className="text-[11px] text-muted-foreground">Disk usage unavailable</div>
            )}
            <dl>
              <Field label="CPUs" value={String(system.host.cpus)} />
              <Field label="Load" value={system.host.loadAverage.join('  ')} />
              <Field label="Platform" value={`${system.host.platform}/${system.host.arch}`} />
            </dl>
          </div>
        </Section_>

        <Section_ title="Database">
          <dl>
            <Field
              label="Status"
              value={<Status state={system.database.connected ? 'running' : 'stopped'} />}
            />
            <Field label="Version" value={system.database.version || '—'} />
            <Field label="Size" value={`${system.database.sizeMb ?? '—'} MB`} />
            <Field label="Migrations" value={`${system.database.migrationsApplied} applied`} />
            <Field
              label="Pending"
              value={
                system.database.migrationsPending > 0 ? (
                  <span className="text-amber-500">{system.database.migrationsPending}</span>
                ) : (
                  '0'
                )
              }
            />
          </dl>
        </Section_>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <Section_ title="API status" description="Endpoint groups and their current viability">
          <table className="w-full">
            <tbody>
              {api.map((check) => (
                <tr key={check.path} className="border-b border-border/50 last:border-0">
                  <td className="py-1.5 pr-2 align-top w-4">
                    <span
                      className={`inline-block h-1.5 w-1.5 rounded-full mt-1.5 ${
                        check.ok ? DOT.ok : DOT.error
                      }`}
                    />
                  </td>
                  <td className="py-1.5">
                    <div className="text-xs font-mono text-foreground">{check.path}</div>
                    <div className="text-[11px] text-muted-foreground">{check.detail}</div>
                  </td>
                  <td className="py-1.5 text-right text-[10px] uppercase tracking-wide text-muted-foreground align-top">
                    {check.group}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Section_>

        <Section_ title="Services">
          <table className="w-full">
            <tbody>
              {services.map((service) => (
                <tr key={service.id} className="border-b border-border/50 last:border-0">
                  <td className="py-1.5">
                    <div className="text-xs text-foreground">{service.name}</div>
                    <div className="text-[11px] text-muted-foreground truncate">{service.detail}</div>
                  </td>
                  <td className="py-1.5 text-right align-top">
                    <Status state={service.state} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Section_>
      </div>

      <Section_ title="Posture" description="Settings that determine whether this site is safe to take money">
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          <PostureItem
            label="TLS"
            ok={system.deployment.tlsEnabled}
            value={system.deployment.tlsEnabled ? 'enabled' : 'disabled'}
            warning="Do not take card payments over plaintext HTTP."
          />
          <PostureItem
            label="Payment provider"
            ok={system.deployment.paymentProvider !== 'test'}
            value={system.deployment.paymentProvider}
            warning="The test provider authorizes without taking money."
          />
          <PostureItem
            label="Docker socket"
            ok={!system.deployment.dockerControl}
            value={
              system.deployment.dockerControl
                ? 'control enabled'
                : system.deployment.dockerVisible
                  ? 'read-only'
                  : 'not mounted'
            }
            warning="Container control grants root-equivalent host access to this API."
          />
          <PostureItem
            label="Pending migrations"
            ok={system.database.migrationsPending === 0}
            value={String(system.database.migrationsPending)}
            warning="Schema is behind the code."
          />
        </div>
      </Section_>
    </div>
  );
}

function PostureItem({
  label,
  ok,
  value,
  warning,
}: {
  label: string;
  ok: boolean;
  value: string;
  warning: string;
}) {
  return (
    <div className="border border-border rounded p-2.5">
      <div className="text-[11px] text-muted-foreground">{label}</div>
      <div className="mt-0.5">
        <Status state={ok ? 'ok' : 'warn'} label={value} />
      </div>
      {!ok && <div className="text-[10px] text-amber-500 mt-1 leading-tight">{warning}</div>}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Services
// ---------------------------------------------------------------------------

function Services({
  onError,
  onNotify,
}: {
  onError: (e: unknown) => void;
  onNotify: (m: string) => void;
}) {
  const [data, setData] = useState<{
    services: ServiceStatus[];
    docker: { visible: boolean; controlEnabled: boolean; note: string };
  } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await adminApi.services());
    } catch (err) {
      onError(err);
    }
  }, [onError]);

  useEffect(() => {
    load();
    const timer = setInterval(load, 10000);
    return () => clearInterval(timer);
  }, [load]);

  async function act(service: ServiceStatus, action: string) {
    if (service.critical && action !== 'start') {
      const confirmed = window.confirm(
        `${service.name} is critical.\n\n${
          action === 'stop'
            ? 'Stopping it interrupts service at this property.'
            : 'Restarting briefly interrupts service.'
        }\n\nContinue?`
      );
      if (!confirmed) return;
    }
    setBusy(service.id);
    try {
      const result = await adminApi.controlService(service.id, action);
      onNotify(result.message);
      await load();
    } catch (err) {
      onError(err);
    } finally {
      setBusy(null);
    }
  }

  if (!data) return <Spinner />;

  const icons: Record<string, any> = { start: Play, stop: Square, restart: RefreshCw };
  const rows = (kind: 'subsystem' | 'container') => data.services.filter((s) => s.kind === kind);

  const Table = ({ list }: { list: ServiceStatus[] }) => (
    <table className="w-full">
      <thead>
        <tr className="text-[10px] uppercase tracking-wider text-muted-foreground border-b border-border">
          <th className="text-left font-medium pb-1.5">Service</th>
          <th className="text-left font-medium pb-1.5 w-24">State</th>
          <th className="text-right font-medium pb-1.5 w-44">Actions</th>
        </tr>
      </thead>
      <tbody>
        {list.map((service) => (
          <tr key={service.id} className="border-b border-border/50 last:border-0">
            <td className="py-2">
              <div className="text-xs text-foreground flex items-center gap-2">
                {service.name}
                {service.critical && (
                  <span className="text-[9px] uppercase tracking-wide px-1 py-0.5 rounded bg-muted text-muted-foreground">
                    critical
                  </span>
                )}
              </div>
              <div className="text-[11px] text-muted-foreground">{service.detail}</div>
            </td>
            <td className="py-2 align-top">
              <Status state={service.state} />
            </td>
            <td className="py-2 text-right align-top">
              <div className="inline-flex gap-1">
                {service.actions.length === 0 ? (
                  <span className="text-[10px] text-muted-foreground">restart backend to change</span>
                ) : (
                  service.actions.map((action) => {
                    const Icon = icons[action] || Play;
                    return (
                      <Btn
                        key={action}
                        onClick={() => act(service, action)}
                        disabled={busy === service.id}
                        variant={action === 'stop' ? 'danger' : 'default'}
                      >
                        {busy === service.id ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <Icon className="h-3 w-3" />
                        )}
                        {action}
                      </Btn>
                    );
                  })
                )}
              </div>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );

  return (
    <div className="space-y-4">
      <Section_
        title="Application subsystems"
        description="Run inside the backend process; safe to stop and start here"
      >
        <Table list={rows('subsystem')} />
      </Section_>

      <Section_ title="Containers" description="Requires the Docker socket to be mounted">
        {!data.docker.visible ? (
          <p className="text-xs text-muted-foreground">
            Docker socket not mounted — container status unavailable. This is the default and the
            safer posture.
          </p>
        ) : rows('container').length === 0 ? (
          <p className="text-xs text-muted-foreground">No matching containers.</p>
        ) : (
          <Table list={rows('container')} />
        )}
        <div className="mt-3">
          <Alert tone="warn">{data.docker.note}</Alert>
        </div>
      </Section_>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Logs
// ---------------------------------------------------------------------------

function Logs({ onError }: { onError: (e: unknown) => void }) {
  const [entries, setEntries] = useState<LogEntry[]>([]);
  const [counts, setCounts] = useState({ errors: 0, warnings: 0, total: 0 });
  const [level, setLevel] = useState('ALL');
  const [follow, setFollow] = useState(true);
  const endRef = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    try {
      const result = await adminApi.logs(level, 300);
      setEntries(result.entries);
      setCounts(result.counts);
    } catch (err) {
      onError(err);
    }
  }, [level, onError]);

  useEffect(() => {
    load();
    if (!follow) return;
    const timer = setInterval(load, 4000);
    return () => clearInterval(timer);
  }, [load, follow]);

  useEffect(() => {
    if (follow) endRef.current?.scrollIntoView({ block: 'end' });
  }, [entries, follow]);

  const levelTone: Record<string, string> = {
    ERROR: 'text-red-500',
    WARN: 'text-amber-500',
    INFO: 'text-muted-foreground',
    DEBUG: 'text-muted-foreground',
  };

  return (
    <Section_
      title="Logs"
      description={`${counts.total} buffered · ${counts.errors} errors · ${counts.warnings} warnings`}
      actions={
        <>
          <select
            value={level}
            onChange={(e) => setLevel(e.target.value)}
            className="px-2 py-1 border border-border rounded bg-background text-foreground text-xs"
          >
            <option value="ALL">All levels</option>
            <option value="WARN">Warn + Error</option>
            <option value="ERROR">Errors only</option>
          </select>
          <Btn onClick={() => setFollow(!follow)} variant={follow ? 'primary' : 'default'}>
            {follow ? 'Following' : 'Paused'}
          </Btn>
          <Btn onClick={load}>
            <RefreshCw className="h-3 w-3" />
          </Btn>
        </>
      }
    >
      <div className="bg-background border border-border rounded max-h-[32rem] overflow-auto font-mono text-[11px] leading-relaxed">
        {entries.length === 0 ? (
          <div className="p-4 text-muted-foreground">No entries at this level.</div>
        ) : (
          entries.map((entry) => (
            <div
              key={entry.seq}
              className="px-2.5 py-0.5 border-b border-border/30 last:border-0 flex gap-2 hover:bg-accent/40"
            >
              <span className="text-muted-foreground flex-shrink-0">
                {entry.at.slice(11, 19)}
              </span>
              <span className={`w-11 flex-shrink-0 ${levelTone[entry.level.toUpperCase()] || ''}`}>
                {entry.level.toUpperCase()}
              </span>
              {entry.service && (
                <span className="text-primary/70 flex-shrink-0 w-32 truncate">{entry.service}</span>
              )}
              <span className="text-foreground break-all">{entry.message}</span>
            </div>
          ))
        )}
        <div ref={endRef} />
      </div>
      <p className="text-[11px] text-muted-foreground mt-2">
        In-memory buffer of the last {counts.total} lines; values that look like keys or passwords
        are redacted. Full history is in <code className="font-mono">docker logs sabin-backend</code>.
      </p>
    </Section_>
  );
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

function Config({
  onError,
  onNotify,
  onRestart,
}: {
  onError: (e: unknown) => void;
  onNotify: (m: string) => void;
  onRestart: (key: string) => void;
}) {
  const [settings, setSettings] = useState<SettingView[]>([]);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState<string | null>(null);
  const [filter, setFilter] = useState('');

  const load = useCallback(async () => {
    try {
      setSettings(await adminApi.settings());
    } catch (err) {
      onError(err);
    }
  }, [onError]);

  useEffect(() => {
    load();
  }, [load]);

  async function save(setting: SettingView) {
    const value = drafts[setting.key];
    if (value === undefined) return;
    if (setting.danger && !window.confirm(`${setting.danger}\n\nSave anyway?`)) return;

    setSaving(setting.key);
    try {
      const result = await adminApi.updateSetting(setting.key, value);
      onNotify(`${setting.label} saved${result.appliedLive ? ' and applied' : ''}`);
      if (result.requiresRestart) onRestart(setting.key);
      setDrafts((prev) => {
        const next = { ...prev };
        delete next[setting.key];
        return next;
      });
      await load();
    } catch (err) {
      onError(err);
    } finally {
      setSaving(null);
    }
  }

  const needle = filter.trim().toLowerCase();
  const visible = needle
    ? settings.filter(
        (s) =>
          s.key.toLowerCase().includes(needle) ||
          s.label.toLowerCase().includes(needle) ||
          s.category.includes(needle)
      )
    : settings;

  const categories = [...new Set(visible.map((s) => s.category))];

  return (
    <div className="space-y-4">
      <input
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
        placeholder="Filter settings…"
        className="w-full px-2.5 py-1.5 border border-border rounded bg-background text-foreground text-xs"
      />

      {categories.map((category) => (
        <Section_ key={category} title={category.toUpperCase()}>
          <div className="divide-y divide-border/50">
            {visible
              .filter((s) => s.category === category)
              .map((setting) => {
                const draft = drafts[setting.key];
                const dirty = draft !== undefined && draft !== (setting.value ?? '');

                return (
                  <div key={setting.key} className="py-2.5 first:pt-0 last:pb-0">
                    <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_320px] gap-2 lg:gap-4 items-start">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-xs font-medium text-foreground">{setting.label}</span>
                          {setting.requiresRestart && (
                            <span className="text-[9px] uppercase px-1 py-0.5 rounded bg-amber-500/10 text-amber-500">
                              restart
                            </span>
                          )}
                          <span className="text-[9px] uppercase px-1 py-0.5 rounded bg-muted text-muted-foreground">
                            {setting.source}
                          </span>
                        </div>
                        <div className="text-[10px] font-mono text-muted-foreground mt-0.5">
                          {setting.key}
                        </div>
                        <p className="text-[11px] text-muted-foreground mt-1 leading-snug">
                          {setting.help}
                        </p>
                        {setting.danger && (
                          <p className="text-[11px] text-amber-500 mt-1 leading-snug">
                            {setting.danger}
                          </p>
                        )}
                      </div>

                      <div className="flex gap-1.5">
                        {setting.type === 'boolean' || setting.type === 'enum' ? (
                          <select
                            value={draft ?? setting.value ?? ''}
                            onChange={(e) => setDrafts({ ...drafts, [setting.key]: e.target.value })}
                            className="flex-1 px-2 py-1 border border-border rounded bg-background text-foreground text-xs"
                          >
                            {(setting.options ?? ['true', 'false']).map((option) => (
                              <option key={option} value={option}>
                                {option}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <input
                            type={setting.secret ? 'password' : setting.type === 'number' ? 'number' : 'text'}
                            value={draft ?? (setting.secret ? '' : setting.value ?? '')}
                            placeholder={
                              setting.secret
                                ? setting.isSet
                                  ? `${setting.masked} — enter new to replace`
                                  : 'not set'
                                : ''
                            }
                            min={setting.min}
                            max={setting.max}
                            onChange={(e) => setDrafts({ ...drafts, [setting.key]: e.target.value })}
                            className="flex-1 min-w-0 px-2 py-1 border border-border rounded bg-background text-foreground text-xs font-mono"
                          />
                        )}
                        <Btn
                          onClick={() => save(setting)}
                          variant="primary"
                          disabled={saving === setting.key || (setting.secret ? !draft : !dirty)}
                        >
                          {saving === setting.key ? '…' : 'Save'}
                        </Btn>
                      </div>
                    </div>
                    {setting.updatedBy && (
                      <div className="text-[10px] text-muted-foreground mt-1">
                        changed by {setting.updatedBy}
                        {setting.updatedAt && ` · ${new Date(setting.updatedAt).toLocaleString()}`}
                      </div>
                    )}
                  </div>
                );
              })}
          </div>
        </Section_>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Certificates
// ---------------------------------------------------------------------------

function Certificates({
  onError,
  onNotify,
}: {
  onError: (e: unknown) => void;
  onNotify: (m: string) => void;
}) {
  const [certificates, setCertificates] = useState<CertificateInfo[]>([]);
  const [target, setTarget] = useState('web');
  const [certificate, setCertificate] = useState('');
  const [privateKey, setPrivateKey] = useState('');
  const [chain, setChain] = useState('');
  const [preview, setPreview] = useState<CertificateInfo | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setCertificates(await adminApi.certificates());
    } catch (err) {
      onError(err);
    }
  }, [onError]);

  useEffect(() => {
    load();
  }, [load]);

  async function install() {
    setBusy(true);
    try {
      const result = await adminApi.installCertificate(target, {
        certificate,
        privateKey,
        chain: chain.trim() || undefined,
      });
      onNotify(`Installed for ${target}. Restart: ${result.restartRequired.join(', ')}`);
      setCertificate('');
      setPrivateKey('');
      setChain('');
      setPreview(null);
      await load();
    } catch (err) {
      onError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {certificates.map((cert) => (
          <Section_
            key={cert.name}
            title={cert.name === 'web' ? 'Web — dashboard & QR page' : 'MQTT broker'}
            actions={
              cert.present ? (
                <Btn
                  onClick={async () => {
                    if (!window.confirm('Roll back to the previous certificate?')) return;
                    try {
                      await adminApi.rollbackCertificate(cert.name);
                      onNotify(`${cert.name} rolled back — restart the frontend`);
                      await load();
                    } catch (err) {
                      onError(err);
                    }
                  }}
                >
                  <RotateCcw className="h-3 w-3" />
                  Roll back
                </Btn>
              ) : undefined
            }
          >
            {!cert.present ? (
              <p className="text-xs text-muted-foreground">Not installed.</p>
            ) : (
              <dl>
                <Field
                  label="Status"
                  value={
                    <Status
                      state={cert.expired ? 'error' : cert.selfSigned || cert.expiringSoon ? 'warn' : 'ok'}
                      label={
                        cert.expired ? 'expired' : cert.selfSigned ? 'self-signed' : 'trusted CA'
                      }
                    />
                  }
                />
                <Field label="Subject" value={cert.subject || '—'} />
                <Field label="Issuer" value={cert.issuer || '—'} />
                <Field label="Names" value={cert.subjectAltNames || '—'} />
                <Field
                  label="Expires"
                  value={`${cert.validTo?.slice(0, 10)} (${cert.daysRemaining}d)`}
                />
                <Field label="Key" value={cert.keyPresent ? 'present' : 'MISSING'} />
              </dl>
            )}
            {cert.warnings.map((warning, i) => (
              <div key={i} className="mt-2">
                <Alert tone={cert.expired ? 'error' : 'warn'}>{warning}</Alert>
              </div>
            ))}
          </Section_>
        ))}
      </div>

      <Section_
        title="Install certificate"
        description="Validated before anything is written — a bad upload cannot take the site down"
      >
        <div className="space-y-2.5">
          <select
            value={target}
            onChange={(e) => setTarget(e.target.value)}
            className="w-full px-2.5 py-1.5 border border-border rounded bg-background text-foreground text-xs"
          >
            <option value="web">web — dashboard and resident QR page</option>
            <option value="server">server — MQTT broker</option>
          </select>

          <Pem label="Certificate (fullchain.pem)" value={certificate} onChange={setCertificate} />
          <Pem label="Private key (privkey.pem)" value={privateKey} onChange={setPrivateKey} secret />
          <Pem label="Chain (optional)" value={chain} onChange={setChain} />
        </div>

        {preview && (
          <div className="mt-3 border border-border rounded p-2.5">
            <div className="text-xs font-medium text-foreground mb-1">Preview</div>
            <dl>
              <Field label="Subject" value={preview.subject || '—'} />
              <Field label="Names" value={preview.subjectAltNames || '—'} />
              <Field
                label="Expires"
                value={`${preview.validTo?.slice(0, 10)} (${preview.daysRemaining}d)`}
              />
            </dl>
            {preview.warnings.map((w, i) => (
              <div key={i} className="mt-2">
                <Alert tone="warn">{w}</Alert>
              </div>
            ))}
          </div>
        )}

        <div className="flex gap-2 mt-3">
          <Btn
            onClick={async () => {
              setBusy(true);
              try {
                setPreview((await adminApi.previewCertificate(certificate)).certificate);
              } catch (err) {
                onError(err);
                setPreview(null);
              } finally {
                setBusy(false);
              }
            }}
            disabled={!certificate.trim() || busy}
          >
            Preview
          </Btn>
          <Btn
            onClick={install}
            variant="primary"
            disabled={!certificate.trim() || !privateKey.trim() || busy}
          >
            <Upload className="h-3 w-3" />
            {busy ? 'Validating…' : 'Validate & install'}
          </Btn>
        </div>

        <p className="text-[11px] text-muted-foreground mt-3">
          The certificate directory is mounted read-only by default. To allow uploads, change the
          frontend volume in <code className="font-mono">docker-compose.site.yml</code> from{' '}
          <code className="font-mono">:ro</code> to read-write.
        </p>
      </Section_>
    </div>
  );
}

function Pem({
  label,
  value,
  onChange,
  secret,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  secret?: boolean;
}) {
  return (
    <div>
      <div className="flex items-center justify-between mb-1">
        <span className="text-[11px] text-muted-foreground">{label}</span>
        <input
          type="file"
          accept=".pem,.crt,.cer,.key,.txt"
          onChange={async (e) => {
            const file = e.target.files?.[0];
            if (file) onChange(await file.text());
          }}
          className="text-[10px] text-muted-foreground file:mr-2 file:px-1.5 file:py-0.5 file:rounded file:border file:border-border file:bg-background file:text-foreground file:text-[10px]"
        />
      </div>
      <textarea
        value={value}
        onChange={(e) => onChange(e.target.value)}
        rows={3}
        spellCheck={false}
        placeholder={secret ? '-----BEGIN PRIVATE KEY-----' : '-----BEGIN CERTIFICATE-----'}
        className="w-full px-2 py-1.5 border border-border rounded bg-background text-foreground text-[11px] font-mono"
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------

function DatabasePanel({
  onError,
  onNotify,
}: {
  onError: (e: unknown) => void;
  onNotify: (m: string) => void;
}) {
  const [migrations, setMigrations] = useState<
    Array<{ name: string; applied: boolean; appliedAt?: string; checksumMismatch: boolean }>
  >([]);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setMigrations(await adminApi.migrations());
    } catch (err) {
      onError(err);
    }
  }, [onError]);

  useEffect(() => {
    load();
  }, [load]);

  const pending = migrations.filter((m) => !m.applied);
  const mismatched = migrations.filter((m) => m.checksumMismatch);

  return (
    <div className="space-y-4">
      {mismatched.length > 0 && (
        <Alert tone="error">
          <strong>Migration files changed after being applied.</strong> The database no longer
          matches the files on disk. Applied migrations are immutable — add a new one instead.
        </Alert>
      )}

      <Section_
        title="Schema migrations"
        actions={
          <Btn
            variant="primary"
            disabled={busy || pending.length === 0}
            onClick={async () => {
              setBusy(true);
              try {
                const result = await adminApi.runMigrations();
                onNotify(result.applied.length ? `Applied ${result.applied.join(', ')}` : 'Up to date');
                await load();
              } catch (err) {
                onError(err);
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? '…' : pending.length ? `Apply ${pending.length}` : 'Up to date'}
          </Btn>
        }
      >
        <table className="w-full">
          <tbody>
            {migrations.map((migration) => (
              <tr key={migration.name} className="border-b border-border/50 last:border-0">
                <td className="py-1.5 text-xs font-mono text-foreground">{migration.name}</td>
                <td className="py-1.5 text-right text-[11px] text-muted-foreground">
                  {migration.checksumMismatch ? (
                    <span className="text-red-500">MODIFIED</span>
                  ) : migration.applied ? (
                    new Date(migration.appliedAt!).toLocaleString()
                  ) : (
                    <span className="text-amber-500">pending</span>
                  )}
                </td>
              </tr>
            ))}
            {migrations.length === 0 && (
              <tr>
                <td className="py-2 text-xs text-muted-foreground">No migrations found.</td>
              </tr>
            )}
          </tbody>
        </table>
      </Section_>

      <Section_ title="Backup & restore" description="Run on the site server over SSH">
        <pre className="bg-background border border-border rounded p-2.5 text-[11px] font-mono text-foreground overflow-x-auto leading-relaxed">
{`./deploy/backup.sh backup --install   # back up now + nightly cron
./deploy/backup.sh list
./deploy/backup.sh verify <file>
./deploy/backup.sh restore <file>`}
        </pre>
        <p className="text-[11px] text-muted-foreground mt-2">
          Backups include the database <em>and</em> <code className="font-mono">deploy/.env</code> +
          certificates — the secrets cannot be recovered from a running container. Copy them off-box.
        </p>
      </Section_>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------

function Audit({ onError }: { onError: (e: unknown) => void }) {
  const [entries, setEntries] = useState<AuditEntry[]>([]);

  useEffect(() => {
    adminApi.audit(200).then(setEntries).catch(onError);
  }, [onError]);

  return (
    <Section_
      title="Audit log"
      description="Append-only. Failed authentication is recorded too — a run of those is what an intrusion looks like."
    >
      <div className="overflow-x-auto">
        <table className="w-full">
          <thead>
            <tr className="text-[10px] uppercase tracking-wider text-muted-foreground border-b border-border">
              <th className="text-left font-medium pb-1.5">Time</th>
              <th className="text-left font-medium pb-1.5">Actor</th>
              <th className="text-left font-medium pb-1.5">Action</th>
              <th className="text-left font-medium pb-1.5">Target</th>
              <th className="text-left font-medium pb-1.5">Source</th>
              <th className="text-right font-medium pb-1.5">Result</th>
            </tr>
          </thead>
          <tbody>
            {entries.length === 0 && (
              <tr>
                <td colSpan={6} className="py-4 text-center text-xs text-muted-foreground">
                  Nothing recorded yet.
                </td>
              </tr>
            )}
            {entries.map((entry) => (
              <tr key={entry.id} className="border-b border-border/50 last:border-0">
                <td className="py-1.5 text-[11px] text-muted-foreground whitespace-nowrap font-mono">
                  {new Date(entry.at).toLocaleString()}
                </td>
                <td className="py-1.5 text-[11px] text-foreground">{entry.actor}</td>
                <td className="py-1.5 text-[11px] font-mono text-foreground">{entry.action}</td>
                <td className="py-1.5 text-[11px] font-mono text-muted-foreground">
                  {entry.target || '—'}
                </td>
                <td className="py-1.5 text-[11px] font-mono text-muted-foreground">
                  {entry.source_ip || '—'}
                </td>
                <td className="py-1.5 text-right">
                  {entry.success ? (
                    <Status state="ok" label="ok" />
                  ) : (
                    <span title={entry.error}>
                      <Status state="error" label="failed" />
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Section_>
  );
}
