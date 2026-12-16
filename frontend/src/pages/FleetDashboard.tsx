// Admin-only cross-property health dashboard.
//
// Served by the fleet HUB instance. Each property's site server pushes its
// health outbound on a timer; this reads the aggregate. A site that has stopped
// reporting is shown as DOWN rather than as its last known state - a stale
// green is the most dangerous thing this page could display.
import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  DollarSign,
  Loader2,
  Lock,
  RefreshCw,
  Server,
  ShieldAlert,
  WifiOff,
} from 'lucide-react';
import {
  FleetAuthError,
  FleetSite,
  FleetSummary,
  HealthState,
  clearAdminKey,
  fleetApi,
  getAdminKey,
  setAdminKey,
} from '../lib/fleetApi';

const REFRESH_MS = 15000;

const STATE_STYLES: Record<HealthState, { badge: string; dot: string; label: string }> = {
  healthy: { badge: 'bg-success/10 text-success', dot: 'bg-success', label: 'Healthy' },
  degraded: { badge: 'bg-warning/10 text-warning', dot: 'bg-warning', label: 'Degraded' },
  down: { badge: 'bg-destructive/10 text-destructive', dot: 'bg-destructive', label: 'Down' },
  unknown: { badge: 'bg-muted text-muted-foreground', dot: 'bg-muted-foreground', label: 'Unknown' },
};

function money(cents?: number): string {
  return `$${((cents || 0) / 100).toFixed(2)}`;
}

function relativeTime(seconds?: number): string {
  if (seconds == null) return 'never';
  if (seconds < 60) return `${Math.round(seconds)}s ago`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)}h ago`;
  return `${Math.round(seconds / 86400)}d ago`;
}

export default function FleetDashboard() {
  const [authed, setAuthed] = useState(!!getAdminKey());
  const [keyInput, setKeyInput] = useState('');
  const [sites, setSites] = useState<FleetSite[]>([]);
  const [summary, setSummary] = useState<FleetSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!getAdminKey()) {
      return;
    }
    setLoading(true);
    try {
      const [s, sum] = await Promise.all([fleetApi.getSites(), fleetApi.getSummary()]);
      setSites(s);
      setSummary(sum);
      setError(null);
      setAuthed(true);
    } catch (err) {
      if (err instanceof FleetAuthError) {
        clearAdminKey();
        setAuthed(false);
        setError('Admin key was rejected.');
      } else {
        setError(err instanceof Error ? err.message : 'Failed to load fleet health');
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
    const timer = setInterval(load, REFRESH_MS);
    return () => clearInterval(timer);
  }, [load]);

  if (!authed) {
    return (
      <div className="max-w-md mx-auto mt-10">
        <div className="bg-card border border-border rounded-xl p-6">
          <div className="flex items-center gap-2 mb-2">
            <Lock className="h-5 w-5 text-primary" />
            <h1 className="text-lg font-semibold text-foreground">Fleet admin access</h1>
          </div>
          <p className="text-sm text-muted-foreground mb-4">
            This page shows health for every property. Enter the fleet admin key to continue.
          </p>

          <form
            onSubmit={(event) => {
              event.preventDefault();
              setAdminKey(keyInput.trim());
              setKeyInput('');
              load();
            }}
          >
            <input
              type="password"
              value={keyInput}
              onChange={(e) => setKeyInput(e.target.value)}
              placeholder="Fleet admin key"
              className="w-full px-3 py-2 border border-border rounded-lg bg-background text-foreground text-sm"
              autoFocus
            />
            <button
              type="submit"
              disabled={!keyInput.trim()}
              className="mt-3 w-full py-2 rounded-lg bg-primary text-primary-foreground font-medium disabled:opacity-40"
            >
              Unlock
            </button>
          </form>

          {error && <p className="text-sm text-destructive mt-3">{error}</p>}

          <p className="text-xs text-muted-foreground mt-4">
            The key is held for this browser session only and is never included in the build. The
            server refuses this data entirely unless <code className="font-mono">FLEET_ADMIN_KEY</code>{' '}
            is configured.
          </p>
        </div>
      </div>
    );
  }

  const problemSites = sites.filter((s) => s.monitored && s.state !== 'healthy');

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3">
        <div>
          <h1 className="text-xl font-semibold text-foreground">Fleet Health</h1>
          <p className="text-sm text-muted-foreground mt-1">
            Every property's site server, newest report first. Admin only.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={load}
            className="inline-flex items-center px-3 py-2 text-sm rounded-lg border border-border text-foreground hover:bg-accent"
          >
            {loading ? (
              <Loader2 className="h-4 w-4 mr-2 animate-spin" />
            ) : (
              <RefreshCw className="h-4 w-4 mr-2" />
            )}
            Refresh
          </button>
          <button
            onClick={() => {
              clearAdminKey();
              setAuthed(false);
            }}
            className="px-3 py-2 text-sm rounded-lg border border-border text-muted-foreground hover:bg-accent"
          >
            Lock
          </button>
        </div>
      </div>

      {error && (
        <div className="bg-destructive/10 border border-destructive/30 rounded-lg p-3 text-sm text-destructive">
          {error}
        </div>
      )}

      {summary && (
        <>
          <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-6 gap-4">
            <Card label="Properties" value={summary.sites_total} icon={Server} />
            <Card
              label="Healthy"
              value={summary.sites_healthy}
              icon={CheckCircle2}
              tone={summary.sites_healthy === summary.sites_total ? 'success' : 'default'}
            />
            <Card
              label="Degraded"
              value={summary.sites_degraded}
              icon={AlertTriangle}
              tone={summary.sites_degraded > 0 ? 'warning' : 'default'}
            />
            <Card
              label="Down"
              value={summary.sites_down}
              icon={WifiOff}
              tone={summary.sites_down > 0 ? 'destructive' : 'default'}
            />
            <Card label="Revenue today" value={money(summary.revenue_today_cents)} icon={DollarSign} tone="success" />
            <Card label="Cycles today" value={summary.cycles_today} icon={CheckCircle2} />
          </div>

          {/* Money-integrity problems are escalated above everything else. */}
          {(summary.ledger_drift_accounts > 0 || summary.unrefunded_stuck_vends > 0) && (
            <div className="bg-destructive/10 border border-destructive/30 rounded-xl p-4">
              <div className="flex items-start gap-2">
                <ShieldAlert className="h-5 w-5 text-destructive flex-shrink-0 mt-0.5" />
                <div>
                  <h3 className="text-sm font-semibold text-destructive">
                    Money integrity needs attention
                  </h3>
                  <ul className="text-sm text-foreground mt-1 space-y-0.5 list-disc list-inside">
                    {summary.ledger_drift_accounts > 0 && (
                      <li>
                        {summary.ledger_drift_accounts} account balance(s) disagree with the
                        transaction ledger
                      </li>
                    )}
                    {summary.unrefunded_stuck_vends > 0 && (
                      <li>
                        {summary.unrefunded_stuck_vends} customer payment(s) past their deadline
                        with no refund issued
                      </li>
                    )}
                  </ul>
                </div>
              </div>
            </div>
          )}

          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            <Card
              label="Controllers online"
              value={`${summary.controllers_online}/${summary.controllers_total}`}
              icon={Server}
              tone={summary.controllers_online < summary.controllers_total ? 'warning' : 'default'}
            />
            <Card label="Drums running" value={summary.drums_running} icon={RefreshCw} />
            <Card
              label="Failed vends today"
              value={summary.vends_failed_today}
              icon={AlertTriangle}
              tone={summary.vends_failed_today > 0 ? 'warning' : 'default'}
            />
            <Card
              label="Unspent credit"
              value={money(summary.outstanding_credit_cents)}
              icon={DollarSign}
              hint="liability across all sites"
            />
          </div>
        </>
      )}

      {problemSites.length > 0 && (
        <div className="bg-card border border-border rounded-xl p-4">
          <h3 className="text-sm font-semibold text-foreground mb-2">Needs attention</h3>
          <div className="space-y-2">
            {problemSites.map((site) => (
              <div key={site.site_id} className="text-sm">
                <span className="font-medium text-foreground">{site.name}</span>
                <ul className="list-disc list-inside text-muted-foreground ml-2">
                  {site.problems.map((problem, index) => (
                    <li key={index}>{problem}</li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="space-y-3">
        {sites.length === 0 && (
          <div className="bg-card border border-border rounded-xl p-8 text-center">
            <Server className="h-8 w-8 text-muted-foreground mx-auto mb-3" />
            <p className="text-foreground font-medium">No sites reporting yet</p>
            <p className="text-sm text-muted-foreground mt-1">
              A site appears here once its server pushes a health report. Check{' '}
              <code className="font-mono">FLEET_HUB_URL</code> and{' '}
              <code className="font-mono">FLEET_SITE_ID</code> on the site server.
            </p>
          </div>
        )}

        {sites.map((site) => {
          const style = STATE_STYLES[site.state];
          return (
            <div
              key={site.site_id}
              className={`bg-card border rounded-xl ${
                site.state === 'down' && site.monitored ? 'border-destructive/40' : 'border-border'
              }`}
            >
              <button
                onClick={() => setExpanded(expanded === site.site_id ? null : site.site_id)}
                className="w-full p-4 text-left flex items-start justify-between gap-3"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className={`w-2 h-2 rounded-full ${style.dot}`} />
                    <span className="text-sm font-semibold text-foreground">{site.name}</span>
                    <span className={`text-xs px-2 py-0.5 rounded-full ${style.badge}`}>
                      {style.label}
                    </span>
                    {!site.monitored && (
                      <span className="text-xs px-2 py-0.5 rounded-full bg-muted text-muted-foreground">
                        not monitored
                      </span>
                    )}
                    {site.stale && site.monitored && (
                      <span className="text-xs px-2 py-0.5 rounded-full bg-destructive/10 text-destructive">
                        stale report
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-muted-foreground font-mono mt-1">
                    {site.site_id}
                    {site.app_version ? ` · v${site.app_version}` : ''}
                  </p>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    Reported {relativeTime(site.seconds_since_report)} ·{' '}
                    {site.metrics.controllers_online ?? 0}/{site.metrics.controllers_total ?? 0}{' '}
                    controllers · {site.metrics.cycles_today ?? 0} cycles today ·{' '}
                    {money(site.metrics.revenue_today_cents)}
                  </p>
                </div>
                <span className="text-xs text-muted-foreground whitespace-nowrap">
                  {expanded === site.site_id ? 'Hide' : 'Details'}
                </span>
              </button>

              {expanded === site.site_id && (
                <div className="border-t border-border p-4 space-y-4">
                  {site.problems.length > 0 && (
                    <div>
                      <h4 className="text-xs font-semibold text-foreground uppercase tracking-wider mb-2">
                        Problems
                      </h4>
                      <ul className="text-sm text-destructive space-y-1 list-disc list-inside">
                        {site.problems.map((problem, index) => (
                          <li key={index}>{problem}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  <div>
                    <h4 className="text-xs font-semibold text-foreground uppercase tracking-wider mb-2">
                      Components
                    </h4>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      {site.components.map((component) => (
                        <div
                          key={component.name}
                          className="flex items-center justify-between text-xs p-2 rounded border border-border"
                        >
                          <span className="text-foreground font-mono">{component.name}</span>
                          <span className={`px-2 py-0.5 rounded-full ${STATE_STYLES[component.state].badge}`}>
                            {component.detail}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>

                  <div className="flex flex-wrap gap-2">
                    <button
                      onClick={async () => {
                        await fleetApi.setMonitored(site.site_id, !site.monitored);
                        load();
                      }}
                      className="px-3 py-1.5 text-xs rounded-lg border border-border hover:bg-accent text-foreground"
                    >
                      {site.monitored ? 'Stop monitoring' : 'Resume monitoring'}
                    </button>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function Card({
  label,
  value,
  icon: Icon,
  tone = 'default',
  hint,
}: {
  label: string;
  value: string | number;
  icon: any;
  tone?: 'default' | 'success' | 'warning' | 'destructive';
  hint?: string;
}) {
  const valueTone =
    tone === 'success'
      ? 'text-success'
      : tone === 'warning'
        ? 'text-warning'
        : tone === 'destructive'
          ? 'text-destructive'
          : 'text-foreground';

  return (
    <div className="bg-card border border-border rounded-xl p-4">
      <div className="flex items-start justify-between">
        <div className="min-w-0">
          <p className="text-xs text-muted-foreground">{label}</p>
          <p className={`text-2xl font-bold ${valueTone}`}>{value}</p>
          {hint && <p className="text-xs text-muted-foreground mt-0.5 truncate">{hint}</p>}
        </div>
        <Icon className="h-5 w-5 text-primary flex-shrink-0" />
      </div>
    </div>
  );
}
