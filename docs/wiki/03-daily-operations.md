# Daily operations

For property staff and managers. This is what to look at each day and what to
do about what you find.

## The five-minute check

**Open the Overview page.** It is built to answer one question first: *is
anything wrong?*

The band at the top is either green ("No active alerts and all monitored
equipment is reporting") or it lists the problems, worst first, each linking
to the page where you deal with it.

If the band is green, you are done. That is the intended outcome of this check
on most days.

## Reading the attention band

| What it says | What it means | What to do |
|---|---|---|
| *N critical alerts unresolved* | Likely a leak or a major usage anomaly | Open Alerts, triage immediately |
| *N laundry cabinets offline — cannot take payments* | A controller lost network or power | See *Troubleshooting → A controller is offline* |
| *N failed vends today* | Residents paid and machines did not start | Check Laundry → Activity; refunds are automatic but the cause is not |
| *N machines out of order* | Someone marked them unavailable | Confirm it was deliberate |
| *Database is unreachable* | The site is effectively down | Escalate; see Troubleshooting |

## The numbers below it

Four figures, chosen because they change daily and have an action behind them:

- **Units / occupied** — the denominator for everything else
- **Devices online** — goes amber when any meter is missing; a meter offline
  for days means that unit's usage is being under-reported
- **Laundry today** — revenue and cycle count
- **Active alerts** — with critical called out separately

A dash (`—`) means *no data source yet*, not zero. The system will not invent
a plausible-looking number.

## Laundry page

**Machines tab** shows cabinets, not drums, because a stack is one physical
unit. Each card shows both drums, their state, and the QR code.

Use the filters — *All / Running / Idle / Needs attention* — rather than
scrolling. With 32 drums at full deployment, scanning visually does not scale.

**Test vend** releases a machine without taking payment. Use it to verify
wiring after maintenance. It is recorded in the audit log with your name.

**Controllers tab** shows each relay board, its channel map, and when it last
reported in. A controller that has self-registered but not been assigned shows
as *unclaimed* and **cannot vend** until a human confirms its wiring. That
block is deliberate: a wrong relay map means charging one resident and
starting someone else's machine.

**Activity tab** is the audit trail for money — every vend, its status, the
amount, which drum was intended and which actually ran.

## Alerts

Acknowledge an alert to show you have seen it; resolve it when the underlying
problem is fixed. Both record who and when.

Do not resolve a leak alert because the number went down. Water usage returning
to normal can also mean a tenant turned off a tap that will be turned on again.

## End of month

Revenue rolls up nightly. The figure for a day is final the following morning.

If a daily total looks wrong, check the **site timezone** first
(*Platform → Configuration → system*). Revenue is booked against the calendar
day in the property's local time; if the timezone is wrong, evening cycles land
on the following day.
