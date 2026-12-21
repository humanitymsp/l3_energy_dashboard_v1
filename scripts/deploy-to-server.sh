#!/usr/bin/env bash
#
# Copy this repository to a site server and run the installer.
#
#   ./scripts/deploy-to-server.sh <user>@<host> [--install]
#
# Example:
#   ./scripts/deploy-to-server.sh jdm@192.168.137.8
#   ./scripts/deploy-to-server.sh jdm@192.168.137.8 --install
#
# Deliberately copies the working tree rather than cloning from GitHub: the
# repository is private, so a clone would mean putting a GitHub credential on
# every property server. A server that only ever receives code cannot leak one.
#
# Secrets are never transferred. deploy/.env is generated ON the server, so a
# laptop compromise does not hand over production credentials.
set -euo pipefail

TARGET="${1:-}"
INSTALL="${2:-}"

say()  { printf '\n\033[1;36m==> %s\033[0m\n' "$1"; }
ok()   { printf '    \033[0;32m-\033[0m %s\n' "$1"; }
warn() { printf '    \033[0;33m!\033[0m %s\n' "$1"; }
die()  { printf '\n\033[0;31mERROR: %s\033[0m\n\n' "$1" >&2; exit 1; }

[[ -n "$TARGET" ]] || die "Usage: $0 <user>@<host> [--install]"
[[ "$TARGET" == *@* ]] || die "Target must be user@host, e.g. jdm@192.168.137.8"

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HOST="${TARGET#*@}"
REMOTE_DIR="energy-dash"

say "Checking the server is reachable"
ssh -o ConnectTimeout=10 -o BatchMode=no "$TARGET" "echo connected" >/dev/null \
  || die "Could not SSH to $TARGET. Check the address, username and that OpenSSH is installed."
ok "$TARGET reachable"

say "Checking the server has internet access"
# Docker, apt packages and TLS certificates all need it. On an ICS-shared
# segment this proves the NAT is actually working, which is easy to get wrong.
if ssh "$TARGET" "curl -fsS -m 15 -o /dev/null https://download.docker.com/linux/ubuntu/gpg" 2>/dev/null; then
  ok "internet reachable from the server"
else
  warn "The server cannot reach download.docker.com."
  warn "Docker cannot be installed without it. If this segment is shared from"
  warn "a laptop, confirm Internet Connection Sharing is still enabled."
  die "Fix connectivity first."
fi

say "Building a clean archive"
# Excludes are as important as the includes: node_modules is huge and
# platform-specific, and anything matching a secret must never leave here.
TMP_ARCHIVE="$(mktemp -t energy-dash-XXXXXX.tar.gz)"
tar -czf "$TMP_ARCHIVE" -C "$REPO_ROOT" \
  --exclude='node_modules' \
  --exclude='.git' \
  --exclude='.devdata' \
  --exclude='dist' \
  --exclude='backups' \
  --exclude='config/certs' \
  --exclude='*.env' \
  --exclude='.env.local' \
  --exclude='deploy/.env' \
  --exclude='*.log' \
  . 2>/dev/null
ok "$(du -h "$TMP_ARCHIVE" | cut -f1) archive"

say "Copying to $HOST"
scp -q "$TMP_ARCHIVE" "$TARGET:/tmp/energy-dash.tar.gz"
ok "transferred"

say "Extracting"
ssh "$TARGET" "
  set -e
  mkdir -p ~/$REMOTE_DIR
  tar -xzf /tmp/energy-dash.tar.gz -C ~/$REMOTE_DIR
  rm -f /tmp/energy-dash.tar.gz

  # Defensive: strip carriage returns from anything Linux executes or parses.
  # .gitattributes should prevent CRLF ever reaching here, but a deploy from a
  # machine checked out before that existed would otherwise fail with
  # 'bad interpreter' - an error that gives no hint about line endings.
  find ~/$REMOTE_DIR \\
    \\( -name '*.sh' -o -name '*.mjs' -o -name '*.yml' -o -name '*.conf' \\
       -o -name '*.sql' -o -name 'Dockerfile*' -o -name 'docker-entrypoint*' \\
       -o -name '*.env*' -o -name '.env*' \\) \\
    -not -path '*/node_modules/*' -print0 \\
    | xargs -0 -r sed -i 's/\\r\$//'

  chmod +x ~/$REMOTE_DIR/deploy/*.sh ~/$REMOTE_DIR/scripts/*.sh 2>/dev/null || true
"
rm -f "$TMP_ARCHIVE"
ok "extracted to ~/$REMOTE_DIR"

if [[ "$INSTALL" != "--install" ]]; then
  cat <<EOF

  Code is on the server. Next, SSH in and run the installer:

    ssh $TARGET
    cd ~/$REMOTE_DIR
    sudo ./deploy/bootstrap-ubuntu.sh     # Docker, firewall, time sync
    node scripts/generate-keys.mjs --write
    nano deploy/.env                      # SITE_TIMEZONE, LAUNDRY_QR_BASE_URL
    ./deploy/install-site.sh

  Or re-run this with --install to do the bootstrap step automatically.

EOF
  exit 0
fi

say "Running bootstrap on the server (needs sudo)"
# Interactive on purpose: bootstrap asks for a sudo password and prints
# warnings that an operator should actually read.
ssh -t "$TARGET" "cd ~/$REMOTE_DIR && sudo ./deploy/bootstrap-ubuntu.sh"

cat <<EOF

  Bootstrap finished. Remaining steps on the server:

    ssh $TARGET
    cd ~/$REMOTE_DIR
    node scripts/generate-keys.mjs --write
    nano deploy/.env
    ./deploy/install-site.sh

EOF
