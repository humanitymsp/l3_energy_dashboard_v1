// Find the controller and the mini server on a bench network.
//
// A bench with no router is the normal starting point: nothing has an address,
// so nothing can be configured over the network, so nothing gets an address.
// This breaks that loop by sweeping the segment and identifying what answers.
//
//   node scripts/find-devices.mjs                 sweep the detected subnet
//   node scripts/find-devices.mjs 192.168.137     sweep a specific /24
//
// MAC prefixes are the useful signal: Espressif boards are identifiable from
// their OUI, so a device can be recognised before it runs any of our firmware.
import { execSync } from 'node:child_process';
import { createConnection } from 'node:net';
import os from 'node:os';

// Espressif OUI prefixes. A match means "this is an ESP32-class board",
// which on this network means the Waveshare controller.
const ESPRESSIF = [
  '24-0a-c4', '24-62-ab', '24-6f-28', '2c-f4-32', '30-ae-a4', '3c-61-05',
  '3c-71-bf', '4c-11-ae', '4c-75-25', '54-43-b2', '58-bf-25', '5c-cf-7f',
  '60-01-94', '68-67-25', '7c-9e-bd', '7c-df-a1', '80-7d-3a', '84-0d-8e',
  '84-cc-a8', '84-f3-eb', '8c-aa-b5', '94-b5-55', '94-b9-7e', '98-f4-ab',
  'a0-20-a6', 'a4-7b-9d', 'a4-cf-12', 'ac-67-b2', 'b4-e6-2d', 'b8-f0-09',
  'bc-dd-c2', 'c4-4f-33', 'c8-2b-96', 'cc-50-e3', 'd8-a0-1d', 'd8-bf-c0',
  'dc-4f-22', 'e0-98-06', 'e8-68-e7', 'e8-db-84', 'ec-fa-bc', 'f0-08-d1',
  'f4-cf-a2', 'fc-f5-c4', 'e8-f6-0a', 'd4-8a-fc', 'c0-4e-30', '48-27-e2',
  '34-b7-da', '08-3a-f2', '10-97-bd', '18-8b-0e', '44-17-93', '54-32-04',
];

// Ports that tell us what a responding host actually is.
const PROBES = [
  { port: 22, label: 'SSH (Linux host - likely the mini server)' },
  { port: 80, label: 'HTTP (web UI)' },
  { port: 443, label: 'HTTPS' },
  { port: 1883, label: 'MQTT broker' },
  { port: 8883, label: 'MQTT over TLS' },
  { port: 4000, label: 'platform backend' },
  { port: 5432, label: 'PostgreSQL' },
  { port: 3232, label: 'ESPHome OTA - this is a flashed controller' },
  { port: 6053, label: 'ESPHome native API' },
];

function detectSubnet() {
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const addr of addrs || []) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      // Skip wireless, which is usually the uplink rather than the bench.
      if (/wi-?fi|wireless|wlan/i.test(name)) continue;
      return { name, address: addr.address, prefix: addr.address.split('.').slice(0, 3).join('.') };
    }
  }
  return null;
}

function tcpOpen(host, port, timeout = 400) {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port, timeout });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
    socket.once('timeout', () => {
      socket.destroy();
      resolve(false);
    });
  });
}

function arpTable() {
  const table = new Map();
  try {
    const out = execSync('arp -a', { encoding: 'utf8' });
    for (const line of out.split('\n')) {
      const m = line.match(/(\d+\.\d+\.\d+\.\d+)\s+([0-9a-f]{2}(?:-[0-9a-f]{2}){5})/i);
      if (m) table.set(m[1], m[2].toLowerCase());
    }
  } catch {
    /* arp unavailable */
  }
  return table;
}

const argPrefix = process.argv[2];
const detected = detectSubnet();

if (!argPrefix && !detected) {
  console.error('\n  No wired IPv4 interface found. Pass a subnet, e.g.:');
  console.error('    node scripts/find-devices.mjs 192.168.137\n');
  process.exit(1);
}

const prefix = argPrefix || detected.prefix;

console.log(`\n  Interface : ${detected ? `${detected.name} (${detected.address})` : 'specified'}`);
console.log(`  Sweeping  : ${prefix}.1-254\n`);

if (detected?.address.startsWith('169.254')) {
  console.log('  NOTE: this machine has a 169.254.x.x address, which means DHCP failed.');
  console.log('  Devices waiting for DHCP will have NO address and cannot be found by');
  console.log('  sweeping. Enable an address source first - see docs/wiki Bench setup.\n');
}

// Populate ARP by touching every host, then read the table once. Faster and
// more reliable than ping, which many devices ignore.
const hosts = Array.from({ length: 254 }, (_, i) => `${prefix}.${i + 1}`);
const BATCH = 32;

for (let i = 0; i < hosts.length; i += BATCH) {
  await Promise.all(
    hosts.slice(i, i + BATCH).map((host) =>
      Promise.race([tcpOpen(host, 80, 250), tcpOpen(host, 22, 250), tcpOpen(host, 1883, 250)])
    )
  );
  process.stdout.write('.');
}
console.log('\n');

const arp = arpTable();
const found = [...arp.entries()].filter(([ip]) => ip.startsWith(`${prefix}.`));

if (found.length === 0) {
  console.log('  Nothing responded.\n');
  console.log('  Most likely causes, in order:');
  console.log('    1. No DHCP server on this segment, so devices have no address');
  console.log('    2. The controller is unpowered (check the PoE port or its 7-36V input)');
  console.log('    3. Devices are configured with static addresses on another subnet');
  console.log('    4. Switch port or cable fault - check link LEDs\n');
  process.exit(0);
}

console.log(`  ${found.length} device(s) on the segment:\n`);

for (const [ip, mac] of found) {
  const oui = mac.slice(0, 8);
  const isEsp = ESPRESSIF.includes(oui);
  const self = detected && ip === detected.address;

  const open = [];
  for (const probe of PROBES) {
    if (await tcpOpen(ip, probe.port, 600)) open.push(probe);
  }

  let guess = 'unknown';
  if (self) guess = 'this machine';
  // Port 3232 is definitive: only ESPHome listens there. An OUI table is
  // always incomplete, so prefer the behavioural signal.
  else if (open.some((p) => p.port === 3232)) guess = 'Waveshare controller (ESPHome firmware)';
  else if (isEsp) guess = 'ESP32 / Waveshare controller (stock firmware)';
  else if (open.some((p) => p.port === 22)) guess = 'Linux host - likely the mini server';
  else if (open.some((p) => p.port === 1883 || p.port === 8883)) guess = 'MQTT broker host';

  console.log(`  ${ip.padEnd(16)} ${mac}  ${guess}`);
  for (const probe of open) {
    console.log(`  ${''.padEnd(16)} ${''.padEnd(17)}  open :${probe.port} - ${probe.label}`);
  }
  console.log();
}

console.log('  Next:');
console.log('    - Controller found? Register it: it publishes to laundry/<id>/register');
console.log('    - Mini server found? ssh in and run deploy/bootstrap-ubuntu.sh');
console.log('    - Nothing found? See docs/wiki -> Bench setup\n');
