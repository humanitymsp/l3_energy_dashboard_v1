// Pulse arithmetic and driver guards.
//
// These are pure functions, but the arithmetic decides how much credit a
// physical machine receives. Getting it wrong means either a customer paying
// for a cycle that never starts, or a machine being overpaid.
import {
  ManualVendDriver,
  PulseVendDriver,
  SerialDebitVendDriver,
  getVendDriver,
  vendTopic,
} from '../src/local/laundry/drivers';
import {
  LaundryControlType,
  LaundryController,
  LaundryError,
  LaundryMachine,
  MachineStatus,
} from '../src/local/laundry/types';

function machine(overrides: Partial<LaundryMachine> = {}): LaundryMachine {
  return {
    id: 'm1',
    property_id: 'p1',
    external_id: 'SABIN-001',
    name: 'Stack 1',
    control_type: LaundryControlType.PD_COIN_PULSE,
    coin_value_cents: 25,
    pulse_length_ms: 32,
    pulse_interval_ms: 250,
    max_pulses_per_vend: 40,
    independent_pocket_vend: false,
    vend_relay_channel: 1,
    status: MachineStatus.ONLINE,
    vend_enabled: true,
    ...overrides,
  };
}

function controller(overrides: Partial<LaundryController> = {}): LaundryController {
  return {
    id: 'c1',
    property_id: 'p1',
    external_id: 'SABIN-CTRL-01',
    name: 'Controller 1',
    kind: 'waveshare_esp32s3_eth_8di_8ro' as any,
    mqtt_client_id: 'sabin-ctrl-01',
    relay_count: 8,
    input_count: 8,
    status: MachineStatus.ONLINE,
    enabled: true,
    provisioned: true,
    ...overrides,
  };
}

const driver = new PulseVendDriver();

describe('PulseVendDriver.calculatePulses', () => {
  it('divides the price by the coin value', () => {
    expect(driver.calculatePulses(machine(), 250)).toBe(10); // $2.50 / $0.25
    expect(driver.calculatePulses(machine(), 175)).toBe(7); //  $1.75 / $0.25
  });

  // A price that is not a whole number of coins must round UP: rounding down
  // would under-credit the machine and the cycle would never start.
  it('rounds up when the price is not a multiple of the coin value', () => {
    expect(driver.calculatePulses(machine(), 260)).toBe(11); // 11 x 25c = $2.75
  });

  it('honours a different programmed coin value', () => {
    expect(driver.calculatePulses(machine({ coin_value_cents: 100 }), 250)).toBe(3);
  });

  it('returns zero for a free vend', () => {
    expect(driver.calculatePulses(machine(), 0)).toBe(0);
  });
});

describe('PulseVendDriver.buildDispatch', () => {
  const spec = {
    commandId: 'cmd-1',
    machine: machine(),
    controller: controller(),
    relayChannel: 3,
    amountCents: 250,
    expiresAt: new Date('2030-01-01T00:00:00Z'),
  };

  it('targets the controller topic and the requested relay', () => {
    const dispatch = driver.buildDispatch(spec);

    expect(dispatch.topic).toBe('laundry/sabin-ctrl-01/vend/set');
    expect(dispatch.payload.relay).toBe(3);
    expect(dispatch.payload.pulses).toBe(10);
    expect(dispatch.payload.command_id).toBe('cmd-1');
  });

  // The firmware refuses stale commands using this field. Without it, a vend
  // delayed by a broker reconnect could fire hours later, for free.
  it('includes an expiry the firmware can enforce', () => {
    const dispatch = driver.buildDispatch(spec);
    expect(dispatch.payload.expires_at).toBe('2030-01-01T00:00:00.000Z');
  });

  it('passes the machine-specific pulse timings through', () => {
    const dispatch = driver.buildDispatch({
      ...spec,
      machine: machine({ pulse_length_ms: 24, pulse_interval_ms: 150 }),
    });
    expect(dispatch.payload.pulse_length_ms).toBe(24);
    expect(dispatch.payload.pulse_interval_ms).toBe(150);
  });

  it('reports the overshoot when the price is not a multiple of the coin value', () => {
    const dispatch = driver.buildDispatch({ ...spec, amountCents: 260 });
    expect(dispatch.pulses).toBe(11);
    expect(dispatch.deliveredCents).toBe(275);
  });

  it('refuses a relay beyond the controller it is wired to', () => {
    expect(() => driver.buildDispatch({ ...spec, relayChannel: 9 })).toThrow(/out of range/i);
  });

  // A runaway pulse count would dump many dollars of credit into a machine.
  it('refuses to exceed max_pulses_per_vend', () => {
    expect(() =>
      driver.buildDispatch({ ...spec, amountCents: 2000 }) // 80 pulses, limit 40
    ).toThrow(/PULSE_LIMIT_EXCEEDED|over its max/i);
  });
});

describe('unsupported control types', () => {
  // Whirlpool does not publish the Gen2 serial debit protocol. This must fail
  // loudly rather than appear to work.
  it('serial debit refuses with a 501 and an explanation', () => {
    const serial = new SerialDebitVendDriver();
    try {
      serial.buildDispatch({
        commandId: 'c',
        machine: machine({ control_type: LaundryControlType.PR_SERIAL_DEBIT }),
        controller: controller(),
        relayChannel: 1,
        amountCents: 250,
        expiresAt: new Date(),
      });
      throw new Error('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(LaundryError);
      expect((error as LaundryError).code).toBe('SERIAL_DEBIT_NOT_IMPLEMENTED');
      expect((error as LaundryError).statusCode).toBe(501);
    }
  });

  it('monitor-only machines cannot be vended', () => {
    const manual = new ManualVendDriver();
    expect(() =>
      manual.buildDispatch({
        commandId: 'c',
        machine: machine({ control_type: LaundryControlType.MANUAL }),
        controller: controller(),
        relayChannel: 1,
        amountCents: 250,
        expiresAt: new Date(),
      })
    ).toThrow(/no vend interface/i);
  });
});

describe('driver registry', () => {
  it('maps each control type to its driver', () => {
    expect(getVendDriver(LaundryControlType.PD_COIN_PULSE)).toBeInstanceOf(PulseVendDriver);
    expect(getVendDriver(LaundryControlType.PR_SERIAL_DEBIT)).toBeInstanceOf(SerialDebitVendDriver);
    expect(getVendDriver(LaundryControlType.MANUAL)).toBeInstanceOf(ManualVendDriver);
  });

  it('builds the topic from the controller mqtt client id', () => {
    expect(vendTopic('sabin-ctrl-02')).toBe('laundry/sabin-ctrl-02/vend/set');
  });
});
