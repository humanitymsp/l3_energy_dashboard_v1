#!/usr/bin/env bash
# Generate/append a hashed credential to config/mosquitto_passwd for the
# production Mosquitto profile (config/mosquitto.prod.conf).
#
# Usage: ./scripts/generate-mosquitto-password.sh <username> <password>
set -euo pipefail

USERNAME="${1:?Usage: $0 <username> <password>}"
PASSWORD="${2:?Usage: $0 <username> <password>}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONFIG_DIR="$SCRIPT_DIR/../config"
PASSWD_FILE="$CONFIG_DIR/mosquitto_passwd"

CREATE_FLAG="-b"
if [ ! -f "$PASSWD_FILE" ]; then
  CREATE_FLAG="-c -b"
fi

docker run --rm \
  -v "$CONFIG_DIR:/mosquitto/config" \
  eclipse-mosquitto:2 \
  mosquitto_passwd $CREATE_FLAG /mosquitto/config/mosquitto_passwd "$USERNAME" "$PASSWORD"

echo "Credential for '$USERNAME' written to $PASSWD_FILE"
