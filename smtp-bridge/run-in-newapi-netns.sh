#!/usr/bin/env bash
# Run bridge.py inside the new-api container's network namespace so that
# 127.0.0.1:1025 is reachable by New API's smtp.PlainAuth ("localhost").
set -euo pipefail

PID="$(docker inspect -f '{{.State.Pid}}' new-api)"
if [[ -z "$PID" || "$PID" == "0" ]]; then
  echo "new-api container is not running (pid=${PID:-empty})" >&2
  exit 1
fi

exec nsenter -t "$PID" -n --preserve-credentials /usr/bin/python3 /opt/smtp-bridge/bridge.py
