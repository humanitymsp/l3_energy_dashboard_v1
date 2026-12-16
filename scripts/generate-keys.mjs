// Generate every secret this platform needs.
//
// Runs anywhere Node runs - Windows, macOS, Linux - so nobody has to know
// what openssl is, or have it installed, to stand up a site.
//
//   node scripts/generate-keys.mjs              print keys to the screen
//   node scripts/generate-keys.mjs --write      write them into deploy/.env
//   node scripts/generate-keys.mjs --write --force   replace existing values
//
// Existing values are never overwritten without --force, because rotating a
// key that controllers or printed labels depend on breaks them.
import { randomBytes, generateKeyPairSync } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, copyFileSync } from 'node:fs';

const write = process.argv.includes('--write');
const force = process.argv.includes('--force');
const ENV_FILE = process.env.ENV_FILE || 'deploy/.env';
const TEMPLATE = 'deploy/.env.site.example';

/**
 * A URL-safe random secret.
 *
 * 32 bytes of randomness. Base64url rather than hex so it stays short enough
 * to paste, and contains no characters that need escaping in a shell, a YAML
 * file or an HTTP header.
 */
function secret(bytes = 32) {
  return randomBytes(bytes).toString('base64url');
}

/**
 * VAPID keypair for browser push notifications.
 *
 * Must be a P-256 ECDSA pair in the exact encoding the Web Push spec expects;
 * a random string will not work.
 */
function vapidKeys() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  // generateKeyPairSync already returns KeyObjects here, so export directly -
  // passing the public KeyObject back through createPublicKey is rejected.
  const pub = publicKey.export({ format: 'jwk' });
  const priv = privateKey.export({ format: 'jwk' });

  // Web Push wants the uncompressed point (0x04 || X || Y), base64url encoded.
  const uncompressed = Buffer.concat([
    Buffer.from([0x04]),
    Buffer.from(pub.x, 'base64url'),
    Buffer.from(pub.y, 'base64url'),
  ]);

  return { publicKey: uncompressed.toString('base64url'), privateKey: priv.d };
}

const vapid = vapidKeys();

const KEYS = [
  {
    name: 'DB_PASSWORD',
    value: secret(24),
    what: 'PostgreSQL password',
    why: 'The database is not exposed outside the stack, but a weak value here is still the key to every payment record.',
    rotate: 'Requires recreating the database container. Plan downtime.',
  },
  {
    name: 'MQTT_PASSWORD',
    value: secret(24),
    what: 'Message broker password',
    why: 'Controllers use this to connect. Anyone with it can send fake vend acknowledgements.',
    rotate: 'Must also be updated in config/mosquitto_passwd AND on every controller.',
  },
  {
    name: 'LAUNDRY_API_KEY',
    value: secret(),
    what: 'Laundry machine-to-machine key',
    why: 'Used by controllers, the provisioning script and the simulator. NOT needed by the web interface any more - staff use their own login.',
    rotate: 'Update any script or controller that uses it. Safe to rotate otherwise.',
  },
  {
    name: 'ADMIN_API_KEY',
    value: secret(),
    what: 'Admin console fallback key',
    why: 'The admin API refuses to serve at all if this is unset. Normally you sign in as an administrator instead; this is for scripts and monitoring.',
    rotate: 'Safe. Signed-in admins are unaffected.',
  },
  {
    name: 'FLEET_ADMIN_KEY',
    value: secret(),
    what: 'Cross-property dashboard key',
    why: 'Only needed on the HUB (head office). Leave blank on a property server.',
    rotate: 'Safe.',
  },
  {
    name: 'FLEET_HUB_KEY',
    value: secret(),
    what: 'Site-to-hub reporting key',
    why: 'Must be the SAME value on the hub and on every site that reports to it.',
    rotate: 'Change on the hub and all sites together, or reporting stops.',
  },
  {
    name: 'VAPID_PUBLIC_KEY',
    value: vapid.publicKey,
    what: 'Browser push notification (public half)',
    why: 'Optional. Only needed for push alerts to a browser.',
    rotate: 'Invalidates existing push subscriptions; users must re-subscribe.',
  },
  {
    name: 'VAPID_PRIVATE_KEY',
    value: vapid.privateKey,
    what: 'Browser push notification (private half)',
    why: 'Must be the matching pair of the public key above. Generated together.',
    rotate: 'Always rotate both halves together.',
  },
];

if (!write) {
  console.log('\nGenerated secrets. Copy these into deploy/.env\n');
  console.log('='.repeat(78));
  for (const key of KEYS) {
    console.log(`\n${key.name}=${key.value}`);
    console.log(`  ${key.what}`);
    console.log(`  ${key.why}`);
  }
  console.log(`\n${'='.repeat(78)}`);
  console.log('\nTo write these straight into deploy/.env instead:');
  console.log('  node scripts/generate-keys.mjs --write\n');
  console.log('Keep deploy/.env out of version control and back it up somewhere safe.');
  console.log('It cannot be recovered from a running system.\n');
  process.exit(0);
}

// ---- --write ------------------------------------------------------------

if (!existsSync(ENV_FILE)) {
  if (!existsSync(TEMPLATE)) {
    console.error(`\n  Neither ${ENV_FILE} nor ${TEMPLATE} exists. Run from the repository root.\n`);
    process.exit(1);
  }
  copyFileSync(TEMPLATE, ENV_FILE);
  console.log(`\n  Created ${ENV_FILE} from the template`);
} else {
  // Never destroy a working configuration.
  const backup = `${ENV_FILE}.backup-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  copyFileSync(ENV_FILE, backup);
  console.log(`\n  Backed up existing file to ${backup}`);
}

let content = readFileSync(ENV_FILE, 'utf8');
const changed = [];
const kept = [];

for (const key of KEYS) {
  const pattern = new RegExp(`^${key.name}=(.*)$`, 'm');
  const match = content.match(pattern);
  const current = match?.[1]?.trim();

  if (current && !force) {
    kept.push(key.name);
    continue;
  }

  if (match) {
    content = content.replace(pattern, `${key.name}=${key.value}`);
  } else {
    // The key is missing from the template entirely - append it rather than
    // silently leaving the system without it.
    content += `\n${key.name}=${key.value}\n`;
  }
  changed.push(key.name);
}

writeFileSync(ENV_FILE, content);

console.log(`\n  Wrote ${changed.length} secret(s) to ${ENV_FILE}:`);
changed.forEach((name) => console.log(`    + ${name}`));

if (kept.length > 0) {
  console.log(`\n  Left ${kept.length} existing value(s) untouched:`);
  kept.forEach((name) => console.log(`    = ${name}`));
  console.log('\n  Use --force to replace them. Read the rotation notes first:');
  console.log('    node scripts/generate-keys.mjs');
}

console.log('\n  Next:');
console.log('    1. Set SITE_TIMEZONE and LAUNDRY_QR_BASE_URL by hand - they are not secrets');
console.log('    2. ./deploy/install-site.sh');
console.log('\n  Back up deploy/.env somewhere safe. It cannot be recovered from a');
console.log('  running system, and without it the controllers cannot reconnect.\n');
