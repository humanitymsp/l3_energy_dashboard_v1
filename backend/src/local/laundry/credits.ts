// Laundry credit ledger.
//
// Rules this module enforces, because it handles money:
//
//  1. `laundry_credit_txns` is append-only. Corrections are new rows
//     (refund/adjustment), never UPDATEs.
//  2. Every balance change locks the account row FOR UPDATE and writes the
//     ledger row in the same transaction, so concurrent vends can't both see
//     the same balance.
//  3. Every entry carries an `idempotency_key`. Replaying the same key returns
//     the original row instead of moving money twice - payment processors retry
//     webhooks, and a double-credit or double-debit is a real-money bug.
//  4. We store a payment *reference* only. Card data never reaches this server,
//     which keeps the deployment out of PCI scope.
import { PoolClient } from 'pg';
import { Logger } from '@aws-lambda-powertools/logger';
import { query, transaction } from '../../shared/database';
import { CreditTxnType, LaundryError } from './types';

const logger = new Logger({ serviceName: 'laundry-credits' });

export interface LedgerEntryParams {
  accountId: string;
  txnType: CreditTxnType;
  /** Signed: positive credits the account, negative debits it. */
  amountCents: number;
  idempotencyKey: string;
  vendCommandId?: string;
  paymentProvider?: string;
  paymentReference?: string;
  note?: string;
  createdBy?: string;
  metadata?: Record<string, any>;
}

export interface LedgerResult {
  txn: any;
  balanceAfterCents: number;
  /** True when this key was already applied and no money moved. */
  replayed: boolean;
}

/**
 * Apply one ledger entry inside an existing transaction. Callers that need the
 * entry to be atomic with other work (creating a vend command) pass their own
 * client; `applyLedgerEntry` wraps this in its own transaction.
 */
export async function applyLedgerEntryWithClient(
  client: PoolClient,
  params: LedgerEntryParams
): Promise<LedgerResult> {
  const existing = await client.query(
    'SELECT * FROM laundry_credit_txns WHERE idempotency_key = $1',
    [params.idempotencyKey]
  );

  if (existing.rows.length > 0) {
    const txn = existing.rows[0];
    logger.info('Ledger entry replayed; no money moved', {
      idempotencyKey: params.idempotencyKey,
      txnId: txn.id,
    });
    return { txn, balanceAfterCents: txn.balance_after_cents, replayed: true };
  }

  if (!Number.isInteger(params.amountCents)) {
    throw new LaundryError(
      `amountCents must be an integer number of cents, got ${params.amountCents}`,
      'INVALID_AMOUNT'
    );
  }

  const accountResult = await client.query(
    'SELECT id, balance_cents, active FROM laundry_accounts WHERE id = $1 FOR UPDATE',
    [params.accountId]
  );

  if (accountResult.rows.length === 0) {
    throw new LaundryError(`Laundry account ${params.accountId} not found`, 'ACCOUNT_NOT_FOUND', 404);
  }

  const account = accountResult.rows[0];
  if (!account.active && params.amountCents > 0) {
    throw new LaundryError(`Laundry account ${params.accountId} is inactive`, 'ACCOUNT_INACTIVE', 409);
  }

  const balanceAfterCents = account.balance_cents + params.amountCents;
  if (balanceAfterCents < 0) {
    throw new LaundryError(
      `Insufficient laundry credit: balance ${account.balance_cents}c, requested ${-params.amountCents}c`,
      'INSUFFICIENT_FUNDS',
      402
    );
  }

  const txnResult = await client.query(
    `INSERT INTO laundry_credit_txns (
       account_id, txn_type, amount_cents, balance_after_cents, vend_command_id,
       payment_provider, payment_reference, idempotency_key, note, created_by, metadata
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     RETURNING *`,
    [
      params.accountId,
      params.txnType,
      params.amountCents,
      balanceAfterCents,
      params.vendCommandId || null,
      params.paymentProvider || null,
      params.paymentReference || null,
      params.idempotencyKey,
      params.note || null,
      params.createdBy || null,
      params.metadata || {},
    ]
  );

  await client.query('UPDATE laundry_accounts SET balance_cents = $1 WHERE id = $2', [
    balanceAfterCents,
    params.accountId,
  ]);

  logger.info('Ledger entry applied', {
    accountId: params.accountId,
    txnType: params.txnType,
    amountCents: params.amountCents,
    balanceAfterCents,
  });

  return { txn: txnResult.rows[0], balanceAfterCents, replayed: false };
}

export async function applyLedgerEntry(params: LedgerEntryParams): Promise<LedgerResult> {
  return transaction((client) => applyLedgerEntryWithClient(client, params));
}

export async function getAccountByExternalId(externalId: string): Promise<any | null> {
  const result = await query('SELECT * FROM laundry_accounts WHERE external_id = $1', [externalId]);
  return result.rows[0] || null;
}

export async function requireAccountByExternalId(externalId: string): Promise<any> {
  const account = await getAccountByExternalId(externalId);
  if (!account) {
    throw new LaundryError(`Laundry account '${externalId}' not found`, 'ACCOUNT_NOT_FOUND', 404);
  }
  return account;
}

export interface CreateAccountParams {
  propertyExternalId: string;
  externalId: string;
  unitExternalId?: string;
  holderName?: string;
  holderEmail?: string;
}

export async function createAccount(params: CreateAccountParams): Promise<any> {
  const propertyResult = await query('SELECT id FROM properties WHERE external_id = $1', [
    params.propertyExternalId,
  ]);
  if (propertyResult.rows.length === 0) {
    throw new LaundryError(`Property '${params.propertyExternalId}' not found`, 'PROPERTY_NOT_FOUND', 404);
  }
  const propertyId = propertyResult.rows[0].id;

  let unitId: string | null = null;
  if (params.unitExternalId) {
    const unitResult = await query(
      'SELECT id FROM units WHERE external_id = $1 AND property_id = $2',
      [params.unitExternalId, propertyId]
    );
    if (unitResult.rows.length === 0) {
      throw new LaundryError(`Unit '${params.unitExternalId}' not found on that property`, 'UNIT_NOT_FOUND', 404);
    }
    unitId = unitResult.rows[0].id;
  }

  const result = await query(
    `INSERT INTO laundry_accounts (property_id, unit_id, external_id, holder_name, holder_email)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (external_id) DO UPDATE
       SET holder_name = COALESCE(EXCLUDED.holder_name, laundry_accounts.holder_name),
           holder_email = COALESCE(EXCLUDED.holder_email, laundry_accounts.holder_email)
     RETURNING *`,
    [propertyId, unitId, params.externalId, params.holderName || null, params.holderEmail || null]
  );

  return result.rows[0];
}

export interface PurchaseParams {
  accountExternalId: string;
  amountCents: number;
  idempotencyKey: string;
  paymentProvider?: string;
  paymentReference?: string;
  createdBy?: string;
  note?: string;
}

/**
 * Record a credit purchase. Call this from a payment processor webhook (Stripe
 * `checkout.session.completed` or similar) using the processor's event id as
 * the idempotency key - webhooks are delivered more than once by design.
 */
export async function purchaseCredits(params: PurchaseParams): Promise<LedgerResult & { account: any }> {
  if (params.amountCents <= 0) {
    throw new LaundryError('Purchase amount must be positive', 'INVALID_AMOUNT');
  }

  const account = await requireAccountByExternalId(params.accountExternalId);

  const result = await applyLedgerEntry({
    accountId: account.id,
    txnType: CreditTxnType.PURCHASE,
    amountCents: params.amountCents,
    idempotencyKey: params.idempotencyKey,
    paymentProvider: params.paymentProvider,
    paymentReference: params.paymentReference,
    createdBy: params.createdBy,
    note: params.note,
  });

  return { ...result, account: { ...account, balance_cents: result.balanceAfterCents } };
}

/**
 * Return the credit for a vend that never produced a cycle. Idempotent per
 * vend command, so the reconciler can retry safely.
 */
export async function refundVend(
  vendCommandId: string,
  reason: string,
  client?: PoolClient
): Promise<LedgerResult | null> {
  const run = async (c: PoolClient): Promise<LedgerResult | null> => {
    const commandResult = await c.query(
      'SELECT * FROM laundry_vend_commands WHERE id = $1 FOR UPDATE',
      [vendCommandId]
    );
    if (commandResult.rows.length === 0) {
      throw new LaundryError(`Vend command ${vendCommandId} not found`, 'VEND_NOT_FOUND', 404);
    }

    const command = commandResult.rows[0];
    if (command.refunded_at) {
      logger.info('Vend already refunded', { vendCommandId });
      return null;
    }
    if (!command.account_id || command.amount_cents === 0) {
      // Comped vend - nothing was charged, so nothing to return.
      await c.query(
        `UPDATE laundry_vend_commands SET refunded_at = NOW(), status = 'refunded', failure_reason = $2
         WHERE id = $1`,
        [vendCommandId, reason]
      );
      return null;
    }

    const result = await applyLedgerEntryWithClient(c, {
      accountId: command.account_id,
      txnType: CreditTxnType.REFUND,
      amountCents: command.amount_cents,
      idempotencyKey: `refund:${vendCommandId}`,
      vendCommandId,
      note: reason,
      createdBy: 'system',
    });

    await c.query(
      `UPDATE laundry_vend_commands
       SET refunded_at = NOW(), status = 'refunded', failure_reason = $2
       WHERE id = $1`,
      [vendCommandId, reason]
    );

    logger.warn('Vend refunded', { vendCommandId, reason, amountCents: command.amount_cents });
    return result;
  };

  return client ? run(client) : transaction(run);
}

export async function getTransactions(accountExternalId: string, limit = 50): Promise<any[]> {
  const result = await query(
    `SELECT t.id, t.txn_type, t.amount_cents, t.balance_after_cents, t.payment_provider,
            t.payment_reference, t.note, t.created_at, t.vend_command_id
     FROM laundry_credit_txns t
     JOIN laundry_accounts a ON t.account_id = a.id
     WHERE a.external_id = $1
     ORDER BY t.created_at DESC
     LIMIT $2`,
    [accountExternalId, limit]
  );
  return result.rows;
}

/**
 * Verify the cached balance against the ledger. Any drift is a bug; surface it
 * loudly rather than letting it compound.
 */
export async function auditBalances(): Promise<Array<{ external_id: string; balance_cents: number; ledger_cents: number }>> {
  const result = await query(`
    SELECT a.external_id,
           a.balance_cents,
           COALESCE(SUM(t.amount_cents), 0)::int AS ledger_cents
    FROM laundry_accounts a
    LEFT JOIN laundry_credit_txns t ON t.account_id = a.id
    GROUP BY a.id, a.external_id, a.balance_cents
    HAVING a.balance_cents <> COALESCE(SUM(t.amount_cents), 0)
  `);

  if (result.rows.length > 0) {
    logger.error('Laundry account balances do not match the ledger', { drifted: result.rows });
  }
  return result.rows;
}
