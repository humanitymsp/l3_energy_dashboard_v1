// Laundry API client. Talks to the real backend - no mock data.
//
// Authentication is the signed-in user's session cookie, NOT a bundled API
// key. The previous VITE_LAUNDRY_API_KEY approach published vend authority to
// anyone who viewed source: a static build is readable by definition, so that
// key could start machines and issue credit. Now that real accounts exist,
// write endpoints accept the session and the key is reserved for
// machine-to-machine callers (controllers, scripts) that have no session.
//
// The customer-facing QR endpoints remain deliberately unauthenticated - a
// resident scanning a label has no account.

// Where the API lives.
//   * local dev: empty -> relative, and Vite proxies /api to localhost:4000
//   * site server: empty -> relative, and nginx proxies /api to the backend
//   * AWS Amplify: VITE_API_ENDPOINT must be set at BUILD time to the backend's
//     public URL, because there is no proxy in front of Amplify's static files
// Trailing slashes are stripped so the join below can't produce '//api'.
const API_ROOT = (import.meta.env.VITE_API_ENDPOINT || '').replace(/\/+$/, '');
const BASE = `${API_ROOT}/api/laundry`;

async function request<T>(method: string, path: string, body?: unknown, _authed = false): Promise<T> {
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    // Send the session cookie. Harmless on the public QR endpoints, which
    // ignore it, and required on every operations endpoint.
    credentials: 'include',
    body: body ? JSON.stringify(body) : undefined,
  });

  const text = await response.text();
  const parsed = text ? JSON.parse(text) : {};

  if (!response.ok) {
    throw new Error(parsed.error || `${method} ${path} failed (${response.status})`);
  }
  return parsed as T;
}

export interface LaundryOverview {
  machines_total: number;
  machines_online: number;
  pockets_running: number;
  pockets_out_of_order: number;
  cycles_today: number;
  cycles_month: number;
  revenue_today: number;
  revenue_month: number;
  credits_purchased_month: number;
  outstanding_balance: number;
  vends_today: number;
  vends_failed_today: number;
  vend_success_rate: number | null;
}

export interface LaundryDrum {
  id: string;
  machine_id: string;
  machine_name: string;
  pocket_type: 'washer' | 'dryer';
  label?: string;
  property_id: string;
  property_name: string;
  building_name?: string;
  location?: string;
  model?: string;
  control_type: string;
  status: 'running' | 'idle' | 'offline' | 'out_of_order';
  machine_status: string;
  connectivity_status: string;
  vend_enabled: boolean;
  is_running: boolean;
  out_of_order: boolean;
  last_seen?: string;
  last_cycle_end?: string;
  vend_price: number;
  vend_price_cents: number;
  cycles_today: number;
  revenue_today: number;
  qr_code?: string;
  relay_channel?: number;
  feedback_input_channel?: number;
  effective_relay_channel?: number;
  independent_pocket_vend?: boolean;
  controller_external_id?: string;
  mqtt_client_id?: string;
  firmware_version?: string;
  controller_provisioned?: boolean;
}

export interface LaundryController {
  external_id: string;
  name: string;
  location?: string;
  kind: string;
  mqtt_client_id: string;
  relay_count: number;
  input_count: number;
  mac_address?: string;
  ip_address?: string;
  firmware_version?: string;
  status: string;
  enabled: boolean;
  provisioned: boolean;
  claimed: boolean;
  last_seen?: string;
  last_boot_at?: string;
  property_external_id?: string;
  property_name?: string;
  machines: number;
  pockets: number;
  connectivity_status: string;
}

export interface ControllerDetail extends LaundryController {
  relay_map: Array<{
    relay: number;
    assigned_to: { type: string; id: string; qr_code?: string; pocket_type?: string; name?: string; note?: string } | null;
  }>;
  input_map: Array<{
    input: number;
    assigned_to: { id: string; qr_code?: string; pocket_type?: string } | null;
  }>;
}

export interface VendRecord {
  id: string;
  status: string;
  machine_id: string;
  machine_name: string;
  intended_pocket?: string;
  intended_pocket_type?: string;
  attributed_pocket?: string;
  attributed_pocket_type?: string;
  reattributed: boolean;
  account_id?: string;
  holder_name?: string;
  amount: number;
  pulses_required: number;
  pulses_delivered?: number;
  failure_reason?: string;
  created_at: string;
  cycle_started_at?: string;
  refunded_at?: string;
  requested_by?: string;
}

export interface CycleRecord {
  id: string;
  machine_id: string;
  machine_name: string;
  pocket_id: string;
  pocket_type: string;
  location?: string;
  started_at: string;
  ended_at?: string;
  duration_minutes?: number;
  revenue: number;
  energy_kwh?: number;
  source: string;
  status: string;
  holder_name?: string;
}

export interface SiteTemplate {
  id: string;
  name: string;
  description: string;
  modelId: string;
  stackCount: number;
  washerPriceCents: number;
  dryerPriceCents: number;
  independentPocketVend: boolean;
  perDrumFeedback: boolean;
  relayCount: number;
  inputCount: number;
  capacity: { capacity: number; limitedBy: string };
}

export interface ProvisionReport {
  template: string;
  site_code: string;
  summary: {
    stacks: number;
    drums: number;
    controllers: number;
    stacks_per_controller: number;
    limited_by: string;
    relays_used: number;
    inputs_used: number;
    independent_pocket_vend: boolean;
  };
  controllers: Array<{ external_id: string; mqtt_client_id: string; stacks: string[] }>;
  machines: Array<{
    external_id: string;
    controller: string;
    vend_relay_channel: number | null;
    pockets: Array<{
      external_id: string;
      pocket_type: string;
      qr_code: string;
      qr_url: string;
      relay_channel: number | null;
      feedback_input_channel: number | null;
      price_cents: number;
    }>;
  }>;
  warnings: string[];
  dry_run: boolean;
}

export interface MachineModel {
  id: string;
  brand: string;
  model: string;
  description: string;
  control_type: string;
  control_code?: string;
  vend_supported: boolean;
  coin_value_cents: number;
  pulse_length_ms: number;
  pulse_interval_ms: number;
  notes: string[];
}

export interface PublicMachine {
  qr_code: string;
  machine_id: string;
  display_name: string;
  pocket_type: string;
  location?: string;
  property_name: string;
  price: number;
  expected_cycle_minutes: number;
  available: boolean;
  status: string;
  status_message: string;
  shared_coin_input: boolean;
}

export interface PayResult {
  payment: { id: string; status: string; amount: number; provider: string };
  vend?: { command_id: string; status: string; expires_at: string };
  machine: PublicMachine;
  instructions: string;
  error?: string;
}

export const laundryApi = {
  /** Generic escape hatch for endpoints that need no special shaping. */
  raw: <T,>(method: string, path: string, body?: unknown) => request<T>(method, path, body),

  getOverview: (propertyId?: string) =>
    request<LaundryOverview>('GET', `/overview${propertyId ? `?propertyId=${propertyId}` : ''}`),

  getMachines: (propertyId?: string) =>
    request<{ machines: LaundryDrum[] }>('GET', `/machines${propertyId ? `?propertyId=${propertyId}` : ''}`).then(
      (r) => r.machines
    ),

  getControllers: (propertyId?: string) =>
    request<{ controllers: LaundryController[] }>(
      'GET',
      `/controllers${propertyId ? `?propertyId=${propertyId}` : ''}`
    ).then((r) => r.controllers),

  getController: (externalId: string) =>
    request<{ controller: ControllerDetail }>('GET', `/controllers/${encodeURIComponent(externalId)}`).then(
      (r) => r.controller
    ),

  updateController: (externalId: string, updates: Record<string, unknown>) =>
    request<{ controller: LaundryController }>(
      'PATCH',
      `/controllers/${encodeURIComponent(externalId)}`,
      updates,
      true
    ).then((r) => r.controller),

  claimController: (body: Record<string, unknown>) =>
    request<{ controller: LaundryController }>('POST', '/controllers/claim', body, true),

  getVends: (limit = 25) => request<{ vends: VendRecord[] }>('GET', `/vends?limit=${limit}`).then((r) => r.vends),

  getCycles: (limit = 25) =>
    request<{ cycles: CycleRecord[] }>('GET', `/cycles?limit=${limit}`).then((r) => r.cycles),

  getRevenue: (days = 14) =>
    request<{ revenue: Array<{ date: string; revenue: number; cycles: number }> }>(
      'GET',
      `/revenue?days=${days}`
    ).then((r) => r.revenue),

  getTemplates: () => request<{ templates: SiteTemplate[] }>('GET', '/templates').then((r) => r.templates),

  getModels: () => request<{ models: MachineModel[] }>('GET', '/models').then((r) => r.models),

  provision: (body: Record<string, unknown>) => request<ProvisionReport>('POST', '/provision', body, true),

  getQrLabels: (propertyId?: string) =>
    request<{ labels: Array<{ qr_code: string; url: string; machine: string; pocket_type: string; price: number }> }>(
      'GET',
      `/qr-labels${propertyId ? `?propertyId=${propertyId}` : ''}`
    ).then((r) => r.labels),

  /** Operator "test vend": no account, no payment - a comped vend for bench testing. */
  testVend: (machineId: string, pocketId: string) =>
    request<Record<string, unknown>>(
      'POST',
      '/vend',
      { machine_id: machineId, pocket_id: pocketId, amount_cents: undefined, requested_by: 'ops-ui' },
      true
    ),

  updatePocket: (externalId: string, updates: Record<string, unknown>) =>
    request<Record<string, unknown>>('PATCH', `/pockets/${encodeURIComponent(externalId)}`, updates, true),

  updateMachine: (externalId: string, updates: Record<string, unknown>) =>
    request<Record<string, unknown>>('PATCH', `/machines/${encodeURIComponent(externalId)}`, updates, true),

  health: () => request<Record<string, unknown>>('GET', '/health'),

  // ---- Customer-facing (unauthenticated) ----
  getPublicMachine: (qrCode: string) =>
    request<PublicMachine>('GET', `/public/machine/${encodeURIComponent(qrCode)}`),

  pay: (qrCode: string, body: Record<string, unknown>) =>
    request<PayResult>('POST', `/public/machine/${encodeURIComponent(qrCode)}/pay`, body),

  getVendStatus: (commandId: string) =>
    request<{ status: string; message: string; cycle_started: boolean; refunded: boolean }>(
      'GET',
      `/public/vend/${encodeURIComponent(commandId)}`
    ),
};

// ---- Commissioning --------------------------------------------------------

export interface CommissioningStep {
  key: string;
  title: string;
  detail: string;
  kind: 'derived' | 'manual';
  complete: boolean;
  progress?: string;
  blocking?: boolean;
  completedAt?: string;
  completedBy?: string;
  note?: string;
  action?: { label: string; to: string };
}

export interface CommissioningStatus {
  propertyId: string;
  propertyExternalId: string;
  propertyName: string;
  steps: CommissioningStep[];
  complete: number;
  total: number;
  nextAction: string;
}

export const commissioningApi = {
  list: () =>
    laundryApi.raw<{ sites: Array<{ externalId: string; name: string; complete: number; total: number; nextAction: string }> }>(
      'GET',
      '/commissioning'
    ),
  get: (propertyExternalId: string) =>
    laundryApi.raw<{ status: CommissioningStatus }>(
      'GET',
      `/commissioning/${encodeURIComponent(propertyExternalId)}`
    ),
  setStep: (propertyExternalId: string, stepKey: string, completed: boolean, note?: string) =>
    laundryApi.raw<{ ok: boolean }>(
      'POST',
      `/commissioning/${encodeURIComponent(propertyExternalId)}/${stepKey}`,
      { completed, note }
    ),
};
