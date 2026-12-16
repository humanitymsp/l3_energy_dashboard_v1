# Build Plan: Mockup → Real, Sellable System

This plan maps the engineering work directly to `docs/PROPOSAL.md` (what was actually
sold to the client), not to the pre-existing demo code in this repo. It supersedes any
earlier ad-hoc plans built around Shelly/Ecodirect HTTP polling or UniFi Protect, which
do not match the contracted scope.

## 1. Feasibility verdict

Buildable, but not as a side effect of polishing the mockup. The current codebase is a
demo shell (mock data, wrong vendor integrations, no auth, no MQTT, no TimescaleDB, no
real-time layer). The proposal's 453 engineering hours are a realistic estimate for
what's actually missing — this is a ~3-month build, not a refactor. The biggest risk to
"can we build this" isn't the code, it's that several proposal line items depend on
facts about hardware/vendors we don't have yet, and guessing wrong means rebuilding the
ingestion layer later. Section 2 lists every one of those.

## 2. Open questions — must be answered before (or very early in) Phase 1/2

**In-unit devices (234 total — electric sub-meter, water main-flow sensor, leak detector per unit)**
1. What exact make/model has the client chosen (or will choose) for each of the three
   device types? "MQTT ingestion" only becomes a real spec once we know: does the device
   speak MQTT natively, or does it need a gateway/translator (e.g., Modbus-to-MQTT,
   LoRaWAN-to-MQTT)?
2. If MQTT-native: what topic structure and payload format does the vendor use? (This
   determines the normalizer — every vendor is different.)
3. Do these devices support auto-discovery (mDNS/SSDP, sequential serials, a
   provisioning app) or is onboarding purely manual per-unit? This directly affects
   whether the quoted 10 hrs of "bulk provisioning tooling" is realistic.
4. Power/network: are these devices mains-powered with Ethernet, PoE, or wireless
   (Wi-Fi/Zigbee/LoRaWAN)? Changes both the network design and the MQTT broker's
   connection count assumptions.

**UniFi Access (90 devices)**
5. Is the controller a local UniFi OS Console (on-prem) or UniFi Cloud-managed?
   Local-only matters for the "zero internet dependency" claim to actually hold for
   access events.
6. Which API are we integrating against — the official UniFi Access API (documented,
   application/API-key model) vs. reverse-engineered endpoints? Confirm we're using the
   documented one.
7. Do we have controller admin credentials / API key access lined up, and what's the
   mapping from Access door → building/unit (already in the controller, or do we build
   it)?

**CSC ServiceWorks (~16 laundry machines)**
8. What access does the client actually have from CSC — a real developer/partner API, a
   landlord web portal with CSV/report export only, or something else? CSC does not have
   an open public API; access is typically negotiated per-contract. If it's
   CSV/portal-only, "live" revenue/cycle data becomes periodic polling/import, not
   event-driven — a materially smaller integration than what's priced.

**Infrastructure**
9. Is the HP Z2 Mini G9 server already purchased/on-site, or should development happen
   against an equivalent local VM/spec until hardware arrives?
10. OS choice for the server (Ubuntu Server LTS is the default assumption for
    Docker-based deployment — needs confirmation).
11. TimescaleDB: self-hosted single-node TimescaleDB is free (Community/Apache-2
    edition), but confirm we're fine with the "Timescale License" (source-available, not
    pure open-source) terms for a single on-prem node.
12. Email: local Postfix relay direct-to-internet mail servers gets flagged as spam very
    easily without an established sending IP reputation. Does the client have an
    existing domain + mail provider (Google Workspace/O365/etc.) to relay *through*, or
    do they want pure self-hosted SMTP accepting the deliverability risk?
13. Web Push nuance to flag to the client: Web Push notifications require an outbound
    call to the browser vendor's push service (Google FCM / Mozilla push), which needs
    internet access to actually deliver. The app itself keeps working offline; only that
    one notification channel needs connectivity at delivery time. Local email (if
    relaying locally without an internet smart host) would be the only fully-offline
    alert channel. Worth clarifying with the client so "zero dependence on the internet"
    isn't read as including push delivery.
14. Auth model: simple local username/password (bcrypt + session/JWT) with roles already
    sketched in `database/schema.sql` (admin/manager/viewer), or does the client want
    SSO/AD integration?
15. VLAN/network segmentation: are the 234 devices + 90 Access devices + laundry
    machines on a flat LAN reachable by the server, or segmented (would need
    routing/firewall rules for MQTT/API access)?

Answers to Q1–Q4 and Q8 are the most urgent — they decide the entire ingestion
architecture and whether the laundry integration is a live event stream or a periodic
import (a scope-changing distinction worth surfacing to the client).

## 3. What from the earlier AWS-removal work still applies

Reusable regardless of answers above:
- `backend/src/shared/database.ts` local/env-based Postgres connection (no Secrets
  Manager) — correct either way; needs the TimescaleDB extension added once Q11 is
  confirmed.
- The ingest → anomaly → alert pipeline shape (`backend/src/local/ingest.ts`,
  `backend/src/local/anomaly.ts`) — the pipeline, not the specific
  Shelly/Ecodirect polling code, is right. Anomaly thresholds will need tuning against
  real device units once Q1/Q2 are answered.
- Dropping `pg_cron` for in-process (`node-cron`) scheduling — still correct;
  TimescaleDB doesn't need it either.
- Removing LocalStack/SQS/S3/SES/SNS — still correct; replaced by local SMTP + Web Push
  per the proposal (not a generic webhook).

Not reusable / to be replaced:
- `backend/src/integrations/shelly.ts`, `backend/src/integrations/ecodirect.ts`
  HTTP-polling clients — wrong pattern (proposal = MQTT-native devices); keep only as a
  fallback adapter if a specific chosen device turns out to be HTTP-based.
- The poller cron design (`backend/src/local/poller.ts`) — to be replaced by an MQTT
  subscriber once topic/payload format is known (Q2).
- `backend/src/integrations/unifi.ts` (Protect-based) — left alone as the optional
  Protect add-on; a **new** `backend/src/integrations/unifi-access.ts` is needed for the
  actual contracted scope.

## 4. Revised phase plan (mapped to proposal §7)

**Phase 1 — Backend conversion to local (2 wks)**
- Finish AWS removal: local Postgres, drop pg_cron, drop LocalStack/SQS/S3.
- Add TimescaleDB extension + hypertable conversion for `sensor_readings`,
  compression/retention policies.
- Stand up Mosquitto with auth + TLS in docker-compose.
- Build the generic MQTT ingestion subscriber skeleton — schema TBD pending Q1/Q2, but
  the subscribe → normalize → persist plumbing can be built now against a placeholder
  payload shape.
- Local SMTP relay (Postfix container) + Web Push (VAPID keys, service worker)
  replacing SNS/SES.

**Phase 2 — Live device + Access integrations (3 wks)** — blocked on Q1–Q8
- Real electric/water/leak MQTT ingestion once payload format is confirmed.
- UniFi Access API integration (`integrations/unifi-access.ts`), event correlation to
  unit via controller's door → location mapping.
- CSC ServiceWorks integration — scope depends entirely on Q8 answer (API vs. portal
  export).
- Bulk provisioning/onboarding tooling — design depends on Q3 (auto-discovery vs.
  manual).

**Phase 3 — Frontend wiring, auth, polish (2 wks)**
- Real login/roles/password reset (backed by `users`/`organizations` tables, which
  already exist in schema).
- Replace all `api.local.ts` mock calls with real backend calls (properties, buildings,
  units, devices, alerts, laundry).
- WebSocket live-update layer (using the already-installed `ws` package, or add
  `socket.io` for reconnect handling) for alerts/access events/meter readings/laundry.
- Multi-property switcher + property/building/unit CRUD screens, add-property wizard.
- PDF export (server-side rendering, e.g. Puppeteer — the i9/64GB server has headroom
  for this).

**Phase 4 — On-site deployment (2 wks)** — needs Q9–Q11, Q15
- Server provisioning, Docker stack deploy, TLS (Let's Encrypt or self-signed per
  answer).
- 234-device onboarding, UniFi Access controller mapping, CSC machine mapping.
- UniFi UNAS Pro nightly backup scripting.

**Phase 5 — Training, docs, stabilization (3 wks)**
- Ops runbook, staff training, 30-day monitoring/tuning against real traffic.

## 5. Status

- [x] Re-planned against `PROPOSAL.md`
- [ ] Open questions (Q1-Q15) answered by client/vendors
- [ ] Phase 1: infra work independent of vendor answers (TimescaleDB, Mosquitto
      auth/TLS, local SMTP + Web Push, finish AWS removal) — in progress
- [ ] Phase 2: real device integrations
- [ ] Phase 3: frontend auth, multi-property, WebSocket live updates, PDF export
- [ ] Phase 4: on-site deployment
- [ ] Phase 5: training, docs, stabilization
