#!/usr/bin/env bash
# Ensure sub2api-smtp-bridge.service runs in the current sub2api container network namespace.
# After sub2api restarts, its netns inode changes and the bridge must re-enter it.
set -euo pipefail

CONTAINER_PID="$(docker inspect -f '{{.State.Pid}}' sub2api 2>/dev/null || echo 0)"
MAIN_PID="$(systemctl show -p MainPID --value sub2api-smtp-bridge.service 2>/dev/null || echo 0)"

if [[ -z "$CONTAINER_PID" || "$CONTAINER_PID" == "0" ]]; then
  echo "sub2api container is not running; skip bridge check"
  exit 0
fi

if [[ "$MAIN_PID" == "0" || ! -e "/proc/$MAIN_PID/ns/net" || ! -e "/proc/$CONTAINER_PID/ns/net" ]]; then
  echo "bridge MainPID=${MAIN_PID} is 0 or netns missing; restarting sub2api-smtp-bridge.service"
  systemctl restart sub2api-smtp-bridge.service
  exit 0
fi

BRIDGE_NS="$(readlink "/proc/$MAIN_PID/ns/net")"
CONTAINER_NS="$(readlink "/proc/$CONTAINER_PID/ns/net")"

if [[ "$BRIDGE_NS" != "$CONTAINER_NS" ]]; then
  echo "netns mismatch (bridge=$BRIDGE_NS, sub2api=$CONTAINER_NS); restarting sub2api-smtp-bridge.service"
  systemctl restart sub2api-smtp-bridge.service
fi
