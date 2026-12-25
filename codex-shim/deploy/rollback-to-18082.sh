#!/usr/bin/env bash
set -euo pipefail
if [ -z "${NEWAPI_ADMIN_TOKEN:-}" ]; then
  echo "NEWAPI_ADMIN_TOKEN env is required" >&2
  exit 2
fi
exec /usr/bin/python3 /opt/codex-egress-shim/switch_channel.py rollback
