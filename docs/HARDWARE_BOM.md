# Hardware bill of materials — proof of concept and production

Confidence is marked on every line, because buying the wrong part here is
expensive and some of it genuinely cannot be determined without the machine in
front of you.

| Mark | Meaning |
|---|---|
| **[V]** | Verified against manufacturer documentation |
| **[S]** | Specified by Sabin / Humanity MSP, not independently verified |
| **[?]** | **Must be confirmed on site before ordering** |

---

## A. Controller

### A1. Waveshare controller — **ESP32-S3-POE-ETH-8DI-8RO** (recommended)

**[V]** Verified from `waveshare.com/wiki/ESP32-S3-ETH-8DI-8RO`:

| Spec | Value | Why it matters |
|---|---|---|
| Relays | 8 channels, **1NO 1NC** changeover | Dry contacts — exactly what coin-input emulation needs |
| Contact rating | ≤10A 250VAC / ≤10A 30VDC | Vastly over-rated for a coin input (good) |
| Digital inputs | 8, optocoupler isolated | Cycle feedback |
| Supply | **7–36V DC** screw terminal, **or 5V/1A USB-C** | Bench testing can run on USB-C |
| RS485 | Isolated, onboard 120R terminator | Spare path if the pulse route fails |
| Board size | **90 × 175 mm** | Drives enclosure sizing — larger than people expect |
| Antenna | SMA external socket | Irrelevant, you're using Ethernet |

Two SKUs exist — order deliberately:

- `ESP32-S3-ETH-8DI-8RO` — plain RJ45, **no PoE**, needs separate 7–36V power
- `ESP32-S3-POE-ETH-8DI-8RO` — **PoE** built in, single cable

**Buy the PoE version even for the bench**, so the test rig matches production.
You can still power it over USB-C at the desk.

> **[?] The PoE standard (802.3af / at / passive) is not stated in the wiki
> specs.** Confirm with Waveshare before buying a switch. If it turns out to be
> passive PoE, a standard 802.3af UniFi switch will **not** power it.

**Quantity:** 1 for PoC, 4 for production (16 cabinets ÷ 4 per controller).

### A2. Enclosure **[?]**

The board is 90 × 175 mm, so you need internal dimensions of roughly
**200 × 120 × 60 mm** minimum with cable glands. Specify by dimension, not by
a part number — laundry rooms are humid, so **IP54 or better** with the board
mounted vertically and glands pointing down.

### A3. Ferrules + crimper **[V]**

The board uses **screw terminals**. 22 AWG stranded wire into a screw terminal
without a ferrule frays, works loose with vibration, and causes intermittent
faults that are miserable to diagnose. Get a ferrule kit (0.25–2.5 mm²) and a
ratchet ferrule crimper.

---

## B. Machine interface — the part that is genuinely unresolved

### B1. What NOT to buy **[V]**

**Laundroworks `02-06-38` / `02-06-48`** are **Gen2 serial** harnesses. They
connect a *Laundroworks card reader* to the machine's 6-pin AA3 debit header
using a protocol Whirlpool does not publish. **An ESP32 cannot drive them.**
They appear in the spec, but they are for a different integration path.

### B2. Maytag `W10239515` **[S]**

Listed in the Sabin spec. **I have not been able to verify what this part
actually is.** Before ordering, ask a Whirlpool commercial parts distributor to
confirm it is the **coin-drop / vend harness for the MLE22PD control**, and get
the parts diagram.

### B3. What you actually need **[?]**

For Gen1 pulse vending the requirement is simple to state and impossible to
part-number from here:

> A pair of wires from a relay's **NO + COM** terminals, connected across the
> machine's **coin-drop switch input**.

Which connector that is, its pinout, polarity and voltage must come from one of:

1. **Whirlpool service manual `W11262425`** (MLE22PD/PN, MLG22PD/PN) — the
   authoritative source. Obtain this first; it has the wiring diagram and
   connector locations.
2. Physical inspection of the control board with the machine isolated.

**Order the service manual before ordering any harness.**

### B4. Possible extra: AC signal conditioning **[?]**

Cycle feedback depends on what the machine exposes. If the "running" indication
is a **120 VAC** signal (a motor or lamp circuit) rather than a dry contact, you
**must not** wire it to the digital inputs directly. You would need an
AC-sensing optocoupler module rated for 120 VAC.

Determine this with the multimeter during the bench test before buying anything.

---

## C. Network

### C1. PoE switch — UniFi **[S]**

Requirements: **802.3af/at**, at least 4 PoE ports, ≥40W budget.

- `USW-Lite-8-PoE` — 8× GbE, 4× PoE+, 52W budget. **Sufficient**: 4 controllers
  + server + uplink = 6 ports.
- `USW-Lite-16-PoE` — if you want headroom for cameras/access later.

Confirm the current UniFi lineup at order time; models change. Pending **[?]**
in A1 — if the board is passive PoE, you need injectors instead.

### C2. Injector alternative **[?]**

If you use the non-PoE board or the switch is elsewhere: a single-port
**802.3af** injector (e.g. TP-Link `TL-POE150S`) — again, only after confirming
the board's PoE standard.

### C3. Cable **[S]**

Cat6 solid for permanent runs, Cat6 stranded patch leads at the ends. **Decide
now** whether the PoE switch lives in the rack (4 home runs to the laundry room)
or in the laundry room (1 uplink, but a powered device in a damp space). It is
far cheaper to settle this before anyone pulls cable.

---

## D. Server

Covered in `docs/SITE_DEPLOYMENT.md`. Summary:

- **Mini PC**: GMKtec G3S / G3 Plus class is adequate — **but not the base config**
- **16 GB RAM** (hard ceiling on that chassis)
- **1–2 TB NVMe** in the M.2 2280 slot (256 GB fills in ~2–3 years)
- **UPS — mandatory.** Consumer NVMe has no power-loss protection and this box
  holds the payment ledger
- **OS: Ubuntu Server 24.04 LTS**, no desktop

---

## E. Test and measurement

Already on the Sabin list and all appropriate **[S]**:

- Klein Tools `MM325` multimeter — continuity and voltage on the coin input
- Hantek `2D42` oscilloscope — **this is the one that matters**: it measures
  actual pulse width and confirms the 32 ms / 250 ms timing
- Breadboard, LEDs, resistors, jumper wires, 22 AWG stranded, WAGO 221

### E1. Bench rig before touching a machine **[V]**

You can validate the entire software path with no laundry machine at all:

1. Wire an **LED + 1 kΩ resistor + 12V supply** across relay 1 NO/COM.
2. Put the scope across the same contacts.
3. Trigger a vend from the admin console or the QR page.
4. Confirm **10 pulses** for a $2.50 washer at $0.25/coin, and measure that the
   pulse width matches the configured 32 ms.

That proves firmware, MQTT, ledger, vend orchestration and refund logic end to
end. Only then go near a machine.

---

## F. Labels

Printed from `/laundry/labels`. Requirements rather than a SKU:

- **Waterproof polyester or vinyl** label stock, matched to your printer type
  (laser stock ≠ inkjet stock)
- Minimum **3 × 4.5 in** at the medium size setting
- Consider a clear over-laminate — detergent, bleach and constant handling
  destroy paper labels within weeks

**Print one and scan it with several phones before committing to a run of 32.**

---

## Ordering sequence

Buy in this order; each step de-risks the next.

| Step | Item | Blocks |
|---|---|---|
| 1 | Service manual `W11262425` | Everything about the machine interface |
| 2 | 1× `ESP32-S3-POE-ETH-8DI-8RO`, enclosure, ferrules | Bench rig |
| 3 | Bench rig parts (LED, resistor, breadboard) | Software validation — **no machine needed** |
| 4 | Mini PC + RAM + NVMe + UPS | Site server |
| 5 | **Bench test on one machine** | **The 16-vs-32 channel decision** |
| 6 | Harnesses × 16 or × 32, PoE switch, remaining controllers | Production rollout |

**Do not order 32 harnesses before step 5.** Whether a cabinet needs one vend
line or two is exactly what that test determines, and it is the single largest
swing in this BOM.
