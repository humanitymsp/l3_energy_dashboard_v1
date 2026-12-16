// Read models backing the laundry API. Everything comes from Postgres - the
// same rule as local/queries.ts, no mock arrays.
//
// Money leaves this module as both cents (authoritative) and dollars
// (convenience for display), so the frontend never does cent->dollar maths and
// never rounds a balance.
import { query } from '../../shared/database';

function dollars(cents: number): number {
  return Math.round(cents) / 100;
}

export async function getMachines(propertyExternalId?: string) {
  const result = await query(
    `SELECT * FROM v_laundry_status
     WHERE ($1::text IS NULL OR property_external_id = $1)
     ORDER BY machine_name, pocket_type`,
    [propertyExternalId || null]
  );

  return result.rows.map((row: any) => ({
    id: row.pocket_external_id,
    machine_id: row.machine_external_id,
    machine_name: row.machine_name,
    pocket_type: row.pocket_type,
    label: row.label,
    property_id: row.property_external_id,
    property_name: row.property_name,
    building_name: row.building_name,
    location: row.location,
    model: row.model,
    control_type: row.control_type,
    // 'running' is the live drum state; 'status' is the cabinet's operability.
    status: row.out_of_order
      ? 'out_of_order'
      : row.connectivity_status !== 'online'
        ? 'offline'
        : row.is_running
          ? 'running'
          : 'idle',
    machine_status: row.machine_status,
    connectivity_status: row.connectivity_status,
    vend_enabled: row.vend_enabled,
    is_running: row.is_running,
    out_of_order: row.out_of_order,
    last_seen: row.last_seen,
    last_cycle_end: row.last_cycle_end,
    vend_price_cents: row.vend_price_cents,
    vend_price: dollars(row.vend_price_cents),
    cycles_today: row.cycles_today,
    revenue_today_cents: row.revenue_today_cents,
    revenue_today: dollars(row.revenue_today_cents),
  }));
}

export async function getOverview(propertyExternalId?: string) {
  const result = await query(
    `WITH scope AS (
       SELECT m.id AS machine_id, pk.id AS pocket_id, m.property_id
       FROM laundry_machines m
       JOIN laundry_pockets pk ON pk.machine_id = m.id
       JOIN properties p ON m.property_id = p.id
       WHERE ($1::text IS NULL OR p.external_id = $1)
     )
     SELECT
       (SELECT COUNT(DISTINCT machine_id) FROM scope)::int AS machines_total,
       (SELECT COUNT(DISTINCT m.id) FROM laundry_machines m
          WHERE m.id IN (SELECT machine_id FROM scope)
            AND m.status = 'online'
            AND m.last_seen > NOW() - INTERVAL '5 minutes')::int AS machines_online,
       (SELECT COUNT(*) FROM laundry_pockets pk
          WHERE pk.id IN (SELECT pocket_id FROM scope) AND pk.is_running)::int AS pockets_running,
       (SELECT COUNT(*) FROM laundry_pockets pk
          WHERE pk.id IN (SELECT pocket_id FROM scope) AND pk.out_of_order)::int AS pockets_out_of_order,
       (SELECT COUNT(*) FROM laundry_cycles c
          WHERE c.pocket_id IN (SELECT pocket_id FROM scope)
            AND c.started_at >= CURRENT_DATE)::int AS cycles_today,
       (SELECT COALESCE(SUM(c.revenue_cents), 0) FROM laundry_cycles c
          WHERE c.pocket_id IN (SELECT pocket_id FROM scope)
            AND c.started_at >= CURRENT_DATE)::int AS revenue_today_cents,
       (SELECT COALESCE(SUM(c.revenue_cents), 0) FROM laundry_cycles c
          WHERE c.pocket_id IN (SELECT pocket_id FROM scope)
            AND c.started_at >= date_trunc('month', CURRENT_DATE))::int AS revenue_month_cents,
       (SELECT COUNT(*) FROM laundry_cycles c
          WHERE c.pocket_id IN (SELECT pocket_id FROM scope)
            AND c.started_at >= date_trunc('month', CURRENT_DATE))::int AS cycles_month,
       (SELECT COALESCE(SUM(t.amount_cents), 0) FROM laundry_credit_txns t
          JOIN laundry_accounts a ON t.account_id = a.id
          JOIN properties p ON a.property_id = p.id
          WHERE ($1::text IS NULL OR p.external_id = $1)
            AND t.txn_type = 'purchase'
            AND t.created_at >= date_trunc('month', CURRENT_DATE))::int AS credits_purchased_month_cents,
       (SELECT COALESCE(SUM(a.balance_cents), 0) FROM laundry_accounts a
          JOIN properties p ON a.property_id = p.id
          WHERE ($1::text IS NULL OR p.external_id = $1))::int AS outstanding_balance_cents,
       (SELECT COUNT(*) FROM laundry_vend_commands v
          WHERE v.machine_id IN (SELECT machine_id FROM scope)
            AND v.created_at >= CURRENT_DATE)::int AS vends_today,
       (SELECT COUNT(*) FROM laundry_vend_commands v
          WHERE v.machine_id IN (SELECT machine_id FROM scope)
            AND v.created_at >= CURRENT_DATE
            AND v.status IN ('failed', 'expired', 'refunded'))::int AS vends_failed_today`,
    [propertyExternalId || null]
  );

  const row = result.rows[0];
  const vendSuccessRate =
    row.vends_today > 0
      ? Math.round(((row.vends_today - row.vends_failed_today) / row.vends_today) * 1000) / 10
      : null;

  return {
    machines_total: row.machines_total,
    machines_online: row.machines_online,
    pockets_running: row.pockets_running,
    pockets_out_of_order: row.pockets_out_of_order,
    cycles_today: row.cycles_today,
    cycles_month: row.cycles_month,
    revenue_today_cents: row.revenue_today_cents,
    revenue_today: dollars(row.revenue_today_cents),
    revenue_month_cents: row.revenue_month_cents,
    revenue_month: dollars(row.revenue_month_cents),
    credits_purchased_month: dollars(row.credits_purchased_month_cents),
    // Money taken but not yet spent - a liability, not revenue.
    outstanding_balance: dollars(row.outstanding_balance_cents),
    vends_today: row.vends_today,
    vends_failed_today: row.vends_failed_today,
    vend_success_rate: vendSuccessRate,
  };
}

export async function getRevenueSeries(propertyExternalId?: string, days = 30) {
  const result = await query(
    `SELECT d.day::date AS date,
            COALESCE(SUM(c.revenue_cents), 0)::int AS revenue_cents,
            COUNT(c.id)::int AS cycles,
            COALESCE(SUM(CASE WHEN pk.pocket_type = 'washer' THEN c.revenue_cents ELSE 0 END), 0)::int AS washer_revenue_cents,
            COALESCE(SUM(CASE WHEN pk.pocket_type = 'dryer' THEN c.revenue_cents ELSE 0 END), 0)::int AS dryer_revenue_cents,
            COUNT(CASE WHEN pk.pocket_type = 'washer' THEN 1 END)::int AS washer_cycles,
            COUNT(CASE WHEN pk.pocket_type = 'dryer' THEN 1 END)::int AS dryer_cycles
     FROM generate_series(CURRENT_DATE - ($2::int - 1), CURRENT_DATE, INTERVAL '1 day') d(day)
     LEFT JOIN laundry_cycles c
       ON c.started_at >= d.day AND c.started_at < d.day + INTERVAL '1 day'
     LEFT JOIN laundry_pockets pk ON c.pocket_id = pk.id
     LEFT JOIN properties p ON c.property_id = p.id
     WHERE ($1::text IS NULL OR p.external_id = $1 OR c.id IS NULL)
     GROUP BY d.day
     ORDER BY d.day`,
    [propertyExternalId || null, days]
  );

  return result.rows.map((row: any) => ({
    date: row.date,
    revenue: dollars(row.revenue_cents),
    revenue_cents: row.revenue_cents,
    cycles: row.cycles,
    washer_revenue: dollars(row.washer_revenue_cents),
    dryer_revenue: dollars(row.dryer_revenue_cents),
    washer_cycles: row.washer_cycles,
    dryer_cycles: row.dryer_cycles,
  }));
}

export async function getCycles(params: {
  propertyId?: string;
  machineId?: string;
  limit?: number;
}) {
  const result = await query(
    `SELECT c.id, c.started_at, c.ended_at, c.duration_seconds, c.revenue_cents,
            c.energy_kwh, c.source, pk.external_id AS pocket_external_id, pk.pocket_type,
            m.external_id AS machine_external_id, m.name AS machine_name, m.location,
            p.external_id AS property_external_id,
            a.external_id AS account_external_id, a.holder_name,
            u.unit_number
     FROM laundry_cycles c
     JOIN laundry_pockets pk ON c.pocket_id = pk.id
     JOIN laundry_machines m ON c.machine_id = m.id
     JOIN properties p ON c.property_id = p.id
     LEFT JOIN laundry_accounts a ON c.account_id = a.id
     LEFT JOIN units u ON a.unit_id = u.id
     WHERE ($1::text IS NULL OR p.external_id = $1)
       AND ($2::text IS NULL OR m.external_id = $2)
     ORDER BY c.started_at DESC
     LIMIT $3`,
    [params.propertyId || null, params.machineId || null, params.limit || 50]
  );

  return result.rows.map((row: any) => ({
    id: row.id,
    machine_id: row.machine_external_id,
    machine_name: row.machine_name,
    pocket_id: row.pocket_external_id,
    pocket_type: row.pocket_type,
    location: row.location,
    property_id: row.property_external_id,
    account_id: row.account_external_id,
    holder_name: row.holder_name,
    unit_number: row.unit_number,
    started_at: row.started_at,
    ended_at: row.ended_at,
    duration_minutes: row.duration_seconds ? Math.round(row.duration_seconds / 60) : null,
    revenue: dollars(row.revenue_cents),
    energy_kwh: row.energy_kwh,
    source: row.source,
    status: row.ended_at ? 'completed' : 'active',
  }));
}

/** Vend audit trail - what we charged for and whether the machine delivered. */
export async function getVendCommands(params: {
  propertyId?: string;
  machineId?: string;
  status?: string;
  limit?: number;
}) {
  const result = await query(
    `SELECT v.id, v.status, v.amount_cents, v.pulses_required, v.pulses_delivered,
            v.attempts, v.failure_reason, v.created_at, v.dispatched_at, v.acked_at,
            v.cycle_started_at, v.refunded_at, v.requested_by,
            m.external_id AS machine_external_id, m.name AS machine_name,
            ip.external_id AS intended_pocket, ip.pocket_type AS intended_pocket_type,
            ap.external_id AS attributed_pocket, ap.pocket_type AS attributed_pocket_type,
            a.external_id AS account_external_id, a.holder_name,
            p.external_id AS property_external_id
     FROM laundry_vend_commands v
     JOIN laundry_machines m ON v.machine_id = m.id
     JOIN properties p ON m.property_id = p.id
     LEFT JOIN laundry_pockets ip ON v.intended_pocket_id = ip.id
     LEFT JOIN laundry_pockets ap ON v.attributed_pocket_id = ap.id
     LEFT JOIN laundry_accounts a ON v.account_id = a.id
     WHERE ($1::text IS NULL OR p.external_id = $1)
       AND ($2::text IS NULL OR m.external_id = $2)
       AND ($3::text IS NULL OR v.status::text = $3)
     ORDER BY v.created_at DESC
     LIMIT $4`,
    [params.propertyId || null, params.machineId || null, params.status || null, params.limit || 50]
  );

  return result.rows.map((row: any) => ({
    id: row.id,
    status: row.status,
    machine_id: row.machine_external_id,
    machine_name: row.machine_name,
    property_id: row.property_external_id,
    intended_pocket: row.intended_pocket,
    intended_pocket_type: row.intended_pocket_type,
    attributed_pocket: row.attributed_pocket,
    attributed_pocket_type: row.attributed_pocket_type,
    // True when the buyer asked for one drum and used the other - expected on a
    // shared coin input, and useful to see how often it happens.
    reattributed:
      !!row.attributed_pocket && !!row.intended_pocket && row.attributed_pocket !== row.intended_pocket,
    account_id: row.account_external_id,
    holder_name: row.holder_name,
    amount: dollars(row.amount_cents),
    pulses_required: row.pulses_required,
    pulses_delivered: row.pulses_delivered,
    attempts: row.attempts,
    failure_reason: row.failure_reason,
    created_at: row.created_at,
    dispatched_at: row.dispatched_at,
    acked_at: row.acked_at,
    cycle_started_at: row.cycle_started_at,
    refunded_at: row.refunded_at,
    requested_by: row.requested_by,
  }));
}

export async function getAccounts(propertyExternalId?: string) {
  const result = await query(
    `SELECT a.external_id, a.holder_name, a.holder_email, a.balance_cents, a.active,
            a.created_at, u.unit_number, p.external_id AS property_external_id,
            (SELECT MAX(t.created_at) FROM laundry_credit_txns t WHERE t.account_id = a.id) AS last_activity
     FROM laundry_accounts a
     JOIN properties p ON a.property_id = p.id
     LEFT JOIN units u ON a.unit_id = u.id
     WHERE ($1::text IS NULL OR p.external_id = $1)
     ORDER BY a.holder_name NULLS LAST, a.external_id`,
    [propertyExternalId || null]
  );

  return result.rows.map((row: any) => ({
    id: row.external_id,
    property_id: row.property_external_id,
    holder_name: row.holder_name,
    holder_email: row.holder_email,
    unit_number: row.unit_number,
    balance: dollars(row.balance_cents),
    balance_cents: row.balance_cents,
    active: row.active,
    last_activity: row.last_activity,
    created_at: row.created_at,
  }));
}

/** Usage heatmap input: cycles by hour of day over the window. */
export async function getUsageByHour(propertyExternalId?: string, days = 30) {
  const result = await query(
    `SELECT EXTRACT(HOUR FROM c.started_at)::int AS hour,
            COUNT(*)::int AS cycles,
            COALESCE(SUM(c.revenue_cents), 0)::int AS revenue_cents
     FROM laundry_cycles c
     JOIN properties p ON c.property_id = p.id
     WHERE c.started_at >= CURRENT_DATE - ($2::int - 1)
       AND ($1::text IS NULL OR p.external_id = $1)
     GROUP BY hour
     ORDER BY hour`,
    [propertyExternalId || null, days]
  );

  // Always return all 24 hours so the UI doesn't have to fill gaps.
  const byHour = new Map(result.rows.map((r: any) => [r.hour, r]));
  return Array.from({ length: 24 }, (_, hour) => {
    const row: any = byHour.get(hour);
    return {
      hour,
      cycles: row?.cycles || 0,
      revenue: dollars(row?.revenue_cents || 0),
    };
  });
}
