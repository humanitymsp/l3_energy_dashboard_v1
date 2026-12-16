#!/usr/bin/env bash
#
# Backup and restore for a site server.
#
#   ./deploy/backup.sh backup            # one backup now
#   ./deploy/backup.sh backup --install  # also install a nightly cron job
#   ./deploy/backup.sh list
#   ./deploy/backup.sh restore <file>
#   ./deploy/backup.sh verify <file>
#
# What is backed up:
#   * the full PostgreSQL database (pg_dump, compressed)
#   * deploy/.env            - the ONLY copy of LAUNDRY_API_KEY / MQTT_PASSWORD
#   * config/certs + mosquitto_passwd
#
# That last group matters: the secrets cannot be recovered from a running
# container. A database backup without them leaves you unable to bring the
# site back up as the controllers expect.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="$REPO_ROOT/deploy/.env"
BACKUP_DIR="${BACKUP_DIR:-$REPO_ROOT/backups}"
RETAIN_DAYS="${BACKUP_RETAIN_DAYS:-30}"
DB_CONTAINER="sabin-db"

say()  { printf '\n\033[1;36m==> %s\033[0m\n' "$1"; }
ok()   { printf '    \033[0;32m✓\033[0m %s\n' "$1"; }
warn() { printf '    \033[0;33m!\033[0m %s\n' "$1"; }
die()  { printf '\n\033[0;31mERROR: %s\033[0m\n' "$1" >&2; exit 1; }

[[ -f "$ENV_FILE" ]] || die "deploy/.env not found. Run install-site.sh first."
# shellcheck disable=SC1090
set -a; source "$ENV_FILE"; set +a

DB_NAME="${DB_NAME:-energy_dashboard}"
DB_USER="${DB_USER:-postgres}"

running() { docker ps --format '{{.Names}}' | grep -qx "$DB_CONTAINER"; }

cmd_backup() {
  running || die "$DB_CONTAINER is not running."
  mkdir -p "$BACKUP_DIR"

  local stamp dump secrets
  stamp="$(date +%Y%m%d-%H%M%S)"
  dump="$BACKUP_DIR/db-$stamp.sql.gz"
  secrets="$BACKUP_DIR/secrets-$stamp.tar.gz"

  say "Backing up the database"
  # -Fc would be smaller but plain SQL can be restored by any psql, which is
  # what you want at 2am with an unfamiliar machine.
  if ! docker exec "$DB_CONTAINER" pg_dump -U "$DB_USER" --clean --if-exists "$DB_NAME" \
      | gzip > "$dump"; then
    rm -f "$dump"
    die "pg_dump failed"
  fi
  ok "$(basename "$dump") ($(du -h "$dump" | cut -f1))"

  say "Backing up secrets and certificates"
  tar -czf "$secrets" -C "$REPO_ROOT" \
    deploy/.env \
    $( [[ -d "$REPO_ROOT/config/certs" ]] && echo config/certs ) \
    $( [[ -f "$REPO_ROOT/config/mosquitto_passwd" ]] && echo config/mosquitto_passwd ) \
    2>/dev/null
  chmod 600 "$secrets"
  ok "$(basename "$secrets") - contains SECRETS, protect accordingly"

  # Prove the dump is readable now, not when you come to restore it.
  cmd_verify "$dump"

  say "Pruning backups older than ${RETAIN_DAYS} days"
  find "$BACKUP_DIR" -name 'db-*.sql.gz' -mtime "+$RETAIN_DAYS" -delete 2>/dev/null || true
  find "$BACKUP_DIR" -name 'secrets-*.tar.gz' -mtime "+$RETAIN_DAYS" -delete 2>/dev/null || true
  ok "done"

  warn "These backups are on the SAME DISK as the database."
  warn "Copy them off-box (UniFi UNAS Pro per the proposal) or they are worthless"
  warn "in the failure that matters most - the disk dying."

  if [[ "${1:-}" == "--install" ]]; then
    cmd_install_cron
  fi
}

cmd_verify() {
  local file="${1:-}"
  [[ -f "$file" ]] || die "Usage: backup.sh verify <file.sql.gz>"

  say "Verifying $(basename "$file")"
  gzip -t "$file" || die "Archive is corrupt"

  # A dump that does not mention our core tables is not a usable dump.
  local found
  found="$(gzip -dc "$file" | grep -c -E 'CREATE TABLE (public\.)?(laundry_credit_txns|laundry_vend_commands)' || true)"
  [[ "$found" -ge 2 ]] || die "Dump is readable but does not contain the laundry ledger tables"

  ok "archive intact and contains the ledger tables"
}

cmd_list() {
  say "Backups in $BACKUP_DIR"
  ls -lh "$BACKUP_DIR"/db-*.sql.gz 2>/dev/null || echo "    none"
}

cmd_restore() {
  local file="${1:-}"
  [[ -f "$file" ]] || die "Usage: backup.sh restore <file.sql.gz>"
  running || die "$DB_CONTAINER is not running."

  cmd_verify "$file"

  cat <<EOF

  ┌──────────────────────────────────────────────────────────────┐
  │  THIS REPLACES THE CURRENT DATABASE                          │
  │                                                              │
  │  All laundry credit balances, payments and vend history will  │
  │  be replaced by the contents of this backup. Any transaction  │
  │  since it was taken will be LOST.                            │
  └──────────────────────────────────────────────────────────────┘

  File: $file

EOF
  read -r -p "  Type RESTORE to continue: " confirm
  [[ "$confirm" == "RESTORE" ]] || die "Aborted."

  # Safety net: capture current state before overwriting it.
  say "Taking a pre-restore snapshot first"
  local pre="$BACKUP_DIR/pre-restore-$(date +%Y%m%d-%H%M%S).sql.gz"
  mkdir -p "$BACKUP_DIR"
  docker exec "$DB_CONTAINER" pg_dump -U "$DB_USER" --clean --if-exists "$DB_NAME" | gzip > "$pre"
  ok "$(basename "$pre")"

  say "Stopping the backend so nothing writes during the restore"
  docker compose --env-file "$ENV_FILE" -f "$REPO_ROOT/deploy/docker-compose.site.yml" \
    stop backend >/dev/null 2>&1 || true

  say "Restoring"
  if gzip -dc "$file" | docker exec -i "$DB_CONTAINER" psql -U "$DB_USER" -d "$DB_NAME" -v ON_ERROR_STOP=1 >/dev/null; then
    ok "database restored"
  else
    warn "restore reported errors - review before trusting this database"
    warn "pre-restore snapshot: $pre"
  fi

  say "Starting the backend"
  docker compose --env-file "$ENV_FILE" -f "$REPO_ROOT/deploy/docker-compose.site.yml" \
    start backend >/dev/null

  say "Done"
  echo "  Check: curl -s http://localhost:${HTTP_PORT:-80}/health"
  echo "  Pre-restore snapshot kept at: $pre"
}

cmd_install_cron() {
  say "Installing a nightly backup at 02:30"
  local line="30 2 * * * cd $REPO_ROOT && ./deploy/backup.sh backup >> $REPO_ROOT/backups/backup.log 2>&1"

  if crontab -l 2>/dev/null | grep -qF "deploy/backup.sh backup"; then
    ok "cron entry already present"
  else
    (crontab -l 2>/dev/null; echo "$line") | crontab -
    ok "installed: $line"
  fi
}

case "${1:-}" in
  backup)  shift; cmd_backup "${1:-}" ;;
  restore) shift; cmd_restore "${1:-}" ;;
  verify)  shift; cmd_verify "${1:-}" ;;
  list)    cmd_list ;;
  cron)    cmd_install_cron ;;
  *)
    sed -n '3,16p' "$0" | sed 's/^# \{0,1\}//'
    exit 1
    ;;
esac
