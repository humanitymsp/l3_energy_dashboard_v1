# Site server deployment (one per apartment property)

Every property runs an identical, self-contained stack on its own hardware.
Only `deploy/.env` differs between properties — that is what makes turning up
property #2 a copy-and-edit rather than an engineering exercise.

---

## 1. What gets installed

One Docker Compose project, `deploy/docker-compose.site.yml`:

| Container | Image | Role |
|---|---|---|
| `sabin-db` | `timescale/timescaledb:latest-pg16` | Postgres + TimescaleDB. Not published to the LAN. |
| `sabin-mqtt` | `eclipse-mosquitto:2` | Broker, **TLS + auth only** on `8883`. |
| `sabin-backend` | built from `backend/Dockerfile` | API, vend orchestration, cycle tracking, fleet reporting. |
| `sabin-frontend` | built from `frontend/Dockerfile` | nginx serving the SPA and proxying `/api` to the backend. |

Everything is one origin on the property LAN, so there is no CORS and no
build-time API URL to manage.

---

## 1a. Recommended operating system

**Ubuntu Server 24.04 LTS (x86-64), no desktop.**

Why this and not something else:

| Option | Verdict |
|---|---|
| **Ubuntu Server 24.04 LTS** | **Recommended.** Security updates to 2029 (2034 with free Ubuntu Pro, ≤5 machines). Docker's official apt repo supports it directly. Largest body of documentation, which matters when someone else maintains this. |
| Debian 12 | Fine, slightly leaner and more conservative. Choose it if the team already runs Debian. |
| Ubuntu Desktop | **No.** The GUI wastes 1–2 GB RAM on a box capped at 16 GB. |
| Windows / WSL2 | **No.** Docker-in-WSL2 adds a failure mode for a headless unattended server. |
| Proxmox / VM | Only if you already run virtualisation. Otherwise it is a layer with no benefit here. |

Install **Ubuntu Server**, minimal profile, tick **"Install OpenSSH server"**,
and give the whole disk to LVM. Do not install a desktop.

### One-time host preparation

```bash
sudo ./deploy/bootstrap-ubuntu.sh
```

That installs Docker Engine from Docker's own repository, enables chrony,
caps container logs, configures UFW (22/80/443/8883 only), turns on unattended
security updates, hardens SSH to key-only, and enables weekly `fstrim`.

Three things it cannot do for you, all of which have bitten real deployments:

1. **BIOS → "Restore on AC Power Loss" → Power On.** Without it the site stays
   dark after any outage until someone physically presses the button.
2. **Disable sleep/suspend** in BIOS.
3. **Put it on a UPS.** Consumer NVMe has no power-loss protection and this box
   holds the payment ledger.

> `bootstrap-ubuntu.sh` deliberately refuses to proceed if the Docker **snap**
> is installed. The snap is confined and cannot bind-mount `../database` or
> `../config/certs`, so the stack fails in a confusing way.

### Requirements

- Linux host with Docker Engine 20.10+ and Compose v2 (`docker compose`)
- `openssl` and `curl`
- Wired Ethernet with a DHCP reservation

---

## 2. Install

```bash
git clone <repo> /opt/sabin-laundry
cd /opt/sabin-laundry

sudo ./deploy/bootstrap-ubuntu.sh    # first time on a new machine only
# log out and back in so docker group membership applies

cp deploy/.env.site.example deploy/.env
$EDITOR deploy/.env          # set FLEET_SITE_ID, LAUNDRY_QR_BASE_URL, FLEET_HUB_URL

./deploy/install-site.sh
```

`install-site.sh` is **idempotent** — safe to re-run. It:

1. checks Docker, Compose and openssl
2. generates any blank secret in `deploy/.env` (`DB_PASSWORD`, `MQTT_PASSWORD`,
   `LAUNDRY_API_KEY`) and `chmod 600`s the file
3. creates `config/mosquitto_passwd` using the broker image (nothing to install
   on the host)
4. generates a self-signed CA + server certificate in `config/certs/`
5. builds the images and starts the stack
6. waits for `/health` to report `database: connected`

To also provision the laundry hardware layout in the same run:

```bash
./deploy/install-site.sh --provision SABIN 16
```

That creates 16 stacked cabinets, 32 drums, the controllers, the relay/input
channel map and the QR identifiers from the `sabin-standard` template.

### What it deliberately does not do

- **It does not enable vending.** Controllers come up unclaimed and
  unprovisioned; vends are refused until a human verifies the channel map
  against the real wiring in the UI. That is intentional — a wrong relay map
  means charging a customer and starting someone else's machine.
- **It does not configure a real payment provider.** `LAUNDRY_PAYMENTS_ALLOW_TEST`
  defaults to `false` in the production template, so the test provider will not
  silently hand out free cycles.

---

## 3. Commissioning checklist

1. **Network** — put the controllers on the laundry IoT VLAN with DHCP
   reservations. Only the server needs to reach them; they need no internet.
2. **Controllers** — point each at `mqtts://<server-lan-ip>:8883`, user from
   `MQTT_USERNAME`, password from `MQTT_PASSWORD`, and install
   `config/certs/ca.crt` as a trusted CA.
3. **Claim** — each board self-registers on boot and appears in
   *Laundry → Controllers* as unclaimed. Claim it to the property.
4. **Map channels** — assign relays and digital inputs to drums.
5. **Verify wiring** — confirm each relay fires the machine you expect, then
   mark the controller *provisioned*. Vends stay refused until this.
6. **Labels** — print QR labels from `GET /api/laundry/qr-labels`.
7. **Payments** — set `LAUNDRY_PAYMENT_PROVIDER` to a real provider and redeploy.

---

## 3a. Certificates — read before printing QR labels

`install-site.sh` generates a **self-signed** certificate (`config/certs/web.crt`).
Set `TLS_ENABLED=true` and staff can use HTTPS after clicking through one
browser warning.

**That is not good enough for residents.** A phone opening the payment page on
a self-signed certificate shows a full-page *"Your connection is not private"*
interstitial. Most people stop there, and the ones who don't have been trained
to ignore exactly the warning that protects them. Taking card payments over a
cert the browser rejects is not acceptable.

### The problem

The site server has **no inbound internet route** — by design. So the usual
Let's Encrypt HTTP-01 challenge, which requires the CA to reach port 80 from
the internet, cannot work.

### The fix: a real hostname with a DNS-01 certificate

1. Pick a hostname on a domain you control, e.g. `laundry.sabincdc.org`.
2. Point it at the server's **private LAN IP** (`A → 192.168.1.50`). Public DNS
   is allowed to return a private address, and only devices on the property
   network can route to it.
3. Issue the certificate with a **DNS-01** challenge, which proves control via
   a TXT record and needs no inbound connection:

   ```bash
   sudo certbot certonly --manual --preferred-challenges dns \
     -d laundry.sabincdc.org
   # or automated, if your DNS provider has a certbot plugin
   ```

4. Copy the result in and restart:

   ```bash
   sudo cp /etc/letsencrypt/live/laundry.sabincdc.org/fullchain.pem config/certs/web.crt
   sudo cp /etc/letsencrypt/live/laundry.sabincdc.org/privkey.pem   config/certs/web.key
   sudo chmod 644 config/certs/web.crt && sudo chmod 640 config/certs/web.key
   docker compose --env-file deploy/.env -f deploy/docker-compose.site.yml restart frontend
   ```

5. Set `LAUNDRY_QR_BASE_URL=https://laundry.sabincdc.org` **before** generating
   QR labels, and `TLS_ENABLED=true`.

Renewal is every 90 days; automate it or diarise it. An expired certificate
breaks resident payments exactly as hard as a self-signed one.

### Residents still need to be on the property network

Even with a valid certificate, a private-IP hostname only resolves usefully for
devices on the property LAN/WiFi. A resident on cellular cannot reach it. The
options are: guest WiFi they are already on, or a genuine public ingress for
the payment page. **Decide this before the labels are printed** — the hostname
is baked into every QR code.

---

## 4. Secrets and backups

`deploy/.env` is the only place `LAUNDRY_API_KEY` and `MQTT_PASSWORD` exist in
plaintext, and they cannot be recovered from a running container. Back it up
somewhere safe. It is git-ignored, along with `config/certs/` and
`config/mosquitto_passwd`.

Database backup (the proposal's UniFi UNAS Pro target):

```bash
docker exec sabin-db pg_dump -U postgres energy_dashboard | gzip > backup-$(date +%F).sql.gz
```

---

## 5. Day-to-day operations

```bash
C="docker compose --env-file deploy/.env -f deploy/docker-compose.site.yml"

$C ps                      # status
$C logs -f backend         # follow the backend
$C restart backend         # restart one service
$C down                    # stop everything (volumes survive)
```

Update to a new version:

```bash
git pull
$C build && $C up -d
```

Schema changes: `database/schema.sql` is applied by Postgres **only on an empty
data directory**, i.e. first boot. For an existing site, apply migrations
manually — there is no migration runner yet, which is a known gap.

---

## 5a. Stability, self-healing and recovery

The stack is built to survive the failures that actually happen on an
unattended on-prem box, in layers from cheapest to most drastic.

### Layer 1 — the app recovers in place

| Failure | Behaviour |
|---|---|
| Database restarts / connection reset | The pool is discarded and rebuilt on the next query. **The process does not exit.** Verified by killing PostgreSQL under a running backend: `/health` went 200 → 503 → 200 with uptime unbroken. |
| Database not ready at boot | `waitForDatabase()` retries with exponential backoff (default 120s) instead of exiting. Prevents a 2-second startup race becoming an endless crash loop. |
| MQTT broker drops | Both clients auto-reconnect every 5s. |
| Expired vend after an outage | The reconciler refunds automatically, every minute. **Customer money self-heals.** |
| Cycle orphaned by a controller dropping | Stale-cycle sweeper closes it every 2 minutes. |
| Unhandled rejection / uncaught exception | Logged with a stack trace, then a clean exit so the restart policy brings us back in a known state — rather than limping on corrupted. |

Queries are deliberately **not** retried automatically. Retrying a write that
may already have applied could double-charge or double-vend; only the
*connection* self-heals.

### Layer 2 — the container restarts

- `restart: unless-stopped` on every service, and Docker is enabled at boot, so
  the stack returns by itself after a power cut (**given the BIOS setting in §1a**).
- `stop_grace_period` per service — 60s for PostgreSQL so it completes its
  shutdown checkpoint, 30s for the backend so it drains in-flight work. An
  abrupt kill is what forces WAL recovery on next boot.
- Graceful SIGTERM handling: stop accepting traffic → close MQTT → end the
  database pool.
- Memory limit on the backend so a runaway process cannot starve PostgreSQL on
  a 16GB box.

### Layer 3 — the watchdog restarts what is wedged

Docker's restart policy only reacts to a process **exiting**. It does nothing
for a process that is running but stuck, which is the more common failure. The
`autoheal` container (~10MB) polls container health and restarts anything
marked unhealthy.

It is scoped by the label `autoheal: "true"` so it can only ever touch this
project's containers.

This is why `/health` returns **503 when the database is unreachable** rather
than 200-with-a-warning: a soft status would leave the watchdog with nothing to
act on.

### Layer 4 — restore from backup

```bash
./deploy/backup.sh backup --install   # back up now + install a 02:30 nightly cron
./deploy/backup.sh list
./deploy/backup.sh verify backups/db-20261212-023000.sql.gz
./deploy/backup.sh restore backups/db-20261212-023000.sql.gz
```

Design points worth knowing:

- Backs up **both** the database *and* `deploy/.env` + certificates +
  `mosquitto_passwd`. The secrets cannot be recovered from a running container,
  so a database-only backup leaves you unable to bring the site back up as the
  controllers expect.
- **Verifies every backup immediately** — tests the gzip and greps for the
  ledger tables. A backup you cannot read is not a backup.
- `restore` takes a **pre-restore snapshot first**, stops the backend so nothing
  writes mid-restore, and requires you to type `RESTORE`.
- Plain SQL rather than `pg_dump -Fc`: slightly larger, but restorable by any
  `psql`, which is what you want at 2am on an unfamiliar machine.

> Backups land on the **same disk as the database**. Copy them off-box (the
> UniFi UNAS Pro in the proposal) or they are worthless in the failure that
> matters most — the disk dying. The script reminds you every run.

---

## 6. Health and fleet reporting

Each site exposes its own health, with no key required, for local probes:

```bash
curl -s http://localhost/api/fleet/local-health | jq '.state, .problems'
```

It checks the database, MQTT connection, controller liveness, **ledger
integrity** (cached balances vs. the transaction ledger) and **stuck vends**
(customer money taken past the deadline with no refund).

With `FLEET_HUB_URL` and `FLEET_HUB_KEY` set, the site pushes this outbound
every `FLEET_REPORT_INTERVAL_SECONDS` (default 60) to the admin hub. The push is
**outbound only** — the hub never connects into a property's network, which is
what keeps the proposal's "no inbound internet dependency" property true. If the
link drops, pushes fail silently and retry; nothing local is affected.

---

## 7. The fleet hub (admin, one per organisation)

The hub is the same image with `FLEET_ROLE=hub`:

```bash
FLEET_ROLE=hub
FLEET_HUB_KEY=<same shared secret as every site>
FLEET_ADMIN_KEY=<separate secret, admins only>
```

It needs a DNS name and TLS that every property can reach outbound, so it
belongs on a small cloud instance rather than inside a property.

- `POST /api/fleet/report` — sites push here, gated by `FLEET_HUB_KEY`
- `GET /api/fleet/sites`, `/summary` — admin views, gated by `FLEET_ADMIN_KEY`

The admin API **fails closed**: with no `FLEET_ADMIN_KEY` it returns 503 and
serves nothing. The key is entered in the UI and held in `sessionStorage`; it is
never compiled into a frontend bundle.

A site that stops reporting is displayed as **down**, not as its last known
state — a stale green is the most dangerous thing a fleet dashboard can show.

The admin UI is `/fleet` (set `VITE_ENABLE_FLEET=true` to show the nav item).
See `docs/AMPLIFY_DEPLOYMENT.md` for hosting it on Amplify.
