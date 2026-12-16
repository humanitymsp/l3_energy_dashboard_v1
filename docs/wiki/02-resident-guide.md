# Resident guide — using the laundry

This is the part residents see. Staff should read it too, because almost every
support question comes from one of these steps.

## Paying for a machine

1. **Scan the QR code** on the machine with a phone camera. No app to install.
2. The page shows which machine it is, the price, and roughly how long the
   cycle takes.
3. **Tap Pay** and complete payment.
4. **Start the machine.**

Step 4 varies by machine, and the page tells the resident which applies:

- *"Select WASHER and press start"* — the cabinet has **one shared coin
  input**, so paying releases the cabinet and the resident chooses which drum
  at the machine itself.
- *"Press start on the machine"* — the washer and dryer have separate inputs.

The label never contradicts the machine, because that instruction is generated
from the machine's actual configuration.

## Common questions

**"I paid and nothing happened."**
The system waits a set period (5 minutes by default) for the machine to
actually start. If it never does, the payment is **refunded automatically** —
no one has to raise a ticket. Staff can confirm this on *Laundry → Activity*,
where the vend shows as `expired` then `refunded`.

**"I scanned the code and got an error page."**
Almost always one of:
- The phone is on cellular data, not property Wi-Fi, and the server is
  LAN-only. See *Troubleshooting → Residents cannot reach the payment page*.
- The machine is marked out of order.
- The controller for that machine is offline, so the system refuses to sell a
  cycle it cannot deliver.

**"The QR code won't scan."**
Check the label isn't wet, scratched or peeling. Labels are printed with high
error correction and survive a surprising amount of damage, but detergent
splashes are the usual culprit. Every label also prints the machine code and a
typed URL as a fallback. Reprint from *Laundry → Print labels*.

**"I was charged twice."**
The system is designed so this cannot happen from a double tap — payment and
credit operations are idempotent. If a resident genuinely sees two charges,
check *Laundry → Activity* for two separate vend records. If there is only
one, the second is a pending authorisation on their bank's side that will drop
off.

## What residents never need

- An account or password
- A physical card or fob
- Coins

The QR page is deliberately outside the staff interface: no navigation, no
dashboards, nothing to sign in to.
