// Location turn-up. One call stands up a whole site from a named template, so
// site #2 is configured identically to site #1 without anyone retyping prices,
// pulse timings or channel maps.
//
// What a run produces:
//   * the property + building (created if missing)
//   * N controllers, sized from the template's channel budget
//   * N stacked cabinets, each with washer + dryer pockets
//   * QR identifiers per drum (<SITE>-<NNN>-W / -D)
//   * a full relay/input channel map
//
// Idempotent on `external_id`: re-running a provision for an existing site
// reports what already exists instead of duplicating it.
import { Logger } from '@aws-lambda-powertools/logger';
import { query, transaction } from '../../shared/database';
import { getModel } from './models';
import { LaundryError, PocketType } from './types';

const logger = new Logger({ serviceName: 'laundry-provisioning' });

export interface SiteTemplate {
  id: string;
  name: string;
  description: string;
  modelId: string;
  /** Cabinets (stacked washer/dryer units) at a standard site. */
  stackCount: number;
  washerPriceCents: number;
  dryerPriceCents: number;
  /** See the schema note - false until per-drum vending is validated. */
  independentPocketVend: boolean;
  /** Wire a digital input per drum for cycle feedback. */
  perDrumFeedback: boolean;
  controllerKind: string;
  relayCount: number;
  inputCount: number;
}

export const SITE_TEMPLATES: SiteTemplate[] = [
  {
    id: 'sabin-standard',
    name: 'Sabin standard laundry room',
    description:
      '16 Maytag MLE22PDAYW stacked units on Waveshare ESP32-S3-ETH-8DI-8RO controllers, ' +
      'QR-code payment, per-drum cycle feedback.',
    modelId: 'maytag-mle22pd',
    stackCount: 16,
    washerPriceCents: 250,
    dryerPriceCents: 175,
    independentPocketVend: false,
    perDrumFeedback: true,
    controllerKind: 'waveshare_esp32s3_eth_8di_8ro',
    relayCount: 8,
    inputCount: 8,
  },
  {
    id: 'sabin-poc',
    name: 'Sabin proof of concept',
    description:
      'Single stacked unit on one controller - the starting point required before scaling: ' +
      'validate independent washer and dryer activation first.',
    modelId: 'maytag-mle22pd',
    stackCount: 1,
    washerPriceCents: 250,
    dryerPriceCents: 175,
    independentPocketVend: false,
    perDrumFeedback: true,
    controllerKind: 'waveshare_esp32s3_eth_8di_8ro',
    relayCount: 8,
    inputCount: 8,
  },
];

export function getTemplate(id: string): SiteTemplate | undefined {
  return SITE_TEMPLATES.find((t) => t.id === id);
}

/**
 * How many cabinets fit on one controller.
 *
 * Relays: 1 per cabinet when the coin input is shared, 2 when each drum has its
 * own vend line. Inputs: 2 per cabinet when we want per-drum cycle feedback.
 *
 * With the Waveshare 8DI/8RO board and per-drum feedback, INPUTS are the
 * binding constraint at 4 cabinets per controller - which is why the production
 * design needs 4 controllers for 16 cabinets even though shared-escrow relays
 * alone would allow 8.
 */
export function stacksPerController(template: SiteTemplate): {
  capacity: number;
  limitedBy: string;
} {
  const relaysPerStack = template.independentPocketVend ? 2 : 1;
  const byRelays = Math.floor(template.relayCount / relaysPerStack);
  const byInputs = template.perDrumFeedback
    ? Math.floor(template.inputCount / 2)
    : Number.POSITIVE_INFINITY;

  const capacity = Math.min(byRelays, byInputs);
  return {
    capacity,
    limitedBy: byInputs < byRelays ? 'digital inputs (2 per cabinet for per-drum feedback)' : 'relays',
  };
}

export interface ProvisionLocationInput {
  templateId: string;
  /** QR/machine identifier prefix, e.g. 'SABIN' -> SABIN-001-W. */
  siteCode: string;
  propertyExternalId: string;
  propertyName?: string;
  address?: string;
  city?: string;
  state?: string;
  zipCode?: string;
  buildingExternalId?: string;
  buildingName?: string;
  /** Override the template's cabinet count for this site. */
  stackCount?: number;
  washerPriceCents?: number;
  dryerPriceCents?: number;
  /** Base URL used to render the QR target for each drum. */
  qrBaseUrl?: string;
  dryRun?: boolean;
}

export interface ProvisionReport {
  template: string;
  site_code: string;
  property: { external_id: string; created: boolean };
  building: { external_id: string; created: boolean };
  controllers: Array<{ external_id: string; mqtt_client_id: string; stacks: string[] }>;
  machines: Array<{
    external_id: string;
    vend_relay_channel: number | null;
    controller: string;
    pockets: Array<{
      external_id: string;
      pocket_type: string;
      qr_code: string;
      qr_url: string;
      relay_channel: number | null;
      feedback_input_channel: number | null;
      price_cents: number;
    }>;
  }>;
  summary: {
    stacks: number;
    drums: number;
    controllers: number;
    stacks_per_controller: number;
    limited_by: string;
    relays_used: number;
    inputs_used: number;
    independent_pocket_vend: boolean;
  };
  warnings: string[];
  dry_run: boolean;
}

/** Zero-padded cabinet number: SABIN-001. */
function stackCode(siteCode: string, index: number): string {
  return `${siteCode}-${String(index + 1).padStart(3, '0')}`;
}

export async function provisionLocation(input: ProvisionLocationInput): Promise<ProvisionReport> {
  const template = getTemplate(input.templateId);
  if (!template) {
    throw new LaundryError(
      `Unknown site template '${input.templateId}'. Call GET /api/laundry/templates.`,
      'UNKNOWN_TEMPLATE'
    );
  }

  const model = getModel(template.modelId);
  if (!model) {
    throw new LaundryError(`Template references unknown model '${template.modelId}'`, 'UNKNOWN_MODEL', 500);
  }

  const siteCode = (input.siteCode || '').trim().toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9-]*$/.test(siteCode)) {
    throw new LaundryError(
      'siteCode must be alphanumeric (it becomes part of the QR identifier)',
      'INVALID_SITE_CODE'
    );
  }

  const stackCount = input.stackCount ?? template.stackCount;
  if (stackCount < 1 || stackCount > 200) {
    throw new LaundryError('stackCount must be between 1 and 200', 'INVALID_STACK_COUNT');
  }

  const washerPrice = input.washerPriceCents ?? template.washerPriceCents;
  const dryerPrice = input.dryerPriceCents ?? template.dryerPriceCents;
  const qrBase = (input.qrBaseUrl || process.env.LAUNDRY_QR_BASE_URL || 'https://laundry.example.com')
    .replace(/\/+$/, '');

  const { capacity, limitedBy } = stacksPerController(template);
  const controllerCount = Math.ceil(stackCount / capacity);
  const warnings: string[] = [];

  if (!template.independentPocketVend) {
    warnings.push(
      'independent_pocket_vend is false: each cabinet gets ONE vend relay on its shared coin ' +
        'input, so a payment authorizes the cabinet and the customer selects washer or dryer at ' +
        'the machine. Revenue is attributed to whichever drum actually starts. Flip this per ' +
        'machine only after bench-verifying separate vend lines on the control board.'
    );
  }

  if (model.controlType === 'pr_serial_debit') {
    warnings.push(
      `Model ${model.model} uses the Gen2 serial debit interface, which this platform cannot ` +
        `drive (protocol not published by Whirlpool). These machines will be registered for ` +
        `monitoring but cannot be vended.`
    );
  }

  const report: ProvisionReport = {
    template: template.id,
    site_code: siteCode,
    property: { external_id: input.propertyExternalId, created: false },
    building: { external_id: input.buildingExternalId || `${siteCode}-LAUNDRY`, created: false },
    controllers: [],
    machines: [],
    summary: {
      stacks: stackCount,
      drums: stackCount * 2,
      controllers: controllerCount,
      stacks_per_controller: capacity,
      limited_by: limitedBy,
      relays_used: stackCount * (template.independentPocketVend ? 2 : 1),
      inputs_used: template.perDrumFeedback ? stackCount * 2 : 0,
      independent_pocket_vend: template.independentPocketVend,
    },
    warnings,
    dry_run: !!input.dryRun,
  };

  // Plan the layout first so a dry run can show exactly what would be built.
  const plan: Array<{
    stackIndex: number;
    code: string;
    controllerIndex: number;
    slot: number;
  }> = [];

  for (let i = 0; i < stackCount; i++) {
    plan.push({
      stackIndex: i,
      code: stackCode(siteCode, i),
      controllerIndex: Math.floor(i / capacity),
      slot: i % capacity,
    });
  }

  for (let c = 0; c < controllerCount; c++) {
    report.controllers.push({
      external_id: `${siteCode}-CTRL-${String(c + 1).padStart(2, '0')}`,
      mqtt_client_id: `${siteCode.toLowerCase()}-ctrl-${String(c + 1).padStart(2, '0')}`,
      stacks: plan.filter((p) => p.controllerIndex === c).map((p) => p.code),
    });
  }

  for (const item of plan) {
    const controller = report.controllers[item.controllerIndex];
    const relaysPerStack = template.independentPocketVend ? 2 : 1;
    const baseRelay = item.slot * relaysPerStack + 1;
    const baseInput = item.slot * 2 + 1;

    const pockets = [
      {
        external_id: `${item.code}-washer`,
        pocket_type: PocketType.WASHER,
        qr_code: `${item.code}-W`,
        qr_url: `${qrBase}/machine/${item.code}-W`,
        relay_channel: template.independentPocketVend ? baseRelay : null,
        feedback_input_channel: template.perDrumFeedback ? baseInput : null,
        price_cents: washerPrice,
      },
      {
        external_id: `${item.code}-dryer`,
        pocket_type: PocketType.DRYER,
        qr_code: `${item.code}-D`,
        qr_url: `${qrBase}/machine/${item.code}-D`,
        relay_channel: template.independentPocketVend ? baseRelay + 1 : null,
        feedback_input_channel: template.perDrumFeedback ? baseInput + 1 : null,
        price_cents: dryerPrice,
      },
    ];

    report.machines.push({
      external_id: item.code,
      controller: controller.external_id,
      vend_relay_channel: template.independentPocketVend ? null : baseRelay,
      pockets,
    });
  }

  if (input.dryRun) {
    return report;
  }

  await transaction(async (client) => {
    // Property
    let propertyResult = await client.query('SELECT id FROM properties WHERE external_id = $1', [
      input.propertyExternalId,
    ]);

    if (propertyResult.rows.length === 0) {
      propertyResult = await client.query(
        `INSERT INTO properties (external_id, name, address, city, state, zip_code, metadata)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id`,
        [
          input.propertyExternalId,
          input.propertyName || `${siteCode} property`,
          input.address || null,
          input.city || null,
          input.state || null,
          input.zipCode || null,
          { provisioned_by: 'laundry-provisioning', site_code: siteCode },
        ]
      );
      report.property.created = true;
    }
    const propertyId = propertyResult.rows[0].id;

    // Building. Units are not created here - laundry rooms are common areas,
    // and tenant units come from the energy-side property data.
    let buildingResult = await client.query(
      'SELECT id FROM buildings WHERE external_id = $1 AND property_id = $2',
      [report.building.external_id, propertyId]
    );

    if (buildingResult.rows.length === 0) {
      buildingResult = await client.query(
        `INSERT INTO buildings (property_id, external_id, name, metadata)
         VALUES ($1, $2, $3, $4)
         RETURNING id`,
        [
          propertyId,
          report.building.external_id,
          input.buildingName || `${siteCode} Laundry`,
          { provisioned_by: 'laundry-provisioning' },
        ]
      );
      report.building.created = true;
    }
    const buildingId = buildingResult.rows[0].id;

    // Controllers
    const controllerIds = new Map<string, string>();
    for (const controller of report.controllers) {
      const result = await client.query(
        `INSERT INTO laundry_controllers (
           property_id, building_id, external_id, name, location, kind,
           mqtt_client_id, relay_count, input_count, metadata
         ) VALUES ($1,$2,$3,$4,$5,$6::laundry_controller_kind,$7,$8,$9,$10)
         ON CONFLICT (mqtt_client_id) DO UPDATE
           SET property_id = EXCLUDED.property_id,
               building_id = EXCLUDED.building_id,
               external_id = EXCLUDED.external_id
         RETURNING id`,
        [
          propertyId,
          buildingId,
          controller.external_id,
          controller.external_id,
          input.buildingName || `${siteCode} Laundry`,
          template.controllerKind,
          controller.mqtt_client_id,
          template.relayCount,
          template.inputCount,
          { provisioned_by: 'laundry-provisioning', template: template.id },
        ]
      );
      controllerIds.set(controller.external_id, result.rows[0].id);
    }

    // Cabinets + drums
    for (const machine of report.machines) {
      const controllerId = controllerIds.get(machine.controller)!;

      const machineResult = await client.query(
        `INSERT INTO laundry_machines (
           property_id, building_id, external_id, name, location, brand, model,
           control_type, coin_value_cents, pulse_length_ms, pulse_interval_ms,
           max_pulses_per_vend, controller_id, independent_pocket_vend,
           vend_relay_channel, vend_enabled, metadata
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::laundry_control_type,$9,$10,$11,$12,$13,$14,$15,$16,$17)
         ON CONFLICT (external_id) DO UPDATE
           SET controller_id = EXCLUDED.controller_id,
               vend_relay_channel = EXCLUDED.vend_relay_channel
         RETURNING id`,
        [
          propertyId,
          buildingId,
          machine.external_id,
          machine.external_id,
          input.buildingName || `${siteCode} Laundry`,
          model.brand,
          model.model,
          model.controlType,
          model.coinValueCents,
          model.pulseLengthMs,
          model.pulseIntervalMs,
          model.maxPulsesPerVend,
          controllerId,
          template.independentPocketVend,
          machine.vend_relay_channel,
          model.vendSupported,
          { provisioned_by: 'laundry-provisioning', template: template.id, site_code: siteCode },
        ]
      );

      const machineId = machineResult.rows[0].id;

      for (const pocket of machine.pockets) {
        const spec = model.pockets.find((p) => p.pocketType === pocket.pocket_type);
        await client.query(
          `INSERT INTO laundry_pockets (
             machine_id, external_id, pocket_type, label, qr_code, controller_id,
             relay_channel, feedback_input_channel, vend_price_cents, pricing_mode,
             max_minutes, expected_cycle_minutes, running_watts_threshold
           ) VALUES ($1,$2,$3::laundry_pocket_type,$4,$5,$6,$7,$8,$9,$10::laundry_pricing_mode,$11,$12,$13)
           ON CONFLICT (external_id) DO UPDATE
             SET controller_id = EXCLUDED.controller_id,
                 relay_channel = EXCLUDED.relay_channel,
                 feedback_input_channel = EXCLUDED.feedback_input_channel,
                 qr_code = EXCLUDED.qr_code,
                 vend_price_cents = EXCLUDED.vend_price_cents`,
          [
            machineId,
            pocket.external_id,
            pocket.pocket_type,
            spec?.label || pocket.pocket_type,
            pocket.qr_code,
            controllerId,
            pocket.relay_channel,
            pocket.feedback_input_channel,
            pocket.price_cents,
            spec?.pricingMode || 'fixed_vend',
            spec?.maxMinutes || null,
            spec?.expectedCycleMinutes || 35,
            spec?.runningWattsThreshold || 50,
          ]
        );
      }
    }
  });

  logger.info('Location provisioned', {
    template: template.id,
    siteCode,
    stacks: stackCount,
    controllers: controllerCount,
  });

  return report;
}

/** Everything needed to print QR labels for a site. */
export async function getQrLabels(propertyExternalId?: string): Promise<any[]> {
  const qrBase = (process.env.LAUNDRY_QR_BASE_URL || 'https://laundry.example.com').replace(/\/+$/, '');

  const result = await query(
    `SELECT pk.qr_code, pk.pocket_type, pk.vend_price_cents, pk.label,
            pk.expected_cycle_minutes,
            m.external_id AS machine_external_id, m.name AS machine_name, m.location,
            m.independent_pocket_vend,
            p.external_id AS property_external_id, p.name AS property_name
     FROM laundry_pockets pk
     JOIN laundry_machines m ON pk.machine_id = m.id
     JOIN properties p ON m.property_id = p.id
     WHERE pk.qr_code IS NOT NULL
       AND ($1::text IS NULL OR p.external_id = $1)
     ORDER BY m.external_id, pk.pocket_type`,
    [propertyExternalId || null]
  );

  return result.rows.map((row: any) => ({
    qr_code: row.qr_code,
    url: `${qrBase}/machine/${row.qr_code}`,
    pocket_type: row.pocket_type,
    label: row.label,
    machine: row.machine_external_id,
    machine_name: row.machine_name,
    location: row.location,
    property: row.property_name,
    price: row.vend_price_cents / 100,
    cycle_minutes: row.expected_cycle_minutes,
    // Drives the wording on the label: on a shared coin input the customer
    // must choose the drum at the machine after paying.
    shared_coin_input: !row.independent_pocket_vend,
  }));
}
