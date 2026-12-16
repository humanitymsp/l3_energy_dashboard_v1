// Cycle tracking from controller feedback, and the bridge into the
// energy-management side of the platform.
//
// Two possible cycle-detection sources, in priority order:
//
//   1. DIGITAL INPUT (primary for the Waveshare ESP32-S3-ETH-8DI-8RO, which has
//      no power metering). The machine's "running" feedback is wired to an
//      isolated DI; `laundry_pockets.feedback_input_channel` says which one.
//   2. POWER DRAW (used when a separate energy meter is fitted). Crossing
//      `running_watts_threshold` means running. These watts are also forwarded
//      into the normal ingestion pipeline (local/ingest.ts) as an ELECTRIC_KW
//      reading, so laundry equipment appears in the usage rollups and anomaly
//      detection alongside every other metered load - no parallel energy path.
//
// Expected `laundry/<mqtt_client_id>/state` payload:
//
//   {
//     "ts": "2026-12-11T18:04:00Z",
//     "firmware": "1.0.0", "mac": "A0:B1:...", "ip": "10.20.30.41",
//     "uptime_s": 86400,
//     "inputs":  { "1": true, "2": false, ... },        // DI states by channel
//     "relays":  { "1": false, ... },                   // reported relay states
//     "power":   { "SABIN-001-W": { "watts": 420.5, "energy_wh_total": 15234.2 } }
//   }
//
// `inputs` and `power` are both optional; whichever is present is used.
import { Logger } from '@aws-lambda-powertools/logger';
import { query, transaction } from '../../shared/database';
import { ingestReading } from '../ingest';
import { IntegrationType, MetricType, ReadingStatus } from '../../shared/types';
import { CycleSource, PocketType } from './types';

const logger = new Logger({ serviceName: 'laundry-cycles' });

/** Feedback must stay "not running" this long before we close a cycle. */
const IDLE_DEBOUNCE_SECONDS = parseInt(process.env.LAUNDRY_CYCLE_IDLE_SECONDS || '120');
/** Forward laundry power draw into the energy pipeline (when watts exist). */
const FORWARD_ENERGY = process.env.LAUNDRY_FORWARD_ENERGY !== 'false';

/**
 * Handle `laundry/<mqtt_client_id>/state`: refresh controller liveness, then
 * per mapped pocket detect cycle start/end.
 */
export async function handleControllerState(mqttClientId: string, payload: any): Promise<void> {
  const controllerResult = await query(
    `SELECT c.*, p.external_id AS property_external_id
     FROM laundry_controllers c
     LEFT JOIN properties p ON c.property_id = p.id
     WHERE c.mqtt_client_id = $1`,
    [mqttClientId]
  );

  if (controllerResult.rows.length === 0) {
    // Unknown board. registerController() handles onboarding; ignore here so a
    // stray device can't create rows just by publishing state.
    logger.warn('State from unregistered controller', { mqttClientId });
    return;
  }

  const controller = controllerResult.rows[0];
  const observedAt = payload.ts ? new Date(payload.ts) : new Date();

  // Heartbeat. `status` only moves offline->online; maintenance/out_of_order
  // are operator-set and must not be cleared by a heartbeat.
  await query(
    `UPDATE laundry_controllers
     SET last_seen = $2,
         status = CASE WHEN status = 'offline' THEN 'online'::laundry_machine_status ELSE status END,
         firmware_version = COALESCE($3, firmware_version),
         mac_address = COALESCE($4, mac_address),
         ip_address = COALESCE($5::inet, ip_address),
         last_boot_at = COALESCE($6, last_boot_at)
     WHERE id = $1`,
    [
      controller.id,
      observedAt,
      payload.firmware || null,
      payload.mac || null,
      payload.ip || null,
      typeof payload.uptime_s === 'number'
        ? new Date(observedAt.getTime() - payload.uptime_s * 1000)
        : null,
    ]
  );

  const pocketsResult = await query(
    `SELECT pk.*, m.external_id AS machine_external_id, m.property_id,
            m.building_id, m.status AS machine_status,
            p.external_id AS property_external_id,
            b.external_id AS building_external_id
     FROM laundry_pockets pk
     JOIN laundry_machines m ON pk.machine_id = m.id
     JOIN properties p ON m.property_id = p.id
     LEFT JOIN buildings b ON m.building_id = b.id
     WHERE pk.controller_id = $1`,
    [controller.id]
  );

  // Mark the cabinets served by this board as seen too, so the machine-level
  // status in the UI tracks reality.
  await query(
    `UPDATE laundry_machines
     SET last_seen = $2,
         status = CASE WHEN status = 'offline' THEN 'online'::laundry_machine_status ELSE status END
     WHERE controller_id = $1`,
    [controller.id, observedAt]
  );

  const inputs: Record<string, any> = payload.inputs || {};
  const power: Record<string, any> = payload.power || {};

  for (const pocket of pocketsResult.rows) {
    const reading = power[pocket.external_id] || power[pocket.qr_code] || {};
    const watts = typeof reading.watts === 'number' ? reading.watts : undefined;

    let running: boolean | undefined;
    if (pocket.feedback_input_channel && inputs[String(pocket.feedback_input_channel)] !== undefined) {
      running = Boolean(inputs[String(pocket.feedback_input_channel)]);
    } else if (watts !== undefined) {
      running = watts >= pocket.running_watts_threshold;
    }

    if (running === undefined) {
      continue; // no feedback wired for this drum - nothing to infer
    }

    await applyPocketState(pocket, {
      running,
      watts,
      energyWhTotal: reading.energy_wh_total,
      observedAt,
    });

    if (FORWARD_ENERGY && watts !== undefined) {
      await forwardEnergyReading(controller, pocket, watts, observedAt);
    }
  }
}

interface PocketStateUpdate {
  running: boolean;
  watts?: number;
  energyWhTotal?: number;
  observedAt: Date;
}

async function applyPocketState(pocket: any, state: PocketStateUpdate): Promise<void> {
  const { running, watts, energyWhTotal, observedAt } = state;

  if (running) {
    await transaction(async (client) => {
      await client.query(
        `UPDATE laundry_pockets
         SET is_running = true, last_running_at = $2, idle_since = NULL
         WHERE id = $1`,
        [pocket.id, observedAt]
      );

      const openCycle = await client.query(
        'SELECT * FROM laundry_cycles WHERE pocket_id = $1 AND ended_at IS NULL FOR UPDATE',
        [pocket.id]
      );

      if (openCycle.rows.length > 0) {
        if (watts !== undefined) {
          await client.query(
            `UPDATE laundry_cycles
             SET peak_watts = GREATEST(COALESCE(peak_watts, 0), $2)
             WHERE id = $1`,
            [openCycle.rows[0].id, watts]
          );
        }
        return;
      }

      // Idle -> running: a cycle just began. Claim the most recent outstanding
      // vend for this drum. On a shared coin input the vend can't name a drum,
      // so whichever drum starts first consumes the credit - which is exactly
      // why we record intended vs attributed separately.
      const vendResult = await client.query(
        `SELECT * FROM laundry_vend_commands
         WHERE machine_id = $1
           AND status IN ('acked', 'dispatched')
           AND attributed_pocket_id IS NULL
           AND refunded_at IS NULL
           AND expires_at > NOW()
         ORDER BY created_at DESC
         LIMIT 1
         FOR UPDATE`,
        [pocket.machine_id]
      );

      const vend = vendResult.rows[0];

      const cycleResult = await client.query(
        `INSERT INTO laundry_cycles (
           pocket_id, machine_id, property_id, vend_command_id, account_id,
           source, started_at, revenue_cents, peak_watts, metadata
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         RETURNING id`,
        [
          pocket.id,
          pocket.machine_id,
          pocket.property_id,
          vend?.id || null,
          vend?.account_id || null,
          vend ? CycleSource.VEND : CycleSource.POWER_MONITOR,
          observedAt,
          vend?.amount_cents || 0,
          watts ?? null,
          { start_energy_wh: energyWhTotal ?? null },
        ]
      );

      if (vend) {
        await client.query(
          `UPDATE laundry_vend_commands
           SET status = 'started', cycle_started_at = $2, attributed_pocket_id = $3
           WHERE id = $1`,
          [vend.id, observedAt, pocket.id]
        );
        logger.info('Vend confirmed by cycle start', {
          commandId: vend.id,
          machine: pocket.machine_external_id,
          pocket: pocket.external_id,
          intendedPocketId: vend.intended_pocket_id,
          attributedPocketId: pocket.id,
          reattributed: vend.intended_pocket_id && vend.intended_pocket_id !== pocket.id,
        });
      } else {
        // Normal for coin users - the machine still works without us.
        logger.info('Cycle started with no matching vend (coin user)', {
          machine: pocket.machine_external_id,
          pocket: pocket.external_id,
          cycleId: cycleResult.rows[0].id,
        });
      }
    });
    return;
  }

  // Not running. Record when idleness began, then close the cycle only once it
  // has been idle for the debounce window.
  await query(
    `UPDATE laundry_pockets
     SET is_running = false, idle_since = COALESCE(idle_since, $2)
     WHERE id = $1`,
    [pocket.id, observedAt]
  );

  await closeCycleIfSettled(pocket.id, observedAt, energyWhTotal);
}

async function closeCycleIfSettled(
  pocketId: string,
  observedAt: Date,
  energyWhTotal?: number
): Promise<void> {
  await transaction(async (client) => {
    const result = await client.query(
      `SELECT c.*, pk.idle_since, pk.last_running_at
       FROM laundry_cycles c
       JOIN laundry_pockets pk ON c.pocket_id = pk.id
       WHERE c.pocket_id = $1 AND c.ended_at IS NULL
       FOR UPDATE OF c`,
      [pocketId]
    );

    if (result.rows.length === 0) {
      return;
    }

    const cycle = result.rows[0];
    const idleSince = cycle.idle_since ? new Date(cycle.idle_since) : observedAt;
    const idleSeconds = (observedAt.getTime() - idleSince.getTime()) / 1000;

    if (idleSeconds < IDLE_DEBOUNCE_SECONDS) {
      // Washers drop below the threshold between fill, agitate and spin, so a
      // short gap is not the end of the cycle.
      return;
    }

    // End the cycle when it actually stopped, not when the debounce expired.
    const endedAt = cycle.last_running_at ? new Date(cycle.last_running_at) : idleSince;
    const durationSeconds = Math.max(
      0,
      Math.round((endedAt.getTime() - new Date(cycle.started_at).getTime()) / 1000)
    );

    const startEnergyWh = cycle.metadata?.start_energy_wh;
    const energyKwh =
      typeof startEnergyWh === 'number' && typeof energyWhTotal === 'number' && energyWhTotal >= startEnergyWh
        ? (energyWhTotal - startEnergyWh) / 1000
        : null;

    await client.query(
      `UPDATE laundry_cycles
       SET ended_at = $2, duration_seconds = $3, energy_kwh = COALESCE($4, energy_kwh)
       WHERE id = $1`,
      [cycle.id, endedAt, durationSeconds, energyKwh]
    );

    logger.info('Cycle completed', {
      cycleId: cycle.id,
      durationMinutes: Math.round(durationSeconds / 60),
      energyKwh,
      revenueCents: cycle.revenue_cents,
    });
  });
}

/**
 * Push laundry power draw through the shared ingestion pipeline so it lands in
 * sensor_readings / usage rollups / anomaly detection like any other load.
 * Only called when an energy meter is actually reporting watts.
 */
async function forwardEnergyReading(
  controller: any,
  pocket: any,
  watts: number,
  observedAt: Date
): Promise<void> {
  try {
    await ingestReading({
      source: IntegrationType.MQTT_METER,
      propertyExternalId: pocket.property_external_id,
      buildingExternalId: pocket.building_external_id || undefined,
      deviceExternalId: `${controller.mqtt_client_id}-${pocket.external_id}`,
      metricType: MetricType.ELECTRIC_KW,
      value: watts / 1000,
      timestamp: observedAt.toISOString(),
      status: ReadingStatus.OK,
      metadata: {
        laundry_machine: pocket.machine_external_id,
        laundry_pocket: pocket.external_id,
        pocket_type: pocket.pocket_type,
        controller: controller.external_id,
        watts,
      },
    });
  } catch (error) {
    // Never let an energy-side failure break vend/cycle tracking.
    logger.error('Failed to forward laundry power reading to energy pipeline', {
      pocket: pocket.external_id,
      error,
    });
  }
}

/**
 * Close cycles whose controller stopped reporting mid-run, so they don't stay
 * open forever and block the one-open-cycle-per-pocket constraint.
 */
export async function closeStaleCycles(): Promise<number> {
  const result = await query(
    `UPDATE laundry_cycles c
     SET ended_at = COALESCE(pk.last_running_at, c.started_at),
         duration_seconds = GREATEST(0, EXTRACT(EPOCH FROM (
           COALESCE(pk.last_running_at, c.started_at) - c.started_at))::int),
         metadata = c.metadata || '{"closed_by":"stale_sweeper"}'::jsonb
     FROM laundry_pockets pk
     WHERE c.pocket_id = pk.id
       AND c.ended_at IS NULL
       AND c.started_at < NOW() - (pk.expected_cycle_minutes * INTERVAL '3 minutes')
     RETURNING c.id`
  );

  if (result.rows.length > 0) {
    logger.warn('Closed stale laundry cycles', { count: result.rows.length });
  }
  return result.rows.length;
}

/** Mark controllers (and their cabinets) that stopped heartbeating as offline. */
export async function markOfflineMachines(): Promise<number> {
  const thresholdSeconds = parseInt(process.env.LAUNDRY_OFFLINE_AFTER_SECONDS || '300');

  const result = await query(
    `UPDATE laundry_controllers
     SET status = 'offline'
     WHERE status = 'online'
       AND (last_seen IS NULL OR last_seen < NOW() - ($1 * INTERVAL '1 second'))
     RETURNING id, external_id`,
    [thresholdSeconds]
  );

  if (result.rows.length > 0) {
    await query(
      `UPDATE laundry_machines SET status = 'offline'
       WHERE controller_id = ANY($1::uuid[]) AND status = 'online'`,
      [result.rows.map((r: any) => r.id)]
    );
    logger.warn('Laundry controllers went offline', {
      controllers: result.rows.map((r: any) => r.external_id),
    });
  }
  return result.rows.length;
}

export { PocketType };
