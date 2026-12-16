// Vend orchestrator: the "send a signal when credits are purchased" path.
//
// Sequence, and why it's ordered this way:
//
//   1. Validate the machine and price, and compute the pulse count, BEFORE
//      touching money. A machine that's offline or a price that needs more
//      pulses than allowed must fail without ever debiting an account.
//   2. Debit the account and create the vend command in ONE transaction, so we
//      can never have a charge without a command (or a command without a
//      charge) if the process dies mid-flight.
//   3. Publish to the edge controller AFTER the commit. The command row is the
//      durable record; the MQTT publish is a best-effort delivery on top of it.
//      If the publish fails we refund immediately.
//   4. A vend is only "successful" once a cycle actually starts. Pulses
//      delivered into a machine nobody then starts is a failure we refund -
//      see reconcileOpenVends().
//
// The shared-escrow caveat from database/schema.sql applies throughout: on a
// stacked MLE22 the coin input is shared, so `intended_pocket_id` is what the
// buyer asked for and `attributed_pocket_id` is what actually ran.
import { randomUUID } from 'crypto';
import { Logger } from '@aws-lambda-powertools/logger';
import { query, transaction } from '../../shared/database';
import { getVendDriver } from './drivers';
import { applyLedgerEntryWithClient, refundVend } from './credits';
import { attachVendToPayment, refundPaymentForVend } from './payments';
import { publishVendCommand } from './transport';
import { CreditTxnType, LaundryController, LaundryError, LaundryMachine, VendStatus } from './types';

const logger = new Logger({ serviceName: 'laundry-vend' });

/** How long a machine can go unheard-from before we refuse to sell for it. */
const OFFLINE_AFTER_SECONDS = parseInt(process.env.LAUNDRY_OFFLINE_AFTER_SECONDS || '300');
/** How long the buyer has to actually start a cycle before we refund. */
const VEND_TIMEOUT_SECONDS = parseInt(process.env.LAUNDRY_VEND_TIMEOUT_SECONDS || '300');

export interface RequestVendParams {
  machineExternalId: string;
  /** Required when the cabinet has more than one pocket - it sets the price. */
  pocketExternalId?: string;
  /** Omit for a comped vend (maintenance/test): no account is charged. */
  accountExternalId?: string;
  /** Overrides the pocket's configured price. Use for promos/partial vends. */
  amountCents?: number;
  /**
   * Funding source for a walk-up QR payment, as an alternative to charging a
   * prepaid account. Exactly one of accountExternalId / paymentId should be
   * set; neither means a comped vend (maintenance/test).
   */
  paymentId?: string;
  idempotencyKey: string;
  requestedBy?: string;
}

export interface RequestVendResult {
  command: any;
  pulses: number;
  deliveredCents: number;
  balanceAfterCents: number | null;
  replayed: boolean;
}

async function loadMachine(externalId: string): Promise<LaundryMachine> {
  const result = await query('SELECT * FROM laundry_machines WHERE external_id = $1', [externalId]);
  if (result.rows.length === 0) {
    throw new LaundryError(`Laundry machine '${externalId}' not found`, 'MACHINE_NOT_FOUND', 404);
  }
  return result.rows[0];
}

async function loadController(machine: LaundryMachine): Promise<LaundryController> {
  if (!machine.controller_id) {
    throw new LaundryError(
      `Machine '${machine.external_id}' is not assigned to a controller, so there is nothing to ` +
        `send the vend signal to`,
      'NO_CONTROLLER',
      409
    );
  }

  const result = await query('SELECT * FROM laundry_controllers WHERE id = $1', [machine.controller_id]);
  if (result.rows.length === 0) {
    throw new LaundryError(`Controller for '${machine.external_id}' not found`, 'NO_CONTROLLER', 409);
  }
  return result.rows[0];
}

/**
 * Which relay authorizes this drum.
 *
 * Shared-escrow cabinets (the default, unvalidated-otherwise assumption) have
 * one relay on the cabinet's single coin input. Only when the board has been
 * verified to expose a separate vend line per drum does each pocket get its
 * own relay. See the schema note on `independent_pocket_vend`.
 */
function resolveRelayChannel(machine: LaundryMachine, pocket: any): number {
  if (machine.independent_pocket_vend) {
    if (!pocket.relay_channel) {
      throw new LaundryError(
        `Machine '${machine.external_id}' is set for independent per-drum vending but pocket ` +
          `'${pocket.external_id}' has no relay_channel assigned`,
        'NO_RELAY_CHANNEL',
        409
      );
    }
    return pocket.relay_channel;
  }

  if (!machine.vend_relay_channel) {
    throw new LaundryError(
      `Machine '${machine.external_id}' has no vend_relay_channel assigned`,
      'NO_RELAY_CHANNEL',
      409
    );
  }
  return machine.vend_relay_channel;
}

async function resolvePocket(machine: LaundryMachine, pocketExternalId?: string): Promise<any> {
  const result = await query(
    'SELECT * FROM laundry_pockets WHERE machine_id = $1 ORDER BY pocket_type',
    [machine.id]
  );
  const pockets = result.rows;

  if (pockets.length === 0) {
    throw new LaundryError(
      `Machine '${machine.external_id}' has no pockets configured`,
      'NO_POCKETS',
      409
    );
  }

  if (pocketExternalId) {
    const pocket = pockets.find((p: any) => p.external_id === pocketExternalId);
    if (!pocket) {
      throw new LaundryError(
        `Pocket '${pocketExternalId}' is not part of machine '${machine.external_id}'`,
        'POCKET_NOT_FOUND',
        404
      );
    }
    return pocket;
  }

  if (pockets.length > 1) {
    throw new LaundryError(
      `Machine '${machine.external_id}' is a stack with ${pockets.length} pockets ` +
        `(${pockets.map((p: any) => p.external_id).join(', ')}); specify which one to price the vend against`,
      'POCKET_REQUIRED'
    );
  }

  return pockets[0];
}

function assertVendable(machine: LaundryMachine, pocket: any, controller: LaundryController): void {
  if (!controller.enabled) {
    throw new LaundryError(
      `Controller '${controller.external_id}' is disabled`,
      'CONTROLLER_DISABLED',
      409
    );
  }
  if (!machine.vend_enabled) {
    throw new LaundryError(
      `Vending is disabled on machine '${machine.external_id}'`,
      'VEND_DISABLED',
      409
    );
  }
  if (machine.status === 'maintenance' || machine.status === 'out_of_order') {
    throw new LaundryError(
      `Machine '${machine.external_id}' is ${machine.status}`,
      'MACHINE_UNAVAILABLE',
      409
    );
  }
  if (pocket.out_of_order) {
    throw new LaundryError(`Pocket '${pocket.external_id}' is out of order`, 'POCKET_UNAVAILABLE', 409);
  }
  if (pocket.is_running) {
    throw new LaundryError(
      `Pocket '${pocket.external_id}' is already running; wait for the cycle to finish`,
      'POCKET_BUSY',
      409
    );
  }

  // Don't sell a cycle we can't deliver. An offline controller means the pulses
  // would never reach the coin input.
  const lastSeen = controller.last_seen ? new Date(controller.last_seen).getTime() : 0;
  const ageSeconds = (Date.now() - lastSeen) / 1000;
  if (!controller.last_seen || ageSeconds > OFFLINE_AFTER_SECONDS) {
    throw new LaundryError(
      `Controller '${controller.external_id}' has not reported in ${
        controller.last_seen ? `${Math.round(ageSeconds)}s` : 'ever'
      }; refusing to charge for a vend we can't deliver`,
      'CONTROLLER_OFFLINE',
      503
    );
  }
}

/**
 * Return the customer's money, whichever way they paid. Safe to call twice -
 * both underlying refunds are idempotent.
 */
async function settleRefund(commandId: string, reason: string): Promise<void> {
  await refundVend(commandId, reason);
  await refundPaymentForVend(commandId, reason);
}

export async function requestVend(params: RequestVendParams): Promise<RequestVendResult> {
  // Replay: same idempotency key returns the original command, no new charge.
  const existing = await query('SELECT * FROM laundry_vend_commands WHERE idempotency_key = $1', [
    params.idempotencyKey,
  ]);
  if (existing.rows.length > 0) {
    const command = existing.rows[0];
    logger.info('Vend request replayed', { idempotencyKey: params.idempotencyKey, commandId: command.id });
    return {
      command,
      pulses: command.pulses_required,
      deliveredCents: command.amount_cents,
      balanceAfterCents: null,
      replayed: true,
    };
  }

  const machine = await loadMachine(params.machineExternalId);
  const pocket = await resolvePocket(machine, params.pocketExternalId);
  const controller = await loadController(machine);
  assertVendable(machine, pocket, controller);

  const amountCents = params.amountCents ?? pocket.vend_price_cents;
  if (!Number.isInteger(amountCents) || amountCents < 0) {
    throw new LaundryError(`Invalid vend amount: ${amountCents}`, 'INVALID_AMOUNT');
  }

  // Build the dispatch first: this validates the relay and pulse count against
  // the hardware's limits and throws for unsupported control types (Gen2
  // serial) before any money moves.
  const driver = getVendDriver(machine.control_type);
  const commandId = randomUUID();
  const expiresAt = new Date(Date.now() + VEND_TIMEOUT_SECONDS * 1000);
  const dispatch = driver.buildDispatch({
    commandId,
    machine,
    controller,
    relayChannel: resolveRelayChannel(machine, pocket),
    amountCents,
    expiresAt,
  });

  const { command, balanceAfterCents } = await transaction(async (client) => {
    const commandResult = await client.query(
      `INSERT INTO laundry_vend_commands (
         id, machine_id, account_id, intended_pocket_id, status, amount_cents,
         pulses_required, relay_channel, idempotency_key, expires_at,
         requested_by, payment_id, metadata
       ) VALUES ($1, $2, $3, $4, 'pending', $5, $6, $7, $8, $9, $10, $11, $12)
       RETURNING *`,
      [
        commandId,
        machine.id,
        null,
        pocket.id,
        amountCents,
        dispatch.pulses,
        dispatch.payload.relay ?? null,
        params.idempotencyKey,
        expiresAt,
        params.requestedBy || null,
        params.paymentId || null,
        {
          delivered_cents: dispatch.deliveredCents,
          control_type: machine.control_type,
          controller: controller.external_id,
          independent_pocket_vend: machine.independent_pocket_vend,
        },
      ]
    );

    let balance: number | null = null;

    if (params.accountExternalId && amountCents > 0) {
      const accountResult = await client.query(
        'SELECT id FROM laundry_accounts WHERE external_id = $1',
        [params.accountExternalId]
      );
      if (accountResult.rows.length === 0) {
        throw new LaundryError(
          `Laundry account '${params.accountExternalId}' not found`,
          'ACCOUNT_NOT_FOUND',
          404
        );
      }
      const accountId = accountResult.rows[0].id;

      const ledger = await applyLedgerEntryWithClient(client, {
        accountId,
        txnType: CreditTxnType.VEND_DEBIT,
        amountCents: -amountCents,
        idempotencyKey: `vend:${commandId}`,
        vendCommandId: commandId,
        note: `Vend on ${machine.external_id} (${pocket.pocket_type})`,
        createdBy: params.requestedBy,
      });
      balance = ledger.balanceAfterCents;

      await client.query('UPDATE laundry_vend_commands SET account_id = $1 WHERE id = $2', [
        accountId,
        commandId,
      ]);
    }

    return { command: commandResult.rows[0], balanceAfterCents: balance };
  });

  if (params.paymentId) {
    await attachVendToPayment(params.paymentId, commandId);
  }

  // Committed: the charge and the command now exist together. Deliver it.
  //
  // This publish happens EXACTLY ONCE. Per the hardware spec, a physical vend
  // must never be retried when its execution status is unknown - a second
  // pulse train could credit the machine twice. If delivery fails we refund
  // and surface the failure instead of retrying.
  try {
    await publishVendCommand(dispatch.topic, dispatch.payload);
    await query(
      `UPDATE laundry_vend_commands
       SET status = 'dispatched', dispatched_at = NOW(), attempts = attempts + 1
       WHERE id = $1`,
      [commandId]
    );
  } catch (error) {
    const reason = `Dispatch failed: ${error instanceof Error ? error.message : String(error)}`;
    logger.error('Vend dispatch failed; refunding', { commandId, error });
    await query(
      `UPDATE laundry_vend_commands SET status = 'failed', failure_reason = $2, attempts = attempts + 1
       WHERE id = $1`,
      [commandId, reason]
    );
    await settleRefund(commandId, reason);
    throw new LaundryError(
      `Could not reach machine '${machine.external_id}'; you have not been charged`,
      'DISPATCH_FAILED',
      503
    );
  }

  return {
    command: { ...command, status: VendStatus.DISPATCHED },
    pulses: dispatch.pulses,
    deliveredCents: dispatch.deliveredCents,
    balanceAfterCents,
    replayed: false,
  };
}

/**
 * Handle `laundry/<edge>/vend/ack` from the controller. The controller reports
 * whether it actually drove the pulses; a rejection refunds straight away
 * rather than waiting for the reconciler.
 */
export async function handleVendAck(mqttClientId: string, payload: any): Promise<void> {
  const commandId = payload.command_id;
  if (!commandId) {
    logger.warn('Vend ack without command_id', { mqttClientId, payload });
    return;
  }

  const result = await query(
    `SELECT v.*, m.external_id AS machine_external_id
     FROM laundry_vend_commands v
     JOIN laundry_machines m ON v.machine_id = m.id
     JOIN laundry_controllers c ON m.controller_id = c.id
     WHERE v.id = $1 AND c.mqtt_client_id = $2`,
    [commandId, mqttClientId]
  );

  if (result.rows.length === 0) {
    logger.warn('Vend ack for unknown command', { mqttClientId, commandId });
    return;
  }

  const command = result.rows[0];
  if (command.refunded_at || command.status === VendStatus.STARTED) {
    logger.info('Ignoring ack for already-settled vend', { commandId, status: command.status });
    return;
  }

  const accepted = payload.status === 'accepted' || payload.status === 'completed';

  if (!accepted) {
    const reason = `Edge controller rejected vend: ${payload.error || payload.status || 'unknown'}`;
    await query(
      `UPDATE laundry_vend_commands SET status = 'failed', failure_reason = $2, pulses_delivered = $3
       WHERE id = $1`,
      [commandId, reason, payload.pulses_delivered ?? null]
    );
    await settleRefund(commandId, reason);
    return;
  }

  await query(
    `UPDATE laundry_vend_commands
     SET status = 'acked', acked_at = NOW(), pulses_delivered = $2
     WHERE id = $1`,
    [commandId, payload.pulses_delivered ?? command.pulses_required]
  );

  logger.info('Vend acknowledged by controller', {
    commandId,
    machine: command.machine_external_id,
    pulsesDelivered: payload.pulses_delivered,
  });
}

/**
 * Refund vends whose pulses went in but where no cycle ever started, and fail
 * ones that were never acknowledged. Run on a schedule (see local/scheduler.ts).
 */
export async function reconcileOpenVends(): Promise<number> {
  const result = await query(
    `SELECT id, status, machine_id FROM laundry_vend_commands
     WHERE status IN ('pending', 'dispatched', 'acked')
       AND expires_at < NOW()`
  );

  for (const command of result.rows) {
    const reason =
      command.status === 'acked'
        ? 'Credit was delivered to the machine but no cycle started before the vend expired'
        : `Vend was never acknowledged by the edge controller (stuck in '${command.status}')`;

    await query(`UPDATE laundry_vend_commands SET status = 'expired', failure_reason = $2 WHERE id = $1`, [
      command.id,
      reason,
    ]);
    await settleRefund(command.id, reason);
  }

  if (result.rows.length > 0) {
    logger.warn('Reconciled expired vends', { count: result.rows.length });
  }
  return result.rows.length;
}
