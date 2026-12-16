// Laundry domain types. Mirrors the laundry_* tables in database/schema.sql.
//
// Money is ALWAYS integer cents in this module. No floats touch a balance.

export enum PocketType {
  WASHER = 'washer',
  DRYER = 'dryer',
}

export enum LaundryControlType {
  /** Gen1 single-vend: N dry-contact pulses on the machine's coin input. */
  PD_COIN_PULSE = 'pd_coin_pulse',
  /** Gen2 "Enhanced Debit" serial reader protocol - not published by Whirlpool. */
  PR_SERIAL_DEBIT = 'pr_serial_debit',
  /** No vend interface wired; we only monitor and report. */
  MANUAL = 'manual',
}

export enum PricingMode {
  /** Pulses buy one whole cycle. */
  FIXED_VEND = 'fixed_vend',
  /** Pulses buy run time (MLE22 dryer: up to 75 min). */
  ACCUMULATOR = 'accumulator',
}

export enum MachineStatus {
  ONLINE = 'online',
  OFFLINE = 'offline',
  MAINTENANCE = 'maintenance',
  OUT_OF_ORDER = 'out_of_order',
}

export enum ControllerKind {
  /** Waveshare ESP32-S3-ETH-8DI-8RO: 8 relays, 8 isolated DIs, Ethernet/PoE. */
  WAVESHARE_ESP32S3_ETH_8DI_8RO = 'waveshare_esp32s3_eth_8di_8ro',
  GENERIC_MQTT = 'generic_mqtt',
  SIMULATED = 'simulated',
}

/** A physical controller board serving several cabinets. */
export interface LaundryController {
  id: string;
  property_id: string;
  building_id?: string;
  external_id: string;
  name: string;
  location?: string;
  kind: ControllerKind;
  mqtt_client_id: string;
  relay_count: number;
  input_count: number;
  mac_address?: string;
  ip_address?: string;
  firmware_version?: string;
  last_boot_at?: Date;
  last_seen?: Date;
  status: MachineStatus;
  enabled: boolean;
  provisioned: boolean;
}

export enum VendStatus {
  PENDING = 'pending',
  DISPATCHED = 'dispatched',
  ACKED = 'acked',
  STARTED = 'started',
  FAILED = 'failed',
  EXPIRED = 'expired',
  REFUNDED = 'refunded',
}

export enum CreditTxnType {
  PURCHASE = 'purchase',
  VEND_DEBIT = 'vend_debit',
  REFUND = 'refund',
  ADJUSTMENT = 'adjustment',
}

export enum CycleSource {
  VEND = 'vend',
  POWER_MONITOR = 'power_monitor',
  CSC_IMPORT = 'csc_import',
  MANUAL = 'manual',
}

/** A physical cabinet. Owns the vend interface (one coin input per cabinet). */
export interface LaundryMachine {
  id: string;
  property_id: string;
  building_id?: string;
  external_id: string;
  name: string;
  location?: string;
  brand?: string;
  model?: string;
  serial_number?: string;
  control_type: LaundryControlType;
  coin_value_cents: number;
  pulse_length_ms: number;
  pulse_interval_ms: number;
  max_pulses_per_vend: number;
  controller_id?: string;
  /** See the schema note: false = one shared coin input per cabinet. */
  independent_pocket_vend: boolean;
  /** Relay for the shared coin input (independent_pocket_vend = false). */
  vend_relay_channel?: number;
  status: MachineStatus;
  vend_enabled: boolean;
  last_seen?: Date;
  metadata?: Record<string, any>;
}

/** Washer or dryer within a cabinet. Owns pricing and cycle history. */
export interface LaundryPocket {
  id: string;
  machine_id: string;
  external_id: string;
  pocket_type: PocketType;
  label?: string;
  /** Identifier on this drum's QR label, e.g. SABIN-001-W. */
  qr_code?: string;
  controller_id?: string;
  /** This drum's own relay (independent_pocket_vend = true). */
  relay_channel?: number;
  /** Digital input carrying this drum's "running" feedback. */
  feedback_input_channel?: number;
  vend_price_cents: number;
  pricing_mode: PricingMode;
  minutes_per_coin?: number;
  max_minutes?: number;
  expected_cycle_minutes: number;
  running_watts_threshold: number;
  is_running: boolean;
  out_of_order: boolean;
}

export interface LaundryAccount {
  id: string;
  property_id: string;
  unit_id?: string;
  external_id: string;
  holder_name?: string;
  holder_email?: string;
  balance_cents: number;
  active: boolean;
}

export interface VendCommand {
  id: string;
  machine_id: string;
  account_id?: string;
  intended_pocket_id?: string;
  attributed_pocket_id?: string;
  status: VendStatus;
  amount_cents: number;
  pulses_required: number;
  pulses_delivered?: number;
  idempotency_key: string;
  attempts: number;
  failure_reason?: string;
  dispatched_at?: Date;
  acked_at?: Date;
  cycle_started_at?: Date;
  expires_at: Date;
  refunded_at?: Date;
  requested_by?: string;
  metadata?: Record<string, any>;
  created_at: Date;
}

/** Thrown for caller errors (bad input, insufficient funds, machine offline). */
export class LaundryError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly statusCode = 400
  ) {
    super(message);
    this.name = 'LaundryError';
  }
}
