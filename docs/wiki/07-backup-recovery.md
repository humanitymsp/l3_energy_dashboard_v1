# Backup and recovery

Run on the site server over SSH. The interface deliberately does not expose
these — a restore replaces the payment ledger, and that should require
deliberate server access.

## Taking backups

```bash
./deploy/backup.sh backup --install   # back up now, and install a 02:30 nightly job
./deploy/backup.sh list
./deploy/backup.sh verify <file>
```

Each run produces **two** files:

1. `db-<timestamp>.sql.gz` — the whole database
2. `secrets-<timestamp>.tar.gz` — `deploy/.env`, certificates, broker password

The second is easy to overlook and makes the difference between a recoverable
site and a rebuild. **The secrets cannot be recovered from a running
container.** With a database backup alone you can restore the records but not
bring the site back up as the controllers expect — they authenticate with the
broker password in that file.

Every backup is **verified immediately**: the archive is tested and checked
for the ledger tables. A backup you cannot read is not a backup.

> Backups land on the **same disk as the database**. Copy them off-box — to
> the UniFi NAS or equivalent — or they are worthless in the failure that
> matters most, which is the disk dying. The script reminds you every run.

## Restoring

```bash
./deploy/backup.sh restore backups/db-20261212-023000.sql.gz
```

The script:
1. Verifies the archive before touching anything
2. Takes a **pre-restore snapshot** of the current database
3. Stops the backend so nothing writes mid-restore
4. Restores, then restarts the backend

It requires you to type `RESTORE` to continue. Anything written since the
backup was taken is lost — including laundry payments — so check the
timestamp.

## Self-healing: what recovers on its own

Four layers, cheapest first. Most incidents never reach a human.

**1. The application recovers in place**

| Failure | Behaviour |
|---|---|
| Database restarts or connection drops | Connection pool is rebuilt on the next query. The process does **not** exit. |
| Database not ready at boot | Waits with backoff instead of exiting, so a startup race does not become a crash loop |
| Broker drops | Both MQTT clients reconnect every 5 seconds |
| Vend expires during an outage | Refunded automatically within a minute. **Resident money self-heals.** |
| Unhandled error | Logged with a stack trace, then a clean exit for a known-good restart |

Database *queries* are deliberately **not** retried. Retrying a write that may
already have applied could double-charge or double-vend. Only the connection
self-heals.

**2. The container restarts** — `restart: unless-stopped`, with grace periods
so PostgreSQL completes its shutdown checkpoint rather than being killed
mid-write.

**3. A watchdog restarts what is wedged** — Docker's restart policy only
reacts to a process *exiting*; it does nothing for one that is running but
stuck, which is the more common failure. A small `autoheal` container watches
health status and restarts anything unhealthy. It is scoped by label so it can
only touch this project's containers.

**4. Restore from backup** — the last resort, above.

## After a power cut

The stack comes back by itself **if** the BIOS is set to power on after AC
loss. That is a one-time setting on the mini PC and is easy to miss; without
it, the site stays dark until someone drives out.

A UPS is not optional. Consumer NVMe drives have no power-loss protection, and
this box holds the payment ledger — the one dataset that cannot be recovered
by re-polling a sensor.

## Checking it worked

```bash
curl -s http://localhost/health
```

Expect `"status":"healthy"` and `"database":"connected"`. A 503 means the
backend is up but cannot reach the database — which is also what the watchdog
acts on.
