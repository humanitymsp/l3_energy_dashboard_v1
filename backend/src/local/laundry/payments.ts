// Payment provider abstraction for the QR / pay-per-use flow.
//
// The real processor is out of scope for now, so this ships with a TEST
// provider that authorizes without moving money. Everything else in the system
// talks to the `PaymentProvider` interface, so swapping in Stripe (or anything
// else) is a new class plus a config value - no changes to the vend path.
//
// Two non-negotiables baked in here:
//
//  1. Card data NEVER reaches this server. A provider returns a reference; we
//     store the reference. That keeps the on-prem deployment out of PCI scope.
//  2. The test provider must be impossible to use by accident in production:
//     it refuses to load unless explicitly enabled.
import { randomUUID } from 'crypto';
import { Logger } from '@aws-lambda-powertools/logger';
import { query } from '../../shared/database';
import { LaundryError } from './types';

const logger = new Logger({ serviceName: 'laundry-payments' });

export enum PaymentStatus {
  PENDING = 'pending',
  AUTHORIZED = 'authorized',
  CAPTURED = 'captured',
  FAILED = 'failed',
  REFUNDED = 'refunded',
  VOIDED = 'voided',
}

export interface AuthorizeRequest {
  amountCents: number;
  currency: string;
  /** Drum being paid for, for the provider's description/metadata. */
  description: string;
  idempotencyKey: string;
  metadata?: Record<string, any>;
}

export interface AuthorizeResult {
  status: PaymentStatus;
  providerReference: string;
  failureReason?: string;
  /** Set when the provider needs the customer to complete a hosted step. */
  redirectUrl?: string;
}

export interface PaymentProvider {
  readonly name: string;
  /** True when the customer must be sent elsewhere to finish paying. */
  readonly requiresRedirect: boolean;
  authorize(request: AuthorizeRequest): Promise<AuthorizeResult>;
  capture(providerReference: string): Promise<AuthorizeResult>;
  refund(providerReference: string, amountCents: number, reason: string): Promise<AuthorizeResult>;
}

/**
 * Development provider: authorizes instantly, moves no money.
 *
 * Guarded by LAUNDRY_PAYMENTS_ALLOW_TEST so it can't quietly become the
 * production path - a site that forgot to configure a real processor fails
 * loudly instead of giving away free cycles.
 */
export class TestPaymentProvider implements PaymentProvider {
  readonly name = 'test';
  readonly requiresRedirect = false;

  constructor() {
    if (process.env.LAUNDRY_PAYMENTS_ALLOW_TEST !== 'true') {
      throw new LaundryError(
        'The test payment provider is disabled. Set LAUNDRY_PAYMENTS_ALLOW_TEST=true for ' +
          'development, or configure a real provider via LAUNDRY_PAYMENT_PROVIDER.',
        'TEST_PROVIDER_DISABLED',
        500
      );
    }
  }

  async authorize(request: AuthorizeRequest): Promise<AuthorizeResult> {
    // A deterministic failure hook, so the refund/fail paths can be exercised
    // from the UI without special tooling.
    if (request.metadata?.simulate === 'decline') {
      return {
        status: PaymentStatus.FAILED,
        providerReference: `test_declined_${randomUUID().slice(0, 8)}`,
        failureReason: 'Card declined (simulated)',
      };
    }

    logger.info('TEST payment authorized (no money moved)', {
      amountCents: request.amountCents,
      description: request.description,
    });

    return {
      status: PaymentStatus.AUTHORIZED,
      providerReference: `test_${randomUUID()}`,
    };
  }

  async capture(providerReference: string): Promise<AuthorizeResult> {
    return { status: PaymentStatus.CAPTURED, providerReference };
  }

  async refund(providerReference: string, amountCents: number, reason: string): Promise<AuthorizeResult> {
    logger.info('TEST payment refunded (no money moved)', { providerReference, amountCents, reason });
    return { status: PaymentStatus.REFUNDED, providerReference };
  }
}

let provider: PaymentProvider | null = null;

export function getPaymentProvider(): PaymentProvider {
  if (provider) {
    return provider;
  }

  const configured = process.env.LAUNDRY_PAYMENT_PROVIDER || 'test';

  switch (configured) {
    case 'test':
      provider = new TestPaymentProvider();
      break;
    default:
      // Better to refuse service than to silently fall back to the test
      // provider and hand out free laundry.
      throw new LaundryError(
        `Payment provider '${configured}' is not implemented. Implement the PaymentProvider ` +
          `interface in local/laundry/payments.ts and register it here.`,
        'PAYMENT_PROVIDER_NOT_IMPLEMENTED',
        501
      );
  }

  logger.info('Payment provider initialised', { provider: provider.name });
  return provider;
}

/** Reset the cached provider. Test helper. */
export function resetPaymentProvider(): void {
  provider = null;
}

export interface CreatePaymentParams {
  pocketId: string;
  machineId: string;
  propertyId: string;
  amountCents: number;
  idempotencyKey: string;
  description: string;
  accountId?: string;
  metadata?: Record<string, any>;
}

export interface PaymentRecord {
  id: string;
  status: PaymentStatus;
  provider: string;
  provider_reference?: string;
  amount_cents: number;
  failure_reason?: string;
  replayed: boolean;
}

/**
 * Authorize a one-off payment for a drum and persist the result.
 *
 * Idempotent on `idempotency_key`: a customer double-tapping "Pay" must not be
 * charged twice, and must not trigger a second vend.
 */
export async function authorizePayment(params: CreatePaymentParams): Promise<PaymentRecord> {
  const existing = await query('SELECT * FROM laundry_payments WHERE idempotency_key = $1', [
    params.idempotencyKey,
  ]);

  if (existing.rows.length > 0) {
    const row = existing.rows[0];
    logger.info('Payment request replayed', { paymentId: row.id, status: row.status });
    return {
      id: row.id,
      status: row.status,
      provider: row.provider,
      provider_reference: row.provider_reference,
      amount_cents: row.amount_cents,
      failure_reason: row.failure_reason,
      replayed: true,
    };
  }

  if (!Number.isInteger(params.amountCents) || params.amountCents <= 0) {
    throw new LaundryError(`Invalid payment amount: ${params.amountCents}`, 'INVALID_AMOUNT');
  }

  const paymentProvider = getPaymentProvider();

  const inserted = await query(
    `INSERT INTO laundry_payments (
       pocket_id, machine_id, property_id, account_id, provider, status,
       amount_cents, idempotency_key, metadata
     ) VALUES ($1,$2,$3,$4,$5,'pending',$6,$7,$8)
     RETURNING *`,
    [
      params.pocketId,
      params.machineId,
      params.propertyId,
      params.accountId || null,
      paymentProvider.name,
      params.amountCents,
      params.idempotencyKey,
      params.metadata || {},
    ]
  );

  const payment = inserted.rows[0];

  let result: AuthorizeResult;
  try {
    result = await paymentProvider.authorize({
      amountCents: params.amountCents,
      currency: 'USD',
      description: params.description,
      idempotencyKey: params.idempotencyKey,
      metadata: params.metadata,
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    await query(
      `UPDATE laundry_payments SET status = 'failed', failure_reason = $2 WHERE id = $1`,
      [payment.id, reason]
    );
    throw new LaundryError(`Payment authorization failed: ${reason}`, 'PAYMENT_FAILED', 402);
  }

  await query(
    // $2 is used both as an enum value and in a text comparison, so both uses
    // need an explicit cast - otherwise Postgres reports "inconsistent types
    // deduced for parameter $2".
    `UPDATE laundry_payments
     SET status = $2::laundry_payment_status,
         provider_reference = $3,
         failure_reason = $4,
         authorized_at = CASE WHEN $2::text = 'authorized' THEN NOW() ELSE authorized_at END
     WHERE id = $1`,
    [payment.id, result.status, result.providerReference, result.failureReason || null]
  );

  return {
    id: payment.id,
    status: result.status,
    provider: paymentProvider.name,
    provider_reference: result.providerReference,
    amount_cents: params.amountCents,
    failure_reason: result.failureReason,
    replayed: false,
  };
}

/** Link a payment to the vend it funded. */
export async function attachVendToPayment(paymentId: string, vendCommandId: string): Promise<void> {
  await query('UPDATE laundry_payments SET vend_command_id = $2 WHERE id = $1', [
    paymentId,
    vendCommandId,
  ]);
  await query('UPDATE laundry_vend_commands SET payment_id = $2 WHERE id = $1', [
    vendCommandId,
    paymentId,
  ]);
}

/**
 * Refund a payment whose vend never produced a cycle. Called by the vend
 * reconciler, so it must be safe to call more than once.
 */
export async function refundPaymentForVend(vendCommandId: string, reason: string): Promise<void> {
  const result = await query(
    `SELECT * FROM laundry_payments
     WHERE vend_command_id = $1 AND status IN ('authorized', 'captured')`,
    [vendCommandId]
  );

  if (result.rows.length === 0) {
    return;
  }

  const payment = result.rows[0];
  const paymentProvider = getPaymentProvider();

  try {
    await paymentProvider.refund(payment.provider_reference, payment.amount_cents, reason);
    await query(
      `UPDATE laundry_payments SET status = 'refunded', refunded_at = NOW(), failure_reason = $2
       WHERE id = $1`,
      [payment.id, reason]
    );
    logger.warn('Payment refunded', { paymentId: payment.id, vendCommandId, reason });
  } catch (error) {
    // Leave the row as-is so the next reconciler pass retries. Refund failures
    // must be visible, not swallowed.
    logger.error('Payment refund FAILED - manual intervention needed', {
      paymentId: payment.id,
      providerReference: payment.provider_reference,
      error,
    });
  }
}
