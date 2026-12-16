# Laundry operations in depth

## Vocabulary

Getting these straight prevents most confusion:

- **Cabinet / machine** — one physical stacked unit. Has one external ID.
- **Pocket / drum** — the washer or the dryer inside a cabinet. Each has its
  own QR code and price.
- **Controller** — the relay board wired to several cabinets. Not a meter; it
  cannot measure power.
- **Relay channel** — the output that emulates a coin drop.
- **Input channel** — the input that tells us a machine is actually running.

## Shared escrow vs independent vending

A `MLE22PDAYW` cabinet may expose **one** coin input for the whole cabinet, or
**two** (one per drum). Which one is true for your hardware has not been
confirmed by bench test, so the system supports both and is set per machine:

| `independent_pocket_vend` | Behaviour |
|---|---|
| `false` (default) | One relay per cabinet. Resident pays, then chooses washer or dryer at the machine. The system attributes revenue to whichever drum actually ran. |
| `true` | One relay per drum. Paying for the washer releases only the washer. |

**Do not flip this to `true` until bench testing proves per-drum vending
works.** If you set it optimistically and the hardware is shared-escrow, a
resident paying for a dryer could start a washer.

### Re-attribution

With shared escrow, someone can pay for the washer and run the dryer. The
system notices and credits the drum that actually ran, flagging the record as
`reattributed`. The money is right even though the intent was different.

## The vend lifecycle

```
  pending → dispatched → acked → started → (completed)
                  │         │       │
                  └─────────┴───────┴──→ failed / expired → refunded
```

- **pending** — credit reserved, command not yet sent
- **dispatched** — sent to the controller over MQTT
- **acked** — the controller confirmed it fired the relay
- **started** — the machine's feedback input went active. *This is the only
  state that proves the resident got what they paid for.*
- **expired** — no start within the timeout; automatically refunded
- **failed** — the controller reported it could not fire

### When a vend fails

A reconciliation job runs **every minute**. Any vend past its deadline without
a start is refunded automatically. You do not need to do anything for the
resident to get their money back.

What you *should* do is find out why. Common causes:

1. Controller offline — check the Controllers tab
2. Relay wired to the wrong machine — the resident's machine never got the
   pulse; someone else's did
3. Machine fault — the pulse arrived but the machine refused to start
4. Resident paid and walked away — legitimate, and correctly refunded

**A vend is never retried automatically when its outcome is unknown.** If the
system cannot tell whether the pulse was delivered, retrying risks giving away
a second cycle. A human decides.

## Pricing

Set per drum. Washers and dryers can differ. Changing a price takes effect
immediately for new payments and does not affect vends already in flight.

**Printed labels do not have to show the price.** Turning the price off before
printing means you never have to reprint 32 labels after a price change — the
scan page always shows the live figure.

## Credit accounts

Residents can hold a balance. The ledger is **append-only**: purchases,
debits, refunds and adjustments are all separate rows, and the balance is
derived from them. A balance that disagrees with the ledger is reported as a
health problem, because it means something wrote directly to the balance.

## Adding a new location

*Laundry → Add location* provisions a complete site from a template:
property, cabinets, drums, QR codes, controllers, relay and input maps.

It will tell you how many controllers are needed. The binding constraint is
**digital inputs, not relays** — per-drum feedback needs two inputs per
cabinet, so an 8-input board covers four cabinets even though its relays could
drive eight.

After provisioning: flash the controllers, rack them, claim them, assign the
channel map, and verify it against the real wiring before enabling vends.
