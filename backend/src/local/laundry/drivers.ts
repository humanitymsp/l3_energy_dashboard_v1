// Vend drivers: turn "this customer paid for drum X" into a concrete signal
// the controller understands.
//
// All machine-specific knowledge lives here. The orchestrator (vend.ts) and the
// money ledger (credits.ts) never need to know which generation of control is
// on the wall or which relay is wired to it.
//
// Sources for the pulse timings and semantics (Maytag MLE22PDAYW, control code
// "PD" = Processor Coin drop):
//   * MLE22 installation manual: "In models converted to a Generation 1 debit
//     card system, debit pulses represent the equivalent of one coin (Coin 1)."
//   * Card Concepts (FasCard) Maytag single-vend configuration: standard pulse
//     harness = 32ms pulse / 250ms interval; MLV+ digital harness = 24ms/150ms.
//   * Whirlpool service manual W11262425 (MLE22PD/PN, MLG22PD/PN).
//
// These timings are documented values, NOT values we have verified on a scope.
// Confirm against the real machine during the proof of concept.
import { Logger } from '@aws-lambda-powertools/logger';
import { LaundryControlType, LaundryController, LaundryError, LaundryMachine } from './types';

const logger = new Logger({ serviceName: 'laundry-vend-driver' });

export interface VendDispatchSpec {
  commandId: string;
  machine: LaundryMachine;
  controller: LaundryController;
  /** Relay to fire: the pocket's own, or the cabinet's shared coin input. */
  relayChannel: number;
  amountCents: number;
  expiresAt: Date;
}

export interface VendDispatch {
  topic: string;
  payload: Record<string, unknown>;
  pulses: number;
  /** Credit the machine will actually receive; >= amountCents when the price
   *  is not an exact multiple of the coin value. */
  deliveredCents: number;
}

export interface VendDriver {
  readonly controlType: LaundryControlType;
  calculatePulses(machine: LaundryMachine, amountCents: number): number;
  buildDispatch(spec: VendDispatchSpec): VendDispatch;
}

export function vendTopic(mqttClientId: string): string {
  return `laundry/${mqttClientId}/vend/set`;
}

/**
 * Gen1 single-vend driver. Closes a relay across the machine's coin input N
 * times, emulating N coin drops - each pulse credits one "Coin 1" as
 * programmed in the machine's own setup menu.
 *
 * Operational caveats this encodes:
 *
 *  1. `coin_value_cents` MUST match the machine's programmed Coin 1 value. If
 *     the machine thinks a coin is $0.25 and we think it's $1.00 we under-pulse
 *     and the cycle never starts (we refund, but the customer is still stuck).
 *  2. Pulses are integral, so a price that isn't a multiple of the coin value
 *     overshoots: $2.60 at $0.25/coin needs 11 pulses = $2.75 delivered. The
 *     machine's "Clear Escrow" setting decides whether the extra is dropped or
 *     carried. Configure prices as exact multiples to avoid the ambiguity.
 *  3. On a shared coin input (independent_pocket_vend = false) this authorizes
 *     the CABINET, not a specific drum - the customer selects at the machine.
 */
export class PulseVendDriver implements VendDriver {
  readonly controlType = LaundryControlType.PD_COIN_PULSE;

  calculatePulses(machine: LaundryMachine, amountCents: number): number {
    if (amountCents <= 0) {
      return 0;
    }
    return Math.ceil(amountCents / machine.coin_value_cents);
  }

  buildDispatch(spec: VendDispatchSpec): VendDispatch {
    const { machine, controller, relayChannel, amountCents, commandId, expiresAt } = spec;

    if (relayChannel > controller.relay_count) {
      throw new LaundryError(
        `Relay ${relayChannel} is out of range for controller '${controller.external_id}' ` +
          `(${controller.relay_count} relays)`,
        'RELAY_OUT_OF_RANGE',
        409
      );
    }

    const pulses = this.calculatePulses(machine, amountCents);
    if (pulses > machine.max_pulses_per_vend) {
      throw new LaundryError(
        `Vend of ${amountCents}c needs ${pulses} pulses on ${machine.external_id}, ` +
          `over its max_pulses_per_vend of ${machine.max_pulses_per_vend}`,
        'PULSE_LIMIT_EXCEEDED',
        409
      );
    }

    const deliveredCents = pulses * machine.coin_value_cents;
    if (deliveredCents !== amountCents) {
      logger.warn('Vend amount is not a multiple of the coin value; machine will be overpaid', {
        machine: machine.external_id,
        amountCents,
        coinValueCents: machine.coin_value_cents,
        deliveredCents,
      });
    }

    return {
      topic: vendTopic(controller.mqtt_client_id),
      pulses,
      deliveredCents,
      payload: {
        command_id: commandId,
        action: 'pulse',
        relay: relayChannel,
        pulses,
        pulse_length_ms: machine.pulse_length_ms,
        pulse_interval_ms: machine.pulse_interval_ms,
        amount_cents: amountCents,
        delivered_cents: deliveredCents,
        issued_at: new Date().toISOString(),
        // The firmware must refuse to fire after this instant, so a command
        // delayed by a broker reconnect cannot vend hours later.
        expires_at: expiresAt.toISOString(),
      },
    };
  }
}

/**
 * Gen2 serial "Enhanced Debit" driver - deliberately unimplemented.
 *
 * Whirlpool does not publish the serial debit protocol used on the 6-pin
 * interface (connector AA3) of PR/PD controls. The vendors who speak it
 * (KioSoft, Card Concepts, Laundroworks, PayRange, ESD) do so under licence,
 * and their harnesses (e.g. Laundroworks 02-06-38 / 02-06-48) connect THEIR
 * reader to the machine - an ESP32 cannot drive them without the protocol.
 *
 * Do not experiment against a live machine to discover it: per PayRange's
 * Maytag installation guide the machine auto-switches to Serial mode when it
 * detects a Gen2 device and then "will not be able to revert to Pulse mode".
 * A failed experiment can permanently disable the cabinet's coin operation.
 *
 * Routes to implement it if it ever becomes available:
 *   a) licence a reader module and have this driver address that module, or
 *   b) obtain the spec from Whirlpool under NDA.
 */
export class SerialDebitVendDriver implements VendDriver {
  readonly controlType = LaundryControlType.PR_SERIAL_DEBIT;

  calculatePulses(): number {
    return 0; // serial debit sends a vend amount, not pulses
  }

  buildDispatch(spec: VendDispatchSpec): VendDispatch {
    throw new LaundryError(
      `Machine ${spec.machine.external_id} is configured for Gen2 serial debit, which is not ` +
        `implemented: the Maytag/Whirlpool serial debit protocol is not publicly documented. ` +
        `Use a licensed reader module, or wire the coin input and set control_type to ` +
        `'pd_coin_pulse'.`,
      'SERIAL_DEBIT_NOT_IMPLEMENTED',
      501
    );
  }
}

/** Monitoring-only cabinet: no vend interface wired. */
export class ManualVendDriver implements VendDriver {
  readonly controlType = LaundryControlType.MANUAL;

  calculatePulses(): number {
    return 0;
  }

  buildDispatch(spec: VendDispatchSpec): VendDispatch {
    throw new LaundryError(
      `Machine ${spec.machine.external_id} has control_type 'manual' - no vend interface is ` +
        `wired, so payments cannot start it.`,
      'VEND_NOT_SUPPORTED',
      409
    );
  }
}

const drivers: Record<LaundryControlType, VendDriver> = {
  [LaundryControlType.PD_COIN_PULSE]: new PulseVendDriver(),
  [LaundryControlType.PR_SERIAL_DEBIT]: new SerialDebitVendDriver(),
  [LaundryControlType.MANUAL]: new ManualVendDriver(),
};

export function getVendDriver(controlType: LaundryControlType): VendDriver {
  const driver = drivers[controlType];
  if (!driver) {
    throw new LaundryError(`No vend driver for control type '${controlType}'`, 'UNKNOWN_CONTROL_TYPE', 500);
  }
  return driver;
}
