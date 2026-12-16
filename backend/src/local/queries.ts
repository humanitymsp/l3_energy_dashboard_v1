// Read/write queries backing the local REST API. All data here comes from
// Postgres - populated by real sensor readings via the poller/ingest
// pipeline (or seed.sql for a demo dataset) - no mock arrays, no AWS.
import { query } from '../shared/database';

const ELECTRIC_RATE_PER_KWH = parseFloat(process.env.ELECTRIC_RATE_PER_KWH || '0.15');
const WATER_RATE_PER_GALLON = parseFloat(process.env.WATER_RATE_PER_GALLON || '0.008');

export async function getProperties() {
  const result = await query(`
    SELECT
      p.id, p.external_id, p.name, p.address, p.city, p.state,
      (SELECT COUNT(*) FROM buildings b WHERE b.property_id = p.id)::int AS buildings_count,
      (SELECT COUNT(*) FROM units u WHERE u.property_id = p.id)::int AS units_count,
      (SELECT COUNT(*) FROM units u WHERE u.property_id = p.id AND u.occupied)::int AS occupied_units,
      (SELECT COUNT(*) FROM units u WHERE u.property_id = p.id AND NOT u.occupied)::int AS vacant_units,
      (SELECT COUNT(*) FROM alerts a WHERE a.property_id = p.id AND a.status = 'active')::int AS active_alerts,
      (SELECT COUNT(*) FROM devices d WHERE d.property_id = p.id)::int AS devices_total,
      (SELECT COUNT(*) FROM devices d WHERE d.property_id = p.id AND d.status != 'offline')::int AS devices_online,
      COALESCE(elec.today_kwh, 0) AS total_electric_kwh,
      COALESCE(water.today_gallons, 0) AS total_water_gallons
    FROM properties p
    LEFT JOIN LATERAL (
      SELECT SUM(daily.device_delta) AS today_kwh
      FROM (
        SELECT device_id, MAX(value) - MIN(value) AS device_delta
        FROM sensor_readings
        WHERE property_id = p.id AND metric_type = 'electric_kwh' AND timestamp >= CURRENT_DATE
        GROUP BY device_id
      ) daily
    ) elec ON true
    LEFT JOIN LATERAL (
      SELECT SUM(daily.device_delta) AS today_gallons
      FROM (
        SELECT device_id, MAX(value) - MIN(value) AS device_delta
        FROM sensor_readings
        WHERE property_id = p.id AND metric_type = 'water_gallons' AND timestamp >= CURRENT_DATE
        GROUP BY device_id
      ) daily
    ) water ON true
    ORDER BY p.name
  `);

  return result.rows.map(withEstimatedCosts);
}

function withEstimatedCosts(row: any) {
  const monthly_electric_cost = Math.round(row.total_electric_kwh * ELECTRIC_RATE_PER_KWH * 30 * 100) / 100;
  const monthly_water_cost = Math.round(row.total_water_gallons * WATER_RATE_PER_GALLON * 30 * 100) / 100;
  return {
    id: row.external_id,
    name: row.name,
    address: [row.address, row.city, row.state].filter(Boolean).join(', '),
    units_count: row.units_count,
    buildings_count: row.buildings_count,
    active_alerts: row.active_alerts,
    total_electric_kwh: Number(row.total_electric_kwh) || 0,
    total_water_gallons: Number(row.total_water_gallons) || 0,
    occupied_units: row.occupied_units,
    vacant_units: row.vacant_units,
    monthly_electric_cost,
    monthly_water_cost,
    cost_per_unit_electric: row.units_count ? Math.round((monthly_electric_cost / row.units_count) * 100) / 100 : 0,
    cost_per_unit_water: row.units_count ? Math.round((monthly_water_cost / row.units_count) * 100) / 100 : 0,
    devices_online: row.devices_online,
    devices_total: row.devices_total,
  };
}

export async function getPropertyByExternalId(propertyExternalId: string) {
  const properties = await getProperties();
  return properties.find((p: any) => p.id === propertyExternalId) || null;
}

export async function getBuildings(propertyExternalId: string) {
  const result = await query(
    `SELECT b.id, b.external_id, b.name, b.address, b.floor_count, b.unit_count,
       (SELECT COUNT(*) FROM units u WHERE u.building_id = b.id)::int AS unit_count_actual,
       (SELECT COUNT(*) FROM units u WHERE u.building_id = b.id AND u.occupied)::int AS occupied_units,
       (SELECT COUNT(*) FROM units u WHERE u.building_id = b.id AND NOT u.occupied)::int AS vacant_units,
       (SELECT COUNT(*) FROM alerts a WHERE a.building_id = b.id AND a.status = 'active')::int AS active_alerts
     FROM buildings b
     JOIN properties p ON b.property_id = p.id
     WHERE p.external_id = $1
     ORDER BY b.name`,
    [propertyExternalId]
  );

  return result.rows.map((row: any) => ({
    id: row.external_id,
    property_id: propertyExternalId,
    name: row.name,
    address: row.address,
    floor_count: row.floor_count,
    unit_count: row.unit_count_actual ?? row.unit_count,
    active_alerts: row.active_alerts,
    occupied_units: row.occupied_units,
    vacant_units: row.vacant_units,
  }));
}

export async function getUnits(propertyExternalId?: string, buildingExternalId?: string) {
  const result = await query(
    `SELECT u.external_id, u.unit_number, u.floor, u.square_feet, u.bedrooms, u.bathrooms,
            u.occupied, u.tenant_name, p.external_id AS property_external_id, b.external_id AS building_external_id
     FROM units u
     JOIN properties p ON u.property_id = p.id
     JOIN buildings b ON u.building_id = b.id
     WHERE ($1::text IS NULL OR p.external_id = $1)
       AND ($2::text IS NULL OR b.external_id = $2)
     ORDER BY u.unit_number`,
    [propertyExternalId || null, buildingExternalId || null]
  );

  return result.rows.map((row: any) => ({
    id: row.external_id,
    property_id: row.property_external_id,
    building_id: row.building_external_id,
    unit_number: row.unit_number,
    floor: row.floor,
    square_feet: row.square_feet,
    bedrooms: row.bedrooms,
    bathrooms: row.bathrooms,
    occupied: row.occupied,
    tenant_name: row.tenant_name,
    status: row.occupied ? 'occupied' : 'vacant',
  }));
}

export async function getDevices(propertyExternalId?: string) {
  const result = await query(
    `SELECT d.external_id, d.device_type, d.manufacturer, d.model, d.status, d.last_seen,
            p.external_id AS property_external_id, b.external_id AS building_external_id, u.external_id AS unit_external_id,
            latest.value AS last_value, latest.metric_type AS last_metric_type
     FROM devices d
     JOIN properties p ON d.property_id = p.id
     LEFT JOIN buildings b ON d.building_id = b.id
     LEFT JOIN units u ON d.unit_id = u.id
     LEFT JOIN LATERAL (
       SELECT value, metric_type FROM sensor_readings sr
       WHERE sr.device_id = d.id
       ORDER BY sr.timestamp DESC
       LIMIT 1
     ) latest ON true
     WHERE ($1::text IS NULL OR p.external_id = $1)
     ORDER BY d.external_id`,
    [propertyExternalId || null]
  );

  const devices = result.rows.map((row: any) => ({
    id: row.external_id,
    property_id: row.property_external_id,
    building_id: row.building_external_id,
    unit_id: row.unit_external_id,
    type: row.device_type,
    manufacturer: row.manufacturer,
    model: row.model,
    status: row.status,
    last_seen: row.last_seen,
    last_value: row.last_value,
    last_metric_type: row.last_metric_type,
  }));

  return {
    devices,
    summary: {
      total: devices.length,
      online: devices.filter((d: any) => d.status !== 'offline').length,
      shelly_count: devices.filter((d: any) => d.type?.includes('shelly')).length,
      ecodirect_count: devices.filter((d: any) => d.type?.includes('ecodirect') || d.type === 'water_meter').length,
    },
  };
}

export async function getAlerts(params: { status?: string; severity?: string; propertyId?: string; limit?: number }) {
  const result = await query(
    `SELECT al.id, al.severity, al.status, al.title, al.message, al.created_at,
            al.channels_sent, p.external_id AS property_external_id, p.name AS property_name,
            b.external_id AS building_external_id, b.name AS building_name,
            u.external_id AS unit_external_id, u.unit_number
     FROM alerts al
     JOIN properties p ON al.property_id = p.id
     LEFT JOIN buildings b ON al.building_id = b.id
     LEFT JOIN units u ON al.unit_id = u.id
     -- status and severity are enum columns; cast the text parameter rather
     -- than letting Postgres try to resolve "alert_status = text", which has
     -- no operator and fails at execution time.
     WHERE ($1::text IS NULL OR al.status = $1::alert_status)
       AND ($2::text IS NULL OR al.severity = $2::anomaly_severity)
       AND ($3::text IS NULL OR p.external_id = $3)
     ORDER BY al.created_at DESC
     LIMIT $4`,
    [params.status || null, params.severity || null, params.propertyId || null, params.limit || 50]
  );

  return result.rows.map((row: any) => ({
    id: row.id,
    property_id: row.property_external_id,
    property_name: row.property_name,
    building_id: row.building_external_id,
    building_name: row.building_name,
    unit_id: row.unit_external_id,
    unit_number: row.unit_number,
    severity: row.severity,
    status: row.status,
    title: row.title,
    message: row.message,
    created_at: row.created_at,
  }));
}

export async function updateAlert(alertId: string, updates: { status?: string; acknowledged_by?: string; resolved_by?: string }) {
  const setClauses: string[] = [];
  const values: any[] = [];
  let i = 1;

  if (updates.status) {
    setClauses.push(`status = $${i++}`);
    values.push(updates.status);
    if (updates.status === 'acknowledged') setClauses.push(`acknowledged_at = NOW()`);
    if (updates.status === 'resolved') setClauses.push(`resolved_at = NOW()`);
  }
  if (updates.acknowledged_by) {
    setClauses.push(`acknowledged_by = $${i++}`);
    values.push(updates.acknowledged_by);
  }
  if (updates.resolved_by) {
    setClauses.push(`resolved_by = $${i++}`);
    values.push(updates.resolved_by);
  }

  if (setClauses.length === 0) {
    throw new Error('No updates provided');
  }

  values.push(alertId);
  const result = await query(
    `UPDATE alerts SET ${setClauses.join(', ')} WHERE id = $${i} RETURNING *`,
    values
  );

  if (result.rows.length === 0) {
    throw new Error('Alert not found');
  }

  return result.rows[0];
}

export async function getAnomalies(params: { propertyId?: string; severity?: string; resolved?: boolean; limit?: number }) {
  const result = await query(
    `SELECT an.id, an.timestamp, an.anomaly_type, an.severity, an.metric_type,
            an.actual_value, an.expected_value, an.deviation_percent, an.description, an.resolved,
            p.external_id AS property_external_id, b.external_id AS building_external_id, u.external_id AS unit_external_id
     FROM anomalies an
     JOIN properties p ON an.property_id = p.id
     LEFT JOIN buildings b ON an.building_id = b.id
     LEFT JOIN units u ON an.unit_id = u.id
     WHERE ($1::text IS NULL OR p.external_id = $1)
       -- severity is an enum; an uncast text parameter has no matching
       -- operator and fails at execution time.
       AND ($2::text IS NULL OR an.severity = $2::anomaly_severity)
       AND ($3::boolean IS NULL OR an.resolved = $3)
     ORDER BY an.timestamp DESC
     LIMIT $4`,
    [params.propertyId || null, params.severity || null, params.resolved ?? null, params.limit || 50]
  );

  return result.rows.map((row: any) => ({
    id: row.id,
    timestamp: row.timestamp,
    property_id: row.property_external_id,
    building_id: row.building_external_id,
    unit_id: row.unit_external_id,
    anomaly_type: row.anomaly_type,
    severity: row.severity,
    metric_type: row.metric_type,
    actual_value: row.actual_value,
    expected_value: row.expected_value,
    deviation_percent: row.deviation_percent,
    description: row.description,
    resolved: row.resolved,
  }));
}

export async function getUsage(params: {
  propertyId: string;
  buildingId?: string;
  unitId?: string;
  metricType?: string;
  granularity?: 'hourly' | 'daily';
}) {
  const table = params.granularity === 'hourly' ? 'usage_rollups_hourly' : 'usage_rollups_daily';
  const timeColumn = params.granularity === 'hourly' ? 'hour_start' : 'date';

  const result = await query(
    `SELECT r.${timeColumn} AS bucket, r.metric_type, r.sum_value, r.avg_value, r.min_value, r.max_value
     FROM ${table} r
     JOIN properties p ON r.property_id = p.id
     LEFT JOIN buildings b ON r.building_id = b.id
     LEFT JOIN units u ON r.unit_id = u.id
     WHERE p.external_id = $1
       AND ($2::text IS NULL OR b.external_id = $2)
       AND ($3::text IS NULL OR u.external_id = $3)
       AND ($4::text IS NULL OR r.metric_type = $4::metric_type)
     ORDER BY r.${timeColumn} ASC`,
    [params.propertyId, params.buildingId || null, params.unitId || null, params.metricType || null]
  );

  return result.rows.map((row: any) => ({
    date: row.bucket,
    metric_type: row.metric_type,
    sum_value: row.sum_value,
    avg_value: row.avg_value,
    min_value: row.min_value,
    max_value: row.max_value,
  }));
}
