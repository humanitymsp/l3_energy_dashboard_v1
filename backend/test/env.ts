// Runs before any module is imported, so shared/database.ts picks up the test
// database when it caches its connection settings.
process.env.DB_HOST = process.env.TEST_DB_HOST || 'localhost';
process.env.DB_PORT = process.env.TEST_DB_PORT || '5432';
process.env.DB_USER = process.env.TEST_DB_USER || 'postgres';
process.env.DB_PASSWORD = process.env.TEST_DB_PASSWORD || 'postgres';
process.env.DB_NAME = process.env.TEST_DB_NAME || 'energy_dashboard_test';

// Keep the laundry subsystem inert: tests drive the functions directly and
// must never open an MQTT connection or start cron jobs.
process.env.ENABLE_LAUNDRY = 'false';
process.env.ENABLE_ROLLUP_SCHEDULER = 'false';
delete process.env.MQTT_BROKER_URL;
delete process.env.FLEET_HUB_URL;

// Deterministic timings.
process.env.LAUNDRY_OFFLINE_AFTER_SECONDS = '300';
process.env.LAUNDRY_VEND_TIMEOUT_SECONDS = '300';
process.env.LAUNDRY_CYCLE_IDLE_SECONDS = '120';
process.env.LAUNDRY_PAYMENT_PROVIDER = 'test';
process.env.LAUNDRY_PAYMENTS_ALLOW_TEST = 'true';
