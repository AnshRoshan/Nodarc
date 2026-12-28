#!/bin/sh
# Boot an operator-reviewed local image in an isolated Docker container.
set -eu
# Never pass a caller's bootstrap password to Docker, including discovery and cleanup.
unset ADMIN_PASSWORD

fail() { printf '%s\n' "$1" >&2; exit 1; }
[ "$#" -le 1 ] || fail 'Usage: sh scripts/smoke-local-image.sh [EXPECTED_IMAGE_ID] (tests the local nodarc:local image only)'
is_image_id() {
  hex=${1#sha256:}
  case "$hex" in ''|*[!0123456789abcdef]*) return 1;; esac
  [ "${#hex}" -eq 64 ] && [ "$hex" != "$1" ]
}
expected=${1:-}
if [ "$#" -eq 1 ] && ! is_image_id "$expected"; then
  fail 'Expected a complete reviewed sha256 image ID.'
fi
# Refuse known remote contexts before creating or inspecting any containers.
# Docker gives an explicit context precedence over DOCKER_HOST.
if [ -n "${DOCKER_HOST:-}" ] && [ -z "${DOCKER_CONTEXT:-}" ]; then
  endpoint=$DOCKER_HOST
else
  context=$(docker context show)
  endpoint=$(docker context inspect --format '{{.Endpoints.docker.Host}}' "$context")
fi
case "$endpoint" in unix:///*) :;; *) fail 'Select a local Unix-socket Docker endpoint before running this check.';; esac
# Commit to this checked endpoint for every operation (including cleanup).
# In particular, a concurrent change of the active Docker context must not
# redirect this probe or its cleanup. Clear conflicting environment overrides.
local_docker() (
  unset DOCKER_CONTEXT DOCKER_HOST
  docker --host "$endpoint" "$@"
)
# Resolve once so a concurrent retag cannot change the image under test.
image=$(local_docker image inspect --format '{{.Id}}' nodarc:local) ||
  fail 'Build or load the reviewed nodarc:local image before running this check.'
is_image_id "$image" || fail 'Expected a local image ID.'
# A previous failed build or a different image load may have left this tag
# pointing to an older image. An explicit expected ID must match before any
# container is created or bootstrap credentials are generated.
[ -z "$expected" ] || [ "$expected" = "$image" ] ||
  fail 'The local nodarc:local image does not match the reviewed image ID.'

container=
cleanup() {
  rc=$?
  trap - EXIT
  if [ -n "$container" ] && ! local_docker rm -f -v "$container" >/dev/null; then
    printf 'Cleanup failed. Remove only this smoke container: %s\n' "$container" >&2
    rc=1
  fi
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

# Test both entrypoint branches sequentially. Each gets a fresh disposable
# password; neither sees any real host mount or publishes a port. Only direct
# mode needs an anonymous /data volume, removed by rm -v.
create_fixture() (
  ADMIN_PASSWORD=$(od -An -N 24 -tx1 /dev/urandom | tr -d '[:space:]')
  [ "${#ADMIN_PASSWORD}" -eq 48 ] || fail 'Could not generate disposable bootstrap credentials.'
  export ADMIN_PASSWORD
  local_docker create --pull=never --network none \
    -e ADMIN_PASSWORD -e ADMIN_USERNAME=nodarc-smoke "$@" "$image"
)

for mode in caddy direct; do
  case "$mode" in
    caddy)
      # Explicit HTTP disables Caddy's automatic TLS/certificate issuance.
      created=$(create_fixture -e DOMAIN=http://127.0.0.1:8080)
      probe='test -s /data/authpad.db; sh /usr/local/share/nodarc/check-readiness.sh; wget -q -T 2 -O - http://127.0.0.1:8080/ | grep -Fq "id=\"root\""'
      ;;
    direct)
      # No DOMAIN, --init, entrypoint override, published port or named volume.
      created=$(create_fixture --volume /data)
      probe='test "$(cat /proc/1/comm)" = tini
        test -s /usr/local/share/licenses/nodarc/LICENSE
        test -s /app/dist/licenses/sheetjs-0.20.3-LICENSE.txt
        test -s /app/dist/licenses/sheetjs-0.20.3-attribution.txt
        test -s /data/authpad.db
        test "$(wget -q -T 2 -O - http://127.0.0.1:3030/api/ready)" = ready
        sh /usr/local/share/nodarc/check-readiness.sh
        wget -q -T 2 -O - http://127.0.0.1:3030/ | grep -Fq "id=\"root\""'
      ;;
  esac
  # Never use an unverified ID as a cleanup target.
  case "$created" in ''|*[!0123456789abcdef]*) fail 'Docker did not return a valid new container ID.';; esac
  [ "${#created}" -eq 64 ] || fail 'Docker did not return a valid new container ID.'
  container=$created
  local_docker start "$container" >/dev/null
  attempt=0
  while :; do
    [ "$(local_docker inspect --format '{{.State.Running}}' "$container")" = true ] ||
      fail "The isolated Nodarc $mode container stopped before its probe passed."
    if local_docker exec "$container" /bin/sh -ec "$probe" 2>/dev/null; then
      break
    fi
    attempt=$((attempt + 1))
    [ "$attempt" -lt 30 ] || fail "The isolated Nodarc $mode startup probe did not pass."
    sleep 1
  done

  # #76's supervisor maps TERM to 143; Tini reports the child's TERM status.
  # Reject timeout/SIGKILL (137). Neither check establishes graceful flushing.
  local_docker stop -t 12 "$container" >/dev/null
  [ "$(local_docker inspect --format '{{.State.ExitCode}}' "$container")" = 143 ] ||
    fail "The isolated Nodarc $mode container did not finish its expected TERM shutdown."
  local_docker rm -v "$container" >/dev/null
  container=
done
printf 'Passed: %s served the signed-out app through Caddy and directly on 3030. Both modes passed the image read-readiness probe; direct mode also verified Tini as PID 1. Both exited with expected TERM status 143. No graceful child shutdown, TLS, external networking or existing data was verified.\n' "$image"
