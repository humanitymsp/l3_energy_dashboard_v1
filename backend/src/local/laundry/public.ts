// Customer-facing QR flow. No API key: these endpoints are what a resident's
// phone hits after scanning the label on a machine.
//
// Flow (spec §5):
//   1. scan QR  -> GET  /api/laundry/public/machine/:qrCode   (price + availability)
//   2. pay      -> POST /api/laundry/public/machine/:qrCode/pay
//   3. we authorize the payment, then authorize the vend, then the controller
//      pulses the machine and the customer starts the cycle.
//
// Security posture: these are unauthenticated by necessity (no app, no login),
// so they are deliberately narrow - a caller can look up a machine by its
// printed code and pay that machine's configured price. There is no way to set
// the amount, pick a relay, or address a machine by internal id.
import { randomUUID } from 'crypto';
import { Logger } from '@aws-lambda-powertools/logger';
import { query } from '../../shared/database';
import { authorizePayment, PaymentStatus } from './payments';
import { requestVend } from './vend';
import { LaundryError } from './types';

const logger = new Logger({ serviceName: 'laundry-public' });

const OFFLINE_AFTER_SECONDS = parseInt(process.env.LAUNDRY_OFFLINE_AFTER_SECONDS || '300');

export interface PublicMachineView {
  qr_code: string;
  machine_id: string;
  pocket_id: string;
  display_name: string;
  pocket_type: string;
  location?: string;
  property_name: string;
  price: number;
  price_cents: number;
  expected_cycle_minutes: number;
  available: boolean;
  status: string;
  status_message: string;
  /**
   * True when this cabinet shares one coin input, so paying authorizes the
   * cabinet and the customer must select this drum at the machine. The UI has
   * to say so, or people will think they paid for the wrong one.
   */
  shared_coin_input: boolean;
}

async function loadByQr(qrCode: string): Promise<any> {
  const result = await query(
    `SELECT pk.*, m.external_id AS machine_external_id, m.name AS machine_name,
            m.location, m.status AS machine_status, m.vend_enabled,
            m.independent_pocket_vend, m.control_type, m.property_id,
            m.id AS machine_uuid,
            c.external_id AS controller_external_id, c.last_seen AS controller_last_seen,
            c.enabled AS controller_enabled, c.provisioned AS controller_provisioned,
            p.name AS property_name
     FROM laundry_pockets pk
     JOIN laundry_machines m ON pk.machine_id = m.id
     JOIN properties p ON m.property_id = p.id
     LEFT JOIN laundry_controllers c ON m.controller_id = c.id
     WHERE pk.qr_code = $1`,
    [qrCode]
  );

  if (result.rows.length === 0) {
    throw new LaundryError(`No machine found for code '${qrCode}'`, 'MACHINE_NOT_FOUND', 404);
  }
  return result.rows[0];
}

/** Human-readable availability, used by both the view and the pay guard. */
function assessAvailability(row: any): { available: boolean; status: string; message: string } {
  if (row.out_of_order || row.machine_status === 'out_of_order') {
    return { available: false, status: 'out_of_order', message: 'This machine is out of service.' };
  }
  if (row.machine_status === 'maintenance') {
    return { available: false, status: 'maintenance', message: 'This machine is being serviced.' };
  }
  if (row.is_running) {
    return { available: false, status: 'in_use', message: 'This machine is currently running.' };
  }
  if (!row.vend_enabled || !row.controller_enabled) {
    return { available: false, status: 'unavailable', message: 'Payments are disabled on this machine.' };
  }
  if (!row.controller_external_id) {
    return { available: false, status: 'unavailable', message: 'This machine is not ready for payments yet.' };
  }
  if (!row.controller_provisioned) {
    return {
      available: false,
      status: 'unavailable',
      message: 'This machine is still being installed.',
    };
  }

  const lastSeen = row.controller_last_seen ? new Date(row.controller_last_seen).getTime() : 0;
  if (!lastSeen || (Date.now() - lastSeen) / 1000 > OFFLINE_AFTER_SECONDS) {
    return {
      available: false,
      status: 'offline',
      message: 'This machine is offline. Please try another machine.',
    };
  }

  return { available: true, status: 'available', message: 'Ready to start.' };
}

export async function getPublicMachine(qrCode: string): Promise<PublicMachineView> {
  const row = await loadByQr(qrCode);
  const availability = assessAvailability(row);

  return {
    qr_code: row.qr_code,
    machine_id: row.machine_external_id,
    pocket_id: row.external_id,
    display_name: `${row.machine_name} ${row.label || row.pocket_type}`,
    pocket_type: row.pocket_type,
    location: row.location,
    property_name: row.property_name,
    price: row.vend_price_cents / 100,
    price_cents: row.vend_price_cents,
    expected_cycle_minutes: row.expected_cycle_minutes,
    available: availability.available,
    status: availability.status,
    status_message: availability.message,
    shared_coin_input: !row.independent_pocket_vend,
  };
}

export interface PublicPayParams {
  qrCode: string;
  /** Idempotency key from the customer's browser session. */
  idempotencyKey?: string;
  /** Test-provider hook, e.g. 'decline'. Ignored by real providers. */
  simulate?: string;
}

export interface PublicPayResult {
  payment: { id: string; status: string; amount: number; provider: string };
  vend?: { command_id: string; status: string; expires_at: string };
  machine: PublicMachineView;
  instructions: string;
  error?: string;
}

/**
 * Pay for one cycle on the scanned drum.
 *
 * Ordering matters: authorize the payment first, then the vend. If the vend
 * cannot be delivered we refund immediately rather than keeping money for a
 * cycle the customer never got.
 */
export async function payForMachine(params: PublicPayParams): Promise<PublicPayResult> {
  const row = await loadByQr(params.qrCode);
  const availability = assessAvailability(row);
  const machineView = await getPublicMachine(params.qrCode);

  if (!availability.available) {
    throw new LaundryError(availability.message, `MACHINE_${availability.status.toUpperCase()}`, 409);
  }

  const idempotencyKey = params.idempotencyKey || `qr:${params.qrCode}:${randomUUID()}`;

  const payment = await authorizePayment({
    pocketId: row.id,
    machineId: row.machine_uuid,
    propertyId: row.property_id,
    amountCents: row.vend_price_cents,
    idempotencyKey: `pay:${idempotencyKey}`,
    description: `${row.machine_name} ${row.pocket_type} (${row.qr_code})`,
    metadata: { qr_code: row.qr_code, simulate: params.simulate },
  });

  if (payment.status !== PaymentStatus.AUTHORIZED && payment.status !== PaymentStatus.CAPTURED) {
    return {
      payment: {
        id: payment.id,
        status: payment.status,
        amount: payment.amount_cents / 100,
        provider: payment.provider,
      },
      machine: machineView,
      instructions: 'Payment was not approved. Please try again.',
      error: payment.failure_reason || 'Payment declined',
    };
  }

  try {
    const vend = await requestVend({
      machineExternalId: row.machine_external_id,
      pocketExternalId: row.external_id,
      paymentId: payment.id,
      idempotencyKey: `vend:${idempotencyKey}`,
      requestedBy: `qr:${row.qr_code}`,
    });

    logger.info('QR payment completed', {
      qrCode: row.qr_code,
      paymentId: payment.id,
      commandId: vend.command.id,
    });

    return {
      payment: {
        id: payment.id,
        status: PaymentStatus.AUTHORIZED,
        amount: payment.amount_cents / 100,
        provider: payment.provider,
      },
      vend: {
        command_id: vend.command.id,
        status: vend.command.status,
        expires_at: vend.command.expires_at,
      },
      machine: machineView,
      // The wording has to match the hardware: on a shared coin input the
      // customer must choose the drum themselves.
      instructions: machineView.shared_coin_input
        ? `Credit has been added to ${row.machine_name}. Select the ${row.pocket_type} and start your cycle.`
        : `${machineView.display_name} is now unlocked. Start your cycle.`,
    };
  } catch (error) {
    // requestVend already refunded on dispatch failure; surface the reason.
    const message = error instanceof Error ? error.message : String(error);
    logger.error('QR vend failed after payment', { qrCode: row.qr_code, error: message });
    return {
      payment: {
        id: payment.id,
        status: PaymentStatus.REFUNDED,
        amount: payment.amount_cents / 100,
        provider: payment.provider,
      },
      machine: machineView,
      instructions: 'We could not start that machine, so you have not been charged.',
      error: message,
    };
  }
}

/** Progress for the "waiting for your cycle to start" screen. */
export async function getVendStatus(commandId: string): Promise<any> {
  const result = await query(
    `SELECT v.status, v.expires_at, v.cycle_started_at, v.failure_reason,
            v.refunded_at, pk.pocket_type, pk.qr_code,
            m.name AS machine_name
     FROM laundry_vend_commands v
     JOIN laundry_machines m ON v.machine_id = m.id
     LEFT JOIN laundry_pockets pk ON COALESCE(v.attributed_pocket_id, v.intended_pocket_id) = pk.id
     WHERE v.id = $1`,
    [commandId]
  );

  if (result.rows.length === 0) {
    throw new LaundryError('Unknown vend', 'VEND_NOT_FOUND', 404);
  }

  const row = result.rows[0];
  const stageMessages: Record<string, string> = {
    pending: 'Authorizing...',
    dispatched: 'Sending credit to the machine...',
    acked: 'Credit added - start your cycle at the machine.',
    started: 'Your cycle has started.',
    failed: 'Something went wrong. You have not been charged.',
    expired: 'The machine was not started in time, so you have been refunded.',
    refunded: 'You have been refunded.',
  };

  return {
    status: row.status,
    message: stageMessages[row.status] || row.status,
    cycle_started: !!row.cycle_started_at,
    refunded: !!row.refunded_at,
    expires_at: row.expires_at,
    failure_reason: row.failure_reason,
    machine_name: row.machine_name,
    pocket_type: row.pocket_type,
  };
}
