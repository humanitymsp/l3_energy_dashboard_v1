#!/usr/bin/env bash
#
# Guided first-time setup for a per-property site server.
#
# Idempotent: safe to re-run. It will not overwrite an existing deploy/.env,
# existing MQTT credentials, or existing certificates.
#
# What it does:
#   1. checks prerequisites (docker, compose)
#   2. creates deploy/.env from the template, generating any missing secrets
#   3. generates the Mosquitto password file and a self-signed CA + server cert
#   4. builds and starts the stack
#   5. waits for health, then prints what to do next
#
# Usage:
#   ./deploy/install-site.sh
#   ./deploy/install-site.sh --provision SABIN 16   # also turn up a laundry site
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEPLOY_DIR="$REPO_ROOT/deploy"
CONFIG_DIR="$REPO_ROOT/config"
ENV_FILE="$DEPLOY_DIR/.env"
COMPOSE_FILE="$DEPLOY_DIR/docker-compose.site.yml"
CERT_DIR="$CONFIG_DIR/certs"

PROVISION_SITE=""
PROVISION_STACKS="16"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --provision)
      PROVISION_SITE="${2:-}"
      PROVISION_STACKS="${3:-16}"
      shift 3 || shift $#
      ;;
    -h|--help)
      sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

say()  { printf '\n\033[1;36m==> %s\033[0m\n' "$1"; }
ok()   { printf '    \033[0;32m✓\033[0m %s\n' "$1"; }
warn() { printf '    \033[0;33m!\033[0m %s\n' "$1"; }
die()  { printf '\n\033[0;31mERROR: %s\033[0m\n' "$1" >&2; exit 1; }

# A URL-safe secret. openssl is present on any host that can run docker.
gen_secret() { openssl rand -base64 32 | tr -d '/+=' | cut -c1-32; }

# ---- 1. prerequisites ------------------------------------------------------
say "Checking prerequisites"

command -v docker >/dev/null 2>&1 || die "docker is not installed. See https://docs.docker.com/engine/install/"
docker compose version >/dev/null 2>&1 || die "'docker compose' (v2) is required. Update Docker."
command -v openssl >/dev/null 2>&1 || die "openssl is required to generate credentials and certs."
docker info >/dev/null 2>&1 || die "Cannot talk to the Docker daemon. Is it running, and is your user in the 'docker' group?"

ok "docker $(docker version --format '{{.Server.Version}}')"
ok "compose $(docker compose version --short)"

# ---- 2. environment --------------------------------------------------------
say "Preparing $ENV_FILE"

if [[ -f "$ENV_FILE" ]]; then
  ok "deploy/.env already exists - leaving it alone"
else
  cp "$DEPLOY_DIR/.env.site.example" "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  ok "created from .env.site.example"
fi

# Fill in any secret that is present-but-empty. Never overwrites a real value.
fill_secret() {
  local key="$1"
  local current
  current="$(grep -E "^${key}=" "$ENV_FILE" | head -1 | cut -d= -f2- || true)"
  if [[ -z "$current" ]]; then
    local value
    value="$(gen_secret)"
    # Portable in-place edit (BSD and GNU sed differ on -i).
    sed "s|^${key}=.*|${key}=${value}|" "$ENV_FILE" > "$ENV_FILE.tmp" && mv "$ENV_FILE.tmp" "$ENV_FILE"
    ok "generated $key"
  else
    ok "$key already set"
  fi
}

fill_secret DB_PASSWORD
fill_secret MQTT_PASSWORD
fill_secret LAUNDRY_API_KEY

chmod 600 "$ENV_FILE"

# Validate BEFORE sourcing. `source` executes the file, so a malformed line
# produces a bash error that names a word from the value rather than the
# problem - e.g. "Community: command not found" for an unquoted site name.
# These two checks turn that into something an operator can act on.
if grep -qP '\r' "$ENV_FILE" 2>/dev/null || tr -cd '\r' < "$ENV_FILE" | grep -q .; then
  warn "deploy/.env contains Windows line endings (CR), which bash cannot source."
  tr -d '\r' < "$ENV_FILE" > "$ENV_FILE.tmp" && mv "$ENV_FILE.tmp" "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  ok "stripped carriage returns from deploy/.env"
fi

UNQUOTED="$(grep -nE '^[A-Za-z_][A-Za-z0-9_]*=[^"'"'"']*[[:space:]]' "$ENV_FILE" || true)"
if [[ -n "$UNQUOTED" ]]; then
  printf '\n'
  warn "These values contain spaces but are not quoted. Sourcing them would run"
  warn "part of the value as a command:"
  printf '%s\n' "$UNQUOTED" | sed 's/^/       /'
  die "Wrap each value in double quotes, e.g. NAME=\"Some Value\", then re-run."
fi

# shellcheck disable=SC1090
set -a; source "$ENV_FILE"; set +a

[[ -n "${FLEET_SITE_ID:-}" ]] || die "FLEET_SITE_ID must be set in deploy/.env"

# ---- 3. MQTT credentials + TLS --------------------------------------------
say "Configuring the MQTT broker"

PASSWD_FILE="$CONFIG_DIR/mosquitto_passwd"
if [[ -f "$PASSWD_FILE" ]]; then
  ok "mosquitto_passwd exists - leaving it alone"
else
  # mosquitto_passwd lives in the broker image, so no host install is needed.
  docker run --rm -v "$CONFIG_DIR:/work" eclipse-mosquitto:2 \
    mosquitto_passwd -c -b /work/mosquitto_passwd "${MQTT_USERNAME:-sabin}" "$MQTT_PASSWORD"
  ok "created mosquitto_passwd for user '${MQTT_USERNAME:-sabin}'"
fi

mkdir -p "$CERT_DIR"
if [[ -f "$CERT_DIR/server.crt" ]]; then
  ok "TLS certificates exist - leaving them alone"
else
  warn "generating a SELF-SIGNED CA - fine for LAN use and testing"
  warn "for a public-facing deployment install a real certificate instead"

  openssl req -new -x509 -days 3650 -extensions v3_ca -nodes \
    -subj "/CN=Sabin Laundry CA/O=Sabin Community Development" \
    -keyout "$CERT_DIR/ca.key" -out "$CERT_DIR/ca.crt" 2>/dev/null

  openssl req -new -nodes \
    -subj "/CN=mqtt/O=Sabin Community Development" \
    -keyout "$CERT_DIR/server.key" -out "$CERT_DIR/server.csr" 2>/dev/null

  openssl x509 -req -in "$CERT_DIR/server.csr" -days 3650 \
    -CA "$CERT_DIR/ca.crt" -CAkey "$CERT_DIR/ca.key" -CAcreateserial \
    -out "$CERT_DIR/server.crt" 2>/dev/null

  rm -f "$CERT_DIR/server.csr"
  ok "generated ca.crt, server.crt, server.key for MQTT (valid 10 years)"
fi

# Web tier certificate, used when TLS_ENABLED=true.
if [[ -f "$CERT_DIR/web.crt" ]]; then
  ok "web TLS certificate exists - leaving it alone"
else
  WEB_CN="${LAUNDRY_QR_BASE_URL#*://}"
  WEB_CN="${WEB_CN%%/*}"
  WEB_CN="${WEB_CN%%:*}"
  [[ -n "$WEB_CN" ]] || WEB_CN="laundry.local"

  openssl req -new -nodes \
    -subj "/CN=${WEB_CN}/O=${FLEET_SITE_NAME:-Sabin}" \
    -keyout "$CERT_DIR/web.key" -out "$CERT_DIR/web.csr" 2>/dev/null

  openssl x509 -req -in "$CERT_DIR/web.csr" -days 825 \
    -CA "$CERT_DIR/ca.crt" -CAkey "$CERT_DIR/ca.key" -CAcreateserial \
    -extfile <(printf "subjectAltName=DNS:%s,IP:127.0.0.1" "$WEB_CN") \
    -out "$CERT_DIR/web.crt" 2>/dev/null

  rm -f "$CERT_DIR/web.csr"
  ok "generated web.crt / web.key for CN=${WEB_CN}"
  warn "SELF-SIGNED: residents' phones will show a security warning on the"
  warn "payment page. Replace with a real CA certificate before taking payments"
  warn "- see docs/SITE_DEPLOYMENT.md 'Certificates'."
fi

# Containers run unprivileged and must be able to read these.
chmod 644 "$CERT_DIR"/*.crt
chmod 640 "$CERT_DIR"/*.key

# Mosquitto drops privileges to uid 1883 after starting, so anything it reads
# must be owned by that uid - not by root (which mosquitto_passwd produces,
# since it runs in a root container) and not by the installing user.
#
# Getting this wrong fails in a confusing way: the broker logs
# "Unable to open pwfile" and exits, the container restart-loops, and the
# platform looks healthy because the backend and database are fine. Vending
# is dead, but nothing says so.
MOSQUITTO_UID=1883
for file in "$PASSWD_FILE" "$CERT_DIR/ca.crt" "$CERT_DIR/server.crt" "$CERT_DIR/server.key"; do
  [[ -f "$file" ]] || continue
  if chown "$MOSQUITTO_UID:$MOSQUITTO_UID" "$file" 2>/dev/null; then
    continue
  fi
  # Not running as root; ask for it rather than leaving a broken broker.
  sudo chown "$MOSQUITTO_UID:$MOSQUITTO_UID" "$file" \
    || warn "Could not chown $file to uid $MOSQUITTO_UID - the broker may fail to start"
done
chmod 600 "$PASSWD_FILE" 2>/dev/null || true
[[ -f "$CERT_DIR/server.key" ]] && chmod 600 "$CERT_DIR/server.key"
ok "broker credentials owned by uid $MOSQUITTO_UID (mosquitto)"

# ---- 4. build and start ----------------------------------------------------
say "Building images (first run takes a few minutes)"
docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" build
ok "images built"

say "Starting the stack"
docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" up -d
ok "containers started"

# ---- 4a. verify the schema actually built ----------------------------------
#
# schema.sql runs from docker-entrypoint-initdb.d, and that only happens once,
# on an EMPTY data directory. If a statement fails partway through, PostgreSQL
# keeps whatever was created, exits, and on the next start reports
# "Skipping initialization" - so the database is permanently half-built and the
# only symptom is an unhealthy container with no obvious cause.
#
# Checking the table count here turns that into a clear, actionable error.
say "Verifying the database schema"

EXPECTED_TABLES=30
SCHEMA_OK=false

for attempt in $(seq 1 30); do
  TABLE_COUNT="$(docker exec "${DB_CONTAINER:-sabin-db}" psql -U "${DB_USER:-postgres}" \
    -d "${DB_NAME:-energy_dashboard}" -tAc \
    "SELECT count(*) FROM information_schema.tables WHERE table_schema='public'" 2>/dev/null || echo 0)"

  if [[ "${TABLE_COUNT:-0}" -ge "$EXPECTED_TABLES" ]]; then
    ok "$TABLE_COUNT tables present"
    SCHEMA_OK=true
    break
  fi
  sleep 2
done

if [[ "$SCHEMA_OK" != true ]]; then
  printf '\n'
  warn "The database has only ${TABLE_COUNT:-0} tables; expected at least $EXPECTED_TABLES."
  warn "schema.sql failed partway through initialisation. Because initdb scripts"
  warn "only run on an empty data directory, this cannot be repaired in place."
  printf '\n'
  warn "The failing statement is in the PostgreSQL log:"
  docker logs "${DB_CONTAINER:-sabin-db}" 2>&1 | grep -iE "error|fatal" | head -5 | sed 's/^/       /'
  printf '\n'
  die "Fix schema.sql, then re-create the database:
     docker compose --env-file deploy/.env -f deploy/docker-compose.site.yml down -v
     ./deploy/install-site.sh

   Note: -v DELETES the database volume. Safe on a new install, never on a live site."
fi

# ---- 4b. verify the broker is actually serving -----------------------------
#
# Without this the install reports success while the broker restart-loops: the
# database and backend are healthy, the dashboard loads, and the only thing
# that does not work is the one thing the property is paid for. Controllers
# cannot connect, so no machine can ever be vended.
say "Verifying the MQTT broker"

BROKER_OK=false
for attempt in $(seq 1 20); do
  STATE="$(docker inspect --format '{{.State.Status}}' sabin-mqtt 2>/dev/null || echo missing)"
  RESTARTS="$(docker inspect --format '{{.RestartCount}}' sabin-mqtt 2>/dev/null || echo 0)"

  if [[ "$STATE" == "running" && "${RESTARTS:-0}" -lt 3 ]]; then
    # Running is not the same as serving. Prove it accepts a connection.
    if docker exec sabin-mqtt mosquitto_sub -h 127.0.0.1 -p 1883 \
         -t '$SYS/broker/uptime' -C 1 -W 3 >/dev/null 2>&1; then
      ok "broker accepting connections"
      BROKER_OK=true
      break
    fi
  fi
  sleep 3
done

if [[ "$BROKER_OK" != true ]]; then
  printf '\n'
  warn "The MQTT broker is not serving (state: ${STATE:-unknown}, restarts: ${RESTARTS:-0})."
  warn "Controllers cannot connect, so no machine can be vended."
  printf '\n'
  docker logs sabin-mqtt 2>&1 | grep -iE "error|unable|denied|terminating" | tail -5 | sed 's/^/       /'
  printf '\n'
  warn "Most common cause: config/mosquitto_passwd or the TLS key is not readable"
  warn "by uid 1883, which mosquitto drops to after starting. Check with:"
  warn "  ls -ln config/mosquitto_passwd config/certs/"
  printf '\n'
fi

# ---- 5. wait for health ----------------------------------------------------
say "Waiting for the backend to become healthy"

HTTP_PORT="${HTTP_PORT:-80}"
HEALTH_URL="http://localhost:${HTTP_PORT}/health"

for attempt in $(seq 1 60); do
  if curl -fsS -m 3 "$HEALTH_URL" >/dev/null 2>&1; then
    STATUS="$(curl -fsS -m 3 "$HEALTH_URL")"
    if echo "$STATUS" | grep -q '"database":"connected"'; then
      ok "backend healthy: $STATUS"
      break
    fi
  fi
  if [[ $attempt -eq 60 ]]; then
    echo
    warn "Backend did not become healthy in time. Recent logs:"
    docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" logs --tail=40 backend
    die "Investigate with: docker compose --env-file deploy/.env -f deploy/docker-compose.site.yml logs -f"
  fi
  sleep 2
done

# ---- 6. optional laundry provisioning -------------------------------------
if [[ -n "$PROVISION_SITE" ]]; then
  say "Provisioning laundry site '$PROVISION_SITE' ($PROVISION_STACKS stacked units)"

  RESPONSE="$(curl -fsS -X POST "http://localhost:${HTTP_PORT}/api/laundry/provision" \
    -H 'content-type: application/json' \
    -H "x-api-key: ${LAUNDRY_API_KEY}" \
    -d "{
      \"template_id\": \"sabin-standard\",
      \"site_code\": \"${PROVISION_SITE}\",
      \"property_id\": \"${FLEET_SITE_PROPERTY_ID:-PROP-${PROVISION_SITE}}\",
      \"property_name\": \"${FLEET_SITE_NAME:-${PROVISION_SITE}}\",
      \"stack_count\": ${PROVISION_STACKS},
      \"qr_base_url\": \"${LAUNDRY_QR_BASE_URL}\"
    }" 2>&1)" || die "Provisioning failed: $RESPONSE"

  ok "provisioned - review the channel map in the dashboard before wiring"
fi

# ---- done ------------------------------------------------------------------
say "Site server is up"

cat <<EOF

  Dashboard      http://$(hostname -I 2>/dev/null | awk '{print $1}' || echo localhost):${HTTP_PORT}/
  Laundry ops    .../laundry
  MQTT (TLS)     mqtts://<this-server-lan-ip>:8883   user '${MQTT_USERNAME:-sabin}'
  CA for devices config/certs/ca.crt

  Secrets are in deploy/.env (chmod 600). Back it up somewhere safe -
  LAUNDRY_API_KEY and MQTT_PASSWORD cannot be recovered from the containers.

  Next steps
    1. Point the controllers at mqtts://<lan-ip>:8883 and install ca.crt on them.
    2. In the dashboard, claim each controller and assign relay/input channels.
    3. Verify the channel map against the real wiring, then mark it provisioned.
       Vends are refused until that is done.
    4. Set LAUNDRY_PAYMENT_PROVIDER to a real provider before taking payments.

  Useful commands
    docker compose --env-file deploy/.env -f deploy/docker-compose.site.yml ps
    docker compose --env-file deploy/.env -f deploy/docker-compose.site.yml logs -f backend
    docker compose --env-file deploy/.env -f deploy/docker-compose.site.yml down

EOF
