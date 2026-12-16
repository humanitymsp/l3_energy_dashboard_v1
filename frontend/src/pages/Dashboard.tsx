// Portfolio overview.
//
// Structured as an inverted pyramid, because the question an operator opens
// this page with is "is anything wrong, and where?" - not "show me ten
// numbers":
//
//   1. Attention  - only real, actionable problems. Empty when all is well.
//   2. Today      - the few figures worth a glance.
//   3. Properties - a scannable table, one row per site, drill-down from there.
//
// All data is live from the local backend. Where a figure has no source yet it
// renders as "—" rather than a plausible-looking invention; a fabricated
// number on an operations screen is worse than a blank, because it looks
// authoritative and cannot be acted on.
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import {
  AlertTriangle,
  Building2,
  CheckCircle2,
  ChevronRight,
  Cpu,
  DollarSign,
  Droplet,
  Loader2,
  RefreshCw,
  Zap,
} from 'lucide-react';
import { platformApi } from '../lib/platformApi';
import { laundryApi } from '../lib/laundryApi';

const REFRESH_MS = 20000;

export default function Dashboard() {
  const properties = useQuery({
    queryKey: ['platform', 'properties'],
    queryFn: platformApi.properties,
    refetchInterval: REFRESH_MS,
  });

  const alerts = useQuery({
    queryKey: ['platform', 'alerts'],
    queryFn: () => platformApi.alerts('active', 25),
    refetchInterval: REFRESH_MS,
  });

  const laundry = useQuery({
    queryKey: ['platform', 'laundry-overview'],
    queryFn: () => laundryApi.getOverview(),
    refetchInterval: REFRESH_MS,
    retry: false,
  });

  const health = useQuery({
    queryKey: ['platform', 'health'],
    queryFn: platformApi.health,
    refetchInterval: REFRESH_MS,
  });

  if (properties.isLoading) {
    return (
      <div className="flex items-center justify-center py-20 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin mr-2" />
        Loading portfolio
      </div>
    );
  }

  const sites = properties.data ?? [];
  const activeAlerts = alerts.data ?? [];
  const laundryData = laundry.data;

  // Every item here is a real condition derived from live data, with a route
  // to the page where it can be dealt with.
  const attention: Array<{ severity: 'critical' | 'warn'; text: string; to: string }> = [];

  const critical = activeAlerts.filter((a) => a.severity === 'critical');
  if (critical.length) {
    attention.push({
      severity: 'critical',
      text: `${critical.length} critical alert${critical.length > 1 ? 's' : ''} unresolved`,
      to: '/alerts',
    });
  }
  const otherAlerts = activeAlerts.length - critical.length;
  if (otherAlerts > 0) {
    attention.push({
      severity: 'warn',
      text: `${otherAlerts} active alert${otherAlerts > 1 ? 's' : ''}`,
      to: '/alerts',
    });
  }

  if (health.data && health.data.database !== 'connected') {
    attention.push({ severity: 'critical', text: 'Database is unreachable', to: '/admin/platform' });
  }

  if (laundryData) {
    const offline = laundryData.machines_total - laundryData.machines_online;
    if (offline > 0) {
      attention.push({
        severity: 'critical',
        text: `${offline} laundry cabinet${offline > 1 ? 's' : ''} offline — cannot take payments`,
        to: '/laundry',
      });
    }
    if (laundryData.vends_failed_today > 0) {
      attention.push({
        severity: 'warn',
        text: `${laundryData.vends_failed_today} failed vend${laundryData.vends_failed_today > 1 ? 's' : ''} today`,
        to: '/laundry',
      });
    }
    if (laundryData.pockets_out_of_order > 0) {
      attention.push({
        severity: 'warn',
        text: `${laundryData.pockets_out_of_order} machine${laundryData.pockets_out_of_order > 1 ? 's' : ''} out of order`,
        to: '/laundry',
      });
    }
  }

  const totalUnits = sites.reduce((sum, p) => sum + (p.units_count || 0), 0);
  const occupied = sites.reduce((sum, p) => sum + (p.occupied_units || 0), 0);
  const devicesOnline = sites.reduce((sum, p) => sum + (p.devices_online || 0), 0);
  const devicesTotal = sites.reduce((sum, p) => sum + (p.devices_total || 0), 0);

  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-center justify-between gap-3">
        {/* The logo lives in the header; repeating it here was duplicate
            branding competing with the page title. */}
        <div className="min-w-0">
          <h1 className="text-xl font-semibold text-foreground">Portfolio Overview</h1>
          <p className="text-xs text-muted-foreground">
            {sites.length} propert{sites.length === 1 ? 'y' : 'ies'} · updates every 20s
          </p>
        </div>
        <button
          onClick={() => {
            properties.refetch();
            alerts.refetch();
            laundry.refetch();
            health.refetch();
          }}
          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs rounded border border-border text-foreground hover:bg-accent"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${properties.isFetching ? 'animate-spin' : ''}`} />
          Refresh
        </button>
      </header>

      {/* 1 — Attention */}
      <section
        className={`border rounded-md ${
          attention.length === 0
            ? 'border-emerald-500/30 bg-emerald-500/5'
            : attention.some((a) => a.severity === 'critical')
              ? 'border-red-500/30 bg-red-500/5'
              : 'border-amber-500/30 bg-amber-500/5'
        }`}
      >
        {attention.length === 0 ? (
          <div className="flex items-center gap-2 px-4 py-3">
            <CheckCircle2 className="h-4 w-4 text-emerald-500 flex-shrink-0" />
            <span className="text-sm text-foreground">
              No active alerts and all monitored equipment is reporting.
            </span>
          </div>
        ) : (
          <div className="divide-y divide-border/40">
            {attention.map((item, index) => (
              <Link
                key={index}
                to={item.to}
                className="flex items-center justify-between gap-3 px-4 py-2.5 hover:bg-accent/40 transition-colors"
              >
                <span className="flex items-center gap-2 min-w-0">
                  <span
                    className={`h-1.5 w-1.5 rounded-full flex-shrink-0 ${
                      item.severity === 'critical' ? 'bg-red-500' : 'bg-amber-500'
                    }`}
                  />
                  <span className="text-sm text-foreground">{item.text}</span>
                </span>
                <ChevronRight className="h-4 w-4 text-muted-foreground flex-shrink-0" />
              </Link>
            ))}
          </div>
        )}
      </section>

      {/* 2 — Today */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Metric
          icon={Building2}
          label="Units"
          value={totalUnits > 0 ? String(totalUnits) : '—'}
          sub={totalUnits > 0 ? `${occupied} occupied` : 'no units recorded'}
        />
        <Metric
          icon={Cpu}
          label="Devices online"
          value={devicesTotal > 0 ? `${devicesOnline}/${devicesTotal}` : '—'}
          sub={devicesTotal > 0 ? 'metering + laundry' : 'none registered'}
          tone={devicesTotal > 0 && devicesOnline < devicesTotal ? 'warn' : 'default'}
        />
        <Metric
          icon={DollarSign}
          label="Laundry today"
          value={laundryData ? `$${laundryData.revenue_today.toFixed(2)}` : '—'}
          sub={laundryData ? `${laundryData.cycles_today} cycles` : 'unavailable'}
          tone="good"
        />
        <Metric
          icon={AlertTriangle}
          label="Active alerts"
          value={String(activeAlerts.length)}
          sub={critical.length ? `${critical.length} critical` : 'none critical'}
          tone={activeAlerts.length > 0 ? 'warn' : 'default'}
        />
      </div>

      {/* 3 — Properties */}
      <section className="border border-border rounded-md bg-card">
        <header className="flex items-center justify-between px-4 py-2.5 border-b border-border">
          <h2 className="text-[13px] font-semibold text-foreground">Properties</h2>
          <span className="text-xs text-muted-foreground">{sites.length}</span>
        </header>

        {sites.length === 0 ? (
          <div className="px-4 py-10 text-center">
            <Building2 className="h-7 w-7 text-muted-foreground mx-auto mb-2" />
            <p className="text-sm text-foreground">No properties yet</p>
            <p className="text-xs text-muted-foreground mt-1">
              Provision one from{' '}
              <Link to="/laundry" className="text-primary hover:underline">
                Laundry → Add location
              </Link>
              , or add it through the API.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr className="text-[10px] uppercase tracking-wider text-muted-foreground border-b border-border">
                  <th className="text-left font-medium px-4 py-1.5">Property</th>
                  <th className="text-right font-medium px-3 py-1.5">Units</th>
                  <th className="text-right font-medium px-3 py-1.5">Occupied</th>
                  <th className="text-right font-medium px-3 py-1.5">Devices</th>
                  <th className="text-right font-medium px-3 py-1.5">Electricity</th>
                  <th className="text-right font-medium px-3 py-1.5">Water</th>
                  <th className="text-right font-medium px-4 py-1.5">Alerts</th>
                </tr>
              </thead>
              <tbody>
                {sites.map((property) => (
                  <tr key={property.id} className="border-b border-border/50 last:border-0 hover:bg-accent/30">
                    <td className="px-4 py-2">
                      <Link to={`/properties/${property.id}`} className="group">
                        <div className="text-sm text-foreground group-hover:text-primary">
                          {property.name}
                        </div>
                        <div className="text-[11px] text-muted-foreground truncate max-w-xs">
                          {property.address || property.id}
                        </div>
                      </Link>
                    </td>
                    <td className="px-3 py-2 text-right text-sm font-mono text-foreground">
                      {property.units_count || '—'}
                    </td>
                    <td className="px-3 py-2 text-right text-sm font-mono text-muted-foreground">
                      {property.units_count
                        ? `${Math.round((property.occupied_units / property.units_count) * 100)}%`
                        : '—'}
                    </td>
                    <td className="px-3 py-2 text-right text-sm font-mono">
                      {property.devices_total ? (
                        <span
                          className={
                            property.devices_online < property.devices_total
                              ? 'text-amber-500'
                              : 'text-foreground'
                          }
                        >
                          {property.devices_online}/{property.devices_total}
                        </span>
                      ) : (
                        <span className="text-muted-foreground">—</span>
                      )}
                    </td>
                    <td className="px-3 py-2 text-right text-sm font-mono text-muted-foreground">
                      {property.total_electric_kwh
                        ? `${Math.round(property.total_electric_kwh)} kWh`
                        : '—'}
                    </td>
                    <td className="px-3 py-2 text-right text-sm font-mono text-muted-foreground">
                      {property.total_water_gallons
                        ? `${Math.round(property.total_water_gallons)} gal`
                        : '—'}
                    </td>
                    <td className="px-4 py-2 text-right">
                      {property.active_alerts > 0 ? (
                        <span className="text-xs px-1.5 py-0.5 rounded bg-red-500/10 text-red-500 font-medium">
                          {property.active_alerts}
                        </span>
                      ) : (
                        <span className="text-xs text-muted-foreground">0</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {sites.length > 0 && totalUnits === 0 && (
          <div className="px-4 py-2.5 border-t border-border text-[11px] text-muted-foreground">
            Unit and meter data will populate once in-unit devices are commissioned. Laundry data
            is live now.
          </div>
        )}
      </section>

      {/* Recent alerts, only when there are any */}
      {activeAlerts.length > 0 && (
        <section className="border border-border rounded-md bg-card">
          <header className="flex items-center justify-between px-4 py-2.5 border-b border-border">
            <h2 className="text-[13px] font-semibold text-foreground">Recent alerts</h2>
            <Link to="/alerts" className="text-xs text-primary hover:underline">
              View all
            </Link>
          </header>
          <div className="divide-y divide-border/50">
            {activeAlerts.slice(0, 6).map((alert) => (
              <div key={alert.id} className="px-4 py-2.5 flex items-start gap-3">
                <span
                  className={`h-1.5 w-1.5 rounded-full mt-1.5 flex-shrink-0 ${
                    alert.severity === 'critical'
                      ? 'bg-red-500'
                      : alert.severity === 'high'
                        ? 'bg-amber-500'
                        : 'bg-slate-400'
                  }`}
                />
                <div className="min-w-0 flex-1">
                  <div className="text-sm text-foreground">{alert.title}</div>
                  <div className="text-[11px] text-muted-foreground">
                    {[alert.property_name, alert.building_name, alert.unit_number]
                      .filter(Boolean)
                      .join(' · ')}
                  </div>
                </div>
                <span className="text-[11px] text-muted-foreground whitespace-nowrap">
                  {new Date(alert.created_at).toLocaleTimeString()}
                </span>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

function Metric({
  icon: Icon,
  label,
  value,
  sub,
  tone = 'default',
}: {
  icon: any;
  label: string;
  value: string;
  sub: string;
  tone?: 'default' | 'good' | 'warn';
}) {
  const valueTone =
    tone === 'good' ? 'text-emerald-500' : tone === 'warn' ? 'text-amber-500' : 'text-foreground';

  return (
    <div className="border border-border rounded-md bg-card px-3 py-2.5">
      <div className="flex items-center justify-between">
        <span className="text-[11px] text-muted-foreground">{label}</span>
        <Icon className="h-3.5 w-3.5 text-muted-foreground" />
      </div>
      <div className={`text-xl font-semibold mt-0.5 ${valueTone}`}>{value}</div>
      <div className="text-[11px] text-muted-foreground truncate">{sub}</div>
    </div>
  );
}
