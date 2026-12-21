import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Cpu,
  DollarSign,
  Loader2,
  MapPin,
  QrCode,
  RefreshCw,
  Zap,
} from 'lucide-react';
import {
  ControllerDetail,
  CycleRecord,
  LaundryController,
  LaundryDrum,
  LaundryOverview,
  ProvisionReport,
  SiteTemplate,
  VendRecord,
  commissioningApi,
  laundryApi,
} from '../lib/laundryApi';
import Commissioning from '../components/Commissioning';

type Tab = 'machines' | 'controllers' | 'activity' | 'locations';

const REFRESH_MS = 5000;

function StatusPill({ status }: { status: string }) {
  const styles: Record<string, string> = {
    running: 'bg-success/10 text-success',
    available: 'bg-success/10 text-success',
    idle: 'bg-muted text-muted-foreground',
    offline: 'bg-destructive/10 text-destructive',
    out_of_order: 'bg-destructive/10 text-destructive',
    online: 'bg-success/10 text-success',
    never_seen: 'bg-muted text-muted-foreground',
    no_controller: 'bg-warning/10 text-warning',
    started: 'bg-success/10 text-success',
    acked: 'bg-primary/10 text-primary',
    dispatched: 'bg-primary/10 text-primary',
    pending: 'bg-muted text-muted-foreground',
    failed: 'bg-destructive/10 text-destructive',
    expired: 'bg-destructive/10 text-destructive',
    refunded: 'bg-warning/10 text-warning',
  };

  return (
    <span
      className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium whitespace-nowrap ${
        styles[status] || 'bg-muted text-muted-foreground'
      }`}
    >
      {status.replace(/_/g, ' ')}
    </span>
  );
}

function Kpi({
  label,
  value,
  icon: Icon,
  tone = 'default',
  hint,
}: {
  label: string;
  value: string | number;
  icon: any;
  tone?: 'default' | 'success' | 'warning';
  hint?: string;
}) {
  const valueTone =
    tone === 'success' ? 'text-success' : tone === 'warning' ? 'text-warning' : 'text-foreground';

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

export default function LaundryOps() {
  const [tab, setTab] = useState<Tab>('machines');
  const [overview, setOverview] = useState<LaundryOverview | null>(null);
  const [drums, setDrums] = useState<LaundryDrum[]>([]);
  const [controllers, setControllers] = useState<LaundryController[]>([]);
  const [vends, setVends] = useState<VendRecord[]>([]);
  const [cycles, setCycles] = useState<CycleRecord[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyDrum, setBusyDrum] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [o, m, c, v, cy] = await Promise.all([
        laundryApi.getOverview(),
        laundryApi.getMachines(),
        laundryApi.getControllers(),
        laundryApi.getVends(25),
        laundryApi.getCycles(25),
      ]);
      setOverview(o);
      setDrums(m);
      setControllers(c);
      setVends(v);
      setCycles(cy);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load laundry data');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
    const timer = setInterval(load, REFRESH_MS);
    return () => clearInterval(timer);
  }, [load]);

  async function handleTestVend(drum: LaundryDrum) {
    setBusyDrum(drum.id);
    setNotice(null);
    try {
      await laundryApi.testVend(drum.machine_id, drum.id);
      setNotice(
        drum.independent_pocket_vend
          ? `Vend sent to ${drum.id} (relay ${drum.effective_relay_channel}).`
          : `Vend sent to ${drum.machine_id} (relay ${drum.effective_relay_channel}). Shared coin input: whichever drum is started will consume the credit.`
      );
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Vend failed');
    } finally {
      setBusyDrum(null);
    }
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center py-20 text-muted-foreground">
        <Loader2 className="h-5 w-5 animate-spin mr-2" />
        Loading laundry data...
      </div>
    );
  }

  const unclaimed = controllers.filter((c) => !c.claimed);

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3">
        <div>
          <h1 className="text-xl font-semibold text-foreground">Smart Laundry</h1>
          <p className="text-sm text-muted-foreground mt-1">
            QR payment, vend authorization and cycle tracking across all locations
          </p>
        </div>
        <div className="flex items-center gap-2">
          <a
            href="/laundry/labels"
            className="inline-flex items-center px-3 py-2 text-sm rounded-lg border border-border text-foreground hover:bg-accent"
          >
            <QrCode className="h-4 w-4 mr-2" />
            Print labels
          </a>
          <button
            onClick={load}
            className="inline-flex items-center px-3 py-2 text-sm rounded-lg border border-border text-foreground hover:bg-accent"
          >
            <RefreshCw className="h-4 w-4 mr-2" />
            Refresh
          </button>
        </div>
      </div>

      {error && (
        <div className="bg-destructive/10 border border-destructive/30 rounded-lg p-3 text-sm text-destructive flex items-start gap-2">
          <AlertTriangle className="h-4 w-4 mt-0.5 flex-shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {notice && (
        <div className="bg-primary/10 border border-primary/30 rounded-lg p-3 text-sm text-foreground flex items-start gap-2">
          <CheckCircle2 className="h-4 w-4 mt-0.5 flex-shrink-0 text-primary" />
          <span>{notice}</span>
        </div>
      )}

      {/* Attention first: the page should answer "is anything wrong?" before
          it shows any figures. Silent when there is nothing to act on. */}
      {overview && (() => {
        const issues: string[] = [];
        const offline = overview.machines_total - overview.machines_online;
        if (offline > 0) {
          issues.push(`${offline} cabinet${offline > 1 ? 's' : ''} offline — cannot take payments`);
        }
        if (overview.vends_failed_today > 0) {
          issues.push(`${overview.vends_failed_today} failed vend${overview.vends_failed_today > 1 ? 's' : ''} today`);
        }
        if (overview.pockets_out_of_order > 0) {
          issues.push(`${overview.pockets_out_of_order} machine${overview.pockets_out_of_order > 1 ? 's' : ''} out of order`);
        }
        if (unclaimed.length > 0) {
          issues.push(`${unclaimed.length} controller${unclaimed.length > 1 ? 's' : ''} awaiting assignment`);
        }

        return (
          <div
            className={`border rounded-md ${
              issues.length === 0
                ? 'border-emerald-500/30 bg-emerald-500/5'
                : offline > 0
                  ? 'border-red-500/30 bg-red-500/5'
                  : 'border-amber-500/30 bg-amber-500/5'
            }`}
          >
            {issues.length === 0 ? (
              <div className="flex items-center gap-2 px-4 py-2.5">
                <CheckCircle2 className="h-4 w-4 text-emerald-500 flex-shrink-0" />
                <span className="text-sm text-foreground">
                  All {overview.machines_total} cabinets online and accepting payments.
                </span>
              </div>
            ) : (
              <ul className="divide-y divide-border/40">
                {issues.map((issue, index) => (
                  <li key={index} className="flex items-center gap-2 px-4 py-2">
                    <span
                      className={`h-1.5 w-1.5 rounded-full flex-shrink-0 ${
                        offline > 0 ? 'bg-red-500' : 'bg-amber-500'
                      }`}
                    />
                    <span className="text-sm text-foreground">{issue}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        );
      })()}

      {overview && (
        <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
          <Kpi label="Revenue today" value={`$${overview.revenue_today.toFixed(2)}`} icon={DollarSign} tone="success" />
          <Kpi label="Cycles today" value={overview.cycles_today} icon={Activity} />
          <Kpi label="Running now" value={overview.pockets_running} icon={Zap} />
          <Kpi
            label="Cabinets online"
            value={`${overview.machines_online}/${overview.machines_total}`}
            icon={Cpu}
            tone={overview.machines_online < overview.machines_total ? 'warning' : 'default'}
          />
          <Kpi
            label="Vend success"
            value={overview.vend_success_rate === null ? '—' : `${overview.vend_success_rate}%`}
            icon={CheckCircle2}
            hint={`${overview.vends_failed_today} failed today`}
            tone={overview.vends_failed_today > 0 ? 'warning' : 'default'}
          />
          <Kpi
            label="Unspent credit"
            value={`$${overview.outstanding_balance.toFixed(2)}`}
            icon={DollarSign}
            hint="liability, not revenue"
          />
        </div>
      )}

      <div className="flex gap-1 border-b border-border overflow-x-auto">
        {(
          [
            ['machines', 'Machines'],
            ['controllers', 'Controllers'],
            ['activity', 'Activity'],
            ['locations', 'Add location'],
          ] as Array<[Tab, string]>
        ).map(([key, label]) => (
          <button
            key={key}
            onClick={() => setTab(key)}
            className={`px-4 py-2 text-sm font-medium border-b-2 -mb-px whitespace-nowrap transition-colors ${
              tab === key
                ? 'border-primary text-primary'
                : 'border-transparent text-muted-foreground hover:text-foreground'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === 'machines' && (
        <MachinesTab drums={drums} busyDrum={busyDrum} onTestVend={handleTestVend} />
      )}
      {tab === 'controllers' && <ControllersTab controllers={controllers} onChanged={load} />}
      {tab === 'activity' && <ActivityTab vends={vends} cycles={cycles} />}
      {tab === 'locations' && <LocationsTab onProvisioned={load} />}
    </div>
  );
}

function MachinesTab({
  drums,
  busyDrum,
  onTestVend,
}: {
  drums: LaundryDrum[];
  busyDrum: string | null;
  onTestVend: (drum: LaundryDrum) => void;
}) {
  const [filter, setFilter] = useState('');
  const [only, setOnly] = useState<'all' | 'running' | 'idle' | 'problem'>('all');

  if (drums.length === 0) {
    return (
      <div className="bg-card border border-border rounded-xl p-8 text-center">
        <QrCode className="h-8 w-8 text-muted-foreground mx-auto mb-3" />
        <p className="text-foreground font-medium">No machines yet</p>
        <p className="text-sm text-muted-foreground mt-1">
          Use the "Add location" tab to provision a site from a template.
        </p>
      </div>
    );
  }

  // Filter before grouping, so a cabinet only appears if one of its drums
  // matches - otherwise filtering by "running" still shows idle cabinets.
  const needle = filter.trim().toLowerCase();
  const matching = drums.filter((drum) => {
    if (needle) {
      const haystack = `${drum.machine_name} ${drum.qr_code ?? ''} ${drum.id} ${drum.location ?? ''}`;
      if (!haystack.toLowerCase().includes(needle)) return false;
    }
    if (only === 'running') return drum.is_running;
    if (only === 'idle') return !drum.is_running && drum.status === 'idle';
    if (only === 'problem') return drum.status === 'offline' || drum.status === 'out_of_order';
    return true;
  });

  // Group drums by cabinet, because a stack is one physical unit.
  const cabinets = new Map<string, LaundryDrum[]>();
  for (const drum of matching) {
    const existing = cabinets.get(drum.machine_id) || [];
    existing.push(drum);
    cabinets.set(drum.machine_id, existing);
  }

  const counts = {
    all: drums.length,
    running: drums.filter((d) => d.is_running).length,
    idle: drums.filter((d) => !d.is_running && d.status === 'idle').length,
    problem: drums.filter((d) => d.status === 'offline' || d.status === 'out_of_order').length,
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <input
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="Find a machine, QR code or location…"
          className="flex-1 min-w-[12rem] px-2.5 py-1.5 border border-border rounded bg-background text-foreground text-xs"
        />
        <div className="flex gap-1">
          {(['all', 'running', 'idle', 'problem'] as const).map((key) => (
            <button
              key={key}
              onClick={() => setOnly(key)}
              className={`px-2.5 py-1.5 text-xs rounded border transition-colors ${
                only === key
                  ? 'border-primary bg-primary/10 text-primary font-medium'
                  : 'border-border text-muted-foreground hover:bg-accent'
              }`}
            >
              {key === 'problem' ? 'Needs attention' : key[0].toUpperCase() + key.slice(1)}
              <span className="ml-1 opacity-60">{counts[key]}</span>
            </button>
          ))}
        </div>
      </div>

      {cabinets.size === 0 ? (
        <div className="border border-border rounded-md bg-card p-8 text-center">
          <p className="text-sm text-foreground">No machines match</p>
          <p className="text-xs text-muted-foreground mt-1">Adjust the filter or search term.</p>
        </div>
      ) : (
    <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
      {[...cabinets.entries()].map(([machineId, pockets]) => {
        const first = pockets[0];
        const shared = !first.independent_pocket_vend;

        return (
          <div key={machineId} className="bg-card border border-border rounded-xl p-4">
            <div className="flex items-start justify-between mb-3">
              <div className="min-w-0">
                <h3 className="text-sm font-semibold text-foreground">{first.machine_name}</h3>
                <p className="text-xs text-muted-foreground truncate">{first.location}</p>
                <p className="text-xs text-muted-foreground font-mono mt-0.5">{first.model}</p>
              </div>
              <StatusPill status={first.connectivity_status} />
            </div>

            {shared && (
              <div className="mb-3 px-2 py-1.5 bg-muted/50 rounded text-xs text-muted-foreground">
                Shared coin input — relay {first.effective_relay_channel ?? '—'} authorizes the
                cabinet; the customer selects the drum.
              </div>
            )}

            <div className="space-y-2">
              {pockets.map((drum) => (
                <div
                  key={drum.id}
                  className="flex items-center justify-between gap-2 p-2 rounded-lg border border-border"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-medium text-foreground capitalize">
                        {drum.pocket_type}
                      </span>
                      <StatusPill status={drum.status} />
                    </div>
                    <p className="text-xs text-muted-foreground font-mono truncate">
                      {drum.qr_code || drum.id}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      ${drum.vend_price.toFixed(2)} · {drum.cycles_today} today · $
                      {drum.revenue_today.toFixed(2)}
                      {drum.feedback_input_channel ? ` · DI${drum.feedback_input_channel}` : ''}
                    </p>
                  </div>
                  <button
                    onClick={() => onTestVend(drum)}
                    disabled={busyDrum === drum.id || drum.connectivity_status !== 'online'}
                    title={
                      drum.connectivity_status !== 'online'
                        ? 'Controller is offline'
                        : 'Send a free test vend (no charge)'
                    }
                    className="px-2.5 py-1.5 text-xs rounded-lg bg-primary text-primary-foreground hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap"
                  >
                    {busyDrum === drum.id ? '...' : 'Test vend'}
                  </button>
                </div>
              ))}
            </div>

            {first.qr_code && (
              <a
                href={`/machine/${pockets[0].qr_code}`}
                target="_blank"
                rel="noreferrer"
                className="mt-3 inline-flex items-center text-xs text-primary hover:underline"
              >
                <QrCode className="h-3 w-3 mr-1" />
                Open customer page
              </a>
            )}
          </div>
        );
      })}
        </div>
      )}
    </div>
  );
}

function ControllersTab({
  controllers,
  onChanged,
}: {
  controllers: LaundryController[];
  onChanged: () => void;
}) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const [detail, setDetail] = useState<ControllerDetail | null>(null);

  async function toggle(externalId: string) {
    if (expanded === externalId) {
      setExpanded(null);
      setDetail(null);
      return;
    }
    setExpanded(externalId);
    setDetail(await laundryApi.getController(externalId));
  }

  async function setProvisioned(externalId: string, provisioned: boolean) {
    await laundryApi.updateController(externalId, { provisioned });
    onChanged();
    if (expanded === externalId) {
      setDetail(await laundryApi.getController(externalId));
    }
  }

  if (controllers.length === 0) {
    return (
      <div className="bg-card border border-border rounded-xl p-8 text-center">
        <Cpu className="h-8 w-8 text-muted-foreground mx-auto mb-3" />
        <p className="text-foreground font-medium">No controllers registered</p>
        <p className="text-sm text-muted-foreground mt-1">
          A board publishing to <code className="font-mono">laundry/&lt;id&gt;/register</code> will
          appear here automatically.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {controllers.map((controller) => (
        <div key={controller.external_id} className="bg-card border border-border rounded-xl">
          <button
            onClick={() => toggle(controller.external_id)}
            className="w-full p-4 text-left flex items-start justify-between gap-3"
          >
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-sm font-semibold text-foreground">{controller.name}</span>
                <StatusPill status={controller.connectivity_status} />
                {!controller.claimed && <StatusPill status="no_controller" />}
                {controller.claimed && !controller.provisioned && (
                  <span className="text-xs px-2 py-0.5 rounded-full bg-warning/10 text-warning">
                    not provisioned
                  </span>
                )}
              </div>
              <p className="text-xs text-muted-foreground font-mono mt-1">
                {controller.mqtt_client_id}
                {controller.firmware_version ? ` · fw ${controller.firmware_version}` : ''}
                {controller.ip_address ? ` · ${controller.ip_address}` : ''}
              </p>
              <p className="text-xs text-muted-foreground mt-0.5">
                {controller.property_name || 'Unassigned'} · {controller.relay_count} relays ·{' '}
                {controller.input_count} inputs · {controller.machines} cabinets
              </p>
            </div>
            <span className="text-xs text-muted-foreground whitespace-nowrap">
              {expanded === controller.external_id ? 'Hide' : 'Channels'}
            </span>
          </button>

          {expanded === controller.external_id && detail && (
            <div className="border-t border-border p-4 space-y-4">
              <div className="flex flex-wrap gap-2">
                <button
                  onClick={() => setProvisioned(controller.external_id, !controller.provisioned)}
                  className="px-3 py-1.5 text-xs rounded-lg border border-border hover:bg-accent text-foreground"
                >
                  {controller.provisioned ? 'Mark NOT provisioned' : 'Mark provisioned (wiring verified)'}
                </button>
              </div>

              {!controller.provisioned && (
                <p className="text-xs text-warning">
                  Vends are refused until the channel map is confirmed against the real wiring.
                </p>
              )}

              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                <div>
                  <h4 className="text-xs font-semibold text-foreground uppercase tracking-wider mb-2">
                    Relay outputs
                  </h4>
                  <div className="space-y-1">
                    {detail.relay_map.map((entry) => (
                      <div
                        key={entry.relay}
                        className="flex items-center justify-between text-xs p-2 rounded border border-border"
                      >
                        <span className="font-mono text-muted-foreground">RO{entry.relay}</span>
                        {entry.assigned_to ? (
                          <span className="text-foreground font-mono truncate ml-2">
                            {entry.assigned_to.qr_code || entry.assigned_to.id}
                            {entry.assigned_to.note ? ` (${entry.assigned_to.note})` : ''}
                          </span>
                        ) : (
                          <span className="text-muted-foreground">unassigned</span>
                        )}
                      </div>
                    ))}
                  </div>
                </div>

                <div>
                  <h4 className="text-xs font-semibold text-foreground uppercase tracking-wider mb-2">
                    Digital inputs (cycle feedback)
                  </h4>
                  <div className="space-y-1">
                    {detail.input_map.map((entry) => (
                      <div
                        key={entry.input}
                        className="flex items-center justify-between text-xs p-2 rounded border border-border"
                      >
                        <span className="font-mono text-muted-foreground">DI{entry.input}</span>
                        {entry.assigned_to ? (
                          <span className="text-foreground font-mono truncate ml-2">
                            {entry.assigned_to.qr_code || entry.assigned_to.id}
                          </span>
                        ) : (
                          <span className="text-muted-foreground">unassigned</span>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

function ActivityTab({ vends, cycles }: { vends: VendRecord[]; cycles: CycleRecord[] }) {
  return (
    <div className="space-y-6">
      <div className="bg-card border border-border rounded-xl overflow-hidden">
        <div className="p-4 border-b border-border">
          <h3 className="text-sm font-semibold text-foreground">Vend authorizations</h3>
          <p className="text-xs text-muted-foreground mt-0.5">
            Payment authorized → vend authorized → cycle started. "Re-attributed" means the
            customer ran the other drum on a shared coin input.
          </p>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-muted/50 text-xs text-muted-foreground">
              <tr>
                <th className="text-left p-3 font-medium">Status</th>
                <th className="text-left p-3 font-medium">Cabinet</th>
                <th className="text-left p-3 font-medium">Paid for</th>
                <th className="text-left p-3 font-medium">Actually ran</th>
                <th className="text-right p-3 font-medium">Amount</th>
                <th className="text-right p-3 font-medium">Pulses</th>
                <th className="text-left p-3 font-medium">When</th>
              </tr>
            </thead>
            <tbody>
              {vends.length === 0 && (
                <tr>
                  <td colSpan={7} className="p-6 text-center text-muted-foreground">
                    No vends yet.
                  </td>
                </tr>
              )}
              {vends.map((vend) => (
                <tr key={vend.id} className="border-t border-border">
                  <td className="p-3">
                    <StatusPill status={vend.status} />
                    {vend.failure_reason && (
                      <p className="text-xs text-muted-foreground mt-1 max-w-xs">
                        {vend.failure_reason}
                      </p>
                    )}
                  </td>
                  <td className="p-3 font-mono text-xs text-foreground">{vend.machine_id}</td>
                  <td className="p-3 text-xs text-muted-foreground">
                    {vend.intended_pocket_type || '—'}
                  </td>
                  <td className="p-3 text-xs">
                    <span className="text-foreground">{vend.attributed_pocket_type || '—'}</span>
                    {vend.reattributed && (
                      <span className="ml-2 text-xs px-1.5 py-0.5 rounded bg-warning/10 text-warning">
                        re-attributed
                      </span>
                    )}
                  </td>
                  <td className="p-3 text-right text-foreground">${vend.amount.toFixed(2)}</td>
                  <td className="p-3 text-right text-muted-foreground text-xs">
                    {vend.pulses_delivered ?? '—'}/{vend.pulses_required}
                  </td>
                  <td className="p-3 text-xs text-muted-foreground whitespace-nowrap">
                    {new Date(vend.created_at).toLocaleTimeString()}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="bg-card border border-border rounded-xl overflow-hidden">
        <div className="p-4 border-b border-border">
          <h3 className="text-sm font-semibold text-foreground">Cycles</h3>
          <p className="text-xs text-muted-foreground mt-0.5">
            Cycles with source "power_monitor" started without one of our vends — i.e. a coin user.
          </p>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-muted/50 text-xs text-muted-foreground">
              <tr>
                <th className="text-left p-3 font-medium">Drum</th>
                <th className="text-left p-3 font-medium">Status</th>
                <th className="text-left p-3 font-medium">Source</th>
                <th className="text-right p-3 font-medium">Duration</th>
                <th className="text-right p-3 font-medium">Revenue</th>
                <th className="text-left p-3 font-medium">Started</th>
              </tr>
            </thead>
            <tbody>
              {cycles.length === 0 && (
                <tr>
                  <td colSpan={6} className="p-6 text-center text-muted-foreground">
                    No cycles yet.
                  </td>
                </tr>
              )}
              {cycles.map((cycle) => (
                <tr key={cycle.id} className="border-t border-border">
                  <td className="p-3 font-mono text-xs text-foreground">{cycle.pocket_id}</td>
                  <td className="p-3">
                    <StatusPill status={cycle.status === 'active' ? 'running' : 'idle'} />
                  </td>
                  <td className="p-3 text-xs text-muted-foreground">{cycle.source}</td>
                  <td className="p-3 text-right text-xs text-muted-foreground">
                    {cycle.duration_minutes != null ? `${cycle.duration_minutes}m` : 'running'}
                  </td>
                  <td className="p-3 text-right text-foreground">${cycle.revenue.toFixed(2)}</td>
                  <td className="p-3 text-xs text-muted-foreground whitespace-nowrap">
                    {new Date(cycle.started_at).toLocaleTimeString()}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

function LocationsTab({ onProvisioned }: { onProvisioned: () => void }) {
  const [templates, setTemplates] = useState<SiteTemplate[]>([]);
  const [form, setForm] = useState({
    template_id: 'sabin-standard',
    site_code: '',
    property_id: '',
    property_name: '',
    city: '',
    state: '',
    building_name: '',
    stack_count: 16,
  });
  // Identifiers are derived from the property name until someone edits them
  // by hand. Asking an operator to invent a machine identifier is asking for
  // a typo that ends up printed on 32 labels.
  const [idsTouched, setIdsTouched] = useState(false);

  function setPropertyName(name: string) {
    const slug = name
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .split('-')
      .filter(Boolean)[0] || '';
    setForm((prev) => ({
      ...prev,
      property_name: name,
      ...(idsTouched ? {} : { site_code: slug, property_id: slug ? `PROP-${slug}` : '' }),
    }));
  }
  const [preview, setPreview] = useState<ProvisionReport | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<ProvisionReport | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [sites, setSites] = useState<
    Array<{ externalId: string; name: string; complete: number; total: number; nextAction: string }>
  >([]);

  useEffect(() => {
    laundryApi.getTemplates().then(setTemplates).catch(() => setTemplates([]));
    commissioningApi
      .list()
      .then((r: { sites: typeof sites }) => setSites(r.sites))
      .catch(() => setSites([]));
  }, [result]);

  const template = templates.find((t) => t.id === form.template_id);

  // The backend already works out how many cabinets one controller can serve
  // and WHY it is limited (digital inputs, not relays - per-drum feedback needs
  // two inputs per cabinet, so an 8-input board covers four cabinets even
  // though its relays could drive eight). Reuse that rather than recomputing
  // it here, where the two could drift apart.
  const cabinetsPerController = template?.capacity.capacity ?? 4;
  const limitedBy = template?.capacity.limitedBy ?? 'digital inputs';
  const controllersNeeded = Math.max(1, Math.ceil((form.stack_count || 0) / cabinetsPerController));
  const drums = (form.stack_count || 0) * 2;

  async function run(dryRun: boolean) {
    setSubmitting(true);
    setError(null);
    try {
      const report = await laundryApi.provision({ ...form, dry_run: dryRun });
      if (dryRun) {
        setPreview(report);
        setResult(null);
      } else {
        setResult(report);
        setPreview(null);
        onProvisioned();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Provisioning failed');
    } finally {
      setSubmitting(false);
    }
  }

  const report = result || preview;

  return (
    <div className="space-y-4">
      {/* Existing sites first: the common case is checking on a turn-up in
          progress, not starting a new one. */}
      {sites.length > 0 && (
        <div className="space-y-3">
          {sites.map((site) => (
            <div key={site.externalId}>
              <div className="flex items-baseline justify-between gap-3 mb-1.5">
                <h3 className="text-sm font-medium text-foreground">{site.name}</h3>
                <span className="text-[11px] font-mono text-muted-foreground">
                  {site.externalId}
                </span>
              </div>
              <Commissioning propertyExternalId={site.externalId} />
            </div>
          ))}
        </div>
      )}

      <div className="bg-card border border-border rounded-xl p-5">
        <h3 className="text-sm font-semibold text-foreground mb-1 flex items-center gap-2">
          <MapPin className="h-4 w-4 text-primary" />
          Turn up a new location
        </h3>
        <p className="text-xs text-muted-foreground mb-4">
          Creates the property, controllers, cabinets, drums, QR identifiers and the full channel
          map from a template — so every site is configured identically.
        </p>

        {/* Shown live as the cabinet count changes, because this is what
            decides the hardware order - and the input constraint is not
            obvious from the board's spec sheet. */}
        {form.stack_count > 0 && (
          <div className="mb-4 border border-border rounded-md bg-muted/30 px-3 py-2.5">
            <div className="text-[11px] uppercase tracking-wider text-muted-foreground mb-1.5">
              This will create
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-sm">
              <div>
                <div className="font-semibold text-foreground">{form.stack_count}</div>
                <div className="text-[11px] text-muted-foreground">cabinets</div>
              </div>
              <div>
                <div className="font-semibold text-foreground">{drums}</div>
                <div className="text-[11px] text-muted-foreground">drums / QR codes</div>
              </div>
              <div>
                <div className="font-semibold text-foreground">{controllersNeeded}</div>
                <div className="text-[11px] text-muted-foreground">controllers</div>
              </div>
              <div>
                <div className="font-semibold text-foreground font-mono text-xs">
                  {form.site_code ? `${form.site_code}-001-W` : '-'}
                </div>
                <div className="text-[11px] text-muted-foreground">first QR code</div>
              </div>
            </div>
            <p className="text-[11px] text-muted-foreground mt-2">
              {cabinetsPerController} cabinets per controller, limited by{' '}
              <strong className="text-foreground">{limitedBy}</strong>.
            </p>
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
          <label className="text-xs text-muted-foreground">
            Template
            <select
              value={form.template_id}
              onChange={(e) => setForm({ ...form, template_id: e.target.value })}
              className="mt-1 w-full px-3 py-2 border border-border rounded-lg bg-background text-foreground text-sm"
            >
              {templates.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          </label>

          <label className="text-xs text-muted-foreground">
            Site code (QR prefix)
            <input
              value={form.site_code}
              onChange={(e) => {
                setIdsTouched(true);
                setForm({ ...form, site_code: e.target.value.toUpperCase() });
              }}
              placeholder="SABIN2"
              className="mt-1 w-full px-3 py-2 border border-border rounded-lg bg-background text-foreground text-sm font-mono"
            />
          </label>

          <label className="text-xs text-muted-foreground">
            Property id
            <input
              value={form.property_id}
              onChange={(e) => {
                setIdsTouched(true);
                setForm({ ...form, property_id: e.target.value });
              }}
              placeholder="PROP-SABIN2"
              className="mt-1 w-full px-3 py-2 border border-border rounded-lg bg-background text-foreground text-sm font-mono"
            />
          </label>

          <label className="text-xs text-muted-foreground">
            Property name
            <input
              value={form.property_name}
              onChange={(e) => setPropertyName(e.target.value)}
              className="mt-1 w-full px-3 py-2 border border-border rounded-lg bg-background text-foreground text-sm"
            />
          </label>

          <label className="text-xs text-muted-foreground">
            Laundry room name
            <input
              value={form.building_name}
              onChange={(e) => setForm({ ...form, building_name: e.target.value })}
              placeholder="Main Laundry"
              className="mt-1 w-full px-3 py-2 border border-border rounded-lg bg-background text-foreground text-sm"
            />
          </label>

          <label className="text-xs text-muted-foreground">
            Stacked units
            <input
              type="number"
              min={1}
              max={200}
              value={form.stack_count}
              onChange={(e) => setForm({ ...form, stack_count: Number(e.target.value) })}
              className="mt-1 w-full px-3 py-2 border border-border rounded-lg bg-background text-foreground text-sm"
            />
          </label>
        </div>

        {template && (
          <p className="text-xs text-muted-foreground mt-3">
            {template.description} · {template.capacity.capacity} cabinets per controller (limited by{' '}
            {template.capacity.limitedBy})
          </p>
        )}

        <div className="flex flex-wrap gap-2 mt-4">
          <button
            onClick={() => run(true)}
            disabled={submitting || !form.site_code || !form.property_id}
            className="px-3 py-2 text-sm rounded-lg border border-border text-foreground hover:bg-accent disabled:opacity-40"
          >
            Preview
          </button>
          <button
            onClick={() => run(false)}
            disabled={submitting || !form.site_code || !form.property_id}
            className="px-3 py-2 text-sm rounded-lg bg-primary text-primary-foreground hover:opacity-90 disabled:opacity-40"
          >
            {submitting ? 'Working...' : 'Provision location'}
          </button>
        </div>

        {error && <p className="text-sm text-destructive mt-3">{error}</p>}
      </div>

      {report && (
        <div className="bg-card border border-border rounded-xl p-5 space-y-4">
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-semibold text-foreground">
              {report.dry_run ? 'Preview' : 'Provisioned'} — {report.site_code}
            </h3>
            {!report.dry_run && <CheckCircle2 className="h-4 w-4 text-success" />}
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-sm">
            <div>
              <p className="text-xs text-muted-foreground">Cabinets</p>
              <p className="font-semibold text-foreground">{report.summary.stacks}</p>
            </div>
            <div>
              <p className="text-xs text-muted-foreground">Drums</p>
              <p className="font-semibold text-foreground">{report.summary.drums}</p>
            </div>
            <div>
              <p className="text-xs text-muted-foreground">Controllers</p>
              <p className="font-semibold text-foreground">{report.summary.controllers}</p>
            </div>
            <div>
              <p className="text-xs text-muted-foreground">Relays / inputs</p>
              <p className="font-semibold text-foreground">
                {report.summary.relays_used} / {report.summary.inputs_used}
              </p>
            </div>
          </div>

          {report.warnings?.map((warning, index) => (
            <div
              key={index}
              className="bg-warning/10 border border-warning/30 rounded-lg p-3 text-xs text-foreground flex items-start gap-2"
            >
              <AlertTriangle className="h-4 w-4 mt-0.5 flex-shrink-0 text-warning" />
              <span>{warning}</span>
            </div>
          ))}

          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-muted/50 text-muted-foreground">
                <tr>
                  <th className="text-left p-2 font-medium">Cabinet</th>
                  <th className="text-left p-2 font-medium">Controller</th>
                  <th className="text-left p-2 font-medium">Vend relay</th>
                  <th className="text-left p-2 font-medium">QR codes</th>
                </tr>
              </thead>
              <tbody>
                {report.machines.map((machine) => (
                  <tr key={machine.external_id} className="border-t border-border">
                    <td className="p-2 font-mono text-foreground">{machine.external_id}</td>
                    <td className="p-2 font-mono text-muted-foreground">{machine.controller}</td>
                    <td className="p-2 text-muted-foreground">
                      {machine.vend_relay_channel ? `RO${machine.vend_relay_channel} (shared)` : 'per drum'}
                    </td>
                    <td className="p-2 font-mono text-muted-foreground">
                      {machine.pockets
                        .map(
                          (p) =>
                            `${p.qr_code}${p.relay_channel ? `→RO${p.relay_channel}` : ''}${
                              p.feedback_input_channel ? `/DI${p.feedback_input_channel}` : ''
                            }`
                        )
                        .join('  ')}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
