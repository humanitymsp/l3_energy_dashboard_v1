// Controller lifecycle: self-registration, claiming, channel mapping.
//
// Setup flow this is designed around (no hand-edited config files):
//
//   1. Flash the board, give it the broker address, rack it on the laundry
//      VLAN. It publishes `laundry/<mqtt_client_id>/register` on boot.
//   2. It appears in the UI as UNCLAIMED (property_id NULL, provisioned false).
//   3. An operator claims it to a location, then maps relays/inputs to drums.
//   4. Marking it provisioned means "the channel map has been verified against
//      the real wiring" - vends are refused until then.
import { Logger } from '@aws-lambda-powertools/logger';
import { query, transaction } from '../../shared/database';
import { ControllerKind, LaundryError } from './types';

const logger = new Logger({ serviceName: 'laundry-controllers' });

export interface ControllerAnnouncement {
  mac?: string;
  ip?: string;
  firmware?: string;
  model?: string;
  relay_count?: number;
  input_count?: number;
  uptime_s?: number;
}

/**
 * Handle `laundry/<mqtt_client_id>/register`. Creates an unclaimed row for a
 * board we've never seen, or refreshes the hardware facts for a known one.
 *
 * Deliberately does NOT enable or provision the controller: an unknown board
 * appearing on the network must never be able to vend by itself.
 */
export async function registerControllerFromAnnouncement(
  mqttClientId: string,
  payload: ControllerAnnouncement
): Promise<void> {
  const existing = await query('SELECT id, provisioned FROM laundry_controllers WHERE mqtt_client_id = $1', [
    mqttClientId,
  ]);

  const bootedAt =
    typeof payload.uptime_s === 'number' ? new Date(Date.now() - payload.uptime_s * 1000) : new Date();

  if (existing.rows.length > 0) {
    await query(
      `UPDATE laundry_controllers
       SET mac_address = COALESCE($2, mac_address),
           ip_address = COALESCE($3::inet, ip_address),
           firmware_version = COALESCE($4, firmware_version),
           last_boot_at = $5,
           last_seen = NOW(),
           status = CASE WHEN status = 'offline' THEN 'online'::laundry_machine_status ELSE status END
       WHERE mqtt_client_id = $1`,
      [mqttClientId, payload.mac || null, payload.ip || null, payload.firmware || null, bootedAt]
    );
    logger.info('Known controller re-announced', { mqttClientId, firmware: payload.firmware });
    return;
  }

  await query(
    `INSERT INTO laundry_controllers (
       external_id, name, mqtt_client_id, kind, relay_count, input_count,
       mac_address, ip_address, firmware_version, last_boot_at, last_seen,
       status, enabled, provisioned, metadata
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::inet, $9, $10, NOW(),
               'online', false, false, $11)`,
    [
      mqttClientId,
      `Unclaimed controller ${mqttClientId}`,
      mqttClientId,
      ControllerKind.WAVESHARE_ESP32S3_ETH_8DI_8RO,
      payload.relay_count ?? 8,
      payload.input_count ?? 8,
      payload.mac || null,
      payload.ip || null,
      payload.firmware || null,
      bootedAt,
      { announced_model: payload.model || null, self_registered: true },
    ]
  );

  logger.warn('New controller self-registered and is awaiting claim', {
    mqttClientId,
    mac: payload.mac,
    firmware: payload.firmware,
  });
}

export interface ClaimControllerInput {
  mqttClientId: string;
  propertyExternalId: string;
  buildingExternalId?: string;
  externalId?: string;
  name?: string;
  location?: string;
}

/** Assign a self-registered board to a location. */
export async function claimController(input: ClaimControllerInput): Promise<any> {
  const propertyResult = await query('SELECT id FROM properties WHERE external_id = $1', [
    input.propertyExternalId,
  ]);
  if (propertyResult.rows.length === 0) {
    throw new LaundryError(`Property '${input.propertyExternalId}' not found`, 'PROPERTY_NOT_FOUND', 404);
  }

  let buildingId: string | null = null;
  if (input.buildingExternalId) {
    const buildingResult = await query(
      'SELECT id FROM buildings WHERE external_id = $1 AND property_id = $2',
      [input.buildingExternalId, propertyResult.rows[0].id]
    );
    if (buildingResult.rows.length === 0) {
      throw new LaundryError(`Building '${input.buildingExternalId}' not found`, 'BUILDING_NOT_FOUND', 404);
    }
    buildingId = buildingResult.rows[0].id;
  }

  const result = await query(
    `UPDATE laundry_controllers
     SET property_id = $2,
         building_id = $3,
         external_id = COALESCE($4, external_id),
         name = COALESCE($5, name),
         location = COALESCE($6, location)
     WHERE mqtt_client_id = $1
     RETURNING *`,
    [
      input.mqttClientId,
      propertyResult.rows[0].id,
      buildingId,
      input.externalId || null,
      input.name || null,
      input.location || null,
    ]
  );

  if (result.rows.length === 0) {
    throw new LaundryError(`Controller '${input.mqttClientId}' not found`, 'CONTROLLER_NOT_FOUND', 404);
  }

  logger.info('Controller claimed', {
    mqttClientId: input.mqttClientId,
    property: input.propertyExternalId,
  });
  return result.rows[0];
}

/** Register a controller up-front, before the hardware is on the network. */
export async function createController(input: {
  propertyExternalId: string;
  buildingExternalId?: string;
  externalId: string;
  name: string;
  mqttClientId: string;
  location?: string;
  kind?: ControllerKind;
  relayCount?: number;
  inputCount?: number;
}): Promise<any> {
  const propertyResult = await query('SELECT id FROM properties WHERE external_id = $1', [
    input.propertyExternalId,
  ]);
  if (propertyResult.rows.length === 0) {
    throw new LaundryError(`Property '${input.propertyExternalId}' not found`, 'PROPERTY_NOT_FOUND', 404);
  }

  let buildingId: string | null = null;
  if (input.buildingExternalId) {
    const buildingResult = await query(
      'SELECT id FROM buildings WHERE external_id = $1 AND property_id = $2',
      [input.buildingExternalId, propertyResult.rows[0].id]
    );
    buildingId = buildingResult.rows[0]?.id || null;
  }

  const result = await query(
    `INSERT INTO laundry_controllers (
       property_id, building_id, external_id, name, location, kind,
       mqtt_client_id, relay_count, input_count
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (mqtt_client_id) DO UPDATE
       SET property_id = EXCLUDED.property_id,
           building_id = EXCLUDED.building_id,
           name = EXCLUDED.name,
           location = EXCLUDED.location
     RETURNING *`,
    [
      propertyResult.rows[0].id,
      buildingId,
      input.externalId,
      input.name,
      input.location || null,
      input.kind || ControllerKind.WAVESHARE_ESP32S3_ETH_8DI_8RO,
      input.mqttClientId,
      input.relayCount ?? 8,
      input.inputCount ?? 8,
    ]
  );

  return result.rows[0];
}

const CONTROLLER_UPDATABLE: Record<string, string> = {
  name: 'name',
  location: 'location',
  enabled: 'enabled',
  provisioned: 'provisioned',
  status: 'status',
  relay_count: 'relay_count',
  input_count: 'input_count',
};

export async function updateController(externalId: string, updates: Record<string, any>): Promise<any> {
  const setClauses: string[] = [];
  const values: any[] = [];
  let i = 1;

  for (const [key, column] of Object.entries(CONTROLLER_UPDATABLE)) {
    if (updates[key] !== undefined) {
      setClauses.push(`${column} = $${i++}`);
      values.push(updates[key]);
    }
  }

  if (setClauses.length === 0) {
    throw new LaundryError(
      `No updatable fields. Allowed: ${Object.keys(CONTROLLER_UPDATABLE).join(', ')}`,
      'NO_UPDATES'
    );
  }

  values.push(externalId);
  const result = await query(
    `UPDATE laundry_controllers SET ${setClauses.join(', ')} WHERE external_id = $${i} RETURNING *`,
    values
  );

  if (result.rows.length === 0) {
    throw new LaundryError(`Controller '${externalId}' not found`, 'CONTROLLER_NOT_FOUND', 404);
  }
  return result.rows[0];
}

export interface ChannelAssignment {
  /** Pocket (drum) external id, e.g. SABIN-001-W. */
  pocketExternalId: string;
  relayChannel?: number;
  feedbackInputChannel?: number;
}

/**
 * Map relays/inputs on one controller to drums.
 *
 * For shared-escrow cabinets the relay belongs to the CABINET, not the drum, so
 * pass `machineRelays` instead - assigning per-drum relays on a cabinet that
 * isn't independently vendable would imply control we don't have.
 */
export async function assignChannels(
  controllerExternalId: string,
  assignments: {
    pockets?: ChannelAssignment[];
    machineRelays?: Array<{ machineExternalId: string; relayChannel: number }>;
  }
): Promise<any> {
  const controllerResult = await query('SELECT * FROM laundry_controllers WHERE external_id = $1', [
    controllerExternalId,
  ]);
  if (controllerResult.rows.length === 0) {
    throw new LaundryError(`Controller '${controllerExternalId}' not found`, 'CONTROLLER_NOT_FOUND', 404);
  }
  const controller = controllerResult.rows[0];

  return transaction(async (client) => {
    for (const assignment of assignments.machineRelays || []) {
      if (assignment.relayChannel > controller.relay_count) {
        throw new LaundryError(
          `Relay ${assignment.relayChannel} exceeds controller relay count ${controller.relay_count}`,
          'RELAY_OUT_OF_RANGE'
        );
      }
      const updated = await client.query(
        `UPDATE laundry_machines
         SET controller_id = $1, vend_relay_channel = $2
         WHERE external_id = $3
         RETURNING id`,
        [controller.id, assignment.relayChannel, assignment.machineExternalId]
      );
      if (updated.rows.length === 0) {
        throw new LaundryError(
          `Machine '${assignment.machineExternalId}' not found`,
          'MACHINE_NOT_FOUND',
          404
        );
      }
      // Pockets follow their cabinet onto the controller so DI feedback can be
      // mapped even when the vend relay is shared.
      await client.query('UPDATE laundry_pockets SET controller_id = $1 WHERE machine_id = $2', [
        controller.id,
        updated.rows[0].id,
      ]);
    }

    for (const assignment of assignments.pockets || []) {
      if (assignment.relayChannel && assignment.relayChannel > controller.relay_count) {
        throw new LaundryError(
          `Relay ${assignment.relayChannel} exceeds controller relay count ${controller.relay_count}`,
          'RELAY_OUT_OF_RANGE'
        );
      }
      if (assignment.feedbackInputChannel && assignment.feedbackInputChannel > controller.input_count) {
        throw new LaundryError(
          `Input ${assignment.feedbackInputChannel} exceeds controller input count ${controller.input_count}`,
          'INPUT_OUT_OF_RANGE'
        );
      }

      const updated = await client.query(
        `UPDATE laundry_pockets
         SET controller_id = $1,
             relay_channel = COALESCE($2, relay_channel),
             feedback_input_channel = COALESCE($3, feedback_input_channel)
         WHERE external_id = $4
         RETURNING id`,
        [
          controller.id,
          assignment.relayChannel ?? null,
          assignment.feedbackInputChannel ?? null,
          assignment.pocketExternalId,
        ]
      );

      if (updated.rows.length === 0) {
        throw new LaundryError(
          `Pocket '${assignment.pocketExternalId}' not found`,
          'POCKET_NOT_FOUND',
          404
        );
      }
    }

    logger.info('Controller channels assigned', {
      controller: controllerExternalId,
      pockets: assignments.pockets?.length || 0,
      machines: assignments.machineRelays?.length || 0,
    });

    return getControllerDetail(controllerExternalId, client);
  });
}

export async function getControllerDetail(externalId: string, client?: any): Promise<any> {
  const run = client || { query: (text: string, params?: any[]) => query(text, params) };

  const controllerResult = await run.query(
    `SELECT c.*, p.external_id AS property_external_id, p.name AS property_name,
            b.external_id AS building_external_id
     FROM laundry_controllers c
     LEFT JOIN properties p ON c.property_id = p.id
     LEFT JOIN buildings b ON c.building_id = b.id
     WHERE c.external_id = $1`,
    [externalId]
  );

  if (controllerResult.rows.length === 0) {
    throw new LaundryError(`Controller '${externalId}' not found`, 'CONTROLLER_NOT_FOUND', 404);
  }

  const controller = controllerResult.rows[0];

  const channelsResult = await run.query(
    `SELECT pk.external_id AS pocket_external_id, pk.qr_code, pk.pocket_type,
            pk.relay_channel, pk.feedback_input_channel,
            m.external_id AS machine_external_id, m.name AS machine_name,
            m.independent_pocket_vend, m.vend_relay_channel
     FROM laundry_pockets pk
     JOIN laundry_machines m ON pk.machine_id = m.id
     WHERE pk.controller_id = $1
     ORDER BY m.external_id, pk.pocket_type`,
    [controller.id]
  );

  // A relay-by-relay picture of the board, which is what an installer needs.
  const relayMap = Array.from({ length: controller.relay_count }, (_, index) => {
    const channel = index + 1;
    const pocket = channelsResult.rows.find((r: any) => r.relay_channel === channel);
    const machine = channelsResult.rows.find(
      (r: any) => !r.independent_pocket_vend && r.vend_relay_channel === channel
    );

    return {
      relay: channel,
      assigned_to: pocket
        ? { type: 'pocket', id: pocket.pocket_external_id, qr_code: pocket.qr_code, pocket_type: pocket.pocket_type }
        : machine
          ? { type: 'machine', id: machine.machine_external_id, name: machine.machine_name, note: 'shared coin input' }
          : null,
    };
  });

  const inputMap = Array.from({ length: controller.input_count }, (_, index) => {
    const channel = index + 1;
    const pocket = channelsResult.rows.find((r: any) => r.feedback_input_channel === channel);
    return {
      input: channel,
      assigned_to: pocket
        ? { id: pocket.pocket_external_id, qr_code: pocket.qr_code, pocket_type: pocket.pocket_type }
        : null,
    };
  });

  return {
    ...controller,
    claimed: !!controller.property_id,
    channels: channelsResult.rows,
    relay_map: relayMap,
    input_map: inputMap,
  };
}

export async function listControllers(propertyExternalId?: string): Promise<any[]> {
  const result = await query(
    `SELECT c.external_id, c.name, c.location, c.kind, c.mqtt_client_id,
            c.relay_count, c.input_count, c.mac_address, c.ip_address,
            c.firmware_version, c.status, c.enabled, c.provisioned,
            c.last_seen, c.last_boot_at,
            p.external_id AS property_external_id, p.name AS property_name,
            (SELECT COUNT(*) FROM laundry_machines m WHERE m.controller_id = c.id)::int AS machines,
            (SELECT COUNT(*) FROM laundry_pockets pk WHERE pk.controller_id = c.id)::int AS pockets,
            CASE
              WHEN c.last_seen IS NULL THEN 'never_seen'
              WHEN c.last_seen < NOW() - INTERVAL '5 minutes' THEN 'offline'
              ELSE 'online'
            END AS connectivity_status
     FROM laundry_controllers c
     LEFT JOIN properties p ON c.property_id = p.id
     WHERE ($1::text IS NULL OR p.external_id = $1)
     ORDER BY p.name NULLS FIRST, c.name`,
    [propertyExternalId || null]
  );

  return result.rows.map((row: any) => ({ ...row, claimed: !!row.property_external_id }));
}
