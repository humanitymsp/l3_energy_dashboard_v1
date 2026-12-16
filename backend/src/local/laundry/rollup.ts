// Daily laundry rollup. Runs from local/scheduler.ts alongside the energy
// rollups so reporting has one consistent cadence.
import { Logger } from '@aws-lambda-powertools/logger';
import { query } from '../../shared/database';

const logger = new Logger({ serviceName: 'laundry-rollup' });

/**
 * Roll up one day of laundry activity per pocket. Idempotent - re-running for
 * the same date overwrites that date's rows, so a late-arriving cycle or a
 * refund is picked up on the next run.
 */
export async function rollupLaundryDaily(date?: string): Promise<number> {
  const targetDate = date || 'CURRENT_DATE - 1';
  const dateExpr = date ? '$1::date' : targetDate;
  const params = date ? [date] : [];

  const result = await query(
    `INSERT INTO laundry_revenue_daily (
       date, property_id, machine_id, pocket_id, pocket_type, cycles,
       revenue_cents, refunds_cents, vends_requested, vends_failed,
       avg_cycle_minutes, peak_hour
     )
     SELECT
       ${dateExpr} AS date,
       m.property_id,
       m.id AS machine_id,
       pk.id AS pocket_id,
       pk.pocket_type,
       COUNT(c.id)::int AS cycles,
       COALESCE(SUM(c.revenue_cents), 0)::int AS revenue_cents,
       COALESCE((
         SELECT SUM(-t.amount_cents)::int
         FROM laundry_credit_txns t
         JOIN laundry_vend_commands v ON t.vend_command_id = v.id
         WHERE v.attributed_pocket_id = pk.id
           AND t.txn_type = 'refund'
           AND t.created_at >= ${dateExpr}
           AND t.created_at < ${dateExpr} + INTERVAL '1 day'
       ), 0) AS refunds_cents,
       COALESCE((
         SELECT COUNT(*)::int FROM laundry_vend_commands v
         WHERE v.intended_pocket_id = pk.id
           AND v.created_at >= ${dateExpr}
           AND v.created_at < ${dateExpr} + INTERVAL '1 day'
       ), 0) AS vends_requested,
       COALESCE((
         SELECT COUNT(*)::int FROM laundry_vend_commands v
         WHERE v.intended_pocket_id = pk.id
           AND v.status IN ('failed', 'expired', 'refunded')
           AND v.created_at >= ${dateExpr}
           AND v.created_at < ${dateExpr} + INTERVAL '1 day'
       ), 0) AS vends_failed,
       AVG(c.duration_seconds) / 60.0 AS avg_cycle_minutes,
       (
         SELECT EXTRACT(HOUR FROM c2.started_at)::int
         FROM laundry_cycles c2
         WHERE c2.pocket_id = pk.id
           AND c2.started_at >= ${dateExpr}
           AND c2.started_at < ${dateExpr} + INTERVAL '1 day'
         GROUP BY EXTRACT(HOUR FROM c2.started_at)
         ORDER BY COUNT(*) DESC
         LIMIT 1
       ) AS peak_hour
     FROM laundry_pockets pk
     JOIN laundry_machines m ON pk.machine_id = m.id
     LEFT JOIN laundry_cycles c
       ON c.pocket_id = pk.id
      AND c.started_at >= ${dateExpr}
      AND c.started_at < ${dateExpr} + INTERVAL '1 day'
     GROUP BY m.property_id, m.id, pk.id, pk.pocket_type
     ON CONFLICT (date, property_id, COALESCE(pocket_id, '00000000-0000-0000-0000-000000000000'::UUID))
     DO UPDATE SET
       cycles = EXCLUDED.cycles,
       revenue_cents = EXCLUDED.revenue_cents,
       refunds_cents = EXCLUDED.refunds_cents,
       vends_requested = EXCLUDED.vends_requested,
       vends_failed = EXCLUDED.vends_failed,
       avg_cycle_minutes = EXCLUDED.avg_cycle_minutes,
       peak_hour = EXCLUDED.peak_hour
     RETURNING id`,
    params
  );

  logger.info('Laundry daily rollup complete', { rows: result.rows.length, date: date || 'yesterday' });
  return result.rows.length;
}

/**
 * Credit purchases are property-level (not tied to a pocket), so they're
 * written to the pocket-less row for the day.
 */
export async function rollupLaundryCreditPurchases(date?: string): Promise<number> {
  const dateExpr = date ? '$1::date' : 'CURRENT_DATE - 1';
  const params = date ? [date] : [];

  const result = await query(
    `INSERT INTO laundry_revenue_daily (date, property_id, credits_purchased_cents)
     SELECT ${dateExpr} AS date,
            a.property_id,
            COALESCE(SUM(t.amount_cents), 0)::int
     FROM laundry_credit_txns t
     JOIN laundry_accounts a ON t.account_id = a.id
     WHERE t.txn_type = 'purchase'
       AND t.created_at >= ${dateExpr}
       AND t.created_at < ${dateExpr} + INTERVAL '1 day'
     GROUP BY a.property_id
     ON CONFLICT (date, property_id, COALESCE(pocket_id, '00000000-0000-0000-0000-000000000000'::UUID))
     DO UPDATE SET credits_purchased_cents = EXCLUDED.credits_purchased_cents
     RETURNING id`,
    params
  );

  return result.rows.length;
}
