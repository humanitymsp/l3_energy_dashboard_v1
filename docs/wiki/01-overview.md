# What this system is

The Sabin Smart Platform runs **on a server at the property**, not in the cloud.
Everything a property needs to operate — the database, the message broker, the
web interface — runs on one box in the IT room. Each property gets its own,
with its own data.

That shapes almost every decision below, so it's worth understanding first.

## What it does

| Area | What it covers |
|---|---|
| **Laundry** | Residents pay by phone (QR code), machines are released, cycles and revenue are tracked |
| **Energy & water** | Per-unit metering, usage history, cost attribution |
| **Alerts** | Leaks, abnormal usage, offline equipment |
| **Fleet** | One cross-property health view for head office |
| **Administration** | Users, configuration, certificates, services, backups |

## How the pieces fit

```
   Resident's phone                 Staff browser
         │                                │
         │ scans QR                       │ signs in
         ▼                                ▼
   ┌──────────────────────────────────────────────┐
   │        Web interface (nginx + React)         │
   └────────────────────┬─────────────────────────┘
                        │
   ┌────────────────────▼─────────────────────────┐
   │              Backend (Node.js)               │
   │   payments · credits · vends · alerts · API  │
   └──────┬─────────────────────────────┬─────────┘
          │                             │
   ┌──────▼───────┐             ┌───────▼────────┐
   │  PostgreSQL  │             │  MQTT broker   │
   │  all records │             │                │
   └──────────────┘             └───────┬────────┘
                                        │ wired Ethernet
                                ┌───────▼────────┐
                                │  Controllers   │
                                │ (relay boards) │
                                └───────┬────────┘
                                        │ vend pulses
                                ┌───────▼────────┐
                                │ Laundry machines│
                                └────────────────┘
```

## The four states of a laundry transaction

This is the single most important concept in the system, and the reason the
laundry side is more than a payment button. These are **deliberately separate**:

1. **Payment authorised** — the resident's card was accepted. Money is
   committed, but nothing physical has happened.
2. **Vend authorised** — the system decided to release a machine and sent the
   command to the controller.
3. **Cycle started** — the machine actually began running. Confirmed by a
   signal coming *back* from the machine, not assumed.
4. **Cycle completed** — the machine finished.

A resident can be charged at step 1 and still not get a wash if step 3 never
happens. The system watches for exactly that and **refunds automatically**
(see *Laundry operations → When a vend fails*).

If these were collapsed into one "payment" state, that failure would be
invisible and the resident would simply lose their money.

## What is deliberately local

- **No internet required** to take a laundry payment from a resident on
  property Wi-Fi, run the dashboards, or raise an alert.
- **Each property is isolated.** One site's outage cannot affect another, and
  there is no shared database. The trade-off is that upgrades and backups
  happen per site.
- **The fleet view is push-based.** Sites send health reports outward; head
  office never reaches into a property's network.

## Who does what

| Role | Can do |
|---|---|
| **Viewer** | Read dashboards, alerts, laundry status |
| **Manager** | Everything a viewer can, plus day-to-day laundry operations, test vends, acknowledging alerts |
| **Admin** | Everything, plus users, configuration, certificates, services and backups |

Roles are enforced on the server. Hiding a menu item is a convenience, not a
security control.
