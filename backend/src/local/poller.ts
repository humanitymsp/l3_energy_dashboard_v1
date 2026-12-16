// Local (AWS-free) sensor poller.
//
// Polls real Shelly / Ecodirect / UniFi devices directly (no SQS, no cloud
// connector Lambdas) using the existing integration clients, normalizes each
// reading, and feeds it straight into the local ingestion pipeline.
import cron from 'node-cron';
import * as fs from 'fs';
import * as path from 'path';
import { Logger } from '@aws-lambda-powertools/logger';
import { ShellyClient, ShellyDevice, ShellyEMReading, ShellyPro3EMReading } from '../integrations/shelly';
import { EcodirectClient, EcodirectDevice } from '../integrations/ecodirect';
import { UniFiClient } from '../integrations/unifi';
import { IntegrationType, MetricType, ReadingStatus, NormalizedReading } from '../shared/types';
import { ingestReading } from './ingest';

const logger = new Logger({ serviceName: 'local-poller' });

interface DevicesConfig {
  shelly_devices: ShellyDevice[];
  ecodirect_devices: EcodirectDevice[];
  unifi_devices?: any;
}

function loadDevicesConfig(): DevicesConfig {
  const configPath = process.env.DEVICES_CONFIG_PATH || path.join(__dirname, '../../devices.json');
  try {
    const raw = fs.readFileSync(configPath, 'utf-8');
    return JSON.parse(raw);
  } catch (error) {
    logger.warn('No devices.json found or failed to parse - sensor polling disabled', { configPath, error });
    return { shelly_devices: [], ecodirect_devices: [] };
  }
}

async function pollShelly(devices: ShellyDevice[]): Promise<void> {
  if (devices.length === 0) return;

  const client = new ShellyClient(devices);

  for (const device of devices) {
    try {
      const reading = device.type === 'shelly_pro_3em'
        ? await client.getShellyPro3EMStatus(device.id)
        : await client.getShellyEMStatus(device.id);

      if (!reading) continue;

      const [powerReading, energyReading] = toShellyNormalizedReadings(device, reading);
      await ingestReading(powerReading);
      await ingestReading(energyReading);
    } catch (error) {
      logger.error('Failed to poll Shelly device', { deviceId: device.id, error });
    }
  }
}

function toShellyNormalizedReadings(
  device: ShellyDevice,
  reading: ShellyEMReading | ShellyPro3EMReading
): [NormalizedReading, NormalizedReading] {
  const powerKw = 'total_power' in reading ? reading.total_power : reading.power / 1000;

  const base = {
    source: IntegrationType.REST_METER,
    propertyExternalId: device.property_id,
    buildingExternalId: device.building_id,
    unitExternalId: device.unit_id,
    deviceExternalId: device.id,
    timestamp: reading.timestamp,
    status: ReadingStatus.OK,
    metadata: reading,
  };

  // Instant power draw (for anomaly/threshold checks and live dashboards).
  const powerReading: NormalizedReading = { ...base, metricType: MetricType.ELECTRIC_KW, value: powerKw };
  // Cumulative energy counter (for computing real "kWh used today" totals).
  const energyReading: NormalizedReading = { ...base, metricType: MetricType.ELECTRIC_KWH, value: reading.total_kwh };

  return [powerReading, energyReading];
}

async function pollEcodirect(devices: EcodirectDevice[]): Promise<void> {
  if (devices.length === 0) return;

  const apiUrl = process.env.ECODIRECT_API_URL || 'https://api.ecodirect.com';
  const apiKey = process.env.ECODIRECT_API_KEY || '';
  const client = new EcodirectClient(apiUrl, apiKey, devices);

  for (const device of devices) {
    try {
      const reading = await client.getDeviceReading(device.id);
      if (!reading) continue;

      const base = {
        source: IntegrationType.REST_METER,
        propertyExternalId: device.property_id,
        buildingExternalId: device.building_id,
        unitExternalId: device.unit_id,
        deviceExternalId: device.id,
        timestamp: reading.timestamp,
        status: reading.leak_detected ? ReadingStatus.WARNING : ReadingStatus.OK,
        metadata: reading,
      };

      // Instant flow rate (for leak/spike detection) and cumulative volume
      // (for computing real "gallons used today" totals).
      await ingestReading({ ...base, metricType: MetricType.WATER_FLOW_RATE, value: reading.flow_rate });
      await ingestReading({ ...base, metricType: MetricType.WATER_GALLONS, value: reading.total_volume });

      if (reading.leak_detected) {
        await ingestReading({
          source: IntegrationType.REST_METER,
          propertyExternalId: device.property_id,
          buildingExternalId: device.building_id,
          unitExternalId: device.unit_id,
          deviceExternalId: device.id,
          metricType: MetricType.LEAK,
          value: 1,
          timestamp: reading.timestamp,
          status: ReadingStatus.WARNING,
          metadata: reading,
        });
      }
    } catch (error) {
      logger.error('Failed to poll Ecodirect device', { deviceId: device.id, error });
    }
  }
}

async function pollUniFiLeakSensors(): Promise<void> {
  const protectUrl = process.env.UNIFI_PROTECT_URL;
  const alarmHubUrl = process.env.UNIFI_ALARM_HUB_URL;
  const username = process.env.UNIFI_USERNAME;
  const password = process.env.UNIFI_PASSWORD;

  if (!protectUrl || !username || !password) {
    return;
  }

  try {
    const client = new UniFiClient({ protectUrl, alarmHubUrl, username, password });
    await client.authenticate();
    const sensors = await client.getLeakSensors();

    for (const sensor of sensors) {
      await ingestReading({
        source: IntegrationType.UNIFI,
        propertyExternalId: sensor.property_id,
        buildingExternalId: sensor.building_id,
        unitExternalId: sensor.unit_id,
        deviceExternalId: sensor.id,
        metricType: MetricType.LEAK,
        value: sensor.is_leak_detected ? 1 : 0,
        timestamp: sensor.last_seen,
        status: sensor.is_leak_detected ? ReadingStatus.WARNING : ReadingStatus.OK,
        metadata: sensor,
      });
    }
  } catch (error) {
    logger.error('Failed to poll UniFi leak sensors', { error });
  }
}

/**
 * Start cron-scheduled polling of all configured real-world sensors.
 * Runs entirely locally - only makes local-network (Shelly) and direct
 * vendor API (Ecodirect, UniFi) calls, no AWS involved.
 */
export function startPoller(): void {
  const devicesConfig = loadDevicesConfig();
  const shellyDevices = devicesConfig.shelly_devices || [];
  const ecodirectDevices = devicesConfig.ecodirect_devices || [];

  if (shellyDevices.length === 0 && ecodirectDevices.length === 0) {
    logger.info('No devices configured in devices.json - poller idle');
  }

  // Shelly devices expose a local HTTP API - poll frequently for near-real-time power data.
  cron.schedule('*/15 * * * * *', () => {
    pollShelly(shellyDevices).catch(err => logger.error('Shelly poll cycle failed', { err }));
  });

  // Ecodirect and UniFi are cloud/controller APIs - poll less aggressively.
  cron.schedule('*/1 * * * *', () => {
    pollEcodirect(ecodirectDevices).catch(err => logger.error('Ecodirect poll cycle failed', { err }));
    pollUniFiLeakSensors().catch(err => logger.error('UniFi poll cycle failed', { err }));
  });

  logger.info('Sensor poller started', {
    shellyDevices: shellyDevices.length,
    ecodirectDevices: ecodirectDevices.length,
  });
}
