// Shared fixtures. Each test file builds its own property/controller/machine
// with a unique prefix so files can't collide on unique constraints.
import { query } from '../src/shared/database';
import { applyLedgerEntry } from '../src/local/laundry/credits';
import { CreditTxnType } from '../src/local/laundry/types';

let seedCounter = 0;

export async function createProperty(externalId: string): Promise<string> {
  const result = await query(
    `INSERT INTO properties (external_id, name) VALUES ($1, $2)
     ON CONFLICT (external_id) DO UPDATE SET name = EXCLUDED.name
     RETURNING id`,
    [externalId, `Test property ${externalId}`]
  );
  return result.rows[0].id;
}

/**
 * Opening balances are seeded through a real ledger entry, never by writing
 * balance_cents directly.
 *
 * Writing the column directly would create an account whose cached balance
 * disagrees with its ledger - precisely the drift condition the fleet health
 * check treats as a red alert - and would quietly invalidate any test that
 * asserts the two match.
 */
export async function createAccount(
  propertyId: string,
  externalId: string,
  balanceCents = 0
): Promise<string> {
  const result = await query(
    `INSERT INTO laundry_accounts (property_id, external_id, holder_name, balance_cents)
     VALUES ($1, $2, $3, 0)
     RETURNING id`,
    [propertyId, externalId, `Holder ${externalId}`]
  );
  const accountId = result.rows[0].id;

  if (balanceCents > 0) {
    await applyLedgerEntry({
      accountId,
      txnType: CreditTxnType.PURCHASE,
      amountCents: balanceCents,
      idempotencyKey: `test-seed:${externalId}:${seedCounter++}`,
      note: 'test opening balance',
    });
  }

  return accountId;
}

export interface MachineFixture {
  controllerId: string;
  machineId: string;
  washerPocketId: string;
  dryerPocketId: string;
  machineExternalId: string;
  washerExternalId: string;
  dryerExternalId: string;
}

/**
 * A stacked cabinet on a controller, mirroring what provisioning produces:
 * shared coin input by default (independent_pocket_vend = false).
 */
export async function createStack(
  propertyId: string,
  prefix: string,
  options: { independent?: boolean; online?: boolean } = {}
): Promise<MachineFixture> {
  const { independent = false, online = true } = options;

  const controller = await query(
    `INSERT INTO laundry_controllers (
       property_id, external_id, name, mqtt_client_id, relay_count, input_count,
       status, enabled, provisioned, last_seen
     ) VALUES ($1, $2, $3, $4, 8, 8, 'online', true, true, $5)
     RETURNING id`,
    [propertyId, `${prefix}-CTRL`, `${prefix} controller`, `${prefix.toLowerCase()}-ctrl`,
     online ? new Date() : null]
  );
  const controllerId = controller.rows[0].id;

  const machine = await query(
    `INSERT INTO laundry_machines (
       property_id, external_id, name, control_type, coin_value_cents,
       pulse_length_ms, pulse_interval_ms, max_pulses_per_vend, controller_id,
       independent_pocket_vend, vend_relay_channel, status, vend_enabled, last_seen
     ) VALUES ($1, $2, $3, 'pd_coin_pulse', 25, 32, 250, 40, $4, $5, $6, 'online', true, $7)
     RETURNING id`,
    [propertyId, prefix, `${prefix} stack`, controllerId, independent, independent ? null : 1,
     online ? new Date() : null]
  );
  const machineId = machine.rows[0].id;

  const washer = await query(
    `INSERT INTO laundry_pockets (
       machine_id, external_id, pocket_type, label, qr_code, controller_id,
       relay_channel, feedback_input_channel, vend_price_cents, pricing_mode,
       expected_cycle_minutes, running_watts_threshold
     ) VALUES ($1, $2, 'washer', 'Washer', $3, $4, $5, 1, 250, 'fixed_vend', 35, 50)
     RETURNING id`,
    [machineId, `${prefix}-washer`, `${prefix}-W`, controllerId, independent ? 1 : null]
  );

  const dryer = await query(
    `INSERT INTO laundry_pockets (
       machine_id, external_id, pocket_type, label, qr_code, controller_id,
       relay_channel, feedback_input_channel, vend_price_cents, pricing_mode,
       expected_cycle_minutes, running_watts_threshold
     ) VALUES ($1, $2, 'dryer', 'Dryer', $3, $4, $5, 2, 175, 'fixed_vend', 45, 50)
     RETURNING id`,
    [machineId, `${prefix}-dryer`, `${prefix}-D`, controllerId, independent ? 2 : null]
  );

  return {
    controllerId,
    machineId,
    washerPocketId: washer.rows[0].id,
    dryerPocketId: dryer.rows[0].id,
    machineExternalId: prefix,
    washerExternalId: `${prefix}-washer`,
    dryerExternalId: `${prefix}-dryer`,
  };
}

export async function getBalance(accountExternalId: string): Promise<number> {
  const result = await query('SELECT balance_cents FROM laundry_accounts WHERE external_id = $1', [
    accountExternalId,
  ]);
  return result.rows[0].balance_cents;
}

/** Sum of the ledger, which must always equal the cached balance. */
export async function getLedgerTotal(accountExternalId: string): Promise<number> {
  const result = await query(
    `SELECT COALESCE(SUM(t.amount_cents), 0)::int AS total
     FROM laundry_credit_txns t
     JOIN laundry_accounts a ON t.account_id = a.id
     WHERE a.external_id = $1`,
    [accountExternalId]
  );
  return result.rows[0].total;
}

export async function countTransactions(accountExternalId: string): Promise<number> {
  const result = await query(
    `SELECT COUNT(*)::int AS count
     FROM laundry_credit_txns t
     JOIN laundry_accounts a ON t.account_id = a.id
     WHERE a.external_id = $1`,
    [accountExternalId]
  );
  return result.rows[0].count;
}
