#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_ROOT="/opt/speakeasy-self-host"
DATA_ROOT="/var/lib/speakeasy-self-host"
IMAGE="speakeasy-self-host:rc"
IMAGE_SET=0
IMAGE_TAR=""
ACTION="install"
ACTION_SET=0
MODE=""
COMPOSE_UP="no"
RESTART_POLICY="if-active"
YES=0
DRY_RUN=0
PRESERVE_DATA=0
PURGE_DATA=0
INSTALL_ROOT_SET=0
DATA_ROOT_SET=0
BOOTSTRAP_ARGS=()
CONFIG_ARG_COUNT=0
EXTRA_FILE_MOUNTS=()

usage() {
  cat <<'USAGE'
Usage: install-docker.sh [--install|--upgrade|--uninstall] --mode=guided|advanced [options]

Modes:
  guided    Recommended first install. Prompts for domain, email, DDNS token, and uses local SQLite.
  advanced  Uses config JSON. Use for Postgres/DATABASE_URL, custom TLS, static DNS,
            reverse proxy, or externally managed services.

Lifecycle:
  --install                         Configure or reconfigure the Docker install. Default action.
  --upgrade                         Load/stage the image, rerender compose, preserve data, restart if active.
  --uninstall                       Remove application and compose files; choose data/config policy.
  --preserve-data                   Keep /var/lib/speakeasy-self-host during uninstall.
  --purge-data                      Delete /var/lib/speakeasy-self-host during uninstall.

Docker:
  --image-tar=/path/image.tar       Load an image produced by docker save.
  --image=name:tag                  Runtime/certbot image. Defaults to the tag loaded from --image-tar.
  --compose-up=yes|no               Run docker compose up -d after install. Default: no.
  --restart=if-active|yes|no        Upgrade restart policy. Default: if-active.

Shared setup:
  --mode=guided|advanced            Required for noninteractive install/configuration.
  --config=/path/config.json        Required for noninteractive advanced mode.
  --advanced-config-mode=edit|walkthrough
                                     Interactive advanced setup without --config.
                                     Host sysctl tuning is applied only from the host wrapper prompt.
  --advanced-config-output=/path     Default: DATA_ROOT/advanced-config.json.
  --install-root=/path              Default: /opt/speakeasy-self-host
  --data-root=/path                 Default: /var/lib/speakeasy-self-host
  --domain=host --email=addr --ddns-provider=duckdns|desec
  --env-file=/path/.env --public-ip=ipv4 --https-port=port --public-https-port=port
  --webrtc-port=port --http-challenge-port=port --cert-path=/path --key-path=/path
  --att-manual-forward-confirmed --dry-run --yes
USAGE
}

set_action() {
  if [[ "$ACTION_SET" -eq 1 ]]; then
    echo "BLOCKER: pass only one of --install, --upgrade, or --uninstall." >&2
    exit 2
  fi
  ACTION="$1"
  ACTION_SET=1
}

for arg in "$@"; do
  case "$arg" in
    --ddns-token=*|--better-auth-secret=*|--better-auth-secrets=*) echo "BLOCKER: secrets must be supplied through --env-file, not command-line arguments." >&2; exit 2 ;;
    --install) set_action "install" ;;
    --upgrade) set_action "upgrade" ;;
    --uninstall) set_action "uninstall" ;;
    --preserve-data) PRESERVE_DATA=1 ;;
    --purge-data) PURGE_DATA=1 ;;
    --image-tar=*) IMAGE_TAR="${arg#*=}" ;;
    --image=*) IMAGE="${arg#*=}"; IMAGE_SET=1 ;;
    --compose-up=yes|--compose-up=no) COMPOSE_UP="${arg#*=}" ;;
    --compose-up=*) echo "BLOCKER: --compose-up must be yes or no" >&2; exit 2 ;;
    --restart=if-active|--restart=yes|--restart=no) RESTART_POLICY="${arg#*=}" ;;
    --restart=*) echo "BLOCKER: --restart must be if-active, yes, or no" >&2; exit 2 ;;
    --dry-run) DRY_RUN=1; BOOTSTRAP_ARGS+=("$arg") ;;
    --yes) YES=1 ;;
    --mode=*) MODE="${arg#*=}"; BOOTSTRAP_ARGS+=("$arg") ;;
    --install-root=*) INSTALL_ROOT="${arg#*=}"; INSTALL_ROOT_SET=1 ;;
    --data-root=*) DATA_ROOT="${arg#*=}"; DATA_ROOT_SET=1 ;;
    --help|-h) usage; exit 0 ;;
    --att-manual-forward-confirmed) BOOTSTRAP_ARGS+=("$arg"); CONFIG_ARG_COUNT=$((CONFIG_ARG_COUNT + 1)) ;;
    --domain=*|--email=*|--ddns-provider=*|--env-file=*|--public-ip=*|--tls-challenge-type=*|--https-port=*|--public-https-port=*|--webrtc-port=*|--http-challenge-port=*|--cert-path=*|--key-path=*|--config=*|--advanced-config-mode=*|--advanced-config-output=*)
      BOOTSTRAP_ARGS+=("$arg")
      CONFIG_ARG_COUNT=$((CONFIG_ARG_COUNT + 1))
      case "$arg" in
        --env-file=*|--config=*|--cert-path=*|--key-path=*) EXTRA_FILE_MOUNTS+=("${arg#*=}") ;;
      esac
      ;;
    *) echo "Unknown argument: $arg" >&2; usage >&2; exit 1 ;;
  esac
done

if [[ -n "$MODE" && "$MODE" != "guided" && "$MODE" != "advanced" ]]; then
  echo "BLOCKER: --mode must be guided or advanced" >&2
  exit 2
fi
if [[ "$PRESERVE_DATA" -eq 1 && "$PURGE_DATA" -eq 1 ]]; then
  echo "BLOCKER: pass only one of --preserve-data or --purge-data." >&2
  exit 2
fi

refuse_record() {
  echo "BLOCKER: invalid install record: ${RECORD_PATH}" >&2
  exit 2
}

read_install_record() {
  local key value seen_install=0 seen_data=0 seen_runtime=0
  RECORDED_DATA_ROOT=""
  RECORDED_RUNTIME=""
  while IFS='=' read -r key value || [[ -n "$key$value" ]]; do
    case "$key" in
      SPEAKEASY_INSTALL_ROOT)
        [[ "$seen_install" -eq 0 && "$value" == "$INSTALL_ROOT" ]] || refuse_record
        seen_install=1 ;;
      SPEAKEASY_DATA_ROOT)
        [[ "$seen_data" -eq 0 && "$value" == /* && "$(realpath -m -- "$value")" == "$value" ]] || refuse_record
        RECORDED_DATA_ROOT="$value"
        seen_data=1 ;;
      SPEAKEASY_INSTALL_RUNTIME)
        [[ "$seen_runtime" -eq 0 && ( "$value" == native || "$value" == docker ) ]] || refuse_record
        RECORDED_RUNTIME="$value"
        seen_runtime=1 ;;
      *) refuse_record ;;
    esac
  done < "$RECORD_PATH"
  [[ "$seen_install" -eq 1 && "$seen_data" -eq 1 && "$seen_runtime" -eq 1 ]] || refuse_record
}

resolve_install_roots() {

  INSTALL_ROOT="$(realpath -m -- "$INSTALL_ROOT")"
  DATA_ROOT="$(realpath -m -- "$DATA_ROOT")"
  RECORD_PATH="${INSTALL_ROOT}/config/install-record.env"
  if [[ -f "$RECORD_PATH" ]]; then
    read_install_record
    if [[ "$RECORDED_RUNTIME" != docker ]]; then
      echo "BLOCKER: this install is managed by install.sh." >&2
      exit 2
    fi
    if [[ "$DATA_ROOT_SET" -eq 1 && "$DATA_ROOT" != "$RECORDED_DATA_ROOT" ]]; then
      echo "BLOCKER: this server keeps its data in ${RECORDED_DATA_ROOT}; upgrade and reconfigure do not move it." >&2
      exit 2
    fi
    DATA_ROOT="$RECORDED_DATA_ROOT"
  elif [[ -s "${INSTALL_ROOT}/config/server.env" && ! -f "${DATA_ROOT}/bootstrap-state.json" ]]; then
    echo "BLOCKER: ${INSTALL_ROOT} is configured but ${DATA_ROOT} does not hold its state; pass --data-root=<the data root you installed with>." >&2
    exit 2
  fi
  if [[ "$ACTION" == upgrade && ! -s "${INSTALL_ROOT}/config/server.env" ]]; then
    echo "BLOCKER: no configured Speakeasy install at ${INSTALL_ROOT}; pass the existing install and data roots, or use --install." >&2
    exit 2
  fi
  BOOTSTRAP_ARGS+=("--install-root=${INSTALL_ROOT}" "--data-root=${DATA_ROOT}")
}

write_install_record() {
  mkdir -p -- "${INSTALL_ROOT}/config"
  (umask 027
    printf 'SPEAKEASY_INSTALL_ROOT=%s\nSPEAKEASY_DATA_ROOT=%s\nSPEAKEASY_INSTALL_RUNTIME=docker\n' "$INSTALL_ROOT" "$DATA_ROOT" > "${RECORD_PATH}.next"
  )
  mv -T -- "${RECORD_PATH}.next" "$RECORD_PATH"
}

resolve_install_roots

install_root_resolved="$(realpath -m -- "$INSTALL_ROOT")"
data_root_resolved="$(realpath -m -- "$DATA_ROOT")"
if [[ "$install_root_resolved" == "$data_root_resolved" || "$install_root_resolved" == "$data_root_resolved"/* || "$data_root_resolved" == "$install_root_resolved"/* ]]; then
  echo "BLOCKER: install root and data root must be disjoint paths." >&2
  exit 2
fi

COMPOSE_FILE="${INSTALL_ROOT}/control/docker-compose.self-host.yml"
REPO_ROOT="$(cd -- "${SCRIPT_DIR}/../../.." 2>/dev/null && pwd || true)"

needs_privilege=0
if [[ "$DRY_RUN" -eq 0 ]]; then
  [[ "$INSTALL_ROOT" == /opt/* || "$DATA_ROOT" == /var/* ]] && needs_privilege=1
fi
if [[ "$needs_privilege" -eq 1 && "${EUID}" -ne 0 ]]; then
  echo "BLOCKER: privileged Docker install roots require root. Re-run with sudo, or use temp roots." >&2
  exit 2
fi

safe_rm_rf() {
  local target="$1"
  if [[ -z "$target" || "$target" == "/" || "$target" == "/opt" || "$target" == "/var" || "$target" == "/var/lib" ]]; then
    echo "BLOCKER: refusing to remove unsafe path: ${target}" >&2
    exit 2
  fi
  rm -rf -- "$target"
}

prompt_mode_if_needed() {
  if [[ -s "${INSTALL_ROOT}/config/server.env" ]]; then
    return
  fi
  if [[ -n "$MODE" ]]; then
    return
  fi
  if [[ -t 0 && -t 1 ]]; then
    cat <<'MODES'
Setup modes:
  guided    Recommended first install. Prompts for domain, email, DDNS token, and uses local SQLite.
  advanced  Uses config JSON. Use for Postgres/DATABASE_URL, custom TLS, static DNS,
            reverse proxy, or externally managed services.
            In a terminal, omit --config and choose edit or walkthrough to create one.
MODES
    read -r -p "Docker install mode [guided/advanced]: " reply
    MODE="${reply:-guided}"
    BOOTSTRAP_ARGS+=("--mode=${MODE}")
    return
  fi
  echo "BLOCKER: noninteractive Docker installs must pass --mode=guided or --mode=advanced." >&2
  exit 2
}

choose_uninstall_data_policy() {
  if [[ "$PRESERVE_DATA" -eq 1 || "$PURGE_DATA" -eq 1 ]]; then
    return
  fi
  if [[ -t 0 && -t 1 ]]; then
    read -r -p "Preserve Speakeasy Docker data under ${DATA_ROOT}? [Y/n] " reply
    if [[ "$reply" =~ ^[Nn]([Oo])?$ ]]; then
      PURGE_DATA=1
    else
      PRESERVE_DATA=1
    fi
    return
  fi
  echo "BLOCKER: noninteractive uninstall must pass exactly one of --preserve-data or --purge-data." >&2
  exit 2
}

docker_compose_running() {
  [[ -f "$COMPOSE_FILE" ]] || return 1
  docker compose -f "$COMPOSE_FILE" ps --status running -q speakeasy-self-host 2>/dev/null | grep -q .
}

render_compose() {
  cat > "${1}.tmp" <<COMPOSE
services:
  speakeasy-self-host:
    image: "${2}"
    pull_policy: never
    network_mode: host
    restart: unless-stopped
    environment:
      SPEAKEASY_HOME: "${DATA_ROOT}"
      SELFHOST_ENV_FILE: "${INSTALL_ROOT}/config/server.env"
    env_file:
      - "${INSTALL_ROOT}/config/server.env"
    volumes:
      - "${DATA_ROOT}:${DATA_ROOT}"
      - "${INSTALL_ROOT}/control:${INSTALL_ROOT}/control:ro"
    working_dir: /app/mediasoupServer
    command: ["node", "server.js"]
COMPOSE
  mv -T -- "${1}.tmp" "$1"
}

load_image_tar_if_requested() {
  if [[ "$DRY_RUN" -eq 1 || -z "$IMAGE_TAR" ]]; then
    return
  fi
  local load_output
  load_output="$(docker load -i "$IMAGE_TAR")"
  printf '%s\n' "$load_output"
  if [[ "$IMAGE_SET" -eq 0 ]]; then
    IMAGE="$(printf '%s\n' "$load_output" | sed -n 's/^Loaded image: //p' | tail -n 1)"
  fi
  if [[ -z "$IMAGE" ]]; then
    echo "BLOCKER: docker load did not report an image tag. Pass --image=name:tag for this bundle." >&2
    exit 2
  fi
}

require_local_image() {
  if [[ "$DRY_RUN" -eq 1 ]]; then
    return
  fi
  if [[ -z "$IMAGE" ]]; then
    echo "BLOCKER: Docker bundle installs require --image-tar=/path/image.tar or --image=name:tag for an already-loaded local image." >&2
    exit 2
  fi
  if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
    echo "BLOCKER: local Docker image ${IMAGE} is not loaded. Load the bundle image tar or pass the loaded tag with --image." >&2
    exit 2
  fi
}

wait_for_docker_readiness() {
  local timeout_seconds="${SPEAKEASY_SELF_HOST_READINESS_TIMEOUT_SECONDS:-900}"
  local deadline=$((SECONDS + timeout_seconds))
  local container_id=""
  local health_status=""
  while (( SECONDS < deadline )); do
    container_id="$(docker compose -f "$COMPOSE_FILE" ps -q speakeasy-self-host 2>/dev/null || true)"
    if [[ -n "$container_id" ]]; then
      health_status="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$container_id" 2>/dev/null || true)"
      if [[ "$health_status" == "healthy" ]]; then
        echo "Docker runtime readiness verified: ${container_id}"
        return
      fi
    fi
    sleep 2
  done
  echo "BLOCKER: Docker runtime did not become healthy within ${timeout_seconds}s." >&2
  docker compose -f "$COMPOSE_FILE" ps >&2 || true
  docker compose -f "$COMPOSE_FILE" logs --tail=120 speakeasy-self-host >&2 || true
  return 2
}

apply_host_sysctl_tuning() {
  local target="/etc/sysctl.d/99-webrtc-tuning.conf"
  if [[ "$DRY_RUN" -eq 1 ]]; then
    target="${DATA_ROOT}/sysctl.d/99-webrtc-tuning.conf"
  fi
  mkdir -p "$(dirname -- "$target")"
  cat > "$target" <<'SYSCTL'
# Speakeasy WebRTC host network tuning
# Applied by the Linux self-host installer for high-throughput UDP media.
net.core.rmem_max = 33554432
net.core.wmem_max = 33554432
net.core.netdev_max_backlog = 5000
net.ipv4.udp_rmem_min = 131072
net.ipv4.udp_wmem_min = 131072
SYSCTL
  if [[ "$DRY_RUN" -eq 0 ]] && command -v sysctl >/dev/null 2>&1; then
    sysctl --system
  fi
}

prompt_apply_advanced_host_sysctl_tuning() {
  if [[ "$MODE" != "advanced" ]]; then
    return
  fi
  if [[ ! -t 0 || ! -t 1 ]]; then
    return
  fi
  read -r -p "Apply host WebRTC UDP sysctl tuning on this Docker host/VM now? [y/N] " reply
  if [[ "$reply" =~ ^[Yy]([Ee][Ss])?$ ]]; then
    apply_host_sysctl_tuning
  fi
}

docker_run_mount_args() {
  local mounts=(
    -v "${DATA_ROOT}:${DATA_ROOT}"
    -v "${INSTALL_ROOT}/config:${INSTALL_ROOT}/config"
    -v "${INSTALL_ROOT}/control:${INSTALL_ROOT}/control"
  )
  local file_path
  for file_path in "${EXTRA_FILE_MOUNTS[@]}"; do
    if [[ "$file_path" == "${DATA_ROOT}"/* ]]; then
      continue
    fi
    if [[ -e "$file_path" ]]; then
      mounts+=(-v "${file_path}:${file_path}:ro")
    fi
  done
  printf '%s\n' "${mounts[@]}"
}

run_bootstrap() {
  if [[ "$DRY_RUN" -eq 1 && -f "${REPO_ROOT}/scripts/self-host/bootstrap-self-host-linux.mjs" ]] && command -v node >/dev/null 2>&1; then
    node "${REPO_ROOT}/scripts/self-host/bootstrap-self-host-linux.mjs" \
      "--install-root=${INSTALL_ROOT}" \
      "--data-root=${DATA_ROOT}" \
      "--tool-root=${REPO_ROOT}" \
      "--host-sysctl-context=docker-container" \
      "${BOOTSTRAP_ARGS[@]}"
    return
  fi

  mapfile -t RUN_MOUNTS < <(docker_run_mount_args)
  DOCKER_TTY_ARGS=()
  if [[ -t 0 && -t 1 ]]; then
    DOCKER_TTY_ARGS=(-i -t)
  fi
  docker run --rm --network host \
    "${DOCKER_TTY_ARGS[@]}" \
    "${RUN_MOUNTS[@]}" \
    "${IMAGE}" \
    node /app/scripts/self-host/bootstrap-self-host-linux.mjs \
      "--install-root=${INSTALL_ROOT}" \
      "--data-root=${DATA_ROOT}" \
      "--tool-root=/app" \
      "--host-sysctl-context=docker-container" \
      "${BOOTSTRAP_ARGS[@]}"
}

uninstall_docker() {
  choose_uninstall_data_policy
  if [[ "$YES" -ne 1 && "$needs_privilege" -eq 1 ]]; then
    read -r -p "Remove the Speakeasy service and application files (configuration and data are kept unless you chose to delete them)? [y/N] " reply
    if [[ ! "$reply" =~ ^[Yy]([Ee][Ss])?$ ]]; then
      echo "BLOCKER: uninstall was not approved." >&2
      exit 2
    fi
  fi
  if [[ -f "$COMPOSE_FILE" ]] && [[ "$DRY_RUN" -eq 0 ]]; then
    docker compose -f "$COMPOSE_FILE" down || true
  fi
  if [[ "$DRY_RUN" -eq 0 ]]; then
    rm -f -- /etc/sysctl.d/99-webrtc-tuning.conf
  else
    rm -f -- "${DATA_ROOT}/sysctl.d/99-webrtc-tuning.conf"
  fi
  if [[ "$PURGE_DATA" -eq 1 ]]; then
    if [[ "$DRY_RUN" -eq 0 ]]; then
      remove_release_tags "" ""
    fi
    safe_rm_rf "$INSTALL_ROOT"
    safe_rm_rf "$DATA_ROOT"
    echo "Uninstalled Speakeasy Docker self-host and purged data."
  else
    local entry
    for entry in app node .release-previous .release-next .release-failed .release-swap .release-swap.tmp; do
      rm -rf -- "${INSTALL_ROOT:?}/${entry}"
    done
    rm -f -- "$COMPOSE_FILE"
    rm -f -- "${INSTALL_ROOT}/control/docker-compose.self-host.next.yml"
    echo "Uninstalled Speakeasy Docker self-host. Kept data at ${DATA_ROOT} and configuration, including the server's sign-in secret, at ${INSTALL_ROOT}/config and ${INSTALL_ROOT}/control. Reinstall with the same roots to continue, or uninstall with --purge-data to delete everything."
  fi
}

NEXT_COMPOSE="${INSTALL_ROOT}/control/docker-compose.self-host.next.yml"
SWAP_JOURNAL="${INSTALL_ROOT}/.release-swap"

remove_release_tags() {
  local tag
  while IFS= read -r tag; do
    if [[ "$tag" == speakeasy-self-host:release-* && "$tag" != "$1" && "$tag" != "$2" ]]; then
      docker image rm "$tag"
    fi
  done < <(docker image ls --format '{{.Repository}}:{{.Tag}}' speakeasy-self-host)
}

compose_image() {
  sed -n 's/^    image: "\(.*\)"$/\1/p' "$1"
}

release_tag_for() {
  local image_id
  image_id="$(docker image inspect --format '{{.Id}}' "$1")"
  image_id="${image_id#sha256:}"
  printf 'speakeasy-self-host:release-%s\n' "${image_id:0:12}"
}

pin_live_release() {
  local container image_id
  if [[ "$DRY_RUN" -eq 1 ]]; then
    PREVIOUS_RELEASE_TAG="$(compose_image "$COMPOSE_FILE")"
    return
  fi
  container="$(docker compose -f "$COMPOSE_FILE" ps -q speakeasy-self-host)"
  if [[ -n "$container" ]]; then
    image_id="$(docker inspect --format '{{.Image}}' "$container")"
  else
    image_id="$(docker image inspect --format '{{.Id}}' "$(compose_image "$COMPOSE_FILE")")"
  fi
  image_id="${image_id#sha256:}"
  PREVIOUS_RELEASE_TAG="speakeasy-self-host:release-${image_id:0:12}"
  docker tag "$image_id" "$PREVIOUS_RELEASE_TAG"
  render_compose "$COMPOSE_FILE" "$PREVIOUS_RELEASE_TAG"
}

abandon_stage() {
  rm -f -- "$NEXT_COMPOSE"
  echo "BLOCKER: $1. The installed version was not replaced." >&2
  exit 2
}

run_docker_preflight() {
  PREFLIGHT_OUTPUT="$(docker compose -f "$1" run --rm --no-deps -T speakeasy-self-host node scripts/migrationSnapshotPreflight.js 2>&1)" || return 1
  PENDING_MIGRATIONS="$(printf '%s\n' "$PREFLIGHT_OUTPUT" | sed -n 's/^MIGRATION_SNAPSHOT_PREFLIGHT=.*"pending":\([0-9][0-9]*\).*$/\1/p' | tail -n 1)"
  PREFLIGHT_DIRECTORY="$(printf '%s\n' "$PREFLIGHT_OUTPUT" | sed -n 's/^MIGRATION_SNAPSHOT_PREFLIGHT=.*"directory":"\([^"]*\)".*$/\1/p' | tail -n 1)"
  [[ -n "$PENDING_MIGRATIONS" ]]
}

refuse_journal() {
  echo "BLOCKER: ${SWAP_JOURNAL} is not a valid upgrade journal; it was left unchanged." >&2
  exit 2
}

read_swap_journal() {
  local key value
  PENDING_BEFORE=""
  SERVICE_WAS_ACTIVE=""
  START_NOW=""
  SNAPSHOT_DIRECTORY=""
  PREVIOUS_RELEASE_TAG=""
  NEXT_RELEASE_TAG=""
  while IFS='=' read -r key value || [[ -n "$key$value" ]]; do
    case "$key" in
      PENDING_BEFORE) [[ "$value" =~ ^[0-9]+$ ]] || refuse_journal; PENDING_BEFORE="$value" ;;
      SERVICE_WAS_ACTIVE) [[ "$value" == 0 || "$value" == 1 ]] || refuse_journal; SERVICE_WAS_ACTIVE="$value" ;;
      START_NOW) [[ "$value" == 0 || "$value" == 1 ]] || refuse_journal; START_NOW="$value" ;;
      SNAPSHOT_DIRECTORY) SNAPSHOT_DIRECTORY="$value" ;;
      PREVIOUS_RELEASE_TAG) PREVIOUS_RELEASE_TAG="$value" ;;
      NEXT_RELEASE_TAG) NEXT_RELEASE_TAG="$value" ;;
      *) refuse_journal ;;
    esac
  done < "$SWAP_JOURNAL"
  [[ -n "$PENDING_BEFORE" && -n "$SERVICE_WAS_ACTIVE" && -n "$START_NOW" && -n "$PREVIOUS_RELEASE_TAG" && -n "$NEXT_RELEASE_TAG" ]] || refuse_journal
}

write_swap_journal() {
  (umask 027
    printf 'PENDING_BEFORE=%s\nSERVICE_WAS_ACTIVE=%s\nSTART_NOW=%s\nSNAPSHOT_DIRECTORY=%s\nPREVIOUS_RELEASE_TAG=%s\nNEXT_RELEASE_TAG=%s\n' "$PENDING_BEFORE" "$SERVICE_WAS_ACTIVE" "$START_NOW" "$SNAPSHOT_DIRECTORY" "$PREVIOUS_RELEASE_TAG" "$NEXT_RELEASE_TAG" > "${SWAP_JOURNAL}.tmp"
  )
  sync -- "${SWAP_JOURNAL}.tmp"
  mv -T -- "${SWAP_JOURNAL}.tmp" "$SWAP_JOURNAL"
}

rollback_release() {
  docker compose -f "$COMPOSE_FILE" stop
  if run_docker_preflight "$COMPOSE_FILE" && [[ "$PENDING_MIGRATIONS" == "$PENDING_BEFORE" ]]; then
    render_compose "$COMPOSE_FILE" "$PREVIOUS_RELEASE_TAG"
    docker compose -f "$COMPOSE_FILE" up -d
    if wait_for_docker_readiness; then
      rm -f -- "$SWAP_JOURNAL"
      echo "BLOCKER: the new version did not become healthy, so the previous version (${PREVIOUS_RELEASE_TAG}) was restored and is running. Logs: docker compose -f ${COMPOSE_FILE} logs speakeasy-self-host" >&2
      exit 2
    fi
    echo "BLOCKER: the new version did not become healthy, and the restored previous version (${PREVIOUS_RELEASE_TAG}) did not become healthy either. Logs: docker compose -f ${COMPOSE_FILE} logs speakeasy-self-host" >&2
    exit 2
  fi
  if [[ -n "$SNAPSHOT_DIRECTORY" ]]; then
    echo "BLOCKER: the new version upgraded the database and then failed, so it was not rolled back. Speakeasy is stopped with ${NEXT_RELEASE_TAG} in place; the previous image is kept as ${PREVIOUS_RELEASE_TAG}. The pre-upgrade database backup and its restore command are in ${SNAPSHOT_DIRECTORY}." >&2
  else
    echo "BLOCKER: the new version upgraded the database and then failed, so it was not rolled back. Speakeasy is stopped with ${NEXT_RELEASE_TAG} in place; the previous image is kept as ${PREVIOUS_RELEASE_TAG}." >&2
  fi
  exit 2
}

start_and_verify() {
  if [[ "$START_NOW" -eq 0 ]]; then
    rm -f -- "$SWAP_JOURNAL"
    echo "Docker compose file rendered: ${COMPOSE_FILE}"
    echo "Start later with: docker compose -f ${COMPOSE_FILE} up -d"
    exit 0
  fi
  if docker compose -f "$COMPOSE_FILE" up -d && wait_for_docker_readiness; then
    rm -f -- "$SWAP_JOURNAL"
    remove_release_tags "$NEXT_RELEASE_TAG" "$PREVIOUS_RELEASE_TAG"
    echo "Speakeasy Docker runtime is running and healthy."
    exit 0
  fi
  if [[ -f "$SWAP_JOURNAL" ]]; then
    rollback_release
  fi
  docker compose -f "$COMPOSE_FILE" stop
  echo "BLOCKER: Speakeasy did not become healthy, so it is stopped. Logs: docker compose -f ${COMPOSE_FILE} logs speakeasy-self-host" >&2
  exit 2
}

recover_interrupted_upgrade() {
  read_swap_journal
  if [[ ! -f "$NEXT_COMPOSE" ]]; then
    echo "Resuming an interrupted upgrade: the new version is in place but was not verified."
    if [[ "$DRY_RUN" -eq 1 ]]; then
      START_NOW=0
    fi
    start_and_verify
  fi
  rm -f -- "$NEXT_COMPOSE" "$SWAP_JOURNAL"
  if [[ "$DRY_RUN" -eq 0 && "$SERVICE_WAS_ACTIVE" -eq 1 ]]; then
    docker compose -f "$COMPOSE_FILE" up -d
    if ! wait_for_docker_readiness; then
      echo "BLOCKER: an interrupted upgrade was rolled back, but the previous version did not become healthy. Logs: docker compose -f ${COMPOSE_FILE} logs speakeasy-self-host" >&2
      exit 2
    fi
  fi
  echo "An interrupted upgrade was rolled back; the previous version is restored."
}

decide_service_start() {
  START_NOW=0
  if [[ "$ACTION" == "upgrade" ]]; then
    if [[ "$SERVICE_WAS_ACTIVE" -eq 1 && "$RESTART_POLICY" == "no" ]]; then
      echo "BLOCKER: an upgrade replaces the running release, so the service must restart; stop it first or omit --restart=no." >&2
      exit 2
    fi
    if [[ "$SERVICE_WAS_ACTIVE" -eq 1 || "$RESTART_POLICY" == "yes" ]]; then
      START_NOW=1
    fi
  elif [[ "$SERVICE_WAS_ACTIVE" -eq 1 || "$COMPOSE_UP" == "yes" ]]; then
    START_NOW=1
  fi
}

if [[ "$ACTION" == "uninstall" ]]; then
  uninstall_docker
  exit 0
fi

if [[ "$ACTION" == "install" ]]; then
  prompt_mode_if_needed
fi

if [[ "$YES" -ne 1 && "$needs_privilege" -eq 1 ]]; then
  read -r -p "Write ${INSTALL_ROOT}, ${DATA_ROOT}, Docker compose, and guided sysctl tuning? [y/N] " reply
  if [[ ! "$reply" =~ ^[Yy]([Ee][Ss])?$ ]]; then
    echo "BLOCKER: privileged Docker install changes were not approved." >&2
    exit 2
  fi
fi

mkdir -p "$INSTALL_ROOT" "$DATA_ROOT" "${INSTALL_ROOT}/config" "${INSTALL_ROOT}/control"

if [[ -f "$SWAP_JOURNAL" ]]; then
  recover_interrupted_upgrade
fi

SERVICE_WAS_ACTIVE=0
if [[ "$DRY_RUN" -eq 0 ]] && docker_compose_running; then
  SERVICE_WAS_ACTIVE=1
fi
decide_service_start

PREVIOUS_RELEASE_TAG=""
if [[ -f "$COMPOSE_FILE" ]]; then
  pin_live_release
fi

if [[ "$IMAGE_SET" -eq 0 && "$DRY_RUN" -eq 1 ]]; then
  IMAGE="speakeasy-self-host:rc"
fi
load_image_tar_if_requested
require_local_image
if [[ "$DRY_RUN" -eq 1 ]]; then
  NEXT_RELEASE_TAG="$IMAGE"
else
  NEXT_RELEASE_TAG="$(release_tag_for "$IMAGE")"
  docker tag "$IMAGE" "$NEXT_RELEASE_TAG"
fi
IMAGE="$NEXT_RELEASE_TAG"

touch "${INSTALL_ROOT}/config/server.env"
render_compose "$NEXT_COMPOSE" "$NEXT_RELEASE_TAG"

PENDING_BEFORE=0
SNAPSHOT_DIRECTORY=""
if [[ "$DRY_RUN" -eq 0 && -s "${INSTALL_ROOT}/config/server.env" ]]; then
  if ! run_docker_preflight "$NEXT_COMPOSE"; then
    abandon_stage "the new version cannot open this server's database: ${PREFLIGHT_OUTPUT}"
  fi
  PENDING_BEFORE="$PENDING_MIGRATIONS"
  SNAPSHOT_DIRECTORY="$PREFLIGHT_DIRECTORY"
fi

SKIP_BOOTSTRAP=0
if [[ "$ACTION" == "upgrade" && "$CONFIG_ARG_COUNT" -eq 0 && -s "${INSTALL_ROOT}/config/server.env" ]]; then
  SKIP_BOOTSTRAP=1
fi

if [[ "${EUID}" -eq 0 ]]; then
  chown -R 1000:1000 "$DATA_ROOT"
fi

if [[ "$SKIP_BOOTSTRAP" -eq 0 ]]; then
  if [[ -z "$MODE" ]]; then
    prompt_mode_if_needed
  fi
  if [[ "$MODE" == "guided" ]]; then
    apply_host_sysctl_tuning
  fi
  if ! run_bootstrap; then
    abandon_stage "setup did not complete; see the messages above"
  fi
  if [[ "${EUID}" -eq 0 ]]; then
    chown -R root:1000 "${INSTALL_ROOT}/config" "${INSTALL_ROOT}/control"
    chmod -R g-w,o-rwx "${INSTALL_ROOT}/config" "${INSTALL_ROOT}/control"
    chmod -R g+rX "${INSTALL_ROOT}/config" "${INSTALL_ROOT}/control"
  fi
  prompt_apply_advanced_host_sysctl_tuning
fi

if [[ -f "$COMPOSE_FILE" ]]; then
  write_swap_journal
  if [[ "$SERVICE_WAS_ACTIVE" -eq 1 ]]; then
    docker compose -f "$COMPOSE_FILE" stop
  fi
fi
mv -T -- "$NEXT_COMPOSE" "$COMPOSE_FILE"
write_install_record

if [[ "$DRY_RUN" -eq 1 ]]; then
  rm -f -- "$SWAP_JOURNAL"
  echo "Dry run complete; Docker compose file rendered: ${COMPOSE_FILE}"
  exit 0
fi

start_and_verify
