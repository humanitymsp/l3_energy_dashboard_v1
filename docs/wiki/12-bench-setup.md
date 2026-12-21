# Bench setup — no router, just a switch

The normal starting point for hardware testing, and a chicken-and-egg problem:
nothing has an IP address, so nothing can be configured over the network, so
nothing gets an IP address.

## How to tell this is your situation

Run:

```bash
node scripts/find-devices.mjs
```

If it reports an address starting **`169.254.`**, DHCP failed. Windows assigns
that range to itself when no DHCP server answers. Linux and the controller
usually end up with **no address at all**, which is why a network scan finds
nothing — there is nothing there to find.

## The fix: give the segment an address source

### Option A — Windows Internet Connection Sharing (recommended for a bench)

Built into Windows, nothing to install, and it also gives the segment internet
access through your Wi-Fi. The mini server needs that to install Docker.

1. `Win+R` → `ncpa.cpl`
2. Right-click **Wi-Fi** → Properties → **Sharing**
3. Tick *Allow other network users to connect through this computer's Internet
   connection*
4. Home networking connection: **Ethernet**
5. OK, then unplug and replug the Ethernet cable

Your Ethernet adapter becomes `192.168.137.1` and hands out
`192.168.137.2–254`.

> The `192.168.137.0/24` subnet is fixed and cannot be changed. That is fine
> for a bench, and is **not** what you will use in production — a property uses
> UniFi DHCP with reservations on a dedicated laundry VLAN.

Then find what appeared:

```bash
node scripts/find-devices.mjs 192.168.137
```

### Option B — the mini server runs DHCP

Closer to production and useful long-term. On Ubuntu:

```bash
sudo apt install dnsmasq
sudo tee /etc/dnsmasq.d/bench.conf <<'EOF'
interface=enp1s0          # your actual wired interface, check with: ip a
dhcp-range=10.20.30.50,10.20.30.150,12h
EOF
sudo systemctl restart dnsmasq
```

The mini server needs a static address itself first:

```bash
sudo tee /etc/netplan/01-bench.yaml <<'EOF'
network:
  version: 2
  ethernets:
    enp1s0:
      addresses: [10.20.30.10/24]
EOF
sudo netplan apply
```

### Option C — static addresses everywhere

Viable for the server and this PC, but **not for the controller**: you cannot
give it a static address over the network when it has no address. You would
need to configure it over USB-C first. Only worth it if Options A and B are
unavailable.

## Finding the controller

Controllers are identifiable before they run any of our firmware, because
Espressif has registered MAC prefixes. `find-devices.mjs` knows them, so a
board shows up as *ESP32 / Waveshare controller* even on stock firmware.

If it still does not appear after DHCP is working:

| Check | Notes |
|---|---|
| **Power** | PoE port on the switch active? Or 7–36V on the screw terminal? The board also runs from USB-C at 5V/1A. |
| **Link LEDs** | On both the board and the switch port |
| **The right SKU** | `ESP32-S3-ETH-8DI-8RO` has a plain RJ45 and needs separate power. Only `ESP32-S3-POE-ETH-8DI-8RO` draws power from the cable. |
| **PoE standard** | If the board uses passive PoE, a standard 802.3af switch will not power it. Confirm with Waveshare. |
| **Cable** | A dumb switch gives no diagnostics. Swap the cable before assuming a board fault. |

## First contact over USB-C

If the network route fails, USB-C is the fallback and the way to flash
firmware regardless. The board appears as a serial port.

Check whether Windows sees it:

```powershell
Get-CimInstance Win32_PnPEntity | Where-Object { $_.Name -match 'COM\d+' }
```

An ESP32 board shows as a CP210x or CH34x USB-UART bridge. Only Bluetooth
entries means the board is not plugged in, or the USB driver is missing.

## Bench test without any hardware

Worth remembering: the entire software path can be exercised with no board and
no machine.

```bash
node scripts/dev-stack.mjs       # database + MQTT broker
cd backend && npm run dev
node scripts/seed-laundry.mjs    # provision a test site
node scripts/laundry-sim.mjs     # simulated controllers
```

The simulator implements the same MQTT contract as real firmware, so payment →
vend → pulse → acknowledgement → cycle start → revenue all run end to end.

Use this to confirm the software is correct **before** introducing hardware
variables. When something then fails on the bench, you know it is the hardware.

## Order of work

1. Get an address source running (Option A is fastest)
2. Confirm all three devices appear in `find-devices.mjs`
3. Install the platform on the mini server — *Commissioning a property*
4. Point the controller at the mini server's broker
5. Confirm it self-registers and appears as **unclaimed**
6. Only then start electrical testing on a machine
