#!/bin/sh
# The browser fixture must never fall back to the caller's real network.
set -eu
: "${CORTEX_PEER_DEPS:?Set CORTEX_PEER_DEPS to the reviewed Playwright/esbuild installation}"
: "${PLAYWRIGHT_BROWSERS_PATH:?Set the local Chromium browser cache}"
[ "$(id -u)" -ne 0 ] || { echo 'Unsupported: run from an unprivileged account with local namespace support.' >&2; exit 1; }
parent_ns=$(readlink /proc/self/ns/net)
node_path=$(command -v node)
script=$(cd "$(dirname "$0")" && pwd)/direct-peer-browser-smoke.mjs
echo 'Preparing disposable isolated peer network (no external route)...'
# Both virtual endpoints live entirely inside the NEW namespace. Nothing is
# attached to the host, a bridge, proxy, host interface or default gateway.
# Only this preparation requires local root; Chromium runs as the invoking user.
sudo -n unshare --net -- sh -ec '
  ns=$(readlink /proc/self/ns/net)
  [ "$ns" != "$1" ]
  ip link set lo up
  ip link add cx-fixture-a type veth peer name cx-fixture-b
  ip addr add 192.0.2.1/30 dev cx-fixture-a
  ip addr add 192.0.2.2/30 dev cx-fixture-b
  ip link set cx-fixture-a up
  ip link set cx-fixture-b up
  [ -z "$(ip route show default)" ]
  [ -z "$(ip -6 route show default)" ]
  exec runuser -u "$2" -- env CORTEX_PEER_ISOLATED_NS="$ns" CORTEX_PEER_DEPS="$3" PLAYWRIGHT_BROWSERS_PATH="$4" "$5" "$6"
' sh "$parent_ns" "$(id -un)" "$CORTEX_PEER_DEPS" "$PLAYWRIGHT_BROWSERS_PATH" "$node_path" "$script" ||
  { echo 'FAIL/UNSUPPORTED: isolated fixture could not be verified; no network fallback attempted.' >&2; exit 1; }
