// Machine/controller provisioning. Backs the "add a machine" screens so an
// installer can register real hardware without hand-writing SQL.
//
// Registering a machine derives its pockets from the model catalog
// (./models.ts) and lets the installer override anything that is site-specific
// (prices, coin value, pulse timings).
import { Logger } from '@aws-lambda-powertools/logger';
import { query, transaction } from '../../shared/database';
import { getModel, MACHINE_MODELS } from './models';
import { LaundryControlType, LaundryError, PocketType, PricingMode } from './types';

const logger = new Logger({ serviceName: 'laundry-admin' });

export interface PocketInput {
  pocketType: PocketType;
  label?: string;
  qrCode?: string;
  relayChannel?: number;
  feedbackInputChannel?: number;
  vendPriceCents?: number;
  pricingMode?: PricingMode;
  minutesPerCoin?: number;
  maxMinutes?: number;
  expectedCycleMinutes?: number;
  runningWattsThreshold?: number;
}

export interface RegisterMachineInput {
  propertyExternalId: string;
  buildingExternalId?: string;
  externalId: string;
  name: string;
  location?: string;
  /** Model catalog id; sets control type, pulse timings and pockets. */
  modelId: string;
  /** Controller whose relays are wired to this cabinet. */
  controllerExternalId?: string;
  /** Relay on the shared coin input (independent_pocket_vend = false). */
  vendRelayChannel?: number;
  /**
   * Only set true once separate per-drum vend lines have been verified on the
   * actual control board - see the schema note.
   */
  independentPocketVend?: boolean;
  serialNumber?: string;
  installationDate?: string;
  // Site-specific overrides.
  coinValueCents?: number;
  pulseLengthMs?: number;
  pulseIntervalMs?: number;
  maxPulsesPerVend?: number;
  pockets?: PocketInput[];
  vendEnabled?: boolean;
}

export function listModels() {
  return MACHINE_MODELS.map((m) => ({
    id: m.id,
    brand: m.brand,
    model: m.model,
    description: m.description,
    control_type: m.controlType,
    control_code: m.controlCode,
    vend_supported: m.vendSupported,
    coin_value_cents: m.coinValueCents,
    pulse_length_ms: m.pulseLengthMs,
    pulse_interval_ms: m.pulseIntervalMs,
    max_pulses_per_vend: m.maxPulsesPerVend,
    pockets: m.pockets.map((p) => ({
      pocket_type: p.pocketType,
      label: p.label,
      default_price_cents: p.defaultPriceCents,
      pricing_mode: p.pricingMode,
      max_minutes: p.maxMinutes,
      expected_cycle_minutes: p.expectedCycleMinutes,
    })),
    notes: m.notes,
  }));
}

export async function registerMachine(input: RegisterMachineInput): Promise<any> {
  const model = getModel(input.modelId);
  if (!model) {
    throw new LaundryError(
      `Unknown machine model '${input.modelId}'. Call GET /api/laundry/models for the catalog.`,
      'UNKNOWN_MODEL'
    );
  }

  if (!input.externalId || !input.name) {
    throw new LaundryError('externalId and name are required', 'MISSING_FIELDS');
  }

  const propertyResult = await query('SELECT id FROM properties WHERE external_id = $1', [
    input.propertyExternalId,
  ]);
  if (propertyResult.rows.length === 0) {
    throw new LaundryError(`Property '${input.propertyExternalId}' not found`, 'PROPERTY_NOT_FOUND', 404);
  }
  const propertyId = propertyResult.rows[0].id;

  let buildingId: string | null = null;
  if (input.buildingExternalId) {
    const buildingResult = await query(
      'SELECT id FROM buildings WHERE external_id = $1 AND property_id = $2',
      [input.buildingExternalId, propertyId]
    );
    if (buildingResult.rows.length === 0) {
      throw new LaundryError(
        `Building '${input.buildingExternalId}' not found on that property`,
        'BUILDING_NOT_FOUND',
        404
      );
    }
    buildingId = buildingResult.rows[0].id;
  }

  // A machine with no controller can be registered (hardware not yet
  // installed) but can't vend until a controller + relay are assigned.
  let controllerId: string | null = null;
  if (input.controllerExternalId) {
    const controllerResult = await query(
      'SELECT id FROM laundry_controllers WHERE external_id = $1',
      [input.controllerExternalId]
    );
    if (controllerResult.rows.length === 0) {
      throw new LaundryError(
        `Controller '${input.controllerExternalId}' not found`,
        'CONTROLLER_NOT_FOUND',
        404
      );
    }
    controllerId = controllerResult.rows[0].id;
  } else if (model.vendSupported) {
    logger.warn('Registering a vendable machine with no controller yet', {
      externalId: input.externalId,
    });
  }

  return transaction(async (client) => {
    const machineResult = await client.query(
      `INSERT INTO laundry_machines (
         property_id, building_id, external_id, name, location, brand, model,
         serial_number, control_type, coin_value_cents, pulse_length_ms,
         pulse_interval_ms, max_pulses_per_vend, controller_id,
         independent_pocket_vend, vend_relay_channel, vend_enabled,
         installation_date, metadata
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
       RETURNING *`,
      [
        propertyId,
        buildingId,
        input.externalId,
        input.name,
        input.location || null,
        model.brand,
        model.model,
        input.serialNumber || null,
        model.controlType,
        input.coinValueCents ?? model.coinValueCents,
        input.pulseLengthMs ?? model.pulseLengthMs,
        input.pulseIntervalMs ?? model.pulseIntervalMs,
        input.maxPulsesPerVend ?? model.maxPulsesPerVend,
        controllerId,
        input.independentPocketVend ?? false,
        input.vendRelayChannel ?? null,
        input.vendEnabled ?? model.vendSupported,
        input.installationDate || null,
        { model_id: model.id },
      ]
    );

    const machine = machineResult.rows[0];

    // Pockets come from the model, with per-pocket overrides applied by type.
    const overrides = new Map((input.pockets || []).map((p) => [p.pocketType, p]));
    const pockets = [];

    for (const spec of model.pockets) {
      const override: Partial<PocketInput> = overrides.get(spec.pocketType) || {};
      const pocketResult = await client.query(
        `INSERT INTO laundry_pockets (
           machine_id, external_id, pocket_type, label, qr_code, controller_id,
           relay_channel, feedback_input_channel, vend_price_cents,
           pricing_mode, minutes_per_coin, max_minutes, expected_cycle_minutes,
           running_watts_threshold
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         RETURNING *`,
        [
          machine.id,
          `${input.externalId}-${spec.pocketType}`,
          spec.pocketType,
          override.label ?? spec.label,
          override.qrCode ?? null,
          controllerId,
          override.relayChannel ?? null,
          override.feedbackInputChannel ?? null,
          override.vendPriceCents ?? spec.defaultPriceCents,
          override.pricingMode ?? spec.pricingMode,
          override.minutesPerCoin ?? null,
          override.maxMinutes ?? spec.maxMinutes ?? null,
          override.expectedCycleMinutes ?? spec.expectedCycleMinutes,
          override.runningWattsThreshold ?? spec.runningWattsThreshold,
        ]
      );
      pockets.push(pocketResult.rows[0]);
    }

    logger.info('Laundry machine registered', {
      externalId: input.externalId,
      model: model.model,
      controlType: model.controlType,
      pockets: pockets.length,
    });

    return { machine, pockets };
  });
}

const MACHINE_UPDATABLE: Record<string, string> = {
  name: 'name',
  location: 'location',
  serial_number: 'serial_number',
  vend_relay_channel: 'vend_relay_channel',
  independent_pocket_vend: 'independent_pocket_vend',
  coin_value_cents: 'coin_value_cents',
  pulse_length_ms: 'pulse_length_ms',
  pulse_interval_ms: 'pulse_interval_ms',
  max_pulses_per_vend: 'max_pulses_per_vend',
  vend_enabled: 'vend_enabled',
  status: 'status',
  control_type: 'control_type',
};

export async function updateMachine(externalId: string, updates: Record<string, any>): Promise<any> {
  const setClauses: string[] = [];
  const values: any[] = [];
  let i = 1;

  for (const [key, column] of Object.entries(MACHINE_UPDATABLE)) {
    if (updates[key] !== undefined) {
      setClauses.push(`${column} = $${i++}`);
      values.push(updates[key]);
    }
  }

  if (setClauses.length === 0) {
    throw new LaundryError(
      `No updatable fields provided. Allowed: ${Object.keys(MACHINE_UPDATABLE).join(', ')}`,
      'NO_UPDATES'
    );
  }

  if (updates.control_type && !Object.values(LaundryControlType).includes(updates.control_type)) {
    throw new LaundryError(`Invalid control_type '${updates.control_type}'`, 'INVALID_CONTROL_TYPE');
  }

  values.push(externalId);
  const result = await query(
    `UPDATE laundry_machines SET ${setClauses.join(', ')} WHERE external_id = $${i} RETURNING *`,
    values
  );

  if (result.rows.length === 0) {
    throw new LaundryError(`Laundry machine '${externalId}' not found`, 'MACHINE_NOT_FOUND', 404);
  }
  return result.rows[0];
}

const POCKET_UPDATABLE: Record<string, string> = {
  label: 'label',
  qr_code: 'qr_code',
  relay_channel: 'relay_channel',
  feedback_input_channel: 'feedback_input_channel',
  vend_price_cents: 'vend_price_cents',
  pricing_mode: 'pricing_mode',
  minutes_per_coin: 'minutes_per_coin',
  max_minutes: 'max_minutes',
  expected_cycle_minutes: 'expected_cycle_minutes',
  running_watts_threshold: 'running_watts_threshold',
  out_of_order: 'out_of_order',
};

export async function updatePocket(externalId: string, updates: Record<string, any>): Promise<any> {
  const setClauses: string[] = [];
  const values: any[] = [];
  let i = 1;

  for (const [key, column] of Object.entries(POCKET_UPDATABLE)) {
    if (updates[key] !== undefined) {
      setClauses.push(`${column} = $${i++}`);
      values.push(updates[key]);
    }
  }

  if (setClauses.length === 0) {
    throw new LaundryError(
      `No updatable fields provided. Allowed: ${Object.keys(POCKET_UPDATABLE).join(', ')}`,
      'NO_UPDATES'
    );
  }

  values.push(externalId);
  const result = await query(
    `UPDATE laundry_pockets SET ${setClauses.join(', ')} WHERE external_id = $${i} RETURNING *`,
    values
  );

  if (result.rows.length === 0) {
    throw new LaundryError(`Laundry pocket '${externalId}' not found`, 'POCKET_NOT_FOUND', 404);
  }
  return result.rows[0];
}

export async function deleteMachine(externalId: string): Promise<void> {
  // Refuse if money is attached - deleting would orphan ledger history.
  const vendResult = await query(
    `SELECT COUNT(*)::int AS count
     FROM laundry_vend_commands v
     JOIN laundry_machines m ON v.machine_id = m.id
     WHERE m.external_id = $1`,
    [externalId]
  );

  if (vendResult.rows[0].count > 0) {
    throw new LaundryError(
      `Machine '${externalId}' has ${vendResult.rows[0].count} vend records and cannot be deleted. ` +
        `Set status to 'out_of_order' and vend_enabled to false instead.`,
      'MACHINE_HAS_HISTORY',
      409
    );
  }

  const result = await query('DELETE FROM laundry_machines WHERE external_id = $1 RETURNING id', [
    externalId,
  ]);
  if (result.rows.length === 0) {
    throw new LaundryError(`Laundry machine '${externalId}' not found`, 'MACHINE_NOT_FOUND', 404);
  }
  logger.info('Laundry machine deleted', { externalId });
}

/** Full config for one cabinet - what the edit screen loads. */
export async function getMachineDetail(externalId: string): Promise<any> {
  const machineResult = await query(
    `SELECT m.*, p.external_id AS property_external_id, b.external_id AS building_external_id
     FROM laundry_machines m
     JOIN properties p ON m.property_id = p.id
     LEFT JOIN buildings b ON m.building_id = b.id
     WHERE m.external_id = $1`,
    [externalId]
  );

  if (machineResult.rows.length === 0) {
    throw new LaundryError(`Laundry machine '${externalId}' not found`, 'MACHINE_NOT_FOUND', 404);
  }

  const machine = machineResult.rows[0];
  const pocketsResult = await query(
    'SELECT * FROM laundry_pockets WHERE machine_id = $1 ORDER BY pocket_type',
    [machine.id]
  );

  return {
    ...machine,
    model_notes: getModel(machine.metadata?.model_id)?.notes || [],
    pockets: pocketsResult.rows,
  };
}
