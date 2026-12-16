// Demo mode: load a complete sample property, or clear it and hand the site
// over to production.
//
// The safety property that matters: EVERY delete is bounded by
// `properties.is_demo = true`. Real data is unreachable from the purge, and
// the purge refuses to run if it cannot prove that. This operation can remove
// payment records, so "probably correct" is not good enough.
import { Logger } from '@aws-lambda-powertools/logger';
import { getPool, query } from '../../shared/database';

const logger = new Logger({ serviceName: 'demo-mode' });

export class DemoError extends Error {}

export interface DemoStatus {
  enabled: boolean;
  demoProperties: Array<{ id: string; external_id: string; name: string }>;
  realProperties: number;
  counts: Record<string, number>;
  /** Blocking reasons a site is not ready for production. */
  readiness: Array<{ check: string; ok: boolean; detail: string }>;
}

/** Child tables reached directly by property_id. Order is FK-safe. */
const BY_PROPERTY = [
  'laundry_revenue_daily',
  'laundry_cycles',
  'laundry_payments',
  'laundry_accounts',
  'laundry_machines',
  'laundry_controllers',
  'sensor_readings',
  'usage_rollups_hourly',
  'usage_rollups_daily',
  'baselines',
  'anomalies',
  'alerts',
  'alert_rules',
  'devices',
  'integrations',
  'push_subscriptions',
  'units',
  'buildings',
];

export async function getStatus(): Promise<DemoStatus> {
  const demo = await query(
    'SELECT id, external_id, name FROM properties WHERE is_demo ORDER BY name'
  );
  const real = await query('SELECT COUNT(*)::int AS count FROM properties WHERE NOT is_demo');

  const counts: Record<string, number> = {};
  if (demo.rows.length > 0) {
    const ids = demo.rows.map((row: any) => row.id);
    for (const table of ['units', 'devices', 'alerts', 'laundry_machines', 'laundry_cycles', 'sensor_readings']) {
      const result = await query(
        `SELECT COUNT(*)::int AS count FROM ${table} WHERE property_id = ANY($1::uuid[])`,
        [ids]
      );
      counts[table] = result.rows[0].count;
    }
  }

  return {
    enabled: process.env.DEMO_MODE === 'true' || demo.rows.length > 0,
    demoProperties: demo.rows,
    realProperties: real.rows[0].count,
    counts,
    readiness: await checkReadiness(demo.rows.length),
  };
}

/**
 * Production readiness. Each item is something that silently misbehaves or
 * loses money if left as-is - not a style checklist.
 */
async function checkReadiness(demoPropertyCount: number): Promise<DemoStatus['readiness']> {
  const checks: DemoStatus['readiness'] = [];

  checks.push({
    check: 'Sample data removed',
    ok: demoPropertyCount === 0,
    detail:
      demoPropertyCount === 0
        ? 'No demo properties present'
        : `${demoPropertyCount} demo propert${demoPropertyCount === 1 ? 'y' : 'ies'} still loaded`,
  });

  const provider = process.env.LAUNDRY_PAYMENT_PROVIDER || 'test';
  checks.push({
    check: 'Real payment provider',
    ok: provider !== 'test',
    detail:
      provider === 'test'
        ? 'Test provider authorizes without taking money - laundry would be free'
        : `${provider} configured`,
  });

  checks.push({
    check: 'Test payments disabled',
    ok: process.env.LAUNDRY_PAYMENTS_ALLOW_TEST !== 'true',
    detail:
      process.env.LAUNDRY_PAYMENTS_ALLOW_TEST === 'true'
        ? 'LAUNDRY_PAYMENTS_ALLOW_TEST is true'
        : 'Disabled',
  });

  checks.push({
    check: 'TLS enabled',
    ok: process.env.TLS_ENABLED === 'true',
    detail:
      process.env.TLS_ENABLED === 'true'
        ? 'HTTPS active'
        : 'Plaintext HTTP - unacceptable for card payments',
  });

  const qrBase = process.env.LAUNDRY_QR_BASE_URL || '';
  checks.push({
    check: 'QR base URL is reachable',
    ok: !!qrBase && !/localhost|127\.0\.0\.1/.test(qrBase),
    detail: /localhost|127\.0\.0\.1/.test(qrBase)
      ? `${qrBase} - printed labels would only work on this machine`
      : qrBase || 'Not set',
  });

  checks.push({
    check: 'Admin console key set',
    ok: !!process.env.ADMIN_API_KEY,
    detail: process.env.ADMIN_API_KEY ? 'Configured' : 'Not set',
  });

  const weakPolicy = parseInt(process.env.AUTH_MIN_PASSWORD_LENGTH || '12') < 12;
  checks.push({
    check: 'Password policy',
    ok: !weakPolicy,
    detail: weakPolicy
      ? `Minimum length lowered to ${process.env.AUTH_MIN_PASSWORD_LENGTH}`
      : 'At least 12 characters',
  });

  // An unprovisioned controller means the relay map has not been checked
  // against real wiring, so a vend could start somebody else's machine.
  try {
    const unverified = await query(
      `SELECT COUNT(*)::int AS count FROM laundry_controllers
       WHERE provisioned IS NOT TRUE
         AND property_id IN (SELECT id FROM properties WHERE NOT is_demo)`
    );
    checks.push({
      check: 'Controller relay maps verified',
      ok: unverified.rows[0].count === 0,
      detail:
        unverified.rows[0].count === 0
          ? 'All controllers provisioned'
          : `${unverified.rows[0].count} controller(s) not provisioned - vends are refused until a human confirms the wiring`,
    });
  } catch {
    /* column may not exist on an older schema */
  }

  const admins = await query(
    `SELECT COUNT(*)::int AS count FROM users
     WHERE role = 'admin' AND status = 'active' AND password_hash IS NOT NULL`
  );
  checks.push({
    check: 'At least two administrators',
    ok: admins.rows[0].count >= 2,
    detail:
      admins.rows[0].count >= 2
        ? `${admins.rows[0].count} active admins`
        : 'Only one admin - no way back in if that account is lost',
  });

  return checks;
}

/**
 * Remove every demo property and everything hanging off it.
 *
 * Runs in a single transaction, so a failure part-way leaves the database
 * untouched rather than half-cleared.
 */
export async function purgeDemoData(actor: string): Promise<{ deleted: Record<string, number> }> {
  const demo = await query('SELECT id, name FROM properties WHERE is_demo');
  if (demo.rows.length === 0) {
    return { deleted: {} };
  }

  const ids = demo.rows.map((row: any) => row.id);
  const deleted: Record<string, number> = {};

  const pool = await getPool();
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // Two laundry tables reach a property only through machine_id, so they
    // must go before the machines they point at.
    const machines = await client.query(
      'SELECT id FROM laundry_machines WHERE property_id = ANY($1::uuid[])',
      [ids]
    );
    const machineIds = machines.rows.map((row: any) => row.id);

    if (machineIds.length > 0) {
      for (const table of ['laundry_vend_commands', 'laundry_pockets']) {
        const result = await client.query(
          `DELETE FROM ${table} WHERE machine_id = ANY($1::uuid[]) RETURNING 1`,
          [machineIds]
        );
        deleted[table] = result.rowCount || 0;
      }
    }

    // Credit ledger reaches a property through its account.
    const ledger = await client.query(
      `DELETE FROM laundry_credit_txns
       WHERE account_id IN (SELECT id FROM laundry_accounts WHERE property_id = ANY($1::uuid[]))
       RETURNING 1`,
      [ids]
    );
    deleted.laundry_credit_txns = ledger.rowCount || 0;

    for (const table of BY_PROPERTY) {
      const result = await client.query(
        `DELETE FROM ${table} WHERE property_id = ANY($1::uuid[]) RETURNING 1`,
        [ids]
      );
      deleted[table] = result.rowCount || 0;
    }

    // Guard: refuse to delete anything not flagged as demo. Belt and braces
    // against a future edit to the id list above.
    const check = await client.query(
      'SELECT COUNT(*)::int AS count FROM properties WHERE id = ANY($1::uuid[]) AND NOT is_demo',
      [ids]
    );
    if (check.rows[0].count > 0) {
      throw new DemoError('Refusing to continue: the delete set includes a non-demo property');
    }

    const properties = await client.query(
      'DELETE FROM properties WHERE id = ANY($1::uuid[]) AND is_demo RETURNING 1',
      [ids]
    );
    deleted.properties = properties.rowCount || 0;

    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    logger.error('Demo purge failed and was rolled back', { error });
    throw error;
  } finally {
    client.release();
  }

  logger.warn('Demo data purged', { actor, deleted });
  return { deleted };
}
