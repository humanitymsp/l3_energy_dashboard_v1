# Troubleshooting

Ordered by how often each one happens.

## Residents cannot reach the payment page

**The most likely problem in a new deployment.**

The QR code contains whatever `LAUNDRY_QR_BASE_URL` was set to when the labels
were printed. Check it in *Platform → Configuration → payments*.

| Value | Who can pay |
|---|---|
| `http://localhost:3000` | Nobody except someone sitting at the server. **Never print labels with this.** |
| `http://10.20.30.40` | Anyone on property Wi-Fi. Fails on cellular. |
| `https://laundry.example.org` | Anyone, if DNS and the certificate are right |

Decide this **before** printing labels. Reprinting 32 waterproof labels because
the URL was wrong is an expensive lesson.

Also confirm the resident is on property Wi-Fi. A LAN-only server is
unreachable from cellular data by design, and phones often prefer cellular
when Wi-Fi is captive or weak.

## A controller is offline

Symptom: cabinets show offline, and the system refuses payments for them.

1. **Is it powered?** PoE switch port up? Check the switch, not just the board.
2. **Is it on the network?** Check the DHCP reservation and that the port is
   on the laundry VLAN.
3. **Can it reach the broker?** Firewall rules between the IoT VLAN and the
   server are the usual cause after a network change.
4. **Check *Laundry → Controllers*** for its last-seen time. A board that
   reported five minutes ago and then stopped is a different problem from one
   that has never reported.

The system refusing to sell cycles for an offline controller is **correct
behaviour** — taking money for a machine that cannot be started is worse than
declining.

## A resident paid and the machine did not start

1. Open *Laundry → Activity* and find the vend.
2. Read its status:
   - `expired` / `refunded` — the money is already back. Find the physical cause.
   - `acked` but never `started` — the controller fired the relay and the
     machine did not respond. Either the wiring is wrong or the machine has a
     fault.
   - `dispatched` with no ack — the controller never confirmed. Likely offline
     mid-transaction.
3. If `acked` but not `started` happens on **one** machine repeatedly, suspect
   that machine. Across **several** on one controller, suspect the controller
   or its channel map.

## Someone else's machine started

Stop vends for that controller immediately and re-verify the channel map
against the physical wiring.

This is the failure the "unclaimed controller" block exists to prevent: a
controller that has not had its map confirmed by a human cannot vend at all.

## Daily revenue looks wrong

Check **`SITE_TIMEZONE`** first (*Platform → Configuration → system*).

Revenue is booked against the calendar day in the property's local time. If
the timezone is left at UTC, a US West Coast property rolls its books over at
4 or 5pm — so an evening wash lands on tomorrow's takings. Nothing errors; the
numbers are just wrong.

## The site is unreachable

1. `curl http://localhost/health` on the server.
   - No response — the web container is down
   - `503` with `"database":"unreachable"` — PostgreSQL is the problem
2. `docker compose -f deploy/docker-compose.site.yml ps` — what is actually running
3. `docker logs sabin-backend --tail 100`
4. If PostgreSQL is recovering after an unclean shutdown, **let it finish**.
   Interrupting WAL recovery makes things worse.

## Cannot sign in

- **"Email or password is incorrect"** on a known-good password: the account
  may be locked. 8 failures locks an address for 15 minutes — wait it out.
- **"Account is suspended"**: an admin disabled it.
- **Everyone locked out**: use the CLI recovery path in *Users and access*.
- **The login page offers to create an administrator**: the database has no
  accounts. On an existing site this means you are pointed at the wrong
  database — do **not** create an account; investigate first.

## Email is not arriving

*Platform → Configuration → alerts*, then check:

1. `GET /api/admin/mail/verify` tests credentials without sending.
2. For Amazon SES, the SMTP username and password are **not** your AWS access
   key and secret. They are generated separately in the SES console.
3. If the SES account is in **sandbox**, you can only send to verified
   addresses — invitations to new staff will silently fail.
4. The sender domain must be a verified identity, with DKIM, SPF and DMARC.

Invitations still work without mail: the link is always shown once in the
interface.

## After any schema change

```bash
cd backend && npm run audit
```

Checks every SQL statement against the live schema, every enum cast, and calls
every endpoint looking for 500s. It catches the class of bug a compiler cannot
see — code written against an assumed column or enum value.
