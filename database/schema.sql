-- Energy Dashboard Database Schema
-- PostgreSQL + TimescaleDB (self-hosted, single-node, Community/Apache-2 edition)
--
-- Rollups, baseline calculation, and old-event cleanup are scheduled from the
-- application (backend/src/local/scheduler.ts, using node-cron) rather than
-- pg_cron, which isn't available on the plain postgres image. TimescaleDB's
-- own background job scheduler (used below for compression policies) runs
-- independently of pg_cron, so that part of the automation still works with
-- zero extra dependencies.

-- Enable required extensions
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- TimescaleDB is required for the production on-prem deployment (hypertable +
-- compression on sensor_readings). Local development runs on a plain
-- PostgreSQL build where the extension isn't present, so this - and the
-- hypertable/compression steps below - degrade to a notice instead of failing
-- the whole schema. Everything else in this file is standard PostgreSQL.
DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS "timescaledb";
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'TimescaleDB unavailable (%); continuing on plain PostgreSQL. sensor_readings stays a regular table.', SQLERRM;
END $$;

-- Create enum types
CREATE TYPE metric_type AS ENUM (
  'electric_kwh',
  'electric_kw',
  'water_gallons',
  'water_flow_rate',
  'temperature',
  'humidity',
  'leak',
  'door',
  'window',
  'motion',
  'occupancy',
  'smoke',
  'co'
);

CREATE TYPE reading_status AS ENUM ('ok', 'warning', 'error', 'offline');
CREATE TYPE integration_type AS ENUM ('home_assistant', 'unifi', 'mqtt_meter', 'rest_meter', 'modbus_adapter', 'webhook');
CREATE TYPE anomaly_type AS ENUM ('static_threshold', 'baseline_deviation', 'spike', 'leak', 'sensor_health', 'correlation');
CREATE TYPE anomaly_severity AS ENUM ('low', 'medium', 'high', 'critical');
CREATE TYPE alert_status AS ENUM ('active', 'acknowledged', 'resolved', 'muted');
CREATE TYPE alert_channel AS ENUM ('email', 'sms', 'webhook', 'home_assistant', 'push');

-- Properties table
CREATE TABLE properties (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  external_id VARCHAR(255) UNIQUE NOT NULL,
  name VARCHAR(255) NOT NULL,
  address TEXT,
  city VARCHAR(100),
  state VARCHAR(50),
  zip_code VARCHAR(20),
  country VARCHAR(50) DEFAULT 'USA',
  timezone VARCHAR(50) DEFAULT 'America/New_York',
  metadata JSONB DEFAULT '{}',
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX idx_properties_external_id ON properties(external_id);

-- Buildings table
CREATE TABLE buildings (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  property_id UUID NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  external_id VARCHAR(255) NOT NULL,
  name VARCHAR(255) NOT NULL,
  address TEXT,
  floor_count INTEGER,
  unit_count INTEGER,
  metadata JSONB DEFAULT '{}',
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  UNIQUE(property_id, external_id)
);

CREATE INDEX idx_buildings_property_id ON buildings(property_id);
CREATE INDEX idx_buildings_external_id ON buildings(external_id);

-- Units table
CREATE TABLE units (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  building_id UUID NOT NULL REFERENCES buildings(id) ON DELETE CASCADE,
  property_id UUID NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  external_id VARCHAR(255) NOT NULL,
  unit_number VARCHAR(50) NOT NULL,
  floor INTEGER,
  square_feet INTEGER,
  bedrooms INTEGER,
  bathrooms DECIMAL(3,1),
  occupied BOOLEAN DEFAULT false,
  tenant_name VARCHAR(255),
  tenant_email VARCHAR(255),
  tenant_phone VARCHAR(50),
  lease_start_date DATE,
  lease_end_date DATE,
  metadata JSONB DEFAULT '{}',
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  UNIQUE(building_id, external_id)
);

CREATE INDEX idx_units_building_id ON units(building_id);
CREATE INDEX idx_units_property_id ON units(property_id);
CREATE INDEX idx_units_external_id ON units(external_id);
CREATE INDEX idx_units_occupied ON units(occupied);

-- Devices table
CREATE TABLE devices (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  unit_id UUID REFERENCES units(id) ON DELETE SET NULL,
  building_id UUID REFERENCES buildings(id) ON DELETE SET NULL,
  property_id UUID NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  external_id VARCHAR(255) UNIQUE NOT NULL,
  device_type VARCHAR(100) NOT NULL,
  manufacturer VARCHAR(100),
  model VARCHAR(100),
  firmware_version VARCHAR(50),
  installation_date DATE,
  last_seen TIMESTAMP WITH TIME ZONE,
  status reading_status DEFAULT 'ok',
  metadata JSONB DEFAULT '{}',
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX idx_devices_unit_id ON devices(unit_id);
CREATE INDEX idx_devices_building_id ON devices(building_id);
CREATE INDEX idx_devices_property_id ON devices(property_id);
CREATE INDEX idx_devices_external_id ON devices(external_id);
CREATE INDEX idx_devices_status ON devices(status);

-- Integrations table
CREATE TABLE integrations (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  property_id UUID REFERENCES properties(id) ON DELETE CASCADE,
  integration_type integration_type NOT NULL,
  name VARCHAR(255) NOT NULL,
  config JSONB NOT NULL,
  enabled BOOLEAN DEFAULT true,
  last_sync TIMESTAMP WITH TIME ZONE,
  last_error TEXT,
  error_count INTEGER DEFAULT 0,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX idx_integrations_property_id ON integrations(property_id);
CREATE INDEX idx_integrations_type ON integrations(integration_type);
CREATE INDEX idx_integrations_enabled ON integrations(enabled);

-- Device mappings table (for integration-specific device IDs)
CREATE TABLE device_mappings (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  device_id UUID NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  integration_id UUID NOT NULL REFERENCES integrations(id) ON DELETE CASCADE,
  integration_device_id VARCHAR(255) NOT NULL,
  integration_entity_id VARCHAR(255),
  metric_type metric_type NOT NULL,
  config JSONB DEFAULT '{}',
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  UNIQUE(integration_id, integration_device_id, metric_type)
);

CREATE INDEX idx_device_mappings_device_id ON device_mappings(device_id);
CREATE INDEX idx_device_mappings_integration_id ON device_mappings(integration_id);

-- Sensor readings table (time-series data)
CREATE TABLE sensor_readings (
  -- The primary key MUST include `timestamp`. TimescaleDB requires the
  -- partitioning column to be part of every unique index, so a key on `id`
  -- alone makes create_hypertable() below fail with "cannot create a unique
  -- index without the column timestamp" - which aborts this entire script and
  -- leaves a half-built database.
  --
  -- This does not show up in local development, where there is no TimescaleDB
  -- extension and the hypertable block is skipped. It only appears on a real
  -- site server.
  id BIGSERIAL,
  timestamp TIMESTAMP WITH TIME ZONE NOT NULL,
  property_id UUID NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  building_id UUID REFERENCES buildings(id) ON DELETE CASCADE,
  unit_id UUID REFERENCES units(id) ON DELETE CASCADE,
  device_id UUID NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  metric_type metric_type NOT NULL,
  value DOUBLE PRECISION NOT NULL,
  status reading_status DEFAULT 'ok',
  source integration_type NOT NULL,
  raw_payload JSONB,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  PRIMARY KEY (id, timestamp)
);

CREATE INDEX idx_sensor_readings_timestamp ON sensor_readings(timestamp DESC);
CREATE INDEX idx_sensor_readings_device_id ON sensor_readings(device_id);
CREATE INDEX idx_sensor_readings_property_id ON sensor_readings(property_id);
CREATE INDEX idx_sensor_readings_unit_id ON sensor_readings(unit_id);
CREATE INDEX idx_sensor_readings_metric_type ON sensor_readings(metric_type);
CREATE INDEX idx_sensor_readings_composite ON sensor_readings(device_id, metric_type, timestamp DESC);

-- Convert to a TimescaleDB hypertable, partitioned by time. This replaces the
-- manual/pg_partman partitioning that would otherwise be needed at this data
-- volume (~360k rows/day across ~340 endpoints per the deployment sizing).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'timescaledb') THEN
    PERFORM create_hypertable('sensor_readings', 'timestamp', if_not_exists => TRUE, migrate_data => TRUE);
  ELSE
    RAISE NOTICE 'Skipping create_hypertable - TimescaleDB not installed.';
  END IF;
END $$;

-- Compress chunks older than 7 days. This is what gets ~135M rows/year down
-- to the ~50-90 GB/yr sizing called out in the proposal. Runs via
-- TimescaleDB's own background job scheduler - no pg_cron needed.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'timescaledb') THEN
    ALTER TABLE sensor_readings SET (
      timescaledb.compress,
      timescaledb.compress_segmentby = 'device_id, metric_type',
      timescaledb.compress_orderby = 'timestamp DESC'
    );
    PERFORM add_compression_policy('sensor_readings', INTERVAL '7 days', if_not_exists => TRUE);
  ELSE
    RAISE NOTICE 'Skipping compression policy - TimescaleDB not installed.';
  END IF;
END $$;

-- Usage rollups hourly
CREATE TABLE usage_rollups_hourly (
  id BIGSERIAL PRIMARY KEY,
  hour_start TIMESTAMP WITH TIME ZONE NOT NULL,
  property_id UUID NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  building_id UUID REFERENCES buildings(id) ON DELETE CASCADE,
  unit_id UUID REFERENCES units(id) ON DELETE CASCADE,
  metric_type metric_type NOT NULL,
  sum_value DOUBLE PRECISION NOT NULL,
  avg_value DOUBLE PRECISION NOT NULL,
  min_value DOUBLE PRECISION NOT NULL,
  max_value DOUBLE PRECISION NOT NULL,
  reading_count INTEGER NOT NULL,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Uniqueness has to be a unique INDEX, not a table-level UNIQUE constraint:
-- PostgreSQL only allows expressions (the COALESCE used to make NULL
-- building_id/unit_id comparable) in an index. The expression list must match
-- the ON CONFLICT target in local/rollup.ts exactly.
CREATE UNIQUE INDEX idx_usage_rollups_hourly_unique ON usage_rollups_hourly(
  hour_start,
  property_id,
  COALESCE(building_id, '00000000-0000-0000-0000-000000000000'::UUID),
  COALESCE(unit_id, '00000000-0000-0000-0000-000000000000'::UUID),
  metric_type
);

CREATE INDEX idx_usage_rollups_hourly_hour ON usage_rollups_hourly(hour_start DESC);
CREATE INDEX idx_usage_rollups_hourly_property ON usage_rollups_hourly(property_id, hour_start DESC);
CREATE INDEX idx_usage_rollups_hourly_unit ON usage_rollups_hourly(unit_id, hour_start DESC);

-- Usage rollups daily
CREATE TABLE usage_rollups_daily (
  id BIGSERIAL PRIMARY KEY,
  date DATE NOT NULL,
  property_id UUID NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  building_id UUID REFERENCES buildings(id) ON DELETE CASCADE,
  unit_id UUID REFERENCES units(id) ON DELETE CASCADE,
  metric_type metric_type NOT NULL,
  sum_value DOUBLE PRECISION NOT NULL,
  avg_value DOUBLE PRECISION NOT NULL,
  min_value DOUBLE PRECISION NOT NULL,
  max_value DOUBLE PRECISION NOT NULL,
  peak_hour INTEGER,
  peak_value DOUBLE PRECISION,
  reading_count INTEGER NOT NULL,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE UNIQUE INDEX idx_usage_rollups_daily_unique ON usage_rollups_daily(
  date,
  property_id,
  COALESCE(building_id, '00000000-0000-0000-0000-000000000000'::UUID),
  COALESCE(unit_id, '00000000-0000-0000-0000-000000000000'::UUID),
  metric_type
);

CREATE INDEX idx_usage_rollups_daily_date ON usage_rollups_daily(date DESC);
CREATE INDEX idx_usage_rollups_daily_property ON usage_rollups_daily(property_id, date DESC);
CREATE INDEX idx_usage_rollups_daily_unit ON usage_rollups_daily(unit_id, date DESC);

-- Baselines table (for anomaly detection)
CREATE TABLE baselines (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  property_id UUID REFERENCES properties(id) ON DELETE CASCADE,
  building_id UUID REFERENCES buildings(id) ON DELETE CASCADE,
  unit_id UUID REFERENCES units(id) ON DELETE CASCADE,
  metric_type metric_type NOT NULL,
  hour_of_day INTEGER CHECK (hour_of_day >= 0 AND hour_of_day <= 23),
  day_of_week INTEGER CHECK (day_of_week >= 0 AND day_of_week <= 6),
  baseline_value DOUBLE PRECISION NOT NULL,
  std_deviation DOUBLE PRECISION,
  sample_count INTEGER NOT NULL,
  valid_from DATE NOT NULL,
  valid_to DATE,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX idx_baselines_unit_metric ON baselines(unit_id, metric_type);
CREATE INDEX idx_baselines_valid ON baselines(valid_from, valid_to);

-- Anomalies table
CREATE TABLE anomalies (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  timestamp TIMESTAMP WITH TIME ZONE NOT NULL,
  property_id UUID NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  building_id UUID REFERENCES buildings(id) ON DELETE CASCADE,
  unit_id UUID REFERENCES units(id) ON DELETE CASCADE,
  device_id UUID REFERENCES devices(id) ON DELETE SET NULL,
  anomaly_type anomaly_type NOT NULL,
  severity anomaly_severity NOT NULL,
  metric_type metric_type NOT NULL,
  actual_value DOUBLE PRECISION,
  expected_value DOUBLE PRECISION,
  deviation_percent DOUBLE PRECISION,
  confidence_score DOUBLE PRECISION,
  description TEXT,
  recommended_action TEXT,
  related_reading_ids BIGINT[],
  metadata JSONB DEFAULT '{}',
  resolved BOOLEAN DEFAULT false,
  resolved_at TIMESTAMP WITH TIME ZONE,
  resolved_by VARCHAR(255),
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX idx_anomalies_timestamp ON anomalies(timestamp DESC);
CREATE INDEX idx_anomalies_property_id ON anomalies(property_id);
CREATE INDEX idx_anomalies_unit_id ON anomalies(unit_id);
CREATE INDEX idx_anomalies_severity ON anomalies(severity);
CREATE INDEX idx_anomalies_resolved ON anomalies(resolved);

-- Alert rules table
CREATE TABLE alert_rules (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  property_id UUID REFERENCES properties(id) ON DELETE CASCADE,
  building_id UUID REFERENCES buildings(id) ON DELETE CASCADE,
  unit_id UUID REFERENCES units(id) ON DELETE CASCADE,
  name VARCHAR(255) NOT NULL,
  description TEXT,
  metric_type metric_type NOT NULL,
  condition JSONB NOT NULL,
  severity anomaly_severity NOT NULL,
  channels alert_channel[] NOT NULL,
  enabled BOOLEAN DEFAULT true,
  muted_until TIMESTAMP WITH TIME ZONE,
  cooldown_minutes INTEGER DEFAULT 60,
  escalation_config JSONB,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX idx_alert_rules_property_id ON alert_rules(property_id);
CREATE INDEX idx_alert_rules_enabled ON alert_rules(enabled);

-- Alerts table
CREATE TABLE alerts (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  alert_rule_id UUID REFERENCES alert_rules(id) ON DELETE SET NULL,
  anomaly_id UUID REFERENCES anomalies(id) ON DELETE SET NULL,
  property_id UUID NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  building_id UUID REFERENCES buildings(id) ON DELETE CASCADE,
  unit_id UUID REFERENCES units(id) ON DELETE CASCADE,
  severity anomaly_severity NOT NULL,
  status alert_status DEFAULT 'active',
  title VARCHAR(255) NOT NULL,
  message TEXT NOT NULL,
  channels_sent alert_channel[],
  acknowledged_at TIMESTAMP WITH TIME ZONE,
  acknowledged_by VARCHAR(255),
  resolved_at TIMESTAMP WITH TIME ZONE,
  resolved_by VARCHAR(255),
  resolution_notes TEXT,
  metadata JSONB DEFAULT '{}',
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX idx_alerts_property_id ON alerts(property_id);
CREATE INDEX idx_alerts_unit_id ON alerts(unit_id);
CREATE INDEX idx_alerts_status ON alerts(status);
CREATE INDEX idx_alerts_severity ON alerts(severity);
CREATE INDEX idx_alerts_created_at ON alerts(created_at DESC);

-- Integration events log
CREATE TABLE integration_events (
  id BIGSERIAL PRIMARY KEY,
  timestamp TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  integration_id UUID REFERENCES integrations(id) ON DELETE CASCADE,
  event_type VARCHAR(100) NOT NULL,
  status VARCHAR(50) NOT NULL,
  message TEXT,
  payload JSONB,
  error TEXT,
  duration_ms INTEGER,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX idx_integration_events_integration_id ON integration_events(integration_id);
CREATE INDEX idx_integration_events_timestamp ON integration_events(timestamp DESC);
CREATE INDEX idx_integration_events_status ON integration_events(status);

-- Raw events storage (for debugging and replay)
CREATE TABLE raw_events (
  id BIGSERIAL PRIMARY KEY,
  timestamp TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  source integration_type NOT NULL,
  event_type VARCHAR(100),
  payload JSONB NOT NULL,
  processed BOOLEAN DEFAULT false,
  processed_at TIMESTAMP WITH TIME ZONE,
  error TEXT,
  s3_key VARCHAR(500),
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX idx_raw_events_timestamp ON raw_events(timestamp DESC);
CREATE INDEX idx_raw_events_processed ON raw_events(processed);
CREATE INDEX idx_raw_events_source ON raw_events(source);

-- Users table (for multi-tenancy)
CREATE TABLE users (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  cognito_sub VARCHAR(255) UNIQUE NOT NULL,
  email VARCHAR(255) UNIQUE NOT NULL,
  first_name VARCHAR(100),
  last_name VARCHAR(100),
  role VARCHAR(50) NOT NULL DEFAULT 'viewer',
  organization_id UUID,
  properties_access UUID[],
  last_login TIMESTAMP WITH TIME ZONE,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX idx_users_cognito_sub ON users(cognito_sub);
CREATE INDEX idx_users_email ON users(email);
CREATE INDEX idx_users_organization_id ON users(organization_id);

-- Web Push subscriptions (for self-hosted alert delivery - see
-- backend/src/local/alert.ts and docs/BUILD_PLAN.md Q13). Populated once the
-- frontend's service worker subscription flow (Phase 3) is built.
CREATE TABLE push_subscriptions (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id UUID REFERENCES users(id) ON DELETE CASCADE,
  property_id UUID REFERENCES properties(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh_key TEXT NOT NULL,
  auth_key TEXT NOT NULL,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX idx_push_subscriptions_user_id ON push_subscriptions(user_id);
CREATE INDEX idx_push_subscriptions_property_id ON push_subscriptions(property_id);

-- Organizations table (for SaaS multi-tenancy)
CREATE TABLE organizations (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  name VARCHAR(255) NOT NULL,
  slug VARCHAR(100) UNIQUE NOT NULL,
  plan VARCHAR(50) DEFAULT 'starter',
  properties_limit INTEGER DEFAULT 1,
  units_limit INTEGER DEFAULT 50,
  billing_email VARCHAR(255),
  metadata JSONB DEFAULT '{}',
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX idx_organizations_slug ON organizations(slug);

-- Functions and triggers

-- Update updated_at timestamp
CREATE OR REPLACE FUNCTION update_updated_at_column()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER update_properties_updated_at BEFORE UPDATE ON properties
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_buildings_updated_at BEFORE UPDATE ON buildings
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_units_updated_at BEFORE UPDATE ON units
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_devices_updated_at BEFORE UPDATE ON devices
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_integrations_updated_at BEFORE UPDATE ON integrations
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_alert_rules_updated_at BEFORE UPDATE ON alert_rules
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_alerts_updated_at BEFORE UPDATE ON alerts
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_baselines_updated_at BEFORE UPDATE ON baselines
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_users_updated_at BEFORE UPDATE ON users
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_organizations_updated_at BEFORE UPDATE ON organizations
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- Update device last_seen on new reading
CREATE OR REPLACE FUNCTION update_device_last_seen()
RETURNS TRIGGER AS $$
BEGIN
  UPDATE devices 
  SET last_seen = NEW.timestamp,
      status = NEW.status
  WHERE id = NEW.device_id;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER update_device_last_seen_trigger
AFTER INSERT ON sensor_readings
FOR EACH ROW EXECUTE FUNCTION update_device_last_seen();

-- Hourly rollups, daily rollups + baseline recalculation, and cleanup of old
-- raw_events (30 days) / integration_events (90 days) are scheduled from the
-- application via node-cron - see backend/src/local/scheduler.ts. That logic
-- is identical to what the pg_cron jobs previously here would have run; it
-- was moved so this schema works on a plain TimescaleDB image without the
-- separate pg_cron extension.

-- Views for common queries

-- Current device status view
CREATE VIEW v_device_status AS
SELECT 
  d.id,
  d.external_id,
  d.device_type,
  d.status,
  d.last_seen,
  p.name as property_name,
  b.name as building_name,
  u.unit_number,
  CASE 
    WHEN d.last_seen < NOW() - INTERVAL '1 hour' THEN 'offline'
    WHEN d.last_seen < NOW() - INTERVAL '15 minutes' THEN 'stale'
    ELSE 'online'
  END as connectivity_status,
  EXTRACT(EPOCH FROM (NOW() - d.last_seen)) as seconds_since_last_seen
FROM devices d
LEFT JOIN properties p ON d.property_id = p.id
LEFT JOIN buildings b ON d.building_id = b.id
LEFT JOIN units u ON d.unit_id = u.id;

-- Active alerts view
CREATE VIEW v_active_alerts AS
SELECT 
  a.id,
  a.severity,
  a.status,
  a.title,
  a.message,
  a.created_at,
  p.name as property_name,
  b.name as building_name,
  u.unit_number,
  ar.name as rule_name
FROM alerts a
JOIN properties p ON a.property_id = p.id
LEFT JOIN buildings b ON a.building_id = b.id
LEFT JOIN units u ON a.unit_id = u.id
LEFT JOIN alert_rules ar ON a.alert_rule_id = ar.id
WHERE a.status IN ('active', 'acknowledged')
ORDER BY a.created_at DESC;

-- Unit usage summary view
CREATE VIEW v_unit_usage_summary AS
SELECT 
  u.id as unit_id,
  u.unit_number,
  b.name as building_name,
  p.name as property_name,
  SUM(CASE WHEN ur.metric_type = 'electric_kwh' THEN ur.sum_value ELSE 0 END) as total_electric_kwh,
  SUM(CASE WHEN ur.metric_type = 'water_gallons' THEN ur.sum_value ELSE 0 END) as total_water_gallons,
  COUNT(DISTINCT CASE WHEN an.severity IN ('high', 'critical') THEN an.id END) as high_severity_anomalies
FROM units u
JOIN buildings b ON u.building_id = b.id
JOIN properties p ON u.property_id = p.id
LEFT JOIN usage_rollups_daily ur ON u.id = ur.unit_id AND ur.date >= CURRENT_DATE - INTERVAL '30 days'
LEFT JOIN anomalies an ON u.id = an.unit_id AND an.timestamp >= NOW() - INTERVAL '30 days' AND NOT an.resolved
GROUP BY u.id, u.unit_number, b.name, p.name;

-- ============================================================================
-- Laundry: credit purchase -> vend signal -> cycle tracking
-- ============================================================================
--
-- Hardware reality this models (Maytag MLE22PDAYW, Whirlpool service manual
-- W11262425):
--
--   * One physical cabinet is a STACK: a washer pocket and a dryer pocket that
--     share ONE coin input and one display. `laundry_machines` is the cabinet
--     (it owns the vend interface); `laundry_pockets` are the washer/dryer
--     (they own pricing and cycle history).
--   * Control code `PD` = "Processor Coin drop". Per the MLE22 install manual,
--     a Generation 1 debit pulse "represents the equivalent of one coin
--     (Coin 1)" - so a vend is delivered as N dry-contact pulses on the coin
--     input, N = ceil(vend price / coin 1 value).
--   * Because the coin input is shared, a single-vend pulse CANNOT choose
--     washer vs dryer - credit lands in a shared escrow and the person at the
--     machine selects which pocket to run. So a vend records an *intended*
--     pocket (advisory) and an *attributed* pocket (set from the cycle that
--     actually starts).
--   * `PR` ("Processor Reader") models support a Gen2 serial reader instead,
--     which can address a pocket directly. That protocol is not published by
--     Whirlpool, so it lives behind the same driver interface, unimplemented.

CREATE TYPE laundry_pocket_type AS ENUM ('washer', 'dryer');

-- How we deliver a vend signal to the cabinet.
CREATE TYPE laundry_control_type AS ENUM (
  'pd_coin_pulse',   -- Gen1: N dry-contact pulses on the coin input (supported)
  'pr_serial_debit', -- Gen2: serial "Enhanced Debit" reader protocol (not implemented)
  'manual'           -- no vend interface wired; monitoring/reporting only
);

-- Fixed Vend = pulses buy one whole cycle. Accumulator = pulses buy time
-- (MLE22 dryer, up to 75 min). Affects what a single pulse means.
CREATE TYPE laundry_pricing_mode AS ENUM ('fixed_vend', 'accumulator');

CREATE TYPE laundry_machine_status AS ENUM ('online', 'offline', 'maintenance', 'out_of_order');

CREATE TYPE laundry_controller_kind AS ENUM (
  -- Waveshare ESP32-S3-ETH-8DI-8RO: 8 relay outputs, 8 isolated digital
  -- inputs, Ethernet/PoE. Relays drive the machines' coin/debit inputs;
  -- digital inputs read machine status feedback where the machine provides it.
  'waveshare_esp32s3_eth_8di_8ro',
  'generic_mqtt',
  'simulated'
);

-- Physical controller. One board serves several cabinets: the production
-- design is 4 controllers x 8 relays = 32 vend channels.
--
-- NOTE: this board has NO power metering. Cycle start/stop therefore comes
-- from a digital input (machine "running" feedback), not from watts. The
-- watts-based path in local/laundry/cycles.ts still works and is used when a
-- separate energy meter is fitted, but it is not assumed here.
CREATE TABLE laundry_controllers (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  -- Nullable so a board can self-register before anyone has told the system
  -- where it is: it boots, announces its MAC/firmware, and shows up in the UI
  -- as unclaimed for an operator to assign to a location and channel map.
  property_id UUID REFERENCES properties(id) ON DELETE CASCADE,
  building_id UUID REFERENCES buildings(id) ON DELETE SET NULL,
  external_id VARCHAR(255) UNIQUE NOT NULL,
  name VARCHAR(255) NOT NULL,
  location VARCHAR(255),
  kind laundry_controller_kind NOT NULL DEFAULT 'waveshare_esp32s3_eth_8di_8ro',

  -- MQTT identity. Topics are laundry/<mqtt_client_id>/... so this is what
  -- ties a board on the wire to its rows here.
  mqtt_client_id VARCHAR(255) UNIQUE NOT NULL,

  relay_count INTEGER NOT NULL DEFAULT 8 CHECK (relay_count > 0),
  input_count INTEGER NOT NULL DEFAULT 8 CHECK (input_count >= 0),

  -- Populated by the controller's own registration/heartbeat message.
  mac_address VARCHAR(32),
  ip_address INET,
  firmware_version VARCHAR(50),
  last_boot_at TIMESTAMP WITH TIME ZONE,
  last_seen TIMESTAMP WITH TIME ZONE,
  status laundry_machine_status NOT NULL DEFAULT 'offline',
  -- Set false to stop the board accepting vends without deleting its mapping.
  enabled BOOLEAN NOT NULL DEFAULT true,
  -- True once a human has confirmed the channel map against the real wiring.
  provisioned BOOLEAN NOT NULL DEFAULT false,
  metadata JSONB DEFAULT '{}',
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX idx_laundry_controllers_property ON laundry_controllers(property_id);
CREATE INDEX idx_laundry_controllers_mqtt ON laundry_controllers(mqtt_client_id);
CREATE INDEX idx_laundry_controllers_status ON laundry_controllers(status);

CREATE TYPE laundry_vend_status AS ENUM (
  'pending',    -- credit debited, not yet handed to the edge controller
  'dispatched', -- published to the edge controller, awaiting ack
  'acked',      -- edge controller confirmed it delivered the pulses
  'started',    -- a cycle actually began (vend succeeded end-to-end)
  'failed',     -- edge controller rejected it or dispatch errored
  'expired',    -- pulses delivered but no cycle ever started
  'refunded'    -- credit returned to the account
);

CREATE TYPE laundry_credit_txn_type AS ENUM ('purchase', 'vend_debit', 'refund', 'adjustment');

CREATE TYPE laundry_cycle_source AS ENUM (
  'vend',          -- correlated to one of our vend commands
  'power_monitor', -- inferred from power draw (coin/card user, not our vend)
  'csc_import',    -- reconciled from a CSC ServiceWorks report
  'manual'
);

-- Physical cabinet. Owns the vend interface (one coin input per cabinet).
CREATE TABLE laundry_machines (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  property_id UUID NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  building_id UUID REFERENCES buildings(id) ON DELETE SET NULL,
  external_id VARCHAR(255) UNIQUE NOT NULL,
  name VARCHAR(255) NOT NULL,
  location VARCHAR(255),
  brand VARCHAR(100) DEFAULT 'Maytag',
  model VARCHAR(100),
  serial_number VARCHAR(100),
  control_type laundry_control_type NOT NULL DEFAULT 'pd_coin_pulse',

  -- Vend signal shape. Defaults are the publicly documented Maytag single-vend
  -- pulse timings (Card Concepts: 32ms pulse / 250ms interval standard harness;
  -- 24/150 for the MLV+ digital harness). Coin 1 value must match the value
  -- programmed into the machine's own setup menu, or the pulse count is wrong.
  coin_value_cents INTEGER NOT NULL DEFAULT 25 CHECK (coin_value_cents > 0),
  pulse_length_ms INTEGER NOT NULL DEFAULT 32 CHECK (pulse_length_ms BETWEEN 1 AND 2000),
  pulse_interval_ms INTEGER NOT NULL DEFAULT 250 CHECK (pulse_interval_ms BETWEEN 1 AND 5000),
  max_pulses_per_vend INTEGER NOT NULL DEFAULT 40 CHECK (max_pulses_per_vend > 0),

  controller_id UUID REFERENCES laundry_controllers(id) ON DELETE SET NULL,

  -- THE pivotal hardware question for this platform.
  --
  -- false (default, and the only validated assumption): the cabinet has ONE
  --   coin input feeding a SHARED escrow. One relay authorizes the cabinet and
  --   the user picks washer or dryer at the machine. 16 cabinets = 16 channels.
  --   `vend_relay_channel` below is the relay to fire.
  --
  -- true: the control board exposes a SEPARATE vend line per drum, so each
  --   pocket has its own relay (`laundry_pockets.relay_channel`) and washer and
  --   dryer are authorized independently. 16 cabinets = 32 channels.
  --
  -- Whirlpool's MLE22 service manual describes the shared-escrow behaviour
  -- ("insert coins until SELECT CYCLE flashes on the ... portion that is to be
  -- run"), and Card Concepts classifies the comparable MLE19/MLE20 stacks as
  -- Single-Vend. Do NOT set this true until it has been verified on a bench
  -- with a meter/scope on the actual machine.
  independent_pocket_vend BOOLEAN NOT NULL DEFAULT false,

  -- Relay that pulses this cabinet's shared coin input. Used only when
  -- independent_pocket_vend = false.
  vend_relay_channel INTEGER CHECK (vend_relay_channel > 0),

  status laundry_machine_status NOT NULL DEFAULT 'offline',
  vend_enabled BOOLEAN NOT NULL DEFAULT true,
  last_seen TIMESTAMP WITH TIME ZONE,
  installation_date DATE,
  metadata JSONB DEFAULT '{}',
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX idx_laundry_machines_property ON laundry_machines(property_id);
CREATE INDEX idx_laundry_machines_building ON laundry_machines(building_id);
CREATE INDEX idx_laundry_machines_controller ON laundry_machines(controller_id);
CREATE INDEX idx_laundry_machines_status ON laundry_machines(status);

-- Two cabinets must not be wired to the same relay.
CREATE UNIQUE INDEX idx_laundry_machines_relay_unique
  ON laundry_machines(controller_id, vend_relay_channel)
  WHERE vend_relay_channel IS NOT NULL;

-- Washer/dryer pocket within a cabinet. A stack has two; a standalone has one.
CREATE TABLE laundry_pockets (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  machine_id UUID NOT NULL REFERENCES laundry_machines(id) ON DELETE CASCADE,
  external_id VARCHAR(255) UNIQUE NOT NULL,
  pocket_type laundry_pocket_type NOT NULL,
  label VARCHAR(100),

  -- Machine identifier printed on this drum's QR label, e.g. SABIN-001-W.
  -- Unique across the whole deployment: it is the key in the customer-facing
  -- URL /machine/<qr_code>.
  qr_code VARCHAR(100) UNIQUE,

  controller_id UUID REFERENCES laundry_controllers(id) ON DELETE SET NULL,
  -- This drum's own vend relay. Used only when the parent machine has
  -- independent_pocket_vend = true (see the note there).
  relay_channel INTEGER CHECK (relay_channel > 0),
  -- Digital input carrying this drum's "running" feedback, where the machine
  -- provides such a signal. This board has no power metering, so this is the
  -- primary cycle-detection source.
  feedback_input_channel INTEGER CHECK (feedback_input_channel > 0),

  vend_price_cents INTEGER NOT NULL CHECK (vend_price_cents >= 0),
  pricing_mode laundry_pricing_mode NOT NULL DEFAULT 'fixed_vend',
  -- Accumulator mode only: minutes of run time bought per coin, and the
  -- machine's own ceiling (75 min on the MLE22 dryer).
  minutes_per_coin INTEGER,
  max_minutes INTEGER,
  expected_cycle_minutes INTEGER NOT NULL DEFAULT 35,
  -- Power draw above this (watts) means this pocket is running. Used to detect
  -- cycle start/end and to attribute a shared-escrow vend to a pocket.
  running_watts_threshold DOUBLE PRECISION NOT NULL DEFAULT 50,
  is_running BOOLEAN NOT NULL DEFAULT false,
  -- Washers drop below the power threshold mid-cycle (between fill, agitate and
  -- spin), so a cycle is only closed after power stays down for a debounce
  -- window. These two track that without needing a separate state table.
  last_running_at TIMESTAMP WITH TIME ZONE,
  idle_since TIMESTAMP WITH TIME ZONE,
  out_of_order BOOLEAN NOT NULL DEFAULT false,
  metadata JSONB DEFAULT '{}',
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  UNIQUE(machine_id, pocket_type)
);

CREATE INDEX idx_laundry_pockets_machine ON laundry_pockets(machine_id);
CREATE INDEX idx_laundry_pockets_controller ON laundry_pockets(controller_id);
CREATE INDEX idx_laundry_pockets_qr ON laundry_pockets(qr_code);

-- One relay and one input per drum, per controller.
CREATE UNIQUE INDEX idx_laundry_pockets_relay_unique
  ON laundry_pockets(controller_id, relay_channel)
  WHERE relay_channel IS NOT NULL;
CREATE UNIQUE INDEX idx_laundry_pockets_input_unique
  ON laundry_pockets(controller_id, feedback_input_channel)
  WHERE feedback_input_channel IS NOT NULL;

-- Prepaid credit account. Tied to a unit where possible; standalone otherwise.
CREATE TABLE laundry_accounts (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  property_id UUID NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  unit_id UUID REFERENCES units(id) ON DELETE SET NULL,
  external_id VARCHAR(255) UNIQUE NOT NULL,
  holder_name VARCHAR(255),
  holder_email VARCHAR(255),
  -- Authoritative balance. Only ever moved alongside a laundry_credit_txns
  -- row, inside a transaction, with the account row locked FOR UPDATE.
  balance_cents INTEGER NOT NULL DEFAULT 0 CHECK (balance_cents >= 0),
  active BOOLEAN NOT NULL DEFAULT true,
  metadata JSONB DEFAULT '{}',
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX idx_laundry_accounts_property ON laundry_accounts(property_id);
CREATE INDEX idx_laundry_accounts_unit ON laundry_accounts(unit_id);

-- Vend commands. One row per attempt to signal a cabinet.
CREATE TABLE laundry_vend_commands (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  machine_id UUID NOT NULL REFERENCES laundry_machines(id) ON DELETE CASCADE,
  account_id UUID REFERENCES laundry_accounts(id) ON DELETE SET NULL,
  -- Advisory: which pocket the buyer said they wanted. NOT enforceable on a
  -- shared coin input - see the note at the top of this section.
  intended_pocket_id UUID REFERENCES laundry_pockets(id) ON DELETE SET NULL,
  -- Which pocket actually consumed it, from the cycle that started.
  attributed_pocket_id UUID REFERENCES laundry_pockets(id) ON DELETE SET NULL,

  status laundry_vend_status NOT NULL DEFAULT 'pending',
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
  pulses_required INTEGER NOT NULL CHECK (pulses_required >= 0),
  pulses_delivered INTEGER,

  -- Which relay was fired, recorded for audit even if the mapping later changes.
  relay_channel INTEGER,

  -- Caller-supplied; makes retries of the same purchase safe.
  idempotency_key VARCHAR(255) UNIQUE NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  failure_reason TEXT,

  dispatched_at TIMESTAMP WITH TIME ZONE,
  acked_at TIMESTAMP WITH TIME ZONE,
  cycle_started_at TIMESTAMP WITH TIME ZONE,
  -- After this, if no cycle started, the reconciler refunds the credit.
  expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
  refunded_at TIMESTAMP WITH TIME ZONE,

  requested_by VARCHAR(255),
  metadata JSONB DEFAULT '{}',
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX idx_laundry_vend_machine ON laundry_vend_commands(machine_id, created_at DESC);
CREATE INDEX idx_laundry_vend_account ON laundry_vend_commands(account_id, created_at DESC);
CREATE INDEX idx_laundry_vend_status ON laundry_vend_commands(status);
-- Drives the reconciler: open commands past their deadline.
CREATE INDEX idx_laundry_vend_open ON laundry_vend_commands(expires_at)
  WHERE status IN ('pending', 'dispatched', 'acked');

-- Payment authorizations from the QR/pay-per-use flow.
--
-- Deliberately separate from the credit ledger, because the spec requires
-- these four states to stay distinguishable:
--
--   payment authorized  -> laundry_payments.status = 'authorized'
--   vend authorized     -> laundry_vend_commands.status = 'dispatched'/'acked'
--   cycle started       -> laundry_vend_commands.status = 'started'
--   cycle completed     -> laundry_cycles.ended_at IS NOT NULL
--
-- A vend is funded by EITHER a prepaid account balance (resident credit) OR a
-- one-off payment here (walk-up QR scan).
CREATE TYPE laundry_payment_status AS ENUM (
  'pending',
  'authorized',
  'captured',
  'failed',
  'refunded',
  'voided'
);

CREATE TABLE laundry_payments (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  pocket_id UUID REFERENCES laundry_pockets(id) ON DELETE SET NULL,
  machine_id UUID REFERENCES laundry_machines(id) ON DELETE SET NULL,
  property_id UUID REFERENCES properties(id) ON DELETE CASCADE,
  account_id UUID REFERENCES laundry_accounts(id) ON DELETE SET NULL,

  -- 'test' during development; 'stripe' etc. once a real processor is wired.
  provider VARCHAR(50) NOT NULL,
  -- The processor's own id. Never card data: that keeps us out of PCI scope.
  provider_reference VARCHAR(255),
  status laundry_payment_status NOT NULL DEFAULT 'pending',
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
  currency VARCHAR(3) NOT NULL DEFAULT 'USD',

  idempotency_key VARCHAR(255) UNIQUE NOT NULL,
  failure_reason TEXT,
  authorized_at TIMESTAMP WITH TIME ZONE,
  captured_at TIMESTAMP WITH TIME ZONE,
  refunded_at TIMESTAMP WITH TIME ZONE,
  metadata JSONB DEFAULT '{}',
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX idx_laundry_payments_pocket ON laundry_payments(pocket_id, created_at DESC);
CREATE INDEX idx_laundry_payments_status ON laundry_payments(status);
CREATE INDEX idx_laundry_payments_provider_ref ON laundry_payments(provider, provider_reference);

CREATE TRIGGER update_laundry_payments_updated_at BEFORE UPDATE ON laundry_payments
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- Added by ALTER because laundry_vend_commands is declared above this table
-- (it is referenced by laundry_payments, so one of the two links must be late).
ALTER TABLE laundry_vend_commands
  ADD COLUMN payment_id UUID REFERENCES laundry_payments(id) ON DELETE SET NULL;

CREATE INDEX idx_laundry_vend_payment ON laundry_vend_commands(payment_id);

ALTER TABLE laundry_payments
  ADD COLUMN vend_command_id UUID REFERENCES laundry_vend_commands(id) ON DELETE SET NULL;

-- Append-only money ledger. The balance on laundry_accounts is a cache of
-- SUM(amount_cents) here; balance_after_cents lets us prove it.
CREATE TABLE laundry_credit_txns (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  account_id UUID NOT NULL REFERENCES laundry_accounts(id) ON DELETE CASCADE,
  txn_type laundry_credit_txn_type NOT NULL,
  -- Signed: purchase/refund positive, vend_debit negative.
  amount_cents INTEGER NOT NULL,
  balance_after_cents INTEGER NOT NULL CHECK (balance_after_cents >= 0),
  vend_command_id UUID REFERENCES laundry_vend_commands(id) ON DELETE SET NULL,

  -- Payment provenance. We store only a processor reference - never card data,
  -- which keeps this out of PCI scope.
  payment_provider VARCHAR(50),
  payment_reference VARCHAR(255),

  idempotency_key VARCHAR(255) UNIQUE NOT NULL,
  note TEXT,
  created_by VARCHAR(255),
  metadata JSONB DEFAULT '{}',
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX idx_laundry_txns_account ON laundry_credit_txns(account_id, created_at DESC);
CREATE INDEX idx_laundry_txns_type ON laundry_credit_txns(txn_type);
CREATE INDEX idx_laundry_txns_vend ON laundry_credit_txns(vend_command_id);
CREATE INDEX idx_laundry_txns_payment_ref ON laundry_credit_txns(payment_provider, payment_reference);

-- Observed machine cycles. Revenue is only counted on cycles we can tie to a
-- vend; coin/card cycles are recorded but carry no revenue of ours.
CREATE TABLE laundry_cycles (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  pocket_id UUID NOT NULL REFERENCES laundry_pockets(id) ON DELETE CASCADE,
  machine_id UUID NOT NULL REFERENCES laundry_machines(id) ON DELETE CASCADE,
  property_id UUID NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  vend_command_id UUID REFERENCES laundry_vend_commands(id) ON DELETE SET NULL,
  account_id UUID REFERENCES laundry_accounts(id) ON DELETE SET NULL,
  source laundry_cycle_source NOT NULL DEFAULT 'power_monitor',
  started_at TIMESTAMP WITH TIME ZONE NOT NULL,
  ended_at TIMESTAMP WITH TIME ZONE,
  duration_seconds INTEGER,
  revenue_cents INTEGER NOT NULL DEFAULT 0,
  energy_kwh DOUBLE PRECISION,
  peak_watts DOUBLE PRECISION,
  metadata JSONB DEFAULT '{}',
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX idx_laundry_cycles_pocket ON laundry_cycles(pocket_id, started_at DESC);
CREATE INDEX idx_laundry_cycles_machine ON laundry_cycles(machine_id, started_at DESC);
CREATE INDEX idx_laundry_cycles_property ON laundry_cycles(property_id, started_at DESC);
CREATE INDEX idx_laundry_cycles_vend ON laundry_cycles(vend_command_id);
-- At most one open (unfinished) cycle per pocket.
CREATE UNIQUE INDEX idx_laundry_cycles_one_open ON laundry_cycles(pocket_id)
  WHERE ended_at IS NULL;

-- Daily revenue/cycle rollup, written by the scheduler (see local/scheduler.ts).
CREATE TABLE laundry_revenue_daily (
  id BIGSERIAL PRIMARY KEY,
  date DATE NOT NULL,
  property_id UUID NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  machine_id UUID REFERENCES laundry_machines(id) ON DELETE CASCADE,
  pocket_id UUID REFERENCES laundry_pockets(id) ON DELETE CASCADE,
  pocket_type laundry_pocket_type,
  cycles INTEGER NOT NULL DEFAULT 0,
  revenue_cents INTEGER NOT NULL DEFAULT 0,
  credits_purchased_cents INTEGER NOT NULL DEFAULT 0,
  refunds_cents INTEGER NOT NULL DEFAULT 0,
  vends_requested INTEGER NOT NULL DEFAULT 0,
  vends_failed INTEGER NOT NULL DEFAULT 0,
  avg_cycle_minutes DOUBLE PRECISION,
  peak_hour INTEGER,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Must be a unique index (not a UNIQUE constraint) because of the COALESCE -
-- see the note on usage_rollups_hourly. Matches the ON CONFLICT target in
-- laundry/rollup.ts, where a pocket-less row holds property-level credit
-- purchases for the day.
CREATE UNIQUE INDEX idx_laundry_revenue_daily_unique ON laundry_revenue_daily(
  date,
  property_id,
  COALESCE(pocket_id, '00000000-0000-0000-0000-000000000000'::UUID)
);

CREATE INDEX idx_laundry_revenue_daily_date ON laundry_revenue_daily(date DESC);
CREATE INDEX idx_laundry_revenue_daily_property ON laundry_revenue_daily(property_id, date DESC);

CREATE TRIGGER update_laundry_controllers_updated_at BEFORE UPDATE ON laundry_controllers
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_laundry_machines_updated_at BEFORE UPDATE ON laundry_machines
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_laundry_pockets_updated_at BEFORE UPDATE ON laundry_pockets
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_laundry_accounts_updated_at BEFORE UPDATE ON laundry_accounts
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_laundry_vend_commands_updated_at BEFORE UPDATE ON laundry_vend_commands
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- Live laundry status for the dashboard.
CREATE VIEW v_laundry_status AS
SELECT
  pk.id AS pocket_id,
  pk.external_id AS pocket_external_id,
  pk.pocket_type,
  pk.label,
  pk.qr_code,
  pk.relay_channel,
  pk.feedback_input_channel,
  pk.vend_price_cents,
  pk.is_running,
  pk.out_of_order,
  m.id AS machine_id,
  m.external_id AS machine_external_id,
  m.name AS machine_name,
  m.location,
  m.model,
  m.control_type,
  m.status AS machine_status,
  m.vend_enabled,
  m.independent_pocket_vend,
  m.vend_relay_channel,
  -- The relay that actually authorizes this drum, whichever mode applies.
  COALESCE(pk.relay_channel, m.vend_relay_channel) AS effective_relay_channel,
  c.external_id AS controller_external_id,
  c.name AS controller_name,
  c.mqtt_client_id,
  c.firmware_version,
  c.enabled AS controller_enabled,
  c.provisioned AS controller_provisioned,
  c.last_seen,
  p.external_id AS property_external_id,
  p.name AS property_name,
  b.name AS building_name,
  -- Liveness comes from the CONTROLLER - it is the thing that heartbeats.
  CASE
    WHEN c.id IS NULL THEN 'no_controller'
    WHEN c.last_seen IS NULL THEN 'never_seen'
    WHEN c.last_seen < NOW() - INTERVAL '5 minutes' THEN 'offline'
    ELSE 'online'
  END AS connectivity_status,
  (SELECT COUNT(*) FROM laundry_cycles c
     WHERE c.pocket_id = pk.id AND c.started_at >= CURRENT_DATE)::int AS cycles_today,
  (SELECT COALESCE(SUM(c.revenue_cents), 0) FROM laundry_cycles c
     WHERE c.pocket_id = pk.id AND c.started_at >= CURRENT_DATE)::int AS revenue_today_cents,
  (SELECT MAX(c.ended_at) FROM laundry_cycles c WHERE c.pocket_id = pk.id) AS last_cycle_end
FROM laundry_pockets pk
JOIN laundry_machines m ON pk.machine_id = m.id
JOIN properties p ON m.property_id = p.id
LEFT JOIN buildings b ON m.building_id = b.id
LEFT JOIN laundry_controllers c ON m.controller_id = c.id;

-- ============================================================================
-- Fleet health (admin only)
-- ============================================================================
--
-- Every property runs its own self-hosted site server with no inbound internet
-- access, so the admin view cannot poll them. Instead each site PUSHES a health
-- report outbound to a hub on a timer, and the hub serves the fleet dashboard.
--
-- These tables are only populated on the instance running with FLEET_ROLE=hub.
-- A site server has them too (same schema everywhere) but leaves them empty.

CREATE TYPE fleet_health_state AS ENUM ('healthy', 'degraded', 'down', 'unknown');

CREATE TABLE fleet_sites (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  -- Stable id configured on the site server as FLEET_SITE_ID.
  site_id VARCHAR(100) UNIQUE NOT NULL,
  name VARCHAR(255) NOT NULL,
  address TEXT,
  -- Informational: which property this site serves, as the site knows it.
  property_external_id VARCHAR(255),
  timezone VARCHAR(50),
  app_version VARCHAR(50),
  -- Last report, cached here so the dashboard is one cheap query.
  state fleet_health_state NOT NULL DEFAULT 'unknown',
  last_report_at TIMESTAMP WITH TIME ZONE,
  last_summary JSONB DEFAULT '{}',
  -- Set false to stop a decommissioned site raising alarms.
  monitored BOOLEAN NOT NULL DEFAULT true,
  notes TEXT,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX idx_fleet_sites_state ON fleet_sites(state);
CREATE INDEX idx_fleet_sites_last_report ON fleet_sites(last_report_at DESC);

-- History, for trend and "when did it break" questions.
CREATE TABLE fleet_health_reports (
  id BIGSERIAL PRIMARY KEY,
  site_id VARCHAR(100) NOT NULL REFERENCES fleet_sites(site_id) ON DELETE CASCADE,
  reported_at TIMESTAMP WITH TIME ZONE NOT NULL,
  received_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  state fleet_health_state NOT NULL,
  -- Full payload: component checks, counts, revenue, problems.
  report JSONB NOT NULL,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX idx_fleet_reports_site ON fleet_health_reports(site_id, reported_at DESC);
CREATE INDEX idx_fleet_reports_received ON fleet_health_reports(received_at DESC);

CREATE TRIGGER update_fleet_sites_updated_at BEFORE UPDATE ON fleet_sites
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- ============================================================================
-- Admin console
-- ============================================================================
--
-- Kept in step with database/migrations/0002_platform_settings.sql - a new
-- site gets these from here, an existing site gets them from the migration.

-- Runtime configuration overrides.
-- Resolution order: database override > environment variable > default.
CREATE TABLE platform_settings (
  key VARCHAR(100) PRIMARY KEY,
  value TEXT,
  updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
  updated_by VARCHAR(255)
);

-- Append-only record of administrative actions. The only evidence of who
-- changed a price, rotated a key or restarted a service.
CREATE TABLE admin_audit_log (
  id BIGSERIAL PRIMARY KEY,
  at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
  actor VARCHAR(255),
  action VARCHAR(100) NOT NULL,
  target VARCHAR(255),
  detail JSONB DEFAULT '{}',
  success BOOLEAN NOT NULL DEFAULT true,
  error TEXT,
  source_ip VARCHAR(64)
);

CREATE INDEX idx_admin_audit_at ON admin_audit_log(at DESC);
CREATE INDEX idx_admin_audit_action ON admin_audit_log(action, at DESC);

-- Sample data marker. See database/migrations/0004_demo_mode.sql.
ALTER TABLE properties ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS idx_properties_demo ON properties(is_demo) WHERE is_demo;

COMMENT ON TABLE properties IS 'Top-level properties/complexes';
COMMENT ON TABLE buildings IS 'Buildings within properties';
COMMENT ON TABLE units IS 'Individual units/apartments';
COMMENT ON TABLE devices IS 'IoT devices and meters';
COMMENT ON TABLE sensor_readings IS 'Time-series sensor data';
COMMENT ON TABLE usage_rollups_hourly IS 'Hourly aggregated usage data';
COMMENT ON TABLE usage_rollups_daily IS 'Daily aggregated usage data';
COMMENT ON TABLE anomalies IS 'Detected anomalies';
COMMENT ON TABLE alerts IS 'Generated alerts';
COMMENT ON TABLE alert_rules IS 'Alert rule definitions';
