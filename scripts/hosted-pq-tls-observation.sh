#!/usr/bin/env bash
# Report an optional observation, never replace the required image smoke.
set -euo pipefail

report() {
  printf '%s\n' "$1"
  printf '%s\n' "$1" >> "$GITHUB_STEP_SUMMARY"
}

unobserved() {
  printf '::warning title=Optional embedded TLS diagnostic::%s\n' "$1"
  report "No complete hybrid TLS diagnostic pass. $1 This is not evidence of support or lack of support."
  exit 0
}

report '## Optional embedded TLS diagnostic (not a release gate)'
if [[ $# -ne 1 || ! ${1:-} =~ ^sha256:[0-9a-f]{64}$ ]]; then
  unobserved 'The exact local image ID was not supplied.'
fi
image=$1
report "Reviewed local image: $image"
if [[ -z "${RUNNER_TOOL_CACHE:-}" ]] || ! command -v timeout >/dev/null; then
  unobserved 'Runner tool cache or bounded execution unavailable.'
fi

# Use only an already-installed runner compiler, without toolchain or module
# downloads. Do not infer support from its presence or from Caddy's version.
export GOTOOLCHAIN=local GOPROXY=off GOSUMDB=off GOENV=off GOWORK=off
selected_go=
for cached_go in "$RUNNER_TOOL_CACHE"/go/*/x64/bin/go; do
  [[ -x "$cached_go" ]] || continue
  if version=$(timeout --kill-after=1s 5s "$cached_go" version) &&
    [[ "$version" =~ ^go[[:space:]]version[[:space:]]go1\.([0-9]+)\.[0-9]+[[:space:]]linux/amd64$ ]] &&
    (( 10#${BASH_REMATCH[1]} >= 25 )); then
    selected_go=$cached_go
    break
  fi
done
if [[ -z "$selected_go" ]]; then
  unobserved 'No compatible cached Go 1.25+ Linux/amd64 compiler found.'
fi
printf 'Using cached compiler %s (%s)\n' "$selected_go" "$version"

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
if GO="$selected_go" timeout --kill-after=10s 150s sh "$script_dir/isolated-pq-tls-smoke.sh" "$image"; then
  report 'Full isolated fixture passed: TLS 1.3 hybrid-only and mixed offers negotiated X25519MLKEM768, and classical-only negotiated X25519. This is embedded key-agreement evidence, not post-quantum authentication, E2EE, or public production TLS.'
else
  status=$?
  unobserved "The isolated fixture exited $status; see its raw step log."
fi
