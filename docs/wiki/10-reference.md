# Reference

## Glossary

| Term | Meaning |
|---|---|
| **Cabinet / machine** | One physical stacked washer-dryer unit |
| **Pocket / drum** | The washer or dryer within a cabinet; each has its own QR code and price |
| **Controller** | Relay board wired to several cabinets. Not a meter. |
| **Vend** | Releasing a machine by emulating coin insertion |
| **Shared escrow** | One coin input serves both drums of a cabinet |
| **Re-attribution** | Crediting revenue to the drum that actually ran, not the one paid for |
| **Hub** | The instance that aggregates health across properties |
| **Site** | One property's self-contained stack |

## Command reference

Run from the repository root on the site server.

```bash
# Stack
docker compose --env-file deploy/.env -f deploy/docker-compose.site.yml ps
docker compose --env-file deploy/.env -f deploy/docker-compose.site.yml restart backend
docker logs sabin-backend --tail 100 -f

# Database
cd backend && npm run migrate            # apply pending migrations
cd backend && npm run migrate:status     # what this site is running

# Users
cd backend && npm run user:create -- --id <name> --password '<pass>' --role admin
cd backend && npm run user:create -- --id <name> --password '<pass>' --update

# Backups
./deploy/backup.sh backup --install
./deploy/backup.sh list
./deploy/backup.sh verify <file>
./deploy/backup.sh restore <file>

# Health
curl -s http://localhost/health
curl -s http://localhost/ready

# Bug sweep after any schema change
cd backend && npm run audit
```

## Local development

```bash
node scripts/dev-stack.mjs        # PostgreSQL + MQTT broker
cd backend && npm run dev         # API on :4000
cd frontend && npm run dev        # UI on :3000
node scripts/seed-laundry.mjs     # provision a test site
node scripts/laundry-sim.mjs      # simulated controllers
```

The simulator implements the same MQTT contract as real hardware, so the
entire payment → vend → cycle → revenue path can be exercised without a
machine.

## Settings that change behaviour most

| Setting | Effect if wrong |
|---|---|
| `SITE_TIMEZONE` | Revenue booked against the wrong calendar day |
| `LAUNDRY_QR_BASE_URL` | Printed labels unreachable; every label needs reprinting |
| `LAUNDRY_VEND_TIMEOUT_SECONDS` | Too short: residents lose paid cycles. Too long: machines held unnecessarily. |
| `LAUNDRY_CYCLE_IDLE_SECONDS` | Too short: one wash recorded as several |
| `LAUNDRY_PAYMENT_PROVIDER` | `test` means free laundry |
| `TLS_ENABLED` | Card details over plaintext HTTP |
| `independent_pocket_vend` | Set true on shared-escrow hardware: residents start the wrong drum |

## Health endpoints

| Endpoint | Meaning |
|---|---|
| `/health` | Liveness. 503 when the database is unreachable, so the watchdog acts. |
| `/ready` | Readiness. Also false during shutdown. |

## Data retention

- **Raw sensor readings** — high volume; compressed in production
- **Daily rollups** — kept indefinitely; what the dashboards read
- **Laundry ledger** — append-only, never deleted. Purchases, debits, refunds
  and adjustments are separate rows; balances are derived.
- **Audit log** — append-only, retained after user deletion
- **Sessions** — pruned 7 days after expiry

## Known limitations

Stated plainly so nobody is surprised:

- **No MFA or SSO.** Email/username and password only.
- **No self-service password reset.** An administrator resets it. This is a
  consequence of running without assumed internet access.
- **Per-drum vending is unvalidated** on the target hardware. The system
  defaults to the safe assumption (shared escrow).
- **No ESP32 production firmware yet.** The MQTT contract is fixed and proven
  against the simulator; the bench test does not need custom firmware.
- **Public payment endpoints are not rate limited.** Needed before processing
  real cards.
- **Backups are local by default.** Copying them off-box is a manual step.
