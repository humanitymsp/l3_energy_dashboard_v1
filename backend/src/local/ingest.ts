// Local (AWS-free) ingestion pipeline.
//
// Mirrors src/functions/ingestion/index.ts, but:
//  - raw events are stored as JSONB in Postgres instead of S3
//  - anomaly detection is invoked as a direct function call instead of via SQS
import { Logger } from '@aws-lambda-powertools/logger';
import { query, transaction } from '../shared/database';
import { NormalizedReading, IntegrationType } from '../shared/types';
import { detectAnomalies } from './anomaly';

const logger = new Logger({ serviceName: 'local-ingestion' });

export async function storeRawEvent(source: IntegrationType | string, payload: any): Promise<void> {
  await query(
    `INSERT INTO raw_events (source, event_type, payload) VALUES ($1, $2, $3)`,
    [source, payload.type || 'reading', payload]
  );
}

export async function ingestReading(reading: NormalizedReading): Promise<void> {
  await storeRawEvent(reading.source, reading);
  await persistReading(reading);
  await detectAnomalies(reading);
}

async function persistReading(reading: NormalizedReading): Promise<void> {
  await transaction(async (client) => {
    const propertyResult = await client.query(
      'SELECT id FROM properties WHERE external_id = $1',
      [reading.propertyExternalId]
    );

    if (propertyResult.rows.length === 0) {
      throw new Error(`Property not found: ${reading.propertyExternalId}`);
    }

    const propertyId = propertyResult.rows[0].id;

    let buildingId = null;
    if (reading.buildingExternalId) {
      const buildingResult = await client.query(
        'SELECT id FROM buildings WHERE external_id = $1 AND property_id = $2',
        [reading.buildingExternalId, propertyId]
      );
      buildingId = buildingResult.rows[0]?.id || null;
    }

    let unitId = null;
    if (reading.unitExternalId) {
      const unitResult = await client.query(
        'SELECT id FROM units WHERE external_id = $1 AND property_id = $2',
        [reading.unitExternalId, propertyId]
      );
      unitId = unitResult.rows[0]?.id || null;
    }

    const deviceResult = await client.query(
      'SELECT id FROM devices WHERE external_id = $1 AND property_id = $2',
      [reading.deviceExternalId, propertyId]
    );

    let deviceId;
    if (deviceResult.rows.length === 0) {
      const insertResult = await client.query(
        `INSERT INTO devices (property_id, building_id, unit_id, external_id, device_type, status)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id`,
        [propertyId, buildingId, unitId, reading.deviceExternalId, reading.metricType, reading.status]
      );
      deviceId = insertResult.rows[0].id;
      logger.info('Created new device', { deviceId, externalId: reading.deviceExternalId });
    } else {
      deviceId = deviceResult.rows[0].id;
    }

    await client.query(
      `INSERT INTO sensor_readings 
       (timestamp, property_id, building_id, unit_id, device_id, metric_type, value, status, source, raw_payload)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        reading.timestamp,
        propertyId,
        buildingId,
        unitId,
        deviceId,
        reading.metricType,
        reading.value,
        reading.status,
        reading.source,
        reading.metadata || null,
      ]
    );

    logger.info('Reading persisted', {
      deviceId,
      metricType: reading.metricType,
      value: reading.value,
    });
  });
}
