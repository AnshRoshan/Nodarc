#!/bin/sh
# Run on the Docker host, not inside the running Nodarc app.
# Offline full-volume snapshot for the default /data layout. Never stops a
# running team, pulls an image, copies a live DB, or overwrites a restore target.
set -eu

image=nodarc:local
usage() {
  printf '%s\n' 'Usage: sh scripts/volume-snapshot.sh backup EXISTING_VOLUME EXISTING_BACKUP_DIRECTORY' \
    '       sh scripts/volume-snapshot.sh backup-container STOPPED_CONTAINER EXISTING_BACKUP_DIRECTORY' \
    '       sh scripts/volume-snapshot.sh restore-new TRUSTED_ARCHIVE [LOCAL_IMAGE_ID]' >&2
  exit 2
}
fail() { printf '%s\n' "$1" >&2; exit 1; }

# As in the image smoke helper, resolve the operator's selected local endpoint
# once, then pin every operation to it. A concurrent context switch cannot
# redirect a later volume mount, image lookup, or restore allocation.
select_local_docker() {
  if [ -n "${DOCKER_HOST:-}" ] && [ -z "${DOCKER_CONTEXT:-}" ]; then
    endpoint=$DOCKER_HOST
  else
    context=$(docker context show)
    endpoint=$(docker context inspect --format '{{.Endpoints.docker.Host}}' "$context")
  fi
  case "$endpoint" in
    unix:///*) ;;
    *) fail 'Select a local Unix-socket Docker endpoint and run this helper on the Docker host.';;
  esac
}
local_docker() (
  unset DOCKER_CONTEXT DOCKER_HOST
  docker --host "$endpoint" "$@"
)

# The normal installation stores its 32-byte master key alongside the DB.
# A deployment using CORTEX_DATA_KEY has intentionally different provenance:
# acknowledge that explicitly without passing the secret to this helper.
key_source=${CORTEX_SNAPSHOT_KEY_SOURCE:-sidecar}
case "$key_source" in
  sidecar|external) ;;
  *) fail 'CORTEX_SNAPSHOT_KEY_SOURCE must be sidecar or external.';;
esac

# Run the same check in the read-only source and the fresh restored container.
# Only the explicit, non-secret key-source choice is passed as an argument.
layout_check=$(cat <<'CHECK_LAYOUT'
data=/data
check_layout() {
  if [ ! -f "$data/authpad.db" ] || [ -L "$data/authpad.db" ] || [ ! -s "$data/authpad.db" ]; then
    printf '%s\n' 'Expected a nonempty regular authpad.db in the default data layout.' >&2
    exit 1
  fi
  if [ "$1" = external ]; then
    printf '%s\n' 'External data key declared: preserve and supply the same CORTEX_DATA_KEY separately; this check cannot verify it.' >&2
    return
  fi
  key="$data/authpad.db.key"
  # The app writes 64 hex digits and also reads canonical padded base64.
  # Allow surrounding ASCII whitespace, reject oversized key files, and never
  # print or include the key bytes in command arguments.
  if [ ! -f "$key" ] || [ -L "$key" ] || [ ! -s "$key" ] ||
     ! [ "$(wc -c < "$key")" -le 4096 ] ||
     ! LC_ALL=C awk '
        { value = value $0 "\n" }
        END {
          gsub(/^[[:space:]]+|[[:space:]]+$/, "", value)
          if (length(value) == 64 && value ~ /^[[:xdigit:]]+$/) exit 0
          if (length(value) == 44 && value ~ /^[A-Za-z0-9+\/]+=$/ &&
              substr(value, 43, 1) ~ /[AEIMQUYcgkosw048]/) exit 0
          exit 1
        }' "$key"; then
    printf '%s\n' 'Default sidecar key is missing or invalid. Preserve the original key; declare an externally managed key only if the deployment actually used one.' >&2
    exit 1
  fi
}
CHECK_LAYOUT
)

valid_volume() {
  # Refuse commas, slashes, flags, and other mount-option injection.
  case "$1" in
    [a-zA-Z0-9]*) case "$1" in *[!a-zA-Z0-9_.-]*) return 1;; esac;;
    *) return 1;;
  esac
}

valid_image_id() {
  case "$1" in sha256:*) ;; *) return 1;; esac
  hex=${1#sha256:}
  case "$hex" in *[!0-9a-f]*) return 1;; esac
  [ "${#hex}" -eq 64 ]
}

# Resolve a moving local tag once. A backup-container or explicit restore
# already supplies an immutable image ID; require the daemon to agree.
pin_image() {
  resolved=$(local_docker image inspect --format '{{.Id}}' "$image") ||
    fail 'The reviewed local image is unavailable; this helper never pulls.'
  valid_image_id "$resolved" || fail 'Docker did not report a valid local image ID.'
  if valid_image_id "$image" && [ "$resolved" != "$image" ]; then
    fail 'The local image does not match the requested immutable image ID.'
  fi
  image=$resolved
}

case "${1:-}" in
  backup|backup-container)
    [ "$#" -eq 3 ] || usage
    valid_volume "$2" || fail 'Specify the exact existing container or data volume name.'
    select_local_docker
    if [ "$1" = backup-container ]; then
      # One inspect result binds the app status, storage configuration, image
      # and mount to the same container. Compute the layout and key-source
      # verdicts inside Docker's formatter: never output env entries, paths,
      # or credentials.
      # The image supplies SQLITE_URI; the server fallback is relative to /app.
      info=$(local_docker container inspect --format '
        {{- $db := false -}}{{- $ok := true -}}{{- $source := "sidecar" -}}
        {{- range .Config.Env -}}
          {{- $name := index (split . "=") 0 -}}
          {{- if eq $name "SQLITE_URI" -}}
            {{- if eq . "SQLITE_URI=sqlite:///data/authpad.db" -}}{{- $db = true -}}{{- else -}}{{- $ok = false -}}{{- end -}}
          {{- else if eq $name "CORTEX_DATA_KEY" -}}
            {{- $source = "external" -}}
          {{- else if eq $name "BLOB_DIR" -}}
            {{- if not (or (eq . "BLOB_DIR=/data/blobs") (eq . "BLOB_DIR=")) -}}{{- $ok = false -}}{{- end -}}
          {{- else if eq $name "CORTEX_ORG_DIR" -}}
            {{- if ne . "CORTEX_ORG_DIR=/data/orgs" -}}{{- $ok = false -}}{{- end -}}
          {{- end -}}
        {{- end -}}
        {{.State.Status}} {{if and $db $ok}}default{{else}}custom{{end}} {{$source}} {{.Image}} {{if eq (len .Mounts) 1}}{{range .Mounts}}{{if and (eq .Type "volume") (eq .Destination "/data")}}{{.Name}}{{end}}{{end}}{{end}}' "$2")
      case "$info" in
        "exited default sidecar "*) info=${info#exited default sidecar }; configured_key_source=sidecar;;
        "exited default external "*) info=${info#exited default external }; configured_key_source=external;;
        "exited "*) fail 'Container storage settings are unknown or non-default. Back up the actual control database, tenant databases and objects together; inspect the deployment configuration privately.';;
        *) fail 'Stop the Nodarc app container before using backup-container.';;
      esac
      # The app prefers an environment-supplied key even when a valid old
      # sidecar is present. Never accept a backup in the wrong key mode.
      if [ "$configured_key_source" = external ]; then
        [ "$key_source" = external ] || fail 'Container has CORTEX_DATA_KEY configured. Preserve its original key separately and use CORTEX_SNAPSHOT_KEY_SOURCE=external.'
      else
        [ "$key_source" = sidecar ] || fail 'Container has no configured CORTEX_DATA_KEY. Use the sidecar, not external mode.'
      fi
      image=${info%% *}
      valid_image_id "$image" || fail 'Docker did not report an exact local image ID.'
      volume=${info#* }
      valid_volume "$volume" || fail 'Expected exactly one named volume at /data. Back up custom layouts separately.'
    else
      volume=$2
    fi
    destination=$3
    valid_volume "$volume" || fail 'Specify the exact existing Docker data volume name.'
    [ -d "$destination" ] || fail 'Create a protected backup directory first.'
    # Canonical absolute directory avoids interpreting a caller path as an option.
    destination=$(cd -- "$destination" && pwd -P)
    local_docker volume inspect "$volume" >/dev/null
    pin_image
    running=$(local_docker ps --filter "volume=$volume" --format '{{.ID}}')
    [ -z "$running" ] || fail 'Stop all containers using the data volume before taking a snapshot.'
    # The operator must also ensure no other process/writer can modify the
    # volume until the command finishes. Never claim a live copy is consistent.
    umask 077
    work=$(mktemp -d "$destination/cortex-volume.XXXXXXXX")
    partial="$work/data.tar.gz.part"
    local_docker run --rm --pull=never --network none --user 0:0 \
      --mount "type=volume,src=$volume,dst=/data,readonly,volume-nocopy" \
      --entrypoint /bin/sh "$image" -ec "$layout_check"'
check_layout "$1"
tar -C "$data" -czf - .
' cortex-snapshot "$key_source" > "$partial"
    gzip -t "$partial"
    tar -tzf "$partial" >/dev/null
    # A writer might have restarted after the initial check. Catch writers
    # that are still running before publishing, but this is NOT a lock:
    # an operator must keep the volume quiescent throughout the snapshot.
    running=$(local_docker ps --filter "volume=$volume" --format '{{.ID}}')
    [ -z "$running" ] || fail 'A container started using the data volume during the snapshot; discard the partial archive and stop all writers.'
    # Human-readable provenance for either backup mode, not an instruction
    # to pull or trust an image. Restore uses it only when explicitly supplied.
    printf '%s\n' "$image" > "$work/image-id"
    final="$work/data.tar.gz"
    mv "$partial" "$final"
    printf '%s\n' "$final"
    ;;
  restore-new)
    [ "$#" -eq 2 ] || [ "$#" -eq 3 ] || usage
    if [ "$#" -eq 3 ]; then
      valid_image_id "$3" || fail 'Supply an exact local sha256 image ID, not a tag or registry digest reference.'
      image=$3
    fi
    archive=$2
    # A failed backup can leave a complete tar/gzip stream under the
    # unpublished .part name (for example, if a writer restarted). Byte
    # integrity is not evidence of a successfully quiesced snapshot.
    case "$archive" in
      *.part) fail 'Refusing an unpublished partial snapshot; choose a finished backup.';;
    esac
    [ -f "$archive" ] || fail 'Provide a trusted archive from the volume snapshot helper.'
    gzip -t -- "$archive"
    tar -tzf "$archive" >/dev/null
    select_local_docker
    pin_image
    # Docker generates a unique new volume. Do not accept an existing target
    # name from the caller. The original volume is never mounted by restore.
    volume=$(local_docker volume create)
    valid_volume "$volume" || fail 'Docker did not return a valid new volume name.'
    printf 'Created isolated restore volume: %s\n' "$volume" >&2
    local_docker run --rm -i --pull=never --network none --user 0:0 \
      --mount "type=volume,src=$volume,dst=/data,volume-nocopy" \
      --entrypoint /bin/sh "$image" -ec "$layout_check"'
test -z "$(ls -A "$data")"
tar -C "$data" -xzpf -
check_layout "$1"
' cortex-snapshot "$key_source" < "$archive"
    printf '%s\n' "$volume"
    ;;
  *) usage;;
esac
