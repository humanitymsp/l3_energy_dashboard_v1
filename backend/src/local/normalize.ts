// Local (AWS-free) normalization helpers.
//
// This mirrors the payload-normalization logic in
// `src/functions/ingestion/index.ts` (used by the AWS Lambda ingestion path)
// but has zero AWS SDK dependency, so it can run entirely offline.
import { NormalizedReading, IntegrationType, MetricType, ReadingStatus } from '../shared/types';

export function inferMetricType(entityId: string, unit?: string): MetricType {
  const lowerEntity = entityId.toLowerCase();

  if (lowerEntity.includes('power') || lowerEntity.includes('electric') || unit === 'kW') {
    return MetricType.ELECTRIC_KW;
  }
  if (lowerEntity.includes('energy') || unit === 'kWh') {
    return MetricType.ELECTRIC_KWH;
  }
  if (lowerEntity.includes('water') && (lowerEntity.includes('flow') || unit === 'gpm')) {
    return MetricType.WATER_FLOW_RATE;
  }
  if (lowerEntity.includes('water') || unit === 'gal') {
    return MetricType.WATER_GALLONS;
  }
  if (lowerEntity.includes('temp') || unit === '°F' || unit === '°C') {
    return MetricType.TEMPERATURE;
  }
  if (lowerEntity.includes('humidity') || unit === '%') {
    return MetricType.HUMIDITY;
  }
  if (lowerEntity.includes('leak')) {
    return MetricType.LEAK;
  }
  if (lowerEntity.includes('door')) {
    return MetricType.DOOR;
  }
  if (lowerEntity.includes('motion')) {
    return MetricType.MOTION;
  }
  if (lowerEntity.includes('solar') && (lowerEntity.includes('power') || unit === 'kW')) {
    return MetricType.SOLAR_KW;
  }
  if (lowerEntity.includes('solar') && (lowerEntity.includes('energy') || unit === 'kWh')) {
    return MetricType.SOLAR_KWH;
  }
  if (lowerEntity.includes('net') && lowerEntity.includes('energy')) {
    return MetricType.NET_ENERGY_KW;
  }
  if (lowerEntity.includes('dimmer') || lowerEntity.includes('switch') || lowerEntity.includes('leviton')) {
    return MetricType.ELECTRIC_KW;
  }

  return MetricType.ELECTRIC_KW;
}

/**
 * Normalize a raw payload from any supported source into a NormalizedReading.
 * Used for MQTT/Home Assistant/Leviton style payloads pushed to /api/ingest.
 * Shelly/Ecodirect/UniFi readings are already structured (see poller.ts) and
 * are converted to NormalizedReading directly, without going through here.
 */
export function normalizePayload(payload: any): NormalizedReading {
  if (payload.source && payload.deviceExternalId) {
    return payload as NormalizedReading;
  }

  if (payload.topic && payload.topic.startsWith('energy/meters/')) {
    return {
      source: IntegrationType.MQTT_METER,
      propertyExternalId: payload.propertyId || 'unknown',
      buildingExternalId: payload.buildingId,
      unitExternalId: payload.unitId,
      deviceExternalId: payload.deviceId || payload.topic.split('/').pop()!,
      metricType: payload.metric || MetricType.ELECTRIC_KW,
      value: parseFloat(payload.value || payload.power || payload.usage || 0),
      timestamp: payload.timestamp || new Date().toISOString(),
      status: payload.status || ReadingStatus.OK,
      metadata: payload,
    };
  }

  if (payload.entity_id) {
    return {
      source: IntegrationType.HOME_ASSISTANT,
      propertyExternalId: payload.propertyId || 'unknown',
      buildingExternalId: payload.buildingId,
      unitExternalId: payload.unitId,
      deviceExternalId: payload.entity_id,
      metricType: inferMetricType(payload.entity_id, payload.unit_of_measurement),
      value: parseFloat(payload.state || payload.value || 0),
      timestamp: payload.last_changed || payload.last_updated || new Date().toISOString(),
      status: ReadingStatus.OK,
      metadata: payload,
    };
  }

  if (payload.source === 'leviton' || payload.levitonDeviceId) {
    return {
      source: IntegrationType.LEVITON,
      propertyExternalId: payload.propertyId || 'unknown',
      buildingExternalId: payload.buildingId,
      unitExternalId: payload.unitId,
      deviceExternalId: payload.levitonDeviceId || payload.deviceId,
      metricType: inferMetricType(payload.deviceType || '', payload.unit),
      value: parseFloat(payload.power || payload.energy || payload.value || 0),
      timestamp: payload.timestamp || new Date().toISOString(),
      status: ReadingStatus.OK,
      metadata: payload,
    };
  }

  throw new Error('Unable to normalize payload - unknown format');
}
