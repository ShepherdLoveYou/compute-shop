#!/usr/bin/env bash
# Open an SSH local port-forward so the owner can open the Sub2API admin console
# at http://localhost:18080 (admin paths are intentionally NOT exposed publicly).
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
OCI_DIR="$ROOT/sub2api-oci"
KEY="${OCI_DIR}/ssh/sub2api.key"
IP="$(cat "${OCI_DIR}/public-ip.txt" | tr -d '\r\n')"
PORT="${ADMIN_LOCAL_PORT:-18080}"

if [[ ! -f "$KEY" ]]; then
  echo "SSH key not found: $KEY" >&2
  exit 1
fi

echo "============================================================"
echo " Admin console: http://localhost:${PORT}"
if [[ -f "${OCI_DIR}/prod/ADMIN-CREDENTIALS.txt" ]]; then
  cat "${OCI_DIR}/prod/ADMIN-CREDENTIALS.txt"
fi
echo " Keep this window open while using the admin console. Ctrl+C to stop."
echo "============================================================"
exec ssh -i "$KEY" -N -L "${PORT}:127.0.0.1:8080" \
  -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -o ExitOnForwardFailure=yes \
  "ubuntu@${IP}"
