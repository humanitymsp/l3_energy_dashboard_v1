#!/usr/bin/env node
// Stand up a laundry location through the real API.
//
// Deliberately uses the HTTP endpoints rather than raw SQL, so running this
// also smoke-tests provisioning, the channel mapping and the credit ledger.
//
// Usage:
//   node scripts/seed-laundry.mjs                     # 4 stacks (quick demo)
//   node scripts/seed-laundry.mjs --stacks 16         # full production layout
//   node scripts/seed-laundry.mjs --site SABIN2 --property PROP-002
const args = process.argv;
function arg(name, fallback) {
  const index = args.indexOf(`--${name}`);
  return index > -1 && args[index + 1] ? args[index + 1] : fallback;
}

const API = arg('api', process.env.API_URL || 'http://localhost:4000');
const API_KEY = process.env.LAUNDRY_API_KEY || 'dev-laundry-key';
const SITE_CODE = arg('site', 'SABIN');
const PROPERTY = arg('property', 'PROP-SABIN');
const STACKS = Number(arg('stacks', '4'));
const TEMPLATE = arg('template', 'sabin-standard');

async function call(method, path, body) {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-api-key': API_KEY },
    body: body ? JSON.stringify(body) : undefined,
  });

  const text = await response.text();
  let parsed;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { raw: text };
  }
  return { ok: response.ok, status: response.status, body: parsed };
}

const health = await call('GET', '/health');
if (!health.ok) {
  console.error(`Backend is not reachable at ${API}. Start it with: cd backend && npm run dev`);
  process.exit(1);
}

console.log(`Provisioning site ${SITE_CODE} (${STACKS} stacks) via ${API}\n`);

const provision = await call('POST', '/api/laundry/provision', {
  template_id: TEMPLATE,
  site_code: SITE_CODE,
  property_id: PROPERTY,
  property_name: 'Sabin Community Development',
  city: 'Portland',
  state: 'OR',
  building_name: `${SITE_CODE} Laundry Room`,
  stack_count: STACKS,
  qr_base_url: process.env.LAUNDRY_QR_BASE_URL || 'http://localhost:3000',
});

if (!provision.ok) {
  console.error('Provisioning failed:', provision.status, JSON.stringify(provision.body, null, 2));
  process.exit(1);
}

const report = provision.body;
console.log('Summary');
console.log(`  stacks:             ${report.summary.stacks} (${report.summary.drums} drums)`);
console.log(`  controllers:        ${report.summary.controllers}`);
console.log(`  stacks/controller:  ${report.summary.stacks_per_controller} (limited by ${report.summary.limited_by})`);
console.log(`  relays used:        ${report.summary.relays_used}`);
console.log(`  inputs used:        ${report.summary.inputs_used}`);
console.log(`  independent vend:   ${report.summary.independent_pocket_vend}`);

console.log('\nControllers');
for (const controller of report.controllers) {
  console.log(`  ${controller.external_id}  mqtt=${controller.mqtt_client_id}  stacks=${controller.stacks.join(', ')}`);
}

console.log('\nMachines');
for (const machine of report.machines) {
  const relay = machine.vend_relay_channel ? `relay ${machine.vend_relay_channel} (shared)` : 'per-drum relays';
  console.log(`  ${machine.external_id.padEnd(12)} ${relay}`);
  for (const pocket of machine.pockets) {
    console.log(
      `      ${pocket.qr_code.padEnd(14)} ${pocket.pocket_type.padEnd(7)} $${(pocket.price_cents / 100).toFixed(2)}` +
        `  relay=${pocket.relay_channel ?? '-'} input=${pocket.feedback_input_channel ?? '-'}`
    );
  }
}

if (report.warnings?.length) {
  console.log('\nWarnings');
  for (const warning of report.warnings) {
    console.log(`  ! ${warning}`);
  }
}

// Mark the controllers provisioned so vends are allowed. In the field this is
// a human confirming the channel map matches the real wiring.
console.log('\nMarking controllers provisioned (channel map assumed verified for local testing)');
for (const controller of report.controllers) {
  const result = await call('PATCH', `/api/laundry/controllers/${controller.external_id}`, {
    provisioned: true,
  });
  console.log(`  ${result.ok ? '+' : '!'} ${controller.external_id}`);
}

// Resident credit accounts, for the prepaid flow alongside walk-up QR payment.
const ACCOUNTS = [
  { external_id: `LA-${SITE_CODE}-101`, holder_name: 'John Smith', credit_cents: 2000 },
  { external_id: `LA-${SITE_CODE}-102`, holder_name: 'Jane Doe', credit_cents: 1000 },
  { external_id: `LA-${SITE_CODE}-103`, holder_name: 'Bob Johnson', credit_cents: 500 },
];

console.log('\nResident credit accounts');
for (const account of ACCOUNTS) {
  const created = await call('POST', '/api/laundry/accounts', {
    property_id: PROPERTY,
    external_id: account.external_id,
    holder_name: account.holder_name,
  });

  if (!created.ok) {
    console.log(`  ! ${account.external_id} ${created.status} ${JSON.stringify(created.body)}`);
    continue;
  }

  // Stable idempotency key: re-running the seed must not re-credit anyone.
  const purchase = await call('POST', '/api/laundry/credits/purchase', {
    account_id: account.external_id,
    amount_cents: account.credit_cents,
    idempotency_key: `seed-initial-credit:${account.external_id}`,
    payment_provider: 'seed',
    payment_reference: 'initial balance',
    created_by: 'seed-laundry.mjs',
  });

  const replayed = purchase.body.replayed ? ' (already credited)' : '';
  console.log(`  + ${account.external_id.padEnd(16)} ${account.holder_name.padEnd(14)} $${purchase.body.balance ?? '?'}${replayed}`);
}

const firstQr = report.machines[0]?.pockets[0]?.qr_code;
console.log('\nDone. Next:');
console.log('  node scripts/laundry-sim.mjs        # simulate the controllers');
console.log(`\nThen scan-equivalent: GET ${API}/api/laundry/public/machine/${firstQr}`);
console.log(`Pay for it:           POST ${API}/api/laundry/public/machine/${firstQr}/pay`);
