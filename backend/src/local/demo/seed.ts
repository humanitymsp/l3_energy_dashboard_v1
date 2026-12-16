// Generates a complete sample property so the platform can be demonstrated,
// or exercised end to end, without hardware or real money.
//
// Everything created here hangs off a property with is_demo = true, which is
// what makes the purge safe and total.
//
// The data is shaped to be plausible rather than flattering: some machines are
// offline, some alerts are unresolved, one cabinet is out of order. A demo in
// which nothing is ever wrong teaches an operator nothing and hides exactly
// the states they most need to recognise.
import { Logger } from '@aws-lambda-powertools/logger';
import { getPool } from '../../shared/database';

const logger = new Logger({ serviceName: 'demo-seed' });

const NAMES = [
  'Maria Alvarez',
  'James Okonkwo',
  'Aisha Rahman',
  'Chen Wei',
  'Robert Lindqvist',
  'Fatima Haddad',
  'Luis Moreno',
  'Grace Mbeki',
];

function hoursAgo(hours: number): Date {
  return new Date(Date.now() - hours * 3600000);
}

export interface SeedOptions {
  externalId?: string;
  name?: string;
  buildings?: number;
  unitsPerBuilding?: number;
  /** Stacked washer/dryer cabinets. */
  cabinets?: number;
  /** Days of history to synthesise. */
  historyDays?: number;
}

export async function seedDemoData(
  options: SeedOptions = {},
  actor = 'system'
): Promise<{ propertyId: string; summary: Record<string, number> }> {
  const externalId = options.externalId || 'DEMO-RIVERSIDE';
  const name = options.name || 'Riverside Commons (demo)';
  const buildingCount = options.buildings ?? 2;
  const unitsPer = options.unitsPerBuilding ?? 12;
  const cabinets = options.cabinets ?? 6;
  const historyDays = options.historyDays ?? 14;

  const pool = await getPool();
  const client = await pool.connect();
  const summary: Record<string, number> = {};

  try {
    await client.query('BEGIN');

    // Re-running replaces the previous demo set rather than stacking a second
    // copy on top of it.
    await client.query('DELETE FROM properties WHERE external_id = $1 AND is_demo', [externalId]);

    const property = await client.query(
      `INSERT INTO properties (external_id, name, address, city, state, zip_code, timezone, is_demo)
       VALUES ($1, $2, '1420 SE Riverside Ave', 'Portland', 'OR', '97214', 'America/Los_Angeles', true)
       RETURNING id`,
      [externalId, name]
    );
    const propertyId = property.rows[0].id;

    // ---- Buildings and units -------------------------------------------
    const unitIds: string[] = [];
    const buildingIds: string[] = [];

    for (let b = 0; b < buildingCount; b++) {
      const building = await client.query(
        `INSERT INTO buildings (property_id, external_id, name, address, floor_count, unit_count)
         VALUES ($1, $2, $3, '1420 SE Riverside Ave', 3, $4)
         RETURNING id`,
        [propertyId, `${externalId}-B${b + 1}`, `Building ${String.fromCharCode(65 + b)}`, unitsPer]
      );
      buildingIds.push(building.rows[0].id);

      for (let u = 0; u < unitsPer; u++) {
        const unitNumber = `${b + 1}${String(u + 1).padStart(2, '0')}`;
        // A realistic property is not fully occupied.
        const occupied = u % 7 !== 3;
        const unit = await client.query(
          `INSERT INTO units (property_id, building_id, external_id, unit_number, floor,
                              bedrooms, bathrooms, square_feet, occupied, tenant_name)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
           RETURNING id`,
          [
            propertyId,
            building.rows[0].id,
            `${externalId}-U${unitNumber}`,
            unitNumber,
            Math.floor(u / 4) + 1,
            (u % 3) + 1,
            1,
            650 + (u % 3) * 180,
            occupied,
            occupied ? NAMES[(b * unitsPer + u) % NAMES.length] : null,
          ]
        );
        unitIds.push(unit.rows[0].id);
      }
    }
    summary.buildings = buildingIds.length;
    summary.units = unitIds.length;

    // ---- Devices ---------------------------------------------------------
    let deviceCount = 0;
    for (let i = 0; i < unitIds.length; i++) {
      for (const type of ['electric_meter', 'water_meter'] as const) {
        // A couple offline is the normal state of a real estate.
        const online = !(i % 11 === 5 && type === 'water_meter');
        await client.query(
          `INSERT INTO devices (property_id, unit_id, external_id, device_type, manufacturer,
                                model, status, last_seen, metadata)
           VALUES ($1,$2,$3,$4,'Shelly','Pro 3EM',$5,$6,$7)`,
          [
            propertyId,
            unitIds[i],
            `${externalId}-DEV-${type === 'electric_meter' ? 'E' : 'W'}-${i + 1}`,
            type,
            online ? 'ok' : 'offline',
            online ? hoursAgo(0.05) : hoursAgo(29),
            JSON.stringify({ demo: true }),
          ]
        );
        deviceCount++;
      }
    }
    summary.devices = deviceCount;

    // ---- Usage history ---------------------------------------------------
    // Daily rollups rather than raw readings: the dashboards read rollups, and
    // a fortnight of per-minute samples for 24 units would be slow to generate
    // and no more informative.
    let rollups = 0;
    for (let day = historyDays; day >= 0; day--) {
      const date = new Date(Date.now() - day * 86400000);
      const dateStr = date.toISOString().slice(0, 10);
      const weekend = [0, 6].includes(date.getDay());

      for (const unitId of unitIds) {
        for (const [metric, base, spread] of [
          ['electric_kwh', weekend ? 14 : 11, 6],
          ['water_gallons', weekend ? 95 : 78, 30],
        ] as Array<[string, number, number]>) {
          const total = base + Math.random() * spread;
          const avg = total / 24;

          await client.query(
            `INSERT INTO usage_rollups_daily (date, property_id, unit_id, metric_type,
                                              sum_value, avg_value, min_value, max_value,
                                              peak_hour, peak_value, reading_count)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
             ON CONFLICT DO NOTHING`,
            [
              dateStr,
              propertyId,
              unitId,
              metric,
              total.toFixed(3),
              avg.toFixed(3),
              (avg * 0.3).toFixed(3),
              (avg * 2.4).toFixed(3),
              19,
              (avg * 2.4).toFixed(3),
              288,
            ]
          );
          rollups++;
        }
      }
    }
    summary.usage_rollups = rollups;

    // ---- Alerts ----------------------------------------------------------
    const alertSpecs: Array<[string, string, string, number, string]> = [
      ['critical', 'Possible leak detected', 'Continuous water flow for 6 hours with no idle period.', 3, 'active'],
      ['high', 'Electricity use 180% above baseline', 'Sustained draw well above this unit\u2019s normal pattern.', 9, 'active'],
      ['medium', 'Meter offline', 'No reading received for over 24 hours.', 29, 'active'],
      ['low', 'Monthly usage above target', 'Unit exceeded its efficiency target for the month.', 50, 'acknowledged'],
    ];

    for (let i = 0; i < alertSpecs.length; i++) {
      const [severity, title, message, age, status] = alertSpecs[i];
      await client.query(
        `INSERT INTO alerts (property_id, building_id, unit_id, severity, status, title,
                             message, channels_sent, created_at)
         VALUES ($1,$2,$3,$4::anomaly_severity,$5::alert_status,$6,$7,$8,$9)`,
        [
          propertyId,
          buildingIds[i % buildingIds.length],
          unitIds[i * 3],
          severity,
          status,
          title,
          message,
          ['email'],
          hoursAgo(age),
        ]
      );
    }
    summary.alerts = alertSpecs.length;

    // ---- Laundry ---------------------------------------------------------
    const controller = await client.query(
      `INSERT INTO laundry_controllers (property_id, building_id, external_id, name, location,
                                        kind, mqtt_client_id, relay_count, input_count,
                                        mac_address, ip_address, firmware_version,
                                        last_boot_at, last_seen, status, enabled, provisioned)
       VALUES ($1,$2,$3,'Laundry room controller','Laundry room',
               'waveshare_esp32s3_eth_8di_8ro',$4,8,8,'A0:B7:65:11:22:33','10.20.30.41','1.2.0',
               NOW() - INTERVAL '3 days', NOW(), 'online', true, true)
       RETURNING id`,
      [propertyId, buildingIds[0], `${externalId}-CTRL-1`, `${externalId.toLowerCase()}-ctrl-1`]
    );
    const controllerId = controller.rows[0].id;

    const pockets: Array<{ id: string; machineId: string; kind: string; price: number }> = [];

    for (let m = 0; m < cabinets; m++) {
      // One cabinet out of service, so the "needs attention" paths have data.
      const broken = m === cabinets - 1;
      const machine = await client.query(
        `INSERT INTO laundry_machines (property_id, building_id, controller_id, external_id,
                                       name, location, brand, model, control_type,
                                       coin_value_cents, pulse_length_ms, pulse_interval_ms,
                                       max_pulses_per_vend, independent_pocket_vend,
                                       vend_relay_channel, status, vend_enabled, last_seen)
         VALUES ($1,$2,$3,$4,$5,'Laundry room','Maytag','MLE22PDAYW','pd_coin_pulse',
                 25,32,250,40,false,$6,$7,$8,NOW())
         RETURNING id`,
        [
          propertyId,
          buildingIds[0],
          controllerId,
          `${externalId}-M${String(m + 1).padStart(3, '0')}`,
          `Stack ${m + 1}`,
          m + 1,
          broken ? 'offline' : 'online',
          !broken,
        ]
      );
      const machineId = machine.rows[0].id;

      for (const kind of ['washer', 'dryer'] as const) {
        const running = !broken && m < 2 && kind === 'washer';
        const price = kind === 'washer' ? 250 : 200;
        const pocket = await client.query(
          `INSERT INTO laundry_pockets (machine_id, external_id, pocket_type, label, qr_code,
                                        controller_id, relay_channel, feedback_input_channel,
                                        vend_price_cents, pricing_mode, expected_cycle_minutes,
                                        is_running, last_running_at, out_of_order)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'fixed_vend',$10,$11,$12,$13)
           RETURNING id`,
          [
            machineId,
            `${externalId}-P${String(m + 1).padStart(3, '0')}-${kind === 'washer' ? 'W' : 'D'}`,
            kind,
            `Stack ${m + 1} ${kind}`,
            `${externalId}-${String(m + 1).padStart(3, '0')}-${kind === 'washer' ? 'W' : 'D'}`,
            controllerId,
            // NULL on purpose. These cabinets are shared-escrow
            // (independent_pocket_vend = false), so the vend relay belongs to
            // the MACHINE and both drums share it. Giving each pocket the same
            // relay violates the unique (controller, relay) index - correctly,
            // since two pockets cannot own one channel. Per-drum relays are
            // only populated once independent vending is validated.
            null,
            m * 2 + (kind === 'washer' ? 1 : 2),
            price,
            kind === 'washer' ? 35 : 45,
            running,
            running ? hoursAgo(0.3) : hoursAgo(5),
            broken,
          ]
        );
        pockets.push({ id: pocket.rows[0].id, machineId, kind, price });
      }
    }
    summary.laundry_machines = cabinets;
    summary.laundry_pockets = pockets.length;

    // Resident credit accounts
    const balances = [0, 250, 500, 1000, 750, 0, 1250, 325];
    for (let i = 0; i < balances.length; i++) {
      await client.query(
        `INSERT INTO laundry_accounts (property_id, unit_id, external_id, holder_name,
                                       balance_cents, active)
         VALUES ($1,$2,$3,$4,$5,true)`,
        [propertyId, unitIds[i], `${externalId}-ACC-${i + 1}`, NAMES[i % NAMES.length], balances[i]]
      );
    }
    summary.laundry_accounts = balances.length;

    // Cycle and revenue history. Revenue is derived from the cycles rather
    // than invented separately, so the figures reconcile the way real ones
    // must - a demo whose totals do not add up is worse than no demo.
    let cycles = 0;
    let revenueRows = 0;

    for (let day = historyDays; day >= 0; day--) {
      const date = new Date(Date.now() - day * 86400000);
      const dateStr = date.toISOString().slice(0, 10);
      const perPocket = new Map<string, { count: number; cents: number; minutes: number }>();

      // Busier at weekends, as laundry rooms are.
      const runs = [0, 6].includes(date.getDay()) ? 16 : 9;

      for (let r = 0; r < runs; r++) {
        const pocket = pockets[(day * 7 + r * 3) % pockets.length];
        const startedAt = new Date(date);
        startedAt.setHours(7 + ((r * 2) % 14), (r * 13) % 60, 0, 0);
        const minutes = pocket.kind === 'washer' ? 35 : 45;

        await client.query(
          `INSERT INTO laundry_cycles (property_id, machine_id, pocket_id, source, started_at,
                                       ended_at, duration_seconds, revenue_cents, energy_kwh)
           VALUES ($1,$2,$3,'vend',$4,$5,$6,$7,$8)`,
          [
            propertyId,
            pocket.machineId,
            pocket.id,
            startedAt,
            new Date(startedAt.getTime() + minutes * 60000),
            minutes * 60,
            pocket.price,
            (pocket.kind === 'washer' ? 0.42 : 2.8).toFixed(3),
          ]
        );
        cycles++;

        const entry = perPocket.get(pocket.id) || { count: 0, cents: 0, minutes: 0 };
        entry.count++;
        entry.cents += pocket.price;
        entry.minutes += minutes;
        perPocket.set(pocket.id, entry);
      }

      for (const [pocketId, totals] of perPocket) {
        const pocket = pockets.find((p) => p.id === pocketId)!;
        await client.query(
          `INSERT INTO laundry_revenue_daily (date, property_id, machine_id, pocket_id,
                                              pocket_type, cycles, revenue_cents,
                                              vends_requested, vends_failed, avg_cycle_minutes)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
           ON CONFLICT DO NOTHING`,
          [
            dateStr,
            propertyId,
            pocket.machineId,
            pocketId,
            pocket.kind,
            totals.count,
            totals.cents,
            totals.count,
            // One failed vend in the window, so the failure path has data.
            day === 2 && pocket.kind === 'dryer' ? 1 : 0,
            Math.round(totals.minutes / totals.count),
          ]
        );
        revenueRows++;
      }
    }
    summary.laundry_cycles = cycles;
    summary.laundry_revenue_rows = revenueRows;

    await client.query('COMMIT');
    logger.warn('Demo data seeded', { actor, externalId, summary });

    return { propertyId, summary };
  } catch (error) {
    await client.query('ROLLBACK');
    logger.error('Demo seed failed and was rolled back', { error });
    throw error;
  } finally {
    client.release();
  }
}
