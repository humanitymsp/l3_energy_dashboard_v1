# Commissioning a new property

End to end, in the order that de-risks each step.

## 1. Hardware

See `docs/HARDWARE_BOM.md` for exact model numbers. Summary:

- **Server**: mini PC, **16 GB RAM**, **1–2 TB NVMe**, on a UPS, in the rack
  room — not the laundry room. Lint and humidity kill small fan intakes.
- **Controllers**: Waveshare `ESP32-S3-POE-ETH-8DI-8RO`, one per four cabinets
  (limited by **digital inputs**, not relays)
- **Switch**: UniFi with 802.3af/at PoE
- **Labels**: waterproof stock

> Confirm the controller's PoE standard with the manufacturer before buying a
> switch. If it is passive PoE, a standard 802.3af switch will not power it.

## 2. Operating system

**Ubuntu Server 24.04 LTS**, minimal install, OpenSSH enabled, whole disk LVM.
Not the desktop edition — the GUI costs 1–2 GB on a box capped at 16 GB.

```bash
sudo ./deploy/bootstrap-ubuntu.sh
```

Installs Docker from the official repository, enables time sync (**vend expiry
depends on an accurate clock**), caps container logs, sets the firewall, and
hardens SSH to key-only.

Three things it cannot do, all of which have sunk real deployments:

1. **BIOS → Restore on AC Power Loss → Power On.** Otherwise the site stays
   dark after an outage.
2. Disable sleep/suspend in BIOS.
3. Connect the UPS.

## 3. Network

- Dedicated **laundry IoT VLAN** for controllers
- DHCP reservations for every controller
- Firewall: controllers reach the broker, and nothing else
- **No public internet route to controllers**
- Decide where the PoE switch lives: rack (four cable runs to the laundry
  room) or laundry room (one uplink, but a powered device in a damp space).
  Settle this before anyone pulls cable.

## 4. The stack

```bash
# Generate every secret the platform needs (works on any OS, no openssl)
node scripts/generate-keys.mjs --write

# Fill in the things only you know: timezone, web address, mail
$EDITOR deploy/.env

./deploy/install-site.sh --provision SABIN 16
```

See **Keys and secrets** for what each value does and when it is safe to
change one.

Set at minimum:

| Variable | Notes |
|---|---|
| `SITE_TIMEZONE` | The property's real timezone. Wrong = wrong daily revenue. |
| `LAUNDRY_QR_BASE_URL` | What residents' phones will reach. Not `localhost`. |
| `ADMIN_API_KEY` | The console refuses to serve without it |
| `FLEET_HUB_URL` / `FLEET_HUB_KEY` | If this site reports to head office |
| `SMTP_*` | For invitations and alerts |

The installer generates the database password, broker password and a
self-signed certificate. It is idempotent — safe to re-run.

## 5. First sign-in

Open the site and create the first administrator. That path closes once an
account exists.

Then **invite a second administrator**. With one account, losing it means
nobody can get in through the interface.

## 6. Controllers

1. Flash and rack them
2. They **self-register** on boot and appear as *unclaimed*
3. Assign each to its location
4. Enter the channel map
5. **Verify the map against the real wiring**

Until step 5, vends are refused. That block is deliberate: a wrong relay map
means charging one resident and starting someone else's machine.

## 7. Bench test before scaling

On **one** cabinet, with the machine isolated:

- Confirm the coin-input connector, pinout, voltage and polarity against
  service manual `W11262425`
- Fire a relay and confirm the machine credits
- Determine whether washer and dryer have **separate** inputs or share one
- Confirm the feedback signal is a dry contact, **not 120 VAC** — wiring mains
  to a digital input will destroy the board
- Measure actual pulse width with a scope

Only after this should you set `independent_pocket_vend` and order the
remaining harnesses. Whether each cabinet needs one vend line or two is the
largest swing in the bill of materials.

## 8. Labels

1. Set `LAUNDRY_QR_BASE_URL` to the final hostname
2. Print **one** label and scan it with several phones, in the laundry room's
   actual lighting
3. Then print the rest

Turn the price off before printing unless you are confident it is fixed — the
scan page shows the live price anyway, so priceless labels never need
reprinting.

## 9. Go-live checks

*Platform → Overview* lists these and shows which are failing:

- Sample data removed
- Real payment provider configured
- Test payments disabled
- TLS enabled with a certificate residents' phones will trust
- QR base URL reachable
- Controller maps verified
- At least two administrators
- Backups running and **a restore tested**

Do not take real money until the payment provider and TLS checks pass.
