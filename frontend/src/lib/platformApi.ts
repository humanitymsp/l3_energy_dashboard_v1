// Client for the local backend's property/energy endpoints.
//
// Replaces api.local.ts (a mock) for the pages that have real data behind
// them. Showing fabricated numbers on an operations dashboard is worse than
// showing an empty state: it looks authoritative and cannot be acted on.
const API_ROOT = (import.meta.env.VITE_API_ENDPOINT || '').replace(/\/+$/, '');

async function request<T>(path: string): Promise<T> {
  const response = await fetch(`${API_ROOT}/api${path}`);
  const text = await response.text();
  const parsed = text ? JSON.parse(text) : {};
  if (!response.ok) {
    throw new Error(parsed.error || `GET ${path} failed (${response.status})`);
  }
  return parsed as T;
}

export interface Property {
  id: string;
  name: string;
  address?: string;
  units_count: number;
  buildings_count: number;
  active_alerts: number;
  occupied_units: number;
  vacant_units: number;
  total_electric_kwh: number;
  total_water_gallons: number;
  monthly_electric_cost: number;
  monthly_water_cost: number;
  devices_online: number;
  devices_total: number;
}

export interface Alert {
  id: string;
  property_id: string;
  property_name?: string;
  building_name?: string;
  unit_number?: string;
  severity: 'low' | 'medium' | 'high' | 'critical';
  status: string;
  title: string;
  message: string;
  created_at: string;
}

export interface SystemHealth {
  status: string;
  database: string;
  uptime_seconds?: number;
}

export const platformApi = {
  properties: () => request<Property[]>('/properties'),

  alerts: (status = 'active', limit = 25) =>
    request<{ alerts: Alert[] }>(`/alerts?status=${status}&limit=${limit}`).then((r) => r.alerts),

  devices: (propertyId?: string) =>
    request<{ devices: any[]; summary: { total: number; online: number } }>(
      `/devices${propertyId ? `?propertyId=${propertyId}` : ''}`
    ),

  health: () =>
    fetch(`${API_ROOT}/health`).then(async (r) => (await r.json()) as SystemHealth),
};
