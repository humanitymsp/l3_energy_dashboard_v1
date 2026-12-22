# Controller firmware — Waveshare ESP32-S3-(POE-)ETH-8DI-8RO

ESPHome, not hand-written C++. ESPHome already solves the fiddly parts for
this exact board — the W5500 Ethernet driver, the PCA9554 expander the relays
sit behind, OTA updates, MQTT with TLS — leaving only the laundry protocol to
write, which is the part actually worth owning.

## Why the stock firmware is not enough

The board ships with a web UI that can toggle relays (`GET /Switch<N>`) and
read inputs (`GET /getData`). Useful for a wiring smoke test, and **it has no
MQTT support at all**, so it cannot talk to the platform.

More importantly, a vend is not a toggle. Ten pulses at 32 ms driven as twenty
HTTP requests would carry network jitter, and a request lost mid-train charges
the resident for a machine that never starts. **The pulse train has to run on
the device**, which is the central reason custom firmware exists.

## What this firmware guarantees

| Behaviour | Why |
|---|---|
| Relays forced open on boot | A relay powering up closed looks like a coin insertion |
| Pulse train runs locally, uninterruptible | A half-delivered train takes money without starting a machine |
| Expired commands refused | Second line of defence against a replayed or delayed vend |
| One vend at a time (`mode: single`) | Overlapping trains would corrupt the count |
| Pulse count capped at 40 | A corrupted command must not hold the coin line closed |
| Relay forced open after every train | Belt and braces |
| Relays marked `internal` | Prevents an unaccounted free cycle from a dashboard toggle |
| Input changes published immediately | Cycle start is the only proof the resident got what they paid for |

## Protocol

Matches `backend/src/local/laundry/transport.ts` and the simulator in
`scripts/laundry-sim.mjs`, which is the proven reference.

```
publish    laundry/<id>/register    on boot — announces itself as unclaimed
subscribe  laundry/<id>/vend/set    { command_id, relay, pulses,
                                      pulse_length_ms, pulse_interval_ms,
                                      expires_at_epoch }
publish    laundry/<id>/vend/ack    { command_id, status, pulses_delivered }
publish    laundry/<id>/state       { online, inputs[8], uptime_s }
```

A newly flashed controller registers as **unclaimed** and **cannot vend** until
a human verifies its channel map against the real wiring. A wrong map charges
one resident and starts someone else's machine, so that block is deliberate.

## Flashing

Install ESPHome (any machine with Python):

```bash
pip install esphome
```

Create `secrets.yaml` next to the config:

```yaml
ota_password: "<something long>"
ntp_server: "192.168.137.8"          # the site server, or pool.ntp.org
mqtt_broker: "192.168.137.8"
mqtt_username: "sabin"               # MQTT_USERNAME from deploy/.env
mqtt_password: "<MQTT_PASSWORD from deploy/.env>"
mqtt_ca_cert: |
  -----BEGIN CERTIFICATE-----
  <contents of config/certs/ca.crt from the site server>
  -----END CERTIFICATE-----
```

Get the CA certificate from the server:

```bash
ssh sabinadmin@192.168.137.8 "cat ~/energy-dash/config/certs/ca.crt"
```

First flash must be over USB-C — the board is running stock firmware with no
OTA endpoint:

```bash
esphome run laundry-controller.yaml
```

Subsequent updates go over the network:

```bash
esphome run laundry-controller.yaml --device sabin-ctrl-1.local
```

## Per-controller settings — get this right first

`controller_id` must match `laundry_controllers.mqtt_client_id` **exactly**.
Provisioning generates these as `<sitecode>-ctrl-NN`, zero-padded, so a site
code of `SABIN-001` gives `sabin-001-ctrl-01` — not `sabin-ctrl-1`.

Read the real values off the server before flashing anything:

```bash
docker exec sabin-db psql -U postgres -d energy_dashboard   -c "SELECT mqtt_client_id, external_id, status FROM laundry_controllers ORDER BY external_id;"
```

Then set them per board:

```yaml
substitutions:
  controller_id: "sabin-001-ctrl-02"
  friendly: "Sabin Laundry Controller 02"
```

**A mismatch fails quietly.** The board connects, authenticates and publishes
perfectly well; the server logs `State from unregistered controller` and the
controller row stays `offline` forever. Nothing looks broken at either end,
which makes it an expensive thing to debug on a ladder.

## Before touching a machine

1. Flash, and confirm it appears in the platform as **unclaimed**
2. Fire a relay with nothing connected — confirm the click, and verify
   `vend/ack` reports `pulses_delivered` matching the request
3. Put a scope across the relay contacts and **measure the pulse width** —
   confirm it matches `pulse_length_ms`
4. Only then connect to a machine's coin input, with the machine isolated

## Unverified

Stated plainly, because guessing here damages hardware:

- **The pin mapping is from the official ESPHome device page**, not from
  bench measurement on your specific board. Verify the relays click on the
  channels you expect before wiring anything.
- **Whether the machine's feedback signal is a dry contact** is unknown.
  If it is 120 VAC, wiring it to a digital input will destroy the board.
  Measure first.
- **Whether washer and dryer vend independently** on `MLE22PDAYW` is still
  unconfirmed. The platform defaults to the safe assumption of a shared coin
  input.
