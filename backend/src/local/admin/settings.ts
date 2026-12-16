// Typed settings registry backing the admin console's Configuration tab.
//
// Resolution order:  database override  >  environment variable  >  default
//
// Three rules this enforces, because an admin console that gets them wrong is
// worse than no console at all:
//
//  1. Only keys declared in SETTINGS can be written. A free-form key/value
//     editor over process.env is an arbitrary-code-execution hazard
//     (NODE_OPTIONS, LD_PRELOAD, PATH...).
//  2. Secrets are write-only. They are never returned to the browser, only
//     reported as set/not-set with a masked hint.
//  3. `requiresRestart` is stated honestly per key. Much of the codebase reads
//     process.env once at module load; pretending those take effect live would
//     leave an operator believing a change applied when it has not.
import { Logger } from '@aws-lambda-powertools/logger';
import { query } from '../../shared/database';

const logger = new Logger({ serviceName: 'admin-settings' });

export type SettingType = 'string' | 'number' | 'boolean' | 'secret' | 'enum' | 'url';

export interface SettingDef {
  key: string;
  label: string;
  category: 'laundry' | 'payments' | 'network' | 'security' | 'fleet' | 'alerts' | 'system';
  type: SettingType;
  help: string;
  /** Used when neither the database nor the environment provides a value. */
  fallback?: string;
  options?: string[];
  min?: number;
  max?: number;
  /** True when the running process will not pick this up until restarted. */
  requiresRestart: boolean;
  /** Never returned to a client. */
  secret?: boolean;
  /** Shown in the UI as a warning before saving. */
  danger?: string;
}

export const SETTINGS: SettingDef[] = [
  // ---- System ------------------------------------------------------------
  {
    key: 'DEMO_MODE',
    label: 'Demo mode',
    category: 'system',
    type: 'boolean',
    fallback: 'false',
    requiresRestart: false,
    help:
      'Shows a banner on every page warning that sample data is present. Set automatically ' +
      'when demo data is loaded or purged.',
    danger: 'Never leave this on at a live property - staff may act on sample figures.',
  },

  // ---- Laundry -----------------------------------------------------------
  {
    key: 'LAUNDRY_VEND_TIMEOUT_SECONDS',
    label: 'Vend timeout',
    category: 'laundry',
    type: 'number',
    min: 30,
    max: 3600,
    fallback: '300',
    requiresRestart: true,
    help:
      'How long a customer has to start a drum after paying. Past this the vend is ' +
      'refunded automatically. Too short and people lose a cycle they paid for.',
  },
  {
    key: 'LAUNDRY_CYCLE_IDLE_SECONDS',
    label: 'Cycle idle debounce',
    category: 'laundry',
    type: 'number',
    min: 10,
    max: 1800,
    fallback: '120',
    requiresRestart: true,
    help:
      'Feedback must stay "not running" this long before a cycle is closed. Washers ' +
      'dip between fill, agitate and spin - set this too low and one cycle is ' +
      'recorded as several.',
  },
  {
    key: 'LAUNDRY_OFFLINE_AFTER_SECONDS',
    label: 'Controller offline threshold',
    category: 'laundry',
    type: 'number',
    min: 60,
    max: 3600,
    fallback: '300',
    requiresRestart: true,
    help:
      'No heartbeat for this long and a controller is treated as offline; the system ' +
      'then refuses to sell cycles it cannot deliver.',
  },
  {
    key: 'ENABLE_LAUNDRY',
    label: 'Laundry subsystem enabled',
    category: 'laundry',
    type: 'boolean',
    fallback: 'true',
    requiresRestart: true,
    help: 'Master switch for MQTT vending and cycle tracking on this site.',
    danger: 'Disabling this stops all vending at this property.',
  },
  {
    key: 'LAUNDRY_FORWARD_ENERGY',
    label: 'Forward laundry power to energy pipeline',
    category: 'laundry',
    type: 'boolean',
    fallback: 'true',
    requiresRestart: true,
    help:
      'Push laundry power readings into sensor_readings so machines appear in the ' +
      'energy dashboards. Only has an effect where an energy meter is fitted.',
  },

  // ---- Payments ----------------------------------------------------------
  {
    key: 'LAUNDRY_PAYMENT_PROVIDER',
    label: 'Payment provider',
    category: 'payments',
    type: 'enum',
    options: ['test', 'stripe'],
    fallback: 'test',
    requiresRestart: true,
    help: 'Which provider processes customer payments.',
    danger: "'test' authorizes without taking money. Never leave it on in production.",
  },
  {
    key: 'LAUNDRY_PAYMENTS_ALLOW_TEST',
    label: 'Allow the test payment provider',
    category: 'payments',
    type: 'boolean',
    fallback: 'false',
    requiresRestart: true,
    help:
      'Safety interlock. The test provider refuses to load unless this is true, so a ' +
      'misconfigured production site fails loudly instead of giving away cycles.',
    danger: 'Enabling this in production means free laundry.',
  },
  {
    key: 'LAUNDRY_QR_BASE_URL',
    label: 'QR base URL',
    category: 'payments',
    type: 'url',
    fallback: 'http://localhost:3000',
    requiresRestart: false,
    help:
      'Hostname encoded into printed QR labels. Residents must be able to reach it ' +
      'from their phones.',
    danger:
      'Changing this invalidates every QR label already printed. Reprint before changing.',
  },

  // ---- Security ----------------------------------------------------------
  {
    key: 'LAUNDRY_API_KEY',
    label: 'Laundry API key',
    category: 'security',
    type: 'secret',
    requiresRestart: false,
    secret: true,
    help:
      'Protects vend, credit and provisioning endpoints. Read per request, so a change ' +
      'takes effect immediately.',
    danger: 'Any client using the old key stops working the moment this is saved.',
  },
  {
    key: 'ADMIN_API_KEY',
    label: 'Admin console key',
    category: 'security',
    type: 'secret',
    requiresRestart: false,
    secret: true,
    help: 'Protects this console. Changing it signs out every admin session immediately.',
    danger: 'Save the new value somewhere safe first - you will be locked out otherwise.',
  },
  {
    key: 'FLEET_ADMIN_KEY',
    label: 'Fleet admin key',
    category: 'security',
    type: 'secret',
    requiresRestart: false,
    secret: true,
    help: 'Protects the cross-property fleet dashboard on the hub.',
  },
  {
    key: 'CORS_ALLOWED_ORIGINS',
    label: 'Allowed browser origins',
    category: 'security',
    type: 'string',
    fallback: '',
    requiresRestart: true,
    help:
      'Comma-separated origins permitted to call this API from a browser. Leave blank ' +
      'on a site server (same origin via nginx). Set it to your Amplify domain if a ' +
      'cloud frontend must reach this backend.',
    danger: 'A wrong value here will break the hosted dashboard.',
  },

  // ---- Network -----------------------------------------------------------
  {
    key: 'MQTT_BROKER_URL',
    label: 'MQTT broker URL',
    category: 'network',
    type: 'url',
    fallback: 'mqtt://localhost:1883',
    requiresRestart: true,
    help: 'Broker the controllers publish to. Use mqtts:// in production.',
    danger: 'An incorrect broker URL stops all vending until corrected.',
  },
  {
    key: 'MQTT_USERNAME',
    label: 'MQTT username',
    category: 'network',
    type: 'string',
    requiresRestart: true,
    help: 'Must match an entry in the broker password file.',
  },
  {
    key: 'MQTT_PASSWORD',
    label: 'MQTT password',
    category: 'network',
    type: 'secret',
    requiresRestart: true,
    secret: true,
    help: 'Changing it here does NOT update the broker password file.',
    danger: 'Update config/mosquitto_passwd on the host to match, or the broker rejects us.',
  },
  {
    key: 'MQTT_REJECT_UNAUTHORIZED',
    label: 'Verify broker TLS certificate',
    category: 'network',
    type: 'boolean',
    fallback: 'false',
    requiresRestart: true,
    help:
      'Off by default because the installer issues a self-signed broker certificate ' +
      'whose CN will not match. Turn on once a certificate with a matching name is in use.',
  },

  // ---- Fleet -------------------------------------------------------------
  {
    key: 'FLEET_HUB_URL',
    label: 'Fleet hub URL',
    category: 'fleet',
    type: 'url',
    requiresRestart: true,
    help: 'Where this site pushes health reports. Blank disables reporting.',
  },
  {
    key: 'FLEET_HUB_KEY',
    label: 'Fleet hub key',
    category: 'fleet',
    type: 'secret',
    requiresRestart: true,
    secret: true,
    help: 'Shared secret the hub requires on inbound reports.',
  },
  {
    key: 'FLEET_REPORT_INTERVAL_SECONDS',
    label: 'Health report interval',
    category: 'fleet',
    type: 'number',
    min: 30,
    max: 3600,
    fallback: '60',
    requiresRestart: true,
    help: 'How often this site pushes health to the hub.',
  },

  // ---- Alerts ------------------------------------------------------------
  {
    key: 'SMTP_HOST',
    label: 'SMTP host',
    category: 'alerts',
    type: 'string',
    requiresRestart: false,
    help:
      'Mail relay for invitations, password resets and alerts. For Amazon SES use ' +
      'email-smtp.<region>.amazonaws.com. Blank disables outbound email.',
  },
  {
    key: 'SMTP_PORT',
    label: 'SMTP port',
    category: 'alerts',
    type: 'number',
    min: 1,
    max: 65535,
    fallback: '587',
    requiresRestart: false,
    help: '587 for SES/STARTTLS (recommended), 465 for implicit TLS, 25 for a local relay.',
  },
  {
    key: 'SMTP_USER',
    label: 'SMTP username',
    category: 'alerts',
    type: 'string',
    requiresRestart: false,
    help:
      'For SES this is the SMTP username from "Create SMTP credentials" - NOT your AWS ' +
      'access key id.',
  },
  {
    key: 'SMTP_PASSWORD',
    label: 'SMTP password',
    category: 'alerts',
    type: 'secret',
    secret: true,
    requiresRestart: false,
    help:
      'For SES this is the generated SMTP password. It is derived from your secret access ' +
      'key but is not the same string - the SES console generates it.',
  },
  {
    key: 'SMTP_SECURE',
    label: 'Implicit TLS',
    category: 'alerts',
    type: 'boolean',
    fallback: 'false',
    requiresRestart: false,
    help: 'Leave false for port 587 (STARTTLS). Set true only for port 465.',
  },
  {
    key: 'SMTP_FROM',
    label: 'Sender address',
    category: 'alerts',
    type: 'string',
    fallback: 'no-reply@d-7.cc',
    requiresRestart: false,
    help:
      'From address on platform email. The domain must be a verified identity in SES, or ' +
      'messages are rejected.',
    danger: 'An unverified sender domain causes every message to fail.',
  },
  {
    key: 'APP_BASE_URL',
    label: 'Application base URL',
    category: 'alerts',
    type: 'url',
    requiresRestart: false,
    help:
      'Used to build invitation and reset links in email. Must be reachable from the ' +
      "recipient's device, so a LAN address will not work for off-site staff.",
  },
  {
    key: 'ALERT_WEBHOOK_URL',
    label: 'Alert webhook URL',
    category: 'alerts',
    type: 'url',
    requiresRestart: false,
    help: 'Optional HTTP endpoint notified on each alert.',
  },
];

const BY_KEY = new Map(SETTINGS.map((setting) => [setting.key, setting]));

export function getDefinition(key: string): SettingDef | undefined {
  return BY_KEY.get(key);
}

/** Effective value: database override, else environment, else fallback. */
export function effectiveValue(def: SettingDef, override?: string | null): string {
  if (override !== undefined && override !== null) return override;
  const fromEnv = process.env[def.key];
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv;
  return def.fallback ?? '';
}

export type SettingSource = 'database' | 'environment' | 'default';

export interface SettingView {
  key: string;
  label: string;
  category: string;
  type: SettingType;
  help: string;
  options?: string[];
  min?: number;
  max?: number;
  requiresRestart: boolean;
  danger?: string;
  secret: boolean;
  /** Omitted entirely for secrets. */
  value?: string;
  /** For secrets: whether a value exists, and a masked hint. */
  isSet: boolean;
  masked?: string;
  source: SettingSource;
  updatedAt?: Date;
  updatedBy?: string;
}

function mask(value: string): string {
  if (!value) return '';
  if (value.length <= 8) return '•'.repeat(value.length);
  return `${'•'.repeat(value.length - 4)}${value.slice(-4)}`;
}

export async function listSettings(): Promise<SettingView[]> {
  const stored = await query('SELECT key, value, updated_at, updated_by FROM platform_settings');
  const overrides = new Map(stored.rows.map((row: any) => [row.key, row]));

  return SETTINGS.map((def) => {
    const record: any = overrides.get(def.key);
    const override = record?.value;
    const value = effectiveValue(def, override);

    const source: SettingSource =
      override !== undefined && override !== null
        ? 'database'
        : process.env[def.key]
          ? 'environment'
          : 'default';

    const view: SettingView = {
      key: def.key,
      label: def.label,
      category: def.category,
      type: def.type,
      help: def.help,
      options: def.options,
      min: def.min,
      max: def.max,
      requiresRestart: def.requiresRestart,
      danger: def.danger,
      secret: !!def.secret,
      isSet: value !== '',
      source,
      updatedAt: record?.updated_at,
      updatedBy: record?.updated_by,
    };

    // Secrets never leave the server; the UI gets only set/not-set + a hint.
    if (def.secret) {
      view.masked = mask(value);
    } else {
      view.value = value;
    }

    return view;
  });
}

export class SettingValidationError extends Error {}

function validate(def: SettingDef, raw: string): string {
  const value = raw.trim();

  switch (def.type) {
    case 'number': {
      const parsed = Number(value);
      if (!Number.isFinite(parsed)) {
        throw new SettingValidationError(`${def.label} must be a number`);
      }
      if (def.min !== undefined && parsed < def.min) {
        throw new SettingValidationError(`${def.label} must be at least ${def.min}`);
      }
      if (def.max !== undefined && parsed > def.max) {
        throw new SettingValidationError(`${def.label} must be at most ${def.max}`);
      }
      return String(parsed);
    }
    case 'boolean': {
      if (!['true', 'false'].includes(value)) {
        throw new SettingValidationError(`${def.label} must be true or false`);
      }
      return value;
    }
    case 'enum': {
      if (!def.options?.includes(value)) {
        throw new SettingValidationError(
          `${def.label} must be one of: ${def.options?.join(', ')}`
        );
      }
      return value;
    }
    case 'url': {
      if (value === '') return value;
      try {
        // Also rejects a bare hostname, which is the usual mistake here.
        // eslint-disable-next-line no-new
        new URL(value);
      } catch {
        throw new SettingValidationError(`${def.label} must be a full URL including scheme`);
      }
      return value;
    }
    case 'secret': {
      if (value !== '' && value.length < 8) {
        throw new SettingValidationError(`${def.label} must be at least 8 characters`);
      }
      return value;
    }
    default:
      return value;
  }
}

export interface UpdateResult {
  key: string;
  requiresRestart: boolean;
  appliedLive: boolean;
}

/**
 * Persist an override and, where the value is read per use, apply it to the
 * running process immediately.
 */
export async function updateSetting(
  key: string,
  rawValue: string,
  actor: string
): Promise<UpdateResult> {
  const def = BY_KEY.get(key);
  if (!def) {
    // Refusing unknown keys is what keeps this from being an env-var injection
    // hole (NODE_OPTIONS, PATH, LD_PRELOAD...).
    throw new SettingValidationError(`'${key}' is not a configurable setting`);
  }

  const value = validate(def, rawValue);

  await query(
    `INSERT INTO platform_settings (key, value, updated_by)
     VALUES ($1, $2, $3)
     ON CONFLICT (key) DO UPDATE
       SET value = EXCLUDED.value, updated_at = NOW(), updated_by = EXCLUDED.updated_by`,
    [key, value, actor]
  );

  // Keep process.env in step so anything reading it per call picks this up,
  // and so a restart reloads the same value.
  process.env[key] = value;

  logger.warn('Setting changed', {
    key,
    actor,
    requiresRestart: def.requiresRestart,
    value: def.secret ? '[redacted]' : value,
  });

  return { key, requiresRestart: def.requiresRestart, appliedLive: !def.requiresRestart };
}

export async function resetSetting(key: string, actor: string): Promise<UpdateResult> {
  const def = BY_KEY.get(key);
  if (!def) {
    throw new SettingValidationError(`'${key}' is not a configurable setting`);
  }

  await query('DELETE FROM platform_settings WHERE key = $1', [key]);
  logger.warn('Setting reset to environment default', { key, actor });

  // The environment value is restored on restart; we cannot un-set what has
  // already been pushed into process.env this run without knowing the original.
  return { key, requiresRestart: true, appliedLive: false };
}

/**
 * Load database overrides into process.env at boot, BEFORE any module reads
 * its configuration. Without this, overrides would only take effect on the
 * second restart after a change.
 */
export async function applyStoredSettings(): Promise<number> {
  try {
    const stored = await query('SELECT key, value FROM platform_settings');
    let applied = 0;

    for (const row of stored.rows) {
      if (BY_KEY.has(row.key) && row.value !== null) {
        process.env[row.key] = row.value;
        applied++;
      }
    }

    if (applied > 0) {
      logger.info('Applied stored configuration overrides', { count: applied });
    }
    return applied;
  } catch (error) {
    // A missing table on a site that has not migrated yet must not stop boot.
    logger.warn('Could not load stored settings; using environment only', { error });
    return 0;
  }
}
