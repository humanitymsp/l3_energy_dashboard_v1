#!/usr/bin/env bash
#
# Prepare a fresh Ubuntu Server 24.04 LTS box to run a property site server.
#
# Run this once on a new machine, then ./deploy/install-site.sh.
# Idempotent: safe to re-run.
#
#   sudo ./deploy/bootstrap-ubuntu.sh
#
# What it does, and why:
#   * Docker Engine from Docker's own apt repo (NOT the snap - the snap is
#     confined and breaks bind mounts like ../database and ../config/certs)
#   * chrony for accurate time - vend commands carry an expiry the firmware
#     enforces, so a drifting clock silently breaks vending
#   * unattended-upgrades for security patches, since nobody logs into this box
#   * UFW allowing only what the platform needs
#   * SSH hardened to key-only
#   * fstrim for SSD longevity
#   * a reminder about the BIOS power-loss setting, which is the single most
#     common reason an unattended on-prem box never comes back
set -euo pipefail

say()  { printf '\n\033[1;36m==> %s\033[0m\n' "$1"; }
ok()   { printf '    \033[0;32m✓\033[0m %s\n' "$1"; }
warn() { printf '    \033[0;33m!\033[0m %s\n' "$1"; }
die()  { printf '\n\033[0;31mERROR: %s\033[0m\n' "$1" >&2; exit 1; }

[[ $EUID -eq 0 ]] || die "Run with sudo: sudo ./deploy/bootstrap-ubuntu.sh"

TARGET_USER="${SUDO_USER:-$USER}"
[[ "$TARGET_USER" != "root" ]] || warn "Running as root with no SUDO_USER; docker group step will be skipped"

if ! grep -qiE 'ubuntu|debian' /etc/os-release 2>/dev/null; then
  warn "This script targets Ubuntu/Debian. Continuing anyway."
fi

say "System packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq \
  ca-certificates curl gnupg openssl ufw chrony unattended-upgrades \
  apt-listchanges jq htop >/dev/null
ok "base packages installed"

# Node is needed on the HOST, not just in the container: generate-keys.mjs
# creates deploy/.env before any container exists, and find-devices.mjs /
# audit.mjs are run by hand during commissioning and troubleshooting.
say "Node.js (for the key generator and operational scripts)"
if command -v node >/dev/null 2>&1; then
  ok "node $(node --version) already installed"
else
  apt-get install -y -qq nodejs >/dev/null
  if command -v node >/dev/null 2>&1; then
    ok "node $(node --version) installed"
  else
    warn "Could not install nodejs. Generate secrets on another machine and copy"
    warn "deploy/.env across, or install Node manually."
  fi
fi

say "Time synchronisation (chrony)"
systemctl enable --now chrony >/dev/null 2>&1 || systemctl enable --now chronyd >/dev/null 2>&1 || true
ok "chrony enabled - vend expiry depends on an accurate clock"

say "Docker Engine"
if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
  ok "docker $(docker version --format '{{.Server.Version}}' 2>/dev/null || echo present) already installed"
else
  if snap list docker >/dev/null 2>&1; then
    die "The Docker SNAP is installed. It cannot bind-mount this repo's files.
     Remove it first:  sudo snap remove docker"
  fi

  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg \
    | gpg --dearmor -o /etc/apt/keyrings/docker.gpg
  chmod a+r /etc/apt/keyrings/docker.gpg

  . /etc/os-release
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] \
https://download.docker.com/linux/ubuntu ${VERSION_CODENAME} stable" \
    > /etc/apt/sources.list.d/docker.list

  apt-get update -qq
  apt-get install -y -qq docker-ce docker-ce-cli containerd.io \
    docker-buildx-plugin docker-compose-plugin >/dev/null
  ok "Docker Engine installed from the official repository"
fi

systemctl enable --now docker >/dev/null 2>&1 || true
ok "docker enabled at boot (containers restart automatically after a power cut)"

if [[ "$TARGET_USER" != "root" ]]; then
  usermod -aG docker "$TARGET_USER"
  ok "added '$TARGET_USER' to the docker group (log out and back in to take effect)"
fi

say "Log rotation for containers"
# Without this a chatty container can fill the disk and take the site down.
mkdir -p /etc/docker
if [[ -f /etc/docker/daemon.json ]] && grep -q 'log-opts' /etc/docker/daemon.json; then
  ok "daemon.json already sets log limits"
else
  cat > /etc/docker/daemon.json <<'JSON'
{
  "log-driver": "json-file",
  "log-opts": { "max-size": "20m", "max-file": "5" }
}
JSON
  systemctl restart docker
  ok "container logs capped at 20MB x 5 per container"
fi

say "Firewall"
ufw --force reset >/dev/null 2>&1 || true
ufw default deny incoming >/dev/null
ufw default allow outgoing >/dev/null
ufw allow 22/tcp comment 'SSH' >/dev/null
ufw allow 80/tcp comment 'dashboard HTTP' >/dev/null
ufw allow 443/tcp comment 'dashboard HTTPS' >/dev/null
ufw allow 8883/tcp comment 'MQTT TLS - laundry controllers' >/dev/null
# 1883 is intentionally NOT opened: the broker requires TLS from the LAN.
ufw --force enable >/dev/null
ok "ufw: 22, 80, 443, 8883 in; everything else denied"

say "Automatic security updates"
cat > /etc/apt/apt.conf.d/20auto-upgrades <<'CONF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
CONF
# Deliberately no automatic reboot: an unattended reboot mid-cycle would cut
# power to a vend. Patch reboots are a scheduled maintenance task.
sed -i 's|^//\s*Unattended-Upgrade::Automatic-Reboot ".*";|Unattended-Upgrade::Automatic-Reboot "false";|' \
  /etc/apt/apt.conf.d/50unattended-upgrades 2>/dev/null || true
systemctl enable --now unattended-upgrades >/dev/null 2>&1 || true
ok "security updates applied automatically, reboots left manual"

say "SSH hardening"
SSHD_DROPIN=/etc/ssh/sshd_config.d/99-sabin.conf
if [[ -d /etc/ssh/sshd_config.d ]]; then
  if [[ -s "$HOME/.ssh/authorized_keys" || -s "/home/$TARGET_USER/.ssh/authorized_keys" ]]; then
    cat > "$SSHD_DROPIN" <<'CONF'
PasswordAuthentication no
PermitRootLogin no
CONF
    systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || true
    ok "password login disabled (key-only)"
  else
    warn "no authorized_keys found for '$TARGET_USER' - leaving password login ON"
    warn "add your key, then re-run this script to disable passwords"
  fi
fi

say "SSD maintenance"
systemctl enable --now fstrim.timer >/dev/null 2>&1 || true
ok "weekly fstrim enabled"

say "Done"
IP_ADDR="$(hostname -I 2>/dev/null | awk '{print $1}')"

cat <<EOF

  Host ready.  IP: ${IP_ADDR:-unknown}

  NEXT
    1. Log out and back in (so docker group membership applies)
    2. cp deploy/.env.site.example deploy/.env  &&  edit it
    3. ./deploy/install-site.sh

  DO NOT SKIP - set these in the BIOS/UEFI now:
    * "Restore on AC Power Loss" / "After Power Failure"  ->  Power On
      Without it the site stays down after any outage until someone drives out
      and presses the button.
    * Disable sleep/suspend states.

  ALSO
    * Give this machine a DHCP reservation on the UniFi controller.
    * Put it on a UPS. Consumer NVMe has no power-loss protection and this box
      holds the payment ledger.

EOF
