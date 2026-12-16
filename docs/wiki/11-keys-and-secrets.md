# Keys, passwords and secrets

This page assumes you have never set up a system like this before. Follow it
top to bottom and you will have everything the platform needs to run.

## The short version

On the server, from the folder containing this project:

```bash
node scripts/generate-keys.mjs --write
```

That creates every secret the platform needs and writes them into
`deploy/.env`. It will not overwrite anything that already has a value.

Then open `deploy/.env` and fill in the handful of things that are **not**
secrets — your timezone, your web address, your mail settings. Those are
listed at the end of this page.

That is the whole job. The rest of this page explains what you just created
and when you would ever change it.

---

## What a "secret" is here

A secret is a long random string that acts as a password between two parts of
the system. They are not meant to be memorable, typed, or shared with people.
Each one is generated once, stored in a single file, and read by the software
at startup.

They all live in **one file: `deploy/.env`** on the property's server.

> **`deploy/.env` cannot be recovered if you lose it.** It is not stored
> anywhere else, and it cannot be read back out of a running system. Without
> it, the laundry controllers cannot reconnect to the server. Back it up —
> the backup script includes it automatically.

Never commit this file to version control, and never paste its contents into
email or chat.

---

## Seeing what will be generated, before committing

Run it without `--write` to just print the values and what each is for:

```bash
node scripts/generate-keys.mjs
```

This works on Windows, macOS and Linux and needs nothing installed beyond
Node.js. You do not need to know what `openssl` is.

---

## What each secret does

### Generated for you

| Secret | Protects | Notes |
|---|---|---|
| `DB_PASSWORD` | The database | Holds every payment record. Not reachable from outside the server, but still the key to everything. |
| `MQTT_PASSWORD` | The message broker | The laundry controllers log in with this. Anyone holding it could send fake "machine started" messages. |
| `LAUNDRY_API_KEY` | Machine-to-machine laundry access | Used by controllers, the provisioning script and the simulator. **Staff do not need it** — they sign in with their own account. |
| `ADMIN_API_KEY` | The admin console | **The admin console returns an error and shows nothing if this is blank.** Normally you sign in as an administrator; this exists for scripts and monitoring tools. |
| `FLEET_ADMIN_KEY` | The cross-property dashboard | Only needed at head office. Leave blank on a property server. |
| `FLEET_HUB_KEY` | Site-to-head-office reporting | Must be the **same value** on head office and on every property that reports to it. |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` | Browser push notifications | Optional. These two are a matched pair and must always be generated together — a random string will not work. |

### Not secrets, but required

You fill these in by hand because only you know them:

| Setting | Example | Gets it wrong and… |
|---|---|---|
| `SITE_TIMEZONE` | `America/Los_Angeles` | Daily revenue is booked against the wrong day. Nothing errors; the numbers are just wrong. |
| `LAUNDRY_QR_BASE_URL` | `https://laundry.example.org` | Printed QR labels do not work. **Never leave this as `localhost`.** |
| `SMTP_*` | see below | Invitations and alerts are not emailed |

---

## Passwords for people

Entirely separate from the secrets above, and handled differently.

**Nobody's password is ever stored in `deploy/.env`.** User passwords are
stored in the database as bcrypt hashes, which cannot be reversed. Not even an
administrator can read another user's password — they can only reset it.

The first administrator is created through the web interface the first time
you open the site. See *Users and access*.

---

## Amazon SES, if you want email

Email is optional. Invitations work without it — the link is always shown once
in the interface.

To send email through Amazon SES, you need four things:

1. **An SMTP username and password from SES.** These are **not** your AWS
   access key and secret. In the AWS console go to **SES → SMTP settings →
   Create SMTP credentials**. AWS generates a separate username and password
   specifically for sending mail. This trips up almost everyone the first
   time.

2. **Your sending domain verified in SES**, with DKIM enabled. SES gives you
   three CNAME records to add to your DNS.

3. **SPF and DMARC DNS records**, or your mail will land in spam:
   ```
   TXT  @        v=spf1 include:amazonses.com ~all
   TXT  _dmarc   v=DMARC1; p=none; rua=mailto:dmarc@yourdomain
   ```

4. **Production access.** A new SES account is in **sandbox mode** and can
   only send to addresses you have individually verified. Staff invitations
   will silently fail. Request production access in the SES console before
   onboarding anyone.

Then in `deploy/.env`:

```bash
SMTP_HOST=email-smtp.us-east-1.amazonaws.com   # must match your SES region
SMTP_PORT=587
SMTP_SECURE=false                               # true only for port 465
SMTP_USER=<the SES SMTP username>
SMTP_PASSWORD=<the SES SMTP password>
SMTP_FROM=no-reply@yourdomain
APP_BASE_URL=https://laundry.yourdomain         # used in invitation links
```

Check it without sending anything: **Platform → Configuration**, or
`GET /api/admin/mail/verify`. Then send a real test from the console.

---

## TLS certificates

A certificate is what makes the address start with `https://` instead of
`http://`. It is not generated by the key script because it has to be issued
for your specific web address.

The installer creates a **self-signed** certificate so the site works
immediately. That is fine for staff, who can click through the browser
warning.

> **A self-signed certificate will not work for residents.** Their phones show
> a full-page "your connection is not private" warning on the payment page,
> and most people will not continue past it. You need a real certificate
> before going live.

Because the property server has no inbound route from the internet, the usual
automatic certificate method cannot be used. The practical approach is a real
hostname with a **DNS-01** issued certificate, with public DNS pointing at the
server's private address.

Once you have the certificate and key files, upload them in
**Platform → Certificates**. The system validates that the key actually
matches the certificate before writing anything, so a mistyped paste cannot
take the site down.

---

## Changing a secret later

Rotating a key is safe for some and disruptive for others. Read before you
act:

| Secret | Effect of changing it |
|---|---|
| `ADMIN_API_KEY` | Safe. Signed-in administrators are unaffected. |
| `FLEET_ADMIN_KEY` | Safe. |
| `LAUNDRY_API_KEY` | Update any script or controller using it. Otherwise safe. |
| `FLEET_HUB_KEY` | Must change on head office **and every site together**, or reporting stops. |
| `MQTT_PASSWORD` | Must also update `config/mosquitto_passwd` **and every controller**. |
| `DB_PASSWORD` | Requires recreating the database container. Plan downtime. |
| `VAPID_*` | Everyone subscribed to push alerts must re-subscribe. Always change both halves together. |

To regenerate everything, overwriting existing values:

```bash
node scripts/generate-keys.mjs --write --force
```

It backs up the current file first. Do not run this casually on a live site —
it rotates the broker password, which will disconnect every controller until
they are updated.

---

## Quick checklist for a new property

```bash
# 1. Create all secrets
node scripts/generate-keys.mjs --write

# 2. Edit the non-secret settings
#    SITE_TIMEZONE, LAUNDRY_QR_BASE_URL, and SMTP_* if you want email
nano deploy/.env

# 3. Start the stack (also creates certificates and the broker password file)
./deploy/install-site.sh

# 4. Open the site and create the first administrator
# 5. Invite a second administrator — never run with only one
# 6. Back up deploy/.env somewhere off the server
```

If something does not start, check **Platform → Overview**. It lists exactly
which of these is missing or wrong.
