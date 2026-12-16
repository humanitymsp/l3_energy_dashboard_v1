# Energy & Utility Intelligence Platform
## Client Proposal — Build, Deployment & Cost Breakdown

**Prepared by:** Humanity MSP
**Engineering Rate:** $165/hr (non-profit rate; typical $175/hr)
**Pricing valid for:** 60 days from issue

---

## 1. What We Are Building (Plain Language)

A web-based platform that gives the owner and operations staff a live, top-down view of electricity usage, water usage, laundry revenue, and physical security events — all in one place. **The first deployment is one 78-unit apartment complex, and the platform is built from day one to add additional properties** without re-engineering.

The platform pulls real-time data from **3 metering/monitoring devices in every unit** (78 units × 3 = **234 in-unit devices**), plus event streams from the property's **90 existing UniFi Access door/access-control devices**, plus **payment & cycle events from the on-site laundry machines** (~16 machines, CSC ServiceWorks) — roughly **340 endpoints total**, all streaming to a single local server. It watches for problems and alerts staff before a small issue becomes an expensive one, and keeps a running tally of utility usage, costs, and laundry revenue.

The system is designed to **run locally at the property and be fully self-hosted** — zero dependence on the internet to stay working, **zero recurring third-party fees**. Alerts (email + web push), backups (on-site UniFi Drive), and TLS certificates (Let's Encrypt or self-signed) are all handled in-house. If the property's internet goes down, alerts still fire on-site and data keeps being collected. When the connection comes back, everything syncs automatically.

**Scope clarifications for this proposal:**
- **First property: 78 units.** Platform built to add more properties later at no software-rebuild cost (just per-property onboarding + hardware).
- **3 in-unit devices per unit × 78 units = 234 devices**, broken down as:
  - **1 electric sub-meter** per unit (78 total)
  - **1 water main-flow sensor** per unit (78 total)
  - **1 leak detector** per unit (78 total)
- Security: ingest events from **90 existing UniFi Access devices** — client-owned.
- Laundry: ingest payment + cycle events from **~16 CSC ServiceWorks machines** — vendor-owned.
- **All field-device hardware (in-unit meters, leak detectors, laundry machines, UniFi Access devices) is client/vendor-supplied** — not included in this proposal's hardware costs.
- Networking equipment is **out of scope** — platform uses the property's existing network.
- Not in this scope: cameras/Protect, Leviton lighting, solar production. Available as optional add-ons.

**Data volume sizing (for the server):** 234 in-unit devices @ ~1 reading/min + 90 access devices event-driven + 16 laundry machines event-driven ≈ **~360,000 rows/day, ~135M rows/year**. With TimescaleDB compression: **~50–90 GB/yr meter data, ~10 GB/yr access events, ~1 GB/yr laundry events.** A capable mini PC handles this with ample headroom (designed to absorb 3–5× growth without upgrade).

---

## 2. What's Included

A single, integrated platform delivered ready-to-use:

- **Web dashboard** — modern, mobile-responsive, accessible from any browser on-site or off
- **Real-time electricity, water, and leak monitoring** for every unit
- **Live laundry revenue & machine-status feed** from CSC ServiceWorks
- **Door & access-event monitoring** via the existing UniFi Access system
- **Anomaly detection & automated alerts** — email + web push, no SaaS subscriptions
- **Reporting & PDF export** — monthly utility, access-log, and laundry revenue
- **Multi-property foundation** — add additional complexes later without re-engineering
- **On-site server, on-site backup (UniFi Drive), and operations runbook** — fully self-hosted

---

## 3. Engineering Work Required to Go Live

The build, broken down by area. Hours are honest engineering estimates, not aspirational.

### 3.1 Backend Work

| Task | Hours | Cost @ $165/hr |
|---|---:|---:|
| Backend services & API (Docker-based long-running services) | 20 | $3,300 |
| PostgreSQL + TimescaleDB — schema, indexing, compression, retention policies | 14 | $2,310 |
| MQTT broker (Mosquitto) — auth, TLS, sized for 234 publishers | 9 | $1,485 |
| Cache & session layer (Redis) | 3 | $495 |
| Per-unit **electric sub-meter** integration (78 devices, end-to-end) | 10 | $1,650 |
| Per-unit **water main-flow sensor** integration (78 devices, end-to-end) | 10 | $1,650 |
| Per-unit **leak detector** integration (78 devices, end-to-end) | 9 | $1,485 |
| Bulk provisioning tooling (auto-discovery & onboarding for 234 devices) | 10 | $1,650 |
| **UniFi Access** event ingestion (90 devices, event correlation, unit mapping) | 17 | $2,805 |
| **CSC ServiceWorks laundry** payment + cycle event feed (~16 machines) | 20 | $3,300 |
| **Multi-property: tenant-scoped data model, per-property auth & isolation** | 14 | $2,310 |
| **Multi-property: property onboarding API + bulk device-import tooling** | 9 | $1,485 |
| Anomaly detection: thresholds, baselines, 30-day calibration on real data | 14 | $2,310 |
| **Self-hosted alerting**: local SMTP relay + web push notifications (no third-party SaaS) | 10 | $1,650 |
| Backup & failover to UniFi UNAS Pro (nightly DB snapshot, on-site, encrypted) | 9 | $1,485 |
| Security hardening: TLS (Let's Encrypt / self-signed), firewall rules, secrets vault | 10 | $1,650 |
| **Backend subtotal** | **188 hrs** | **$31,020** |

### 3.2 Frontend Work

| Task | Hours | Cost @ $165/hr |
|---|---:|---:|
| Production frontend (React + TypeScript) wired to live backend API | 10 | $1,650 |
| Authentication: login, roles, password reset | 14 | $2,310 |
| Operations dashboard: live overview of utilities, alerts, access, laundry | 3 | $495 |
| Per-unit drill-down views (78 units × 3 devices) + filtering/search | 10 | $1,650 |
| Laundry dashboard (revenue, payment mix, machine status) | 7 | $1,155 |
| Live WebSocket updates (alerts, access events, meter readings, laundry) | 10 | $1,650 |
| Mobile-responsive layouts across all in-scope pages | 9 | $1,485 |
| User management & permissions UI (with per-property roles) | 12 | $1,980 |
| **Multi-property switcher + cross-property roll-up dashboard** | 14 | $2,310 |
| **Add-new-property wizard (guided onboarding for future complexes)** | 10 | $1,650 |
| Property/Building/Unit CRUD screens (add/edit/delete) | 10 | $1,650 |
| Reporting & PDF export (monthly utility, access-log, laundry revenue) | 12 | $1,980 |
| Final UI polish, accessibility, browser testing | 7 | $1,155 |
| **Frontend subtotal** | **128 hrs** | **$21,120** |

### 3.3 Deployment, Testing & Documentation

| Task | Hours | Cost @ $165/hr |
|---|---:|---:|
| Device addressing plan & on-site config (uses client's existing network) | 5 | $825 |
| On-site server install, OS hardening, Docker stack deploy | 7 | $1,155 |
| Device onboarding: 234 in-unit devices (pair, label, map to unit) | 34 | $5,610 |
| Device onboarding: UniFi Access controller mapping for 90 devices | 7 | $1,155 |
| Device onboarding: CSC laundry machine mapping & test transactions (~16 machines) | 7 | $1,155 |
| End-to-end integration testing on real hardware at full device count | 20 | $3,300 |
| Staff training session + recorded walkthrough | 7 | $1,155 |
| Written operations manual & runbook | 10 | $1,650 |
| 30-day post-launch monitoring & tuning | 14 | $2,310 |
| **Deployment subtotal** | **111 hrs** | **$18,315** |

### 3.4 Project Management & Coordination

| Task | Hours | Cost @ $165/hr |
|---|---:|---:|
| Weekly client status meetings (12 weeks × 1 hr) | 10 | $1,650 |
| Vendor coordination (UniFi + CSC ServiceWorks + device vendors) | 9 | $1,485 |
| Change orders & scope management | 7 | $1,155 |
| **PM subtotal** | **26 hrs** | **$4,290** |

### 3.5 Engineering Grand Total

| Phase | Hours | Cost @ $165/hr |
|---|---:|---:|
| Backend (incl. multi-property foundation) | 188 | $31,020 |
| Frontend (incl. multi-property UI) | 128 | $21,120 |
| Deployment & Training | 111 | $18,315 |
| Project Management | 26 | $4,290 |
| **TOTAL ENGINEERING** | **453 hrs** | **$74,745** |

*Of this total, **~$7,755 (47 hrs)** is the additional investment to make the system multi-property-ready from launch. Adding it now is significantly cheaper than retrofitting later.*

---

## 4. Hardware Required On-Site

The platform runs on the property so it stays online even if the internet drops. With ~340 endpoints streaming continuously and headroom for growth, the server is a workstation-class machine from a major manufacturer — quiet, compact, and backed by a manufacturer warranty. **All hardware below reflects negotiated channel pricing.**

### 4.1 Server (Processes Events & Hosts Frontend) — Required

**Sizing rationale:** ~360k rows/day across 340 endpoints. The specified server provides 3–5× headroom on CPU, RAM, and storage, RAID-1 for disk-fault tolerance, and UPS-backed clean shutdown. **This single machine runs everything: PostgreSQL/TimescaleDB, MQTT broker, backend services, frontend, alerting.**

| Item | Purpose | Qty | Unit Price | Total |
|---|---|---:|---:|---:|
| **HP Z2 Mini G9 Workstation** — Intel Core i9 (24-core), **64 GB DDR5 RAM**, **2× 2 TB NVMe SSD in RAID-1**, dual Ethernet, **3-year HP on-site warranty** | Runs PostgreSQL/TimescaleDB, MQTT, backend, frontend, alerting — all 340 endpoints with substantial growth headroom | 1 | $2,550 | $2,550 |
| **APC Smart-UPS 1500VA Battery Backup** (with network shutdown integration) | Clean shutdown + ride-through during power events | 1 | $415 | $415 |

**Server subtotal: $2,965**

### 4.1b Backup / Data Storage — UniFi Drive

Long-term archive and nightly DB snapshots on a UniFi-managed NAS. **All backups are on-site — no cloud backup subscription, no recurring fee.** RAID-1 mirroring on the UNAS Pro plus RAID-1 on the server's NVMe gives two-layer disk-fault tolerance.

| Item | Purpose | Qty | Unit Price | Total |
|---|---|---:|---:|---:|
| **UniFi UNAS Pro** (7-bay rackmount NAS) | On-site backup target, snapshot archive, future video/file storage | 1 | $424 | $424 |
| **NAS-grade HDDs** (e.g., 2× 4 TB Seagate IronWolf in mirror; expandable to 7 bays) | Initial storage | 2 | $85 | $170 |

**Backup/storage subtotal: $594**

### 4.2 Optional Display / Kiosk (Not Required)

The server in 4.1 already hosts the frontend; any laptop, phone, tablet, or existing office PC can open it in a browser. The items below are **only if** the client wants a dedicated wall display.

| Item | Purpose | Qty | Unit Price | Total |
|---|---|---:|---:|---:|
| **Wall-mounted monitor** — Dell 24" P2422H | Office dashboard view | 1 | $230 | $230 |
| **Lenovo ThinkCentre M75q Gen 5 Tiny** (Ryzen 5, 16 GB, 512 GB SSD) | Drives the dashboard in kiosk mode | 1 | $395 | $395 |
| **Wall mount + cable cover kit** | Clean install | 1 | $80 | $80 |
| **Apple iPad (10th gen, 64 GB)** | Field staff mobile access | 1 | $349 | $349 |

**Subtotal (optional):** $1,054

### 4.3 Field Devices — Not Included (Client / Vendor Supplied)

All field-device hardware is supplied by the client or the relevant vendor and is **not part of this proposal's hardware cost**:

- **234 in-unit devices** (1 electric sub-meter + 1 water main-flow + 1 leak detector per unit × 78 units) — client-supplied
- **90 UniFi Access devices** — already client-owned and installed
- **~16 CSC ServiceWorks laundry machines** — vendor-owned
- **Networking equipment** (router, switches, Wi-Fi) — client's existing network

Integration and onboarding labor for all of the above is already included in §3 (Engineering).

### 4.4 Hardware Grand Total

| Category | Cost |
|---|---:|
| Server (HP Z2 Mini G9 + UPS) | $2,965 |
| Backup / data storage — UniFi UNAS Pro + drives (on-site only) | $594 |
| Optional display / kiosk | $1,054 |
| **HARDWARE TOTAL (with optional display)** | **$4,613** |
| **HARDWARE TOTAL (server + UniFi Drive only)** | **$3,559** |

Add a **15% buffer** for shipping, taxes, mounting hardware, and surprise items at install (15% of $4,613): **$692**.

**Hardware grand total with buffer: ~$5,305** (with optional display) or **~$4,093** (server + UniFi Drive only).

*Field devices (in-unit meters, leak detectors, UniFi Access hardware, laundry machines), networking gear — **all client/vendor-supplied, not included**.*

---

## 5. Ongoing Services & Subscriptions

**Zero recurring third-party fees.** Everything that would normally be a paid SaaS subscription has been moved in-house:

| Function | How It's Handled (In-House) | Annual Cost |
|---|---|---:|
| Email alerts | Local Postfix/SMTP relay on the server | **$0** |
| Push notifications | Web Push API served from the local server | **$0** |
| TLS certificate | Let's Encrypt (free) or self-signed for local-only | **$0** |
| Backups | UniFi UNAS Pro on-site (RAID-1) | **$0** |
| Domain name | Client's existing domain or free `.local` / DDNS | **$0** |
| Remote admin | UniFi Cloud free tier (optional) | **$0** |
| CSC ServiceWorks data access | Whatever the client's existing landlord contract provides | Contract-dependent |
| **Subscription total (excluding any pre-existing CSC contract)** | | **$0/yr** |

*If the client later wants SMS alerts, Twilio can be added (~$300/yr at this volume). Not required — web push + email cover urgent alerts.*

---

## 6. Total Proposal Summary

| Category | One-Time | Recurring |
|---|---:|---:|
| Engineering build & deployment (incl. multi-property capability, @ $165/hr) | $74,745 | — |
| Hardware — server + UniFi Drive + optional display (w/ 15% buffer) | $5,305 | — |
| Subscriptions | — | **$0** |
| **TOTAL (one property, fully configured)** | **$80,050** | **$0/yr** |

*Field devices (meters, leak detectors, laundry machines, UniFi Access) are client/vendor-supplied and not included.*
*Engineering reflects the **non-profit rate of $165/hr** (typical $175/hr). Hardware reflects negotiated channel pricing.*

### Optional Add-Ons (not included above)

| Add-on | Cost |
|---|---:|
| Ongoing managed-service support (response SLA, monitoring, patching) | $600–$1,200/mo |
| Add Twilio SMS alerts (if web push + email isn't enough) | ~$300/yr |
| Add UniFi Protect camera integration (existing cameras) | +$3,300 (20 hrs @ $165) |
| Add Leviton lighting module + control panel | +$4,950 (30 hrs @ $165) |
| Add solar production module (Enphase / SolarEdge) | +$4,455 (27 hrs @ $165) |
| On-site network design & UniFi networking gear (if client wants us to provide it) | ~$2,465 hardware + 7 hrs ($1,155) design |
| **Additional property deployment** (server + UniFi Drive + onboarding) — platform is multi-property-ready by design | **~$3,300 hardware + ~$9,900 (config, onboarding, install)** |
| Integration with QuickBooks / property mgmt software (AppFolio, Yardi) | +$9,900 |

---

## 7. Timeline

Assuming a single dedicated engineer and timely client decisions:

| Phase | Duration |
|---|---|
| Phase 1 — Backend conversion to local & onboarding plan | 2 weeks |
| Phase 2 — Live device + UniFi Access integrations & data flowing | 3 weeks |
| Phase 3 — Frontend wiring, auth, polish | 2 weeks |
| Phase 4 — On-site deployment, install, 234-device onboarding | 2 weeks |
| Phase 5 — Training, documentation, 30-day stabilization | 3 weeks |
| **TOTAL** | **~12 weeks** (~3 months) |

A second engineer in parallel (especially during 234-device onboarding) could compress this to roughly **8 weeks** at no additional engineering cost.

---

## 8. Payment Schedule (Suggested)

Percentages applied to the engineering + hardware one-time total of **$80,050**.

| Milestone | % | Amount |
|---|---:|---:|
| Contract signing — hardware order placed | 30% | $24,015 |
| Phase 2 complete (devices reporting live) | 25% | $20,013 |
| Phase 4 complete (system installed on-site) | 25% | $20,013 |
| Go-live + 30-day stabilization complete | 20% | $16,010 |

---

## 9. What's Not Included

- Existing wiring upgrades (electrical panel work) — needs electrician
- Cellular failover internet — recommended but priced separately ($35–$60/mo)
- Ongoing software changes beyond the scope above — billed at $165/hr (non-profit rate; typical $175/hr)
- Replacement of failed sensors after first year — covered by warranties, otherwise time + materials

---

## 10. Assumptions

1. The property already has functional internet **and an existing local network** (router, switches, Wi-Fi) with capacity for ~340 endpoints. Networking equipment is not included in this proposal.
2. The 90 UniFi Access devices are already installed, online, and reachable on the client's network. The client provides admin credentials to the UniFi controller.
3. The ~16 CSC ServiceWorks laundry machines are already installed and the client has (or can obtain) landlord-portal / API access from CSC for revenue and cycle data. Actual machine count to be confirmed; pricing assumes 16 ± a few.
4. The client has administrative authority to supply credentials for the in-unit metering devices, the UniFi controller, the CSC ServiceWorks portal, and the property's email server (or authorizes us to set up new accounts on the client's behalf).
5. Physical access to the building, in-unit installation access for 78 units, the electrical and water panels, and a secured spot for the on-site server is provided.
6. Estimates cover the **first** 78-unit multifamily property. The platform is built to support additional properties from day one; each new property's deployment is quoted per the "Additional property deployment" line in §6.

---

*Questions or scope changes? Contact Humanity MSP. Pricing locked for 60 days from proposal date.*
