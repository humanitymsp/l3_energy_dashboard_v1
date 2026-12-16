// MQTT transport for the laundry edge controllers.
//
// Kept separate from the vend orchestrator and cycle tracker so those two can
// import `publish` without a circular dependency; message routing is wired up
// in ./index.ts.
//
// Topic contract with the edge controller (one controller per cabinet):
//
//   laundry/<mqtt_client_id>/register  (edge -> server)  self-registration on boot
//   laundry/<mqtt_client_id>/vend/set  (server -> edge)  pulse relay N times
//   laundry/<mqtt_client_id>/vend/ack  (edge -> server)  pulses delivered / rejected
//   laundry/<mqtt_client_id>/state     (edge -> server)  digital inputs + heartbeat
//
// Vend commands are published QoS 1, retain FALSE. Retaining them would be a
// serious bug: the broker would replay the last vend to the controller on every
// reconnect and hand out free cycles. The `expires_at` field in the payload is
// the second line of defence - the controller must refuse stale commands.
import { readFileSync } from 'fs';
import mqtt, { IClientOptions, MqttClient } from 'mqtt';
import { Logger } from '@aws-lambda-powertools/logger';

const logger = new Logger({ serviceName: 'laundry-mqtt' });

/**
 * TLS options for the on-site broker (mqtts://). The site installer generates
 * a self-signed CA, so the CA has to be trusted explicitly - the alternative
 * would be disabling verification entirely, which would defeat the point.
 */
export function mqttTlsOptions(): Partial<IClientOptions> {
  const caPath = process.env.MQTT_CA_PATH;
  if (!caPath) {
    return {};
  }

  try {
    return {
      ca: [readFileSync(caPath)],
      // With a self-signed cert whose CN won't match the container hostname,
      // hostname verification has to be relaxed. Set
      // MQTT_REJECT_UNAUTHORIZED=true once a cert with a matching CN is in use.
      rejectUnauthorized: process.env.MQTT_REJECT_UNAUTHORIZED === 'true',
    };
  } catch (error) {
    logger.error('Could not read MQTT CA file; falling back to no custom CA', { caPath, error });
    return {};
  }
}

export type LaundryMessageHandler = (
  edgeDeviceId: string,
  kind: string,
  payload: any
) => Promise<void>;

let client: MqttClient | null = null;
const handlers: LaundryMessageHandler[] = [];

export function onLaundryMessage(handler: LaundryMessageHandler): void {
  handlers.push(handler);
}

export function isConnected(): boolean {
  return client?.connected ?? false;
}

export async function publishVendCommand(
  topic: string,
  payload: Record<string, unknown>
): Promise<void> {
  if (!client || !client.connected) {
    throw new Error('Laundry MQTT transport is not connected; cannot dispatch vend');
  }

  await new Promise<void>((resolve, reject) => {
    client!.publish(topic, JSON.stringify(payload), { qos: 1, retain: false }, (err) => {
      if (err) {
        reject(err);
      } else {
        resolve();
      }
    });
  });

  logger.info('Vend command published', { topic, commandId: payload.command_id });
}

/**
 * Topics are `laundry/<mqtt_client_id>/<kind...>`; returns the client id and
 * the remaining path joined with '/' (e.g. 'vend/ack', 'state').
 */
function parseTopic(topic: string): { edgeDeviceId: string; kind: string } | null {
  const parts = topic.split('/');
  if (parts.length < 3 || parts[0] !== 'laundry') {
    return null;
  }
  return { edgeDeviceId: parts[1], kind: parts.slice(2).join('/') };
}

export function startLaundryTransport(): void {
  const brokerUrl = process.env.MQTT_BROKER_URL;
  if (!brokerUrl) {
    logger.info('MQTT_BROKER_URL not set - laundry vend/monitoring disabled');
    return;
  }

  client = mqtt.connect(brokerUrl, {
    clientId: process.env.LAUNDRY_MQTT_CLIENT_ID || 'energy-dash-laundry',
    username: process.env.MQTT_USERNAME || undefined,
    password: process.env.MQTT_PASSWORD || undefined,
    reconnectPeriod: 5000,
    ...mqttTlsOptions(),
  });

  const subscriptions = [
    'laundry/+/register',
    'laundry/+/vend/ack',
    'laundry/+/state',
    'laundry/+/event',
  ];

  client.on('connect', () => {
    logger.info('Laundry MQTT connected', { brokerUrl });
    client!.subscribe(subscriptions, { qos: 1 }, (err) => {
      if (err) {
        logger.error('Failed to subscribe to laundry topics', { subscriptions, err });
      } else {
        logger.info('Subscribed to laundry topics', { subscriptions });
      }
    });
  });

  client.on('message', async (topic, messageBuffer) => {
    const parsed = parseTopic(topic);
    if (!parsed) {
      logger.warn('Unrecognized laundry topic', { topic });
      return;
    }

    let payload: any;
    try {
      payload = JSON.parse(messageBuffer.toString());
    } catch (error) {
      logger.error('Laundry message is not valid JSON', { topic, error });
      return;
    }

    for (const handler of handlers) {
      try {
        await handler(parsed.edgeDeviceId, parsed.kind, payload);
      } catch (error) {
        logger.error('Laundry message handler failed', { topic, kind: parsed.kind, error });
      }
    }
  });

  client.on('error', (error) => logger.error('Laundry MQTT error', { error }));
  client.on('reconnect', () => logger.info('Laundry MQTT reconnecting'));
}

export function stopLaundryTransport(): void {
  client?.end();
  client = null;
}
