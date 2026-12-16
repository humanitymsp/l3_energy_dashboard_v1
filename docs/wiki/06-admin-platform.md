# Administration — the platform console

Admin only. **Manage → Platform admin.** This is the backend control panel:
configuration, certificates, services, logs and database.

## Overview

Opens on *is this site healthy and is it safe to take money?*

The **Posture** panel is the one to read before going live. Four checks:

| Check | Why it matters |
|---|---|
| TLS | Card payments over plaintext HTTP are unacceptable and processors will refuse |
| Payment provider | The `test` provider authorises without taking money — laundry would be free |
| Docker socket | Container control grants root-equivalent host access to the API |
| Pending migrations | The database schema is behind the code |

**Resources** shows memory and disk. Disk is the failure nobody watches: when
it fills, PostgreSQL stops accepting writes and the site stops taking money.
The bar turns amber at 75% and red at 90%.

## Services

Two tiers, deliberately separated.

**Application subsystems** run inside the backend process and are safe to stop
and start here — the MQTT transports in particular. Stopping the laundry
transport stops all vending at the property, so it asks for confirmation.

**Containers** (database, broker, web server) require the Docker socket to be
mounted. It is **not mounted by default**, and that is the safer posture:
exposing the Docker socket to a networked API grants root-equivalent access to
the host. Status is read-only even when visible; restart additionally requires
`DOCKER_CONTROL_ENABLED=true`.

Items showing *"restart backend to change"* genuinely need a process restart —
the setting is read once at startup. The console says so rather than pretending
the change took effect.

## Configuration

Every setting is editable here, grouped by area, with a filter box.

Three things the panel tells you about each setting:

- **source** — `database` (changed here), `environment` (from the `.env` file)
  or `default`
- **restart** badge — saved, but not active until the backend restarts
- **danger note** — shown before saving anything with consequences

Secrets are **write-only**. The interface shows whether a value is set and a
masked hint; it never displays the value, even to an admin. To create new
ones, see **Keys and secrets**.

You cannot invent new keys here. Only declared settings can be written — a
free-form environment editor would be an arbitrary-code-execution hole.

### Settings worth knowing

| Setting | Notes |
|---|---|
| `SITE_TIMEZONE` | Which calendar day revenue is booked against. Wrong value = wrong daily totals. |
| `LAUNDRY_QR_BASE_URL` | Baked into printed labels. Changing it invalidates every label already printed. |
| `LAUNDRY_VEND_TIMEOUT_SECONDS` | How long a resident has to start a machine before auto-refund. Too short and people lose a paid cycle. |
| `LAUNDRY_CYCLE_IDLE_SECONDS` | Debounce. Washers pause between fill, agitate and spin; too low records one wash as several. |
| `LAUNDRY_PAYMENTS_ALLOW_TEST` | Safety interlock. Must be false in production. |

## Certificates

Upload a TLS certificate and key, by paste or file.

**Nothing is written until it validates.** The system checks the certificate
parses, the key actually belongs to it, and the expiry is in the future. That
prevents the classic outage where a mismatched key takes the site down and
nginx fails to start with a cryptic error.

Use **Preview** to confirm the hostname and expiry before committing. The
previous pair is kept, so **Roll back** undoes a bad swap.

After installing, restart the service shown — nginx and the broker read
certificates at startup and do not reload on their own.

### Self-signed certificates will not work for residents

A self-signed certificate is fine for staff who can click through a warning.
Residents will see a full-page "connection is not private" wall on the payment
page and most will not continue.

Because the site has no inbound internet route, the usual HTTP-01 Let's Encrypt
flow cannot work. The practical path is a real hostname with a **DNS-01**
issued certificate, with public DNS pointing at the server's private LAN
address.

## Logs

Live tail of the backend, filterable by level, with follow mode. Values that
look like keys or passwords are redacted before display.

This is a window, not the archive — full history is in `docker logs
sabin-backend`, which is capped so a chatty container cannot fill the disk.

## Database

Shows every migration and whether it has been applied. **Apply pending** runs
them in order, each in a transaction.

Migrations are **immutable once applied**. If a file is edited after the fact
the console shows `MODIFIED` and the backend refuses to start, because the
database no longer matches the code. Add a new migration instead.

Backup commands are shown here but run on the server — see *Backup and
recovery*.

## Demo mode

*Platform → Overview* also governs sample data.

**Load demo data** creates a complete fictional property — buildings, units,
meters, usage history, alerts, laundry machines, cycles and revenue. Useful
for training and demonstrations without touching real records.

**Switch to production** removes it. Every delete is bounded by the demo flag,
runs in one transaction, and requires you to type a confirmation. Real data is
unreachable from the purge.

While demo data is loaded, a banner appears on every page. Never leave it on
at a live property — staff may act on sample figures.
