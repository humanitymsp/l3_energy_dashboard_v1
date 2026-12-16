// Money-handling invariants for the credit ledger.
//
// Each test states the real-world failure it prevents, because that is the
// reason to keep it.
import {
  applyLedgerEntry,
  createAccount as createAccountApi,
  getTransactions,
  purchaseCredits,
  refundVend,
} from '../src/local/laundry/credits';
import { CreditTxnType, LaundryError } from '../src/local/laundry/types';
import { query } from '../src/shared/database';
import {
  countTransactions,
  createAccount,
  createProperty,
  createStack,
  getBalance,
  getLedgerTotal,
} from './helpers';

const PROPERTY = 'TEST-PROP-CREDITS';
let propertyId: string;

beforeAll(async () => {
  propertyId = await createProperty(PROPERTY);
});

afterAll(async () => {
  const { getPool } = await import('../src/shared/database');
  await (await getPool()).end();
});

describe('purchaseCredits', () => {
  it('credits the account and records a ledger entry', async () => {
    await createAccount(propertyId, 'ACC-BASIC');

    const result = await purchaseCredits({
      accountExternalId: 'ACC-BASIC',
      amountCents: 2000,
      idempotencyKey: 'pur-basic-1',
      paymentProvider: 'test',
    });

    expect(result.balanceAfterCents).toBe(2000);
    expect(await getBalance('ACC-BASIC')).toBe(2000);
    expect(await getLedgerTotal('ACC-BASIC')).toBe(2000);
  });

  // Payment processors redeliver webhooks. Without idempotency this is a
  // double-credit, i.e. giving away laundry.
  it('does not credit twice for a replayed idempotency key', async () => {
    await createAccount(propertyId, 'ACC-REPLAY');

    const first = await purchaseCredits({
      accountExternalId: 'ACC-REPLAY',
      amountCents: 1500,
      idempotencyKey: 'pur-replay-1',
    });
    const second = await purchaseCredits({
      accountExternalId: 'ACC-REPLAY',
      amountCents: 1500,
      idempotencyKey: 'pur-replay-1',
    });

    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.txn.id).toBe(first.txn.id);
    expect(await getBalance('ACC-REPLAY')).toBe(1500);
    expect(await countTransactions('ACC-REPLAY')).toBe(1);
  });

  it('rejects a non-positive purchase', async () => {
    await createAccount(propertyId, 'ACC-ZERO');
    await expect(
      purchaseCredits({ accountExternalId: 'ACC-ZERO', amountCents: 0, idempotencyKey: 'pur-zero' })
    ).rejects.toThrow(LaundryError);
  });

  it('rejects a purchase for an unknown account', async () => {
    await expect(
      purchaseCredits({ accountExternalId: 'NOPE', amountCents: 100, idempotencyKey: 'pur-nope' })
    ).rejects.toThrow(/not found/i);
  });
});

describe('debits', () => {
  it('refuses to spend more than the balance', async () => {
    await createAccount(propertyId, 'ACC-POOR', 100);
    // Compare against the count after seeding, so the assertion is about the
    // rejected debit adding nothing rather than about the fixture.
    const txnsBefore = await countTransactions('ACC-POOR');

    await expect(
      applyLedgerEntry({
        accountId: (await query('SELECT id FROM laundry_accounts WHERE external_id = $1', ['ACC-POOR']))
          .rows[0].id,
        txnType: CreditTxnType.VEND_DEBIT,
        amountCents: -250,
        idempotencyKey: 'debit-poor-1',
      })
    ).rejects.toThrow(/insufficient/i);

    expect(await getBalance('ACC-POOR')).toBe(100);
    // A rejected debit must leave no trace in the append-only ledger.
    expect(await countTransactions('ACC-POOR')).toBe(txnsBefore);
  });

  // The invariant that matters most: two vends starting at the same moment on
  // a balance that only covers one must not both succeed. This is what the
  // SELECT ... FOR UPDATE in applyLedgerEntryWithClient exists for.
  it('does not allow concurrent debits to oversell a balance', async () => {
    await createAccount(propertyId, 'ACC-RACE', 250);
    const accountId = (
      await query('SELECT id FROM laundry_accounts WHERE external_id = $1', ['ACC-RACE'])
    ).rows[0].id;

    const debit = (key: string) =>
      applyLedgerEntry({
        accountId,
        txnType: CreditTxnType.VEND_DEBIT,
        amountCents: -250,
        idempotencyKey: key,
      });

    const results = await Promise.allSettled([debit('race-a'), debit('race-b')]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(await getBalance('ACC-RACE')).toBe(0);
    // The ledger must still reconcile to the balance after a contended write.
    expect(await getLedgerTotal('ACC-RACE')).toBe(0);
  });

  // The cached balance is a performance convenience; the ledger is the truth.
  // If they ever disagree, the fleet health check raises it as a red alert, so
  // the two must stay equal through every operation.
  it('keeps the cached balance equal to the ledger sum', async () => {
    await createAccount(propertyId, 'ACC-SUM');
    const accountId = (
      await query('SELECT id FROM laundry_accounts WHERE external_id = $1', ['ACC-SUM'])
    ).rows[0].id;

    await purchaseCredits({
      accountExternalId: 'ACC-SUM',
      amountCents: 1000,
      idempotencyKey: 'sum-pur-1',
    });
    await applyLedgerEntry({
      accountId,
      txnType: CreditTxnType.VEND_DEBIT,
      amountCents: -250,
      idempotencyKey: 'sum-debit-1',
    });
    await applyLedgerEntry({
      accountId,
      txnType: CreditTxnType.ADJUSTMENT,
      amountCents: 75,
      idempotencyKey: 'sum-adj-1',
    });

    expect(await getBalance('ACC-SUM')).toBe(825);
    expect(await getLedgerTotal('ACC-SUM')).toBe(825);
  });
});

describe('refundVend', () => {
  let machineId: string;
  let accountId: string;

  beforeAll(async () => {
    const stack = await createStack(propertyId, 'TSTACK-REFUND');
    machineId = stack.machineId;
    accountId = await createAccount(propertyId, 'ACC-REFUND', 1000);
  });

  async function createVend(key: string, amountCents = 250): Promise<string> {
    const result = await query(
      `INSERT INTO laundry_vend_commands (
         machine_id, account_id, status, amount_cents, pulses_required,
         idempotency_key, expires_at
       ) VALUES ($1, $2, 'acked', $3, 10, $4, NOW() + INTERVAL '5 minutes')
       RETURNING id`,
      [machineId, accountId, amountCents, key]
    );
    const vendId = result.rows[0].id;

    await applyLedgerEntry({
      accountId,
      txnType: CreditTxnType.VEND_DEBIT,
      amountCents: -amountCents,
      idempotencyKey: `vend:${vendId}`,
      vendCommandId: vendId,
    });

    return vendId;
  }

  it('returns the money and marks the vend refunded', async () => {
    const before = await getBalance('ACC-REFUND');
    const vendId = await createVend('refund-1');
    expect(await getBalance('ACC-REFUND')).toBe(before - 250);

    await refundVend(vendId, 'no cycle started');

    expect(await getBalance('ACC-REFUND')).toBe(before);
    const vend = await query('SELECT status, refunded_at FROM laundry_vend_commands WHERE id = $1', [
      vendId,
    ]);
    expect(vend.rows[0].status).toBe('refunded');
    expect(vend.rows[0].refunded_at).not.toBeNull();
  });

  // The reconciler runs every minute and may see the same expired vend twice.
  // Refunding twice would create money out of nothing.
  it('is idempotent - a second refund does not pay out again', async () => {
    const before = await getBalance('ACC-REFUND');
    const vendId = await createVend('refund-2');

    await refundVend(vendId, 'first');
    const afterFirst = await getBalance('ACC-REFUND');
    const second = await refundVend(vendId, 'second');

    expect(second).toBeNull();
    expect(afterFirst).toBe(before);
    expect(await getBalance('ACC-REFUND')).toBe(before);
  });
});

describe('createAccount', () => {
  it('is idempotent on external_id', async () => {
    await createAccountApi({
      propertyExternalId: PROPERTY,
      externalId: 'ACC-UPSERT',
      holderName: 'First Name',
    });
    const second = await createAccountApi({
      propertyExternalId: PROPERTY,
      externalId: 'ACC-UPSERT',
      holderName: 'Second Name',
    });

    expect(second.holder_name).toBe('Second Name');
    const all = await query('SELECT COUNT(*)::int AS c FROM laundry_accounts WHERE external_id = $1', [
      'ACC-UPSERT',
    ]);
    expect(all.rows[0].c).toBe(1);
  });

  it('lists transactions newest first', async () => {
    await createAccount(propertyId, 'ACC-LIST');
    await purchaseCredits({
      accountExternalId: 'ACC-LIST',
      amountCents: 500,
      idempotencyKey: 'list-1',
    });
    await purchaseCredits({
      accountExternalId: 'ACC-LIST',
      amountCents: 700,
      idempotencyKey: 'list-2',
    });

    const txns = await getTransactions('ACC-LIST');
    expect(txns).toHaveLength(2);
    expect(txns[0].balance_after_cents).toBe(1200);
  });
});
