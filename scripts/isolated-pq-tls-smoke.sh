#!/bin/sh
# Optional diagnostic only. No pulls, port publications, external ACME or real data.
set -eu
unset ADMIN_PASSWORD
fail() { printf '%s\n' "$1" >&2; exit 1; }

[ "$#" -eq 1 ] || fail 'Usage: sh scripts/isolated-pq-tls-smoke.sh REVIEWED_LOCAL_IMAGE_ID'
image=$1
hex=${image#sha256:}
case "$hex" in ''|*[!0123456789abcdef]*) fail 'Expected a complete reviewed local image ID.';; esac
[ "$hex" != "$image" ] && [ "${#hex}" -eq 64 ] || fail 'Expected a complete reviewed local image ID.'
# Pin the local endpoint before touching Docker; never inherit a remote daemon.
if [ -n "${DOCKER_HOST:-}" ] && [ -z "${DOCKER_CONTEXT:-}" ]; then
  endpoint=$DOCKER_HOST
else
  context=$(docker context show)
  endpoint=$(docker context inspect --format '{{.Endpoints.docker.Host}}' "$context")
fi
case "$endpoint" in unix:///*) :;; *) fail 'Select a local Unix-socket Docker endpoint.';; esac
local_docker() (
  unset DOCKER_HOST DOCKER_CONTEXT
  docker --host "$endpoint" "$@"
)
[ "$(local_docker image inspect --format '{{.Id}} {{.Os}}/{{.Architecture}}' "$image")" = "$image linux/amd64" ] ||
  fail 'The supplied image must exist locally and match linux/amd64.'
command -v openssl >/dev/null || fail 'OpenSSL is required for synthetic certificates.'
go=${GO:-go}
command -v "$go" >/dev/null || fail 'Go 1.25+ compiler is required.'
script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
umask 077
outer=$(mktemp -d /tmp/cortex-pq-tls.XXXXXXXX)
container=
cleanup() {
  status=$?
  trap - EXIT
  if [ -n "$container" ] && ! local_docker rm -f -v "$container" >/dev/null; then
    printf 'Remove only the failed synthetic fixture container: %s\n' "$container" >&2
    status=1
  fi
  rm -rf -- "$outer"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
fixture=$outer/fixture
mkdir "$fixture" "$outer/gocache"
# The containing host directory stays 0700. Only its fixture subdirectory is
# mounted read-only and contains the disposable server key, not the CA key.
chmod 755 "$fixture"
(cd "$script_dir/pq-tls-probe" && \
  CGO_ENABLED=0 GOOS=linux GOARCH=amd64 GO111MODULE=on GOPROXY=off GOSUMDB=off GOTOOLCHAIN=local \
    GOCACHE="$outer/gocache" "$go" build -trimpath -o "$fixture/probe" .)
chmod 755 "$fixture/probe"
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1 \
  -subj '/CN=isolated fixture CA' -addext 'basicConstraints=critical,CA:TRUE' \
  -addext 'keyUsage=critical,keyCertSign,cRLSign' \
  -keyout "$outer/ca.key" -out "$fixture/ca.pem" >/dev/null 2>&1
openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
  -subj '/CN=localhost' -keyout "$fixture/leaf.key" -out "$outer/leaf.csr" >/dev/null 2>&1
cat > "$outer/leaf.ext" <<'EXT'
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
extendedKeyUsage=serverAuth
subjectAltName=DNS:localhost,IP:127.0.0.1
EXT
openssl x509 -req -days 1 -in "$outer/leaf.csr" -CA "$fixture/ca.pem" -CAkey "$outer/ca.key" \
  -CAcreateserial -CAserial "$outer/ca.srl" -extfile "$outer/leaf.ext" -out "$fixture/leaf.pem" >/dev/null 2>&1
# Exercise the real embedded entrypoint and Caddy binary with a fixture-only
# certificate override. Do not set curves/protocols: observe Caddy defaults.
cat > "$fixture/Caddyfile" <<'CADDY'
{
  auto_https off
}
{$DOMAIN} {
  tls /fixture/leaf.pem /fixture/leaf.key
  encode gzip
  reverse_proxy {$CORTEX_UPSTREAM:127.0.0.1:3030}
}
CADDY
chmod 644 "$fixture/ca.pem" "$fixture/leaf.pem" "$fixture/leaf.key" "$fixture/Caddyfile"
created=$(
  ADMIN_PASSWORD=$(od -An -N24 -tx1 /dev/urandom | tr -d '[:space:]')
  [ "${#ADMIN_PASSWORD}" -eq 48 ] || fail 'Could not generate disposable credentials.'
  export ADMIN_PASSWORD
  local_docker create --pull=never --platform linux/amd64 --network none \
    --mount "type=bind,source=$fixture,target=/fixture,readonly" \
    --mount "type=bind,source=$fixture/Caddyfile,target=/etc/caddy/Caddyfile,readonly" \
    -e 'DOMAIN=https://localhost:8443' -e 'CORTEX_UPSTREAM=127.0.0.1:3030' \
    -e ADMIN_USERNAME=cortex-pq-fixture -e ADMIN_PASSWORD "$image"
)
case "$created" in ''|*[!0123456789abcdef]*) fail 'Docker did not return a fixture ID.';; esac
[ "${#created}" -eq 64 ] || fail 'Docker did not return a complete fixture ID.'
container=$created
local_docker start "$container" >/dev/null
# Keep only the last synthetic probe's result in the private fixture workspace.
# Map its known messages to fixed categories; never print arbitrary probe output,
# a response body, certificate input, backend logs or fixture key material.
ready_log=$outer/ready.log
describe_readiness_failure() {
  detail=$(head -c 512 "$ready_log")
  case "$detail" in
    'Missing synthetic fixture trust anchor.') category='fixture trust anchor';;
    'verified TLS handshake failed: dial tcp '*) category='TCP connection';;
    'verified TLS handshake failed: tls: failed to verify certificate:'*) category='certificate verification';;
    'verified TLS handshake failed:'*) category='verified TLS handshake';;
    'unexpected TLS version, resumption or verification state') category='TLS state verification';;
    'HTTPS app readiness did not return HTTP 200 ready') category='HTTPS readiness response';;
    *) category='unclassified probe or transport failure';;
  esac
  printf 'Last isolated readiness probe: %s (exit %s).\n' "$category" "$ready_status" >&2
  if local_docker exec "$container" sh /usr/local/share/nodarc/check-readiness.sh >/dev/null 2>&1; then
    printf '%s\n' 'Direct backend read-readiness observed in the fixture; this is not TLS evidence.' >&2
  else
    printf '%s\n' 'Direct backend read-readiness not observed in the fixture.' >&2
  fi
  version=$(local_docker exec "$container" caddy version 2>/dev/null |
    head -c 128 | LC_ALL=C awk 'NR == 1 && $1 ~ /^v[0-9]+\.[0-9]+\.[0-9]+$/ { print $1 }')
  printf 'Fixture Caddy version: %s\n' "${version:-unavailable}" >&2
}
attempt=0
while :; do
  [ "$(local_docker inspect --format '{{.State.Running}}' "$container")" = true ] ||
    fail 'Isolated embedded HTTPS fixture stopped before readiness.'
  if local_docker exec -e GODEBUG=tlsmlkem=1 "$container" /fixture/probe ready >"$ready_log" 2>&1; then
    break
  else
    ready_status=$?
  fi
  attempt=$((attempt+1))
  if [ "$attempt" -ge 15 ]; then
    describe_readiness_failure
    fail 'Verified TLS 1.3 readiness was not observed.'
  fi
  sleep 1
done
printf 'Reviewed local image: %s\n' "$image"
local_docker exec "$container" caddy version
local_docker exec -e GODEBUG=tlsmlkem=1 "$container" /fixture/probe check
local_docker stop -t 12 "$container" >/dev/null
[ "$(local_docker inspect --format '{{.State.ExitCode}}' "$container")" = 143 ] ||
  fail 'Fixture did not finish expected TERM shutdown.'
local_docker rm -v "$container" >/dev/null
container=
printf '%s\n' 'Isolated embedded TLS diagnostic passed. This is key-agreement evidence, not PQ authentication, end-to-end encryption, public certificate or production network evidence.'
