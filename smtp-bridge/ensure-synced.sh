#!/usr/bin/env bash
# Ensure newapi-smtp-bridge.service runs in the current new-api container network namespace.
# Legacy Sub2API check is preserved in ensure-sub2api-synced.sh for rollback.
set -euo pipefail

CONTAINER_PID="$(docker inspect -f '{{.State.Pid}}' new-api 2>/dev/null || echo 0)"
MAIN_PID="$(systemctl show -p MainPID --value newapi-smtp-bridge.service 2>/dev/null || echo 0)"

if [[ -z "$CONTAINER_PID" || "$CONTAINER_PID" == "0" ]]; then
  echo "new-api container is not running; skip bridge check"
  exit 0
fi

if [[ "$MAIN_PID" == "0" || ! -e "/proc/$MAIN_PID/ns/net" || ! -e "/proc/$CONTAINER_PID/ns/net" ]]; then
  echo "bridge MainPID=${MAIN_PID} is 0 or netns missing; restarting newapi-smtp-bridge.service"
  systemctl restart newapi-smtp-bridge.service
  exit 0
fi

BRIDGE_NS="$(readlink "/proc/$MAIN_PID/ns/net")"
CONTAINER_NS="$(readlink "/proc/$CONTAINER_PID/ns/net")"

if [[ "$BRIDGE_NS" != "$CONTAINER_NS" ]]; then
  echo "netns mismatch (bridge=$BRIDGE_NS, new-api=$CONTAINER_NS); restarting newapi-smtp-bridge.service"
  systemctl restart newapi-smtp-bridge.service
fi
