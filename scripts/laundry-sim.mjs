#!/usr/bin/env node
// Simulated Waveshare ESP32-S3-ETH-8DI-8RO controllers.
//
// Stands in for the real boards, speaking the exact topic contract in
// backend/src/local/laundry/transport.ts:
//
//   publishes   laundry/<id>/register   -> self-registration on boot
//   subscribes  laundry/<id>/vend/set   -> closes a relay N times, then acks
//   publishes   laundry/<id>/vend/ack
//   publishes   laundry/<id>/state      -> 8 digital input states + heartbeat
//
// It configures itself from the backend's channel map
// (GET /api/laundry/controllers/<id>), so it exercises the same provisioning
// data the real firmware will be given.
//
// It reproduces the two behaviours that make this domain awkward:
//
//   1. On a cabinet with a SHARED coin input, a relay pulse credits the whole
//      cabinet and the CUSTOMER picks the drum. The sim therefore starts
//      whichever drum you point it at (--pocket), letting you watch the backend
//      attribute revenue to the drum that actually ran rather than the one that
//      was paid for.
//   2. Cycle feedback arrives on a digital input, because this board has no
//      power metering.
//
// Test hooks:
//   laundry/<id>/sim/start   {"qr":"SABIN-001-D"}  start a cycle with no payment (coin user)
//   laundry/<id>/sim/reject                        reject the next vend (tests auto-refund)
//   laundry/<id>/sim/offline {"seconds":120}       go silent (tests offline detection)
//
// Usage:
//   node scripts/laundry-sim.mjs
//   node scripts/laundry-sim.mjs --controllers sabin-ctrl-01 --pocket dryer --cycle-seconds 45
import mqtt from 'mqtt';

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index > -1 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const BROKER = arg('broker', process.env.MQTT_BROKER_URL || 'mqtt://localhost:1883');
const API = arg('api', process.env.API_URL || 'http://localhost:4000');
const FIRMWARE = arg('firmware', '0.9.0-sim');
const DEFAULT_POCKET = arg('pocket', 'washer');
const CYCLE_SECONDS = Number(arg('cycle-seconds', '90'));
const STATE_INTERVAL_MS = Number(arg('interval', '5')) * 1000;
const START_DELAY_MS = Number(arg('start-delay', '3')) * 1000;
const CONTROLLER_FILTER = arg('controllers', '')
  .split(',')
  .map((c) => c.trim())
  .filter(Boolean);

function log(id, message) {
  console.log(`[${new Date().toISOString().slice(11, 19)}] ${String(id).padEnd(16)} ${message}`);
}

async function fetchJson(path) {
  const response = await fetch(`${API}${path}`);
  if (!response.ok) {
    throw new Error(`${response.status} ${await response.text()}`);
  }
  return response.json();
}

/** Discover controllers and their channel maps from the backend. */
async function loadControllers() {
  const { controllers } = await fetchJson('/api/laundry/controllers');
  const wanted = controllers.filter(
    (c) => CONTROLLER_FILTER.length === 0 || CONTROLLER_FILTER.includes(c.mqtt_client_id)
  );

  const detailed = [];
  for (const controller of wanted) {
    const { controller: detail } = await fetchJson(
      `/api/laundry/controllers/${encodeURIComponent(controller.external_id)}`
    );
    detailed.push(detail);
  }
  return detailed;
}

class SimulatedController {
  constructor(detail, client) {
    this.detail = detail;
    this.id = detail.mqtt_client_id;
    this.client = client;
    this.rejectNextVend = false;
    this.offlineUntil = 0;
    this.bootedAt = Date.now();

    // drum state keyed by pocket external id
    this.drums = new Map();
    for (const channel of detail.channels || []) {
      this.drums.set(channel.pocket_external_id, {
        qr: channel.qr_code,
        pocketType: channel.pocket_type,
        machine: channel.machine_external_id,
        relay: channel.relay_channel,
        input: channel.feedback_input_channel,
        machineRelay: channel.vend_relay_channel,
        independent: channel.independent_pocket_vend,
        running: false,
        endsAt: 0,
      });
    }
  }

  topic(suffix) {
    return `laundry/${this.id}/${suffix}`;
  }

  announce() {
    this.client.publish(
      this.topic('register'),
      JSON.stringify({
        mac: `02:00:${this.id.slice(-8).padEnd(8, '0').match(/../g).slice(0, 4).join(':')}`,
        ip: '127.0.0.1',
        firmware: FIRMWARE,
        model: 'ESP32-S3-ETH-8DI-8RO',
        relay_count: this.detail.relay_count,
        input_count: this.detail.input_count,
        uptime_s: 0,
      }),
      { qos: 1 }
    );
    log(this.id, `registered (firmware ${FIRMWARE}, ${this.drums.size} drums mapped)`);
  }

  /** Which drum(s) a relay authorizes. */
  drumsForRelay(relay) {
    const matches = [];
    for (const [pocketId, drum] of this.drums) {
      if (drum.independent && drum.relay === relay) {
        matches.push({ pocketId, drum, exclusive: true });
      } else if (!drum.independent && drum.machineRelay === relay) {
        matches.push({ pocketId, drum, exclusive: false });
      }
    }
    return matches;
  }

  async handleVend(payload) {
    const { command_id: commandId, relay, pulses, pulse_length_ms, pulse_interval_ms, expires_at } = payload;

    // Real firmware MUST refuse a stale command: a vend replayed by the broker
    // after a reconnect would otherwise hand out a free cycle.
    if (expires_at && new Date(expires_at).getTime() < Date.now()) {
      log(this.id, `REFUSED expired vend ${commandId}`);
      this.client.publish(
        this.topic('vend/ack'),
        JSON.stringify({ command_id: commandId, status: 'rejected', error: 'command expired' }),
        { qos: 1 }
      );
      return;
    }

    const targets = this.drumsForRelay(relay);
    if (targets.length === 0) {
      log(this.id, `REFUSED vend ${commandId}: relay ${relay} is not mapped`);
      this.client.publish(
        this.topic('vend/ack'),
        JSON.stringify({ command_id: commandId, status: 'rejected', error: `relay ${relay} unmapped` }),
        { qos: 1 }
      );
      return;
    }

    if (this.rejectNextVend) {
      this.rejectNextVend = false;
      log(this.id, `REJECTING vend ${commandId} (sim/reject armed) - backend should auto-refund`);
      this.client.publish(
        this.topic('vend/ack'),
        JSON.stringify({
          command_id: commandId,
          status: 'rejected',
          pulses_delivered: 0,
          error: 'coin mech jammed (simulated)',
        }),
        { qos: 1 }
      );
      return;
    }

    const durationMs = pulses * pulse_interval_ms;
    log(
      this.id,
      `vend ${commandId}: relay ${relay} x${pulses} pulses @ ${pulse_length_ms}ms/${pulse_interval_ms}ms`
    );
    await new Promise((resolve) => setTimeout(resolve, Math.min(durationMs, 3000)));

    this.client.publish(
      this.topic('vend/ack'),
      JSON.stringify({
        command_id: commandId,
        status: 'accepted',
        relay,
        pulses_delivered: pulses,
        delivered_at: new Date().toISOString(),
      }),
      { qos: 1 }
    );

    const exclusive = targets[0].exclusive;
    log(
      this.id,
      exclusive
        ? `acked ${commandId} - ${targets[0].drum.qr} authorized directly`
        : `acked ${commandId} - credit in SHARED escrow on ${targets[0].drum.machine}; customer picks a drum`
    );

    // Emulate the customer selecting a drum.
    const chosen = exclusive
      ? targets[0]
      : targets.find((t) => t.drum.pocketType === DEFAULT_POCKET) || targets[0];

    setTimeout(() => this.startCycle(chosen.pocketId), START_DELAY_MS);
  }

  startCycle(pocketId) {
    const drum = this.drums.get(pocketId);
    if (!drum) {
      log(this.id, `unknown drum '${pocketId}'`);
      return;
    }
    if (drum.running) {
      log(this.id, `${drum.qr} is already running`);
      return;
    }
    drum.running = true;
    drum.endsAt = Date.now() + CYCLE_SECONDS * 1000;
    log(this.id, `${drum.qr} (${drum.pocketType}) cycle STARTED, ${CYCLE_SECONDS}s`);
  }

  publishState() {
    if (Date.now() < this.offlineUntil) {
      return; // simulating a dead controller
    }

    const inputs = {};
    for (let channel = 1; channel <= this.detail.input_count; channel++) {
      inputs[channel] = false;
    }

    for (const drum of this.drums.values()) {
      if (drum.running && Date.now() >= drum.endsAt) {
        drum.running = false;
        log(this.id, `${drum.qr} cycle FINISHED`);
      }
      if (drum.input) {
        inputs[drum.input] = drum.running;
      }
    }

    this.client.publish(
      this.topic('state'),
      JSON.stringify({
        ts: new Date().toISOString(),
        firmware: FIRMWARE,
        ip: '127.0.0.1',
        uptime_s: Math.round((Date.now() - this.bootedAt) / 1000),
        inputs,
      }),
      { qos: 0 }
    );
  }

  handleSim(kind, payload) {
    switch (kind) {
      case 'start': {
        const target = payload.qr
          ? [...this.drums.entries()].find(([, d]) => d.qr === payload.qr)
          : [...this.drums.entries()].find(([, d]) => d.pocketType === (payload.pocket || DEFAULT_POCKET));
        if (!target) {
          log(this.id, `sim/start: no drum matching ${JSON.stringify(payload)}`);
          return;
        }
        this.startCycle(target[0]);
        break;
      }
      case 'reject':
        this.rejectNextVend = true;
        log(this.id, 'armed: next vend will be rejected');
        break;
      case 'offline': {
        const seconds = Number(payload.seconds || 120);
        this.offlineUntil = Date.now() + seconds * 1000;
        log(this.id, `going silent for ${seconds}s`);
        break;
      }
      default:
        log(this.id, `unknown sim command '${kind}'`);
    }
  }
}

let details;
try {
  details = await loadControllers();
} catch (error) {
  console.error(`Could not load controllers from ${API}: ${error.message}`);
  console.error('Start the backend and provision a location first:');
  console.error('  cd backend && npm run dev');
  console.error('  node scripts/seed-laundry.mjs');
  process.exit(1);
}

if (details.length === 0) {
  console.error('No controllers found. Provision a location first: node scripts/seed-laundry.mjs');
  process.exit(1);
}

const client = mqtt.connect(BROKER, { clientId: `laundry-sim-${Date.now()}` });
const controllers = new Map();

client.on('connect', () => {
  console.log(`Connected to ${BROKER}`);

  for (const detail of details) {
    const controller = new SimulatedController(detail, client);
    controllers.set(controller.id, controller);
  }

  client.subscribe(['laundry/+/vend/set', 'laundry/+/sim/+'], { qos: 1 }, (err) => {
    if (err) {
      console.error('Subscribe failed:', err.message);
      process.exit(1);
    }

    for (const controller of controllers.values()) {
      controller.announce();
      controller.publishState();
    }

    console.log(
      `\nSimulating ${controllers.size} controller(s). Default drum on a shared-escrow vend: ${DEFAULT_POCKET}.`
    );
    console.log('Waiting for vend commands...\n');
  });

  setInterval(() => {
    for (const controller of controllers.values()) {
      controller.publishState();
    }
  }, STATE_INTERVAL_MS);
});

client.on('message', async (topic, buffer) => {
  const parts = topic.split('/');
  const controller = controllers.get(parts[1]);
  if (!controller) {
    return;
  }

  let payload = {};
  try {
    payload = JSON.parse(buffer.toString() || '{}');
  } catch {
    payload = {};
  }

  if (topic.endsWith('/vend/set')) {
    await controller.handleVend(payload);
  } else if (parts[2] === 'sim') {
    controller.handleSim(parts[3], payload);
  }
});

client.on('error', (error) => console.error('MQTT error:', error.message));

process.on('SIGINT', () => {
  console.log('\nStopping simulator');
  client.end(true, () => process.exit(0));
});
