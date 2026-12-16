// MQTT ingestion skeleton for the 234 in-unit devices (electric sub-meter,
// water main-flow sensor, leak detector per unit - docs/PROPOSAL.md §1).
//
// This is intentionally a skeleton: the exact topic structure and payload
// format depend on which specific device hardware the client selects
// (docs/BUILD_PLAN.md Q1/Q2 are still open). Once that's known,
// `normalizeMqttPayload` below is the only place that should need real
// vendor-specific logic - everything else (connect/subscribe/ingest) is
// already wired to the real local ingestion pipeline.
import mqtt, { MqttClient } from 'mqtt';
import { Logger } from '@aws-lambda-powertools/logger';
import { IntegrationType, MetricType, ReadingStatus, NormalizedReading } from '../shared/types';
import { ingestReading } from './ingest';
import { mqttTlsOptions } from './laundry/transport';

const logger = new Logger({ serviceName: 'mqtt-ingestion' });

let client: MqttClient | null = null;

/**
 * Placeholder normalizer - REPLACE once the real device payload format is
 * confirmed (docs/BUILD_PLAN.md Q1/Q2). Current assumption (unverified):
 *   topic:   sensors/<propertyExternalId>/<unitExternalId>/<deviceType>
 *   payload: { value: number, timestamp?: string, deviceId?: string }
 * where deviceType is one of: electric, water_flow, leak
 */
function normalizeMqttPayload(topic: string, payload: any): NormalizedReading | null {
  const parts = topic.split('/');
  if (parts.length < 4 || parts[0] !== 'sensors') {
    logger.warn('Unrecognized MQTT topic format - update normalizeMqttPayload once device spec is confirmed', { topic });
    return null;
  }

  const [, propertyExternalId, unitExternalId, deviceType] = parts;

  const metricTypeByDeviceType: Record<string, MetricType> = {
    electric: MetricType.ELECTRIC_KW,
    water_flow: MetricType.WATER_FLOW_RATE,
    leak: MetricType.LEAK,
  };

  const metricType = metricTypeByDeviceType[deviceType];
  if (!metricType) {
    logger.warn('Unrecognized device type in MQTT topic', { topic, deviceType });
    return null;
  }

  const value = parseFloat(payload.value);
  if (isNaN(value)) {
    logger.warn('Non-numeric value in MQTT payload', { topic, payload });
    return null;
  }

  return {
    source: IntegrationType.MQTT_METER,
    propertyExternalId,
    unitExternalId,
    deviceExternalId: payload.deviceId || `${unitExternalId}-${deviceType}`,
    metricType,
    value,
    timestamp: payload.timestamp || new Date().toISOString(),
    status: ReadingStatus.OK,
    metadata: payload,
  };
}

export function startMqttIngestion(): void {
  const brokerUrl = process.env.MQTT_BROKER_URL;
  if (!brokerUrl) {
    logger.info('MQTT_BROKER_URL not set - MQTT ingestion disabled');
    return;
  }

  const topicPrefix = process.env.MQTT_TOPIC_PREFIX || 'sensors/#';

  client = mqtt.connect(brokerUrl, {
    clientId: process.env.MQTT_CLIENT_ID || 'energy-dash-backend',
    username: process.env.MQTT_USERNAME || undefined,
    password: process.env.MQTT_PASSWORD || undefined,
    reconnectPeriod: 5000,
    // Shared with the laundry transport so both clients trust the on-site CA.
    ...mqttTlsOptions(),
  });

  client.on('connect', () => {
    logger.info('Connected to MQTT broker', { brokerUrl });
    client!.subscribe(topicPrefix, (err) => {
      if (err) {
        logger.error('Failed to subscribe to MQTT topic', { topicPrefix, err });
      } else {
        logger.info('Subscribed to MQTT topic', { topicPrefix });
      }
    });
  });

  client.on('message', async (topic, messageBuffer) => {
    try {
      const payload = JSON.parse(messageBuffer.toString());
      const reading = normalizeMqttPayload(topic, payload);
      if (reading) {
        await ingestReading(reading);
      }
    } catch (error) {
      logger.error('Failed to process MQTT message', { topic, error });
    }
  });

  client.on('error', (error) => {
    logger.error('MQTT client error', { error });
  });

  client.on('reconnect', () => {
    logger.info('Reconnecting to MQTT broker');
  });
}

export function stopMqttIngestion(): void {
  client?.end();
  client = null;
}
