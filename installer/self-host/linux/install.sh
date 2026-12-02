#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
if [[ -f "${SCRIPT_DIR}/app/scripts/self-host/bootstrap-self-host-linux.mjs" ]]; then
  TOOL_ROOT="${SCRIPT_DIR}/app"
else
  TOOL_ROOT="$(cd -- "${SCRIPT_DIR}/../../.." && pwd)"
fi
if [[ -x "${SCRIPT_DIR}/node/bin/node" ]]; then
  NODE_BIN="${SCRIPT_DIR}/node/bin/node"
else
  NODE_BIN="${NODE_BIN:-node}"
fi

INSTALL_ROOT="/opt/speakeasy-self-host"
DATA_ROOT="/var/lib/speakeasy-self-host"
SYSTEMD_DIR="/etc/systemd/system"
ACTION="install"
ACTION_SET=0
MODE=""
DRY_RUN=0
YES=0
START_SERVICE=""
RESTART_POLICY="if-active"
PRESERVE_DATA=0
PURGE_DATA=0
INSTALL_ROOT_SET=0
DATA_ROOT_SET=0
BOOTSTRAP_ARGS=()
CONFIG_ARG_COUNT=0

usage() {
  cat <<'USAGE'
Usage: install.sh [--install|--upgrade|--uninstall] [options]

Modes:
  guided    Recommended first install. Prompts for domain, email, DDNS token, and uses local SQLite.
  cloud     Uses a static public address, HTTPS on 443 and HTTP-01 or DigitalOcean DNS-01.
  advanced  Uses config JSON. Use for Postgres/DATABASE_URL, custom TLS, static DNS,
            reverse proxy, or externally managed services.

Lifecycle:
  --install                         Configure or reconfigure the systemd install. Default action.
  --upgrade                         Stage this payload, rerender units, preserve data, restart if active.
  --uninstall                       Remove application files; data/config policy is required noninteractively.
  --preserve-data                   Keep /var/lib/speakeasy-self-host during uninstall.
  --purge-data                      Delete /var/lib/speakeasy-self-host during uninstall.
  --restart=if-active|yes|no        Upgrade restart policy. Default: if-active.

Install/configuration:
  --dry-run                         Write into the requested roots without privileged changes.
  --yes                             Confirm privileged filesystem/systemd changes.
  --mode=guided|advanced|cloud      Cloud uses a static public address.
  --screen-share-bitrate-cap=bps    Initial cloud screen-share limit.
  --do-dns-token-file=/path         Set up DigitalOcean DNS for the supplied public IPv4.
  --tls-challenge=http-01|dns-01    Cloud certificate challenge (default http-01).
  --dns-provider=digitalocean       Cloud DNS provider for automatic setup and DNS-01.
  --skip-dns-check                  Skip the cloud DNS preflight.
  --config=/path/config.json        Required for noninteractive advanced mode.
  --advanced-config-mode=edit|walkthrough
                                     Interactive advanced setup without --config.
                                     Host sysctl tuning can be applied from the prompt.
  --advanced-config-output=/path     Default: DATA_ROOT/advanced-config.json.
  --start-service=yes|no            Explicitly start/enable the service after install.
  --install-root=/path              Default: /opt/speakeasy-self-host
  --data-root=/path                 Default: /var/lib/speakeasy-self-host
  --systemd-dir=/path               Default: /etc/systemd/system
  --domain=host                     Guided public domain.
  --email=addr                      Guided ACME email.
  --ddns-provider=duckdns|desec      dynv6 and Cloudflare are advanced-mode config only.
  --env-file=/path/.env             Explicitly load DOMAIN, DDNS_TOKEN, DESEC_TOKEN, DESEC_DOMAIN, and email values.
  --public-ip=ipv4                  Override automatic public IPv4 detection.
  --tls-challenge-type=dns-01|http-01
  --https-port=port                 Local Fastify TLS listener.
  --public-https-port=port          Public HTTPS port clients use.
  --webrtc-port=port                Mediasoup TCP/UDP WebRTC port. Default: 44444.
  --http-challenge-port=port        Only used for http-01. Default: 80.
  --cert-path=/path/fullchain.pem
  --key-path=/path/privkey.pem
  --att-manual-forward-confirmed    Continue after AT&T NAT/Gaming rules were saved.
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
    --restart=if-active|--restart=yes|--restart=no) RESTART_POLICY="${arg#*=}" ;;
    --restart=*) echo "BLOCKER: --restart must be if-active, yes, or no" >&2; exit 2 ;;
    --dry-run) DRY_RUN=1; BOOTSTRAP_ARGS+=("$arg") ;;
    --yes) YES=1 ;;
    --start-service=yes|--start-service=no) START_SERVICE="${arg#*=}" ;;
    --start-service=*) echo "BLOCKER: --start-service must be yes or no" >&2; exit 2 ;;
    --mode=*) MODE="${arg#*=}"; BOOTSTRAP_ARGS+=("$arg") ;;
    --install-root=*) INSTALL_ROOT="${arg#*=}"; INSTALL_ROOT_SET=1 ;;
    --data-root=*) DATA_ROOT="${arg#*=}"; DATA_ROOT_SET=1 ;;
    --systemd-dir=*) SYSTEMD_DIR="${arg#*=}" ;;
    --help|-h) usage; exit 0 ;;
    --skip-dns-check|--att-manual-forward-confirmed) BOOTSTRAP_ARGS+=("$arg"); CONFIG_ARG_COUNT=$((CONFIG_ARG_COUNT + 1)) ;;
    --do-dns-token-file=*|--tls-challenge=*|--dns-provider=*|--screen-share-bitrate-cap=*|--domain=*|--email=*|--ddns-provider=*|--env-file=*|--public-ip=*|--tls-challenge-type=*|--https-port=*|--public-https-port=*|--webrtc-port=*|--http-challenge-port=*|--cert-path=*|--key-path=*|--config=*|--advanced-config-mode=*|--advanced-config-output=*)
      BOOTSTRAP_ARGS+=("$arg")
      CONFIG_ARG_COUNT=$((CONFIG_ARG_COUNT + 1))
      ;;
    *) echo "Unknown argument: $arg" >&2; usage >&2; exit 1 ;;
  esac
done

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
  if [[ "$INSTALL_ROOT_SET" -eq 0 && -f "${SYSTEMD_DIR}/speakeasy-self-host.service" ]]; then
    local recorded_root
    recorded_root="$(sed -n 's|^EnvironmentFile=\(/.*\)/config/server\.env$|\1|p' "${SYSTEMD_DIR}/speakeasy-self-host.service")"
    if [[ -n "$recorded_root" ]]; then INSTALL_ROOT="$recorded_root"; fi
  fi
  INSTALL_ROOT="$(realpath -m -- "$INSTALL_ROOT")"
  DATA_ROOT="$(realpath -m -- "$DATA_ROOT")"
  RECORD_PATH="${INSTALL_ROOT}/config/install-record.env"
  if [[ -f "$RECORD_PATH" ]]; then
    read_install_record
    if [[ "$RECORDED_RUNTIME" != native ]]; then
      echo "BLOCKER: this install is managed by install-docker.sh." >&2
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
    printf 'SPEAKEASY_INSTALL_ROOT=%s\nSPEAKEASY_DATA_ROOT=%s\nSPEAKEASY_INSTALL_RUNTIME=native\n' "$INSTALL_ROOT" "$DATA_ROOT" > "${RECORD_PATH}.next"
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
  cloud     Uses a static public address, HTTPS on 443 and HTTP-01 or DigitalOcean DNS-01.
  advanced  Uses config JSON. Use for Postgres/DATABASE_URL, custom TLS, static DNS,
            reverse proxy, or externally managed services.
            In a terminal, omit --config and choose edit or walkthrough to create one.
MODES
    read -r -p "Install mode [guided/advanced/cloud]: " reply
    MODE="${reply:-guided}"
    BOOTSTRAP_ARGS+=("--mode=${MODE}")
    return
  fi
  echo "BLOCKER: noninteractive installs must pass --mode=guided, --mode=advanced or --mode=cloud." >&2
  exit 2
}

if [[ -n "$MODE" && "$MODE" != "guided" && "$MODE" != "advanced" && "$MODE" != "cloud" ]]; then
  echo "BLOCKER: --mode must be guided, advanced or cloud" >&2
  exit 1
fi

needs_privilege=0
if [[ "$DRY_RUN" -eq 0 ]]; then
  [[ "$INSTALL_ROOT" == /opt/* || "$DATA_ROOT" == /var/* || "$SYSTEMD_DIR" == /etc/* ]] && needs_privilege=1
  [[ "${MODE:-guided}" == "guided" && "$ACTION" != "uninstall" ]] && needs_privilege=1
fi

if [[ "$needs_privilege" -eq 1 && "${EUID}" -ne 0 ]]; then
  echo "BLOCKER: privileged install roots require root. Re-run with sudo, or use --dry-run with temp roots." >&2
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

choose_uninstall_data_policy() {
  if [[ "$PRESERVE_DATA" -eq 1 || "$PURGE_DATA" -eq 1 ]]; then
    return
  fi
  if [[ -t 0 && -t 1 ]]; then
    read -r -p "Preserve Speakeasy data under ${DATA_ROOT}? [Y/n] " reply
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

systemctl_if_available() {
  if command -v systemctl >/dev/null 2>&1 && [[ "$DRY_RUN" -eq 0 ]]; then
    systemctl "$@" || true
  fi
}

wait_for_service_readiness() {
  local env_path="${INSTALL_ROOT}/config/server.env"
  local timeout_seconds="${SPEAKEASY_SELF_HOST_READINESS_TIMEOUT_SECONDS:-900}"
  if ! "$NODE_BIN" --input-type=module - "$env_path" "$timeout_seconds" <<'NODE'
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';

const [, , envPath, timeoutArg] = process.argv;
const timeoutSeconds = Number.parseInt(timeoutArg, 10);
if (!Number.isInteger(timeoutSeconds) || timeoutSeconds <= 0) {
  throw new Error('SPEAKEASY_SELF_HOST_READINESS_TIMEOUT_SECONDS must be a positive integer.');
}

function parseEnvValue(rawValue) {
  const value = String(rawValue).trim();
  if (value.startsWith('"') && value.endsWith('"')) {
    return JSON.parse(value);
  }
  if (value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1);
  }
  return value;
}

function parseEnv(text) {
  const env = new Map();
  for (const line of text.split(/\r?\n/u)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/u);
    if (match) {
      env.set(match[1], parseEnvValue(match[2]));
    }
  }
  return env;
}

function requestHealth({ scheme, port }) {
  return new Promise((resolve, reject) => {
    const client = scheme === 'https' ? https : http;
    const request = client.request({
      host: '127.0.0.1',
      port,
      path: '/health',
      method: 'GET',
      timeout: 5000,
      rejectUnauthorized: false
    }, (response) => {
      response.resume();
      response.once('end', () => {
        if (response.statusCode === 200) {
          resolve();
        } else {
          reject(new Error(`/health returned HTTP ${response.statusCode}`));
        }
      });
    });
    request.once('timeout', () => {
      request.destroy(new Error('/health timed out'));
    });
    request.once('error', reject);
    request.end();
  });
}

const env = parseEnv(await fs.readFile(envPath, 'utf8'));
const scheme = env.get('HEALTHCHECK_SCHEME');
if (scheme !== 'http' && scheme !== 'https') {
  throw new Error(`${envPath} must define HEALTHCHECK_SCHEME=http or HEALTHCHECK_SCHEME=https.`);
}
const port = Number.parseInt(env.get('FASTIFY_LISTEN_PORT'), 10);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error(`${envPath} must define FASTIFY_LISTEN_PORT as a valid TCP port.`);
}

const deadline = Date.now() + timeoutSeconds * 1000;
let lastError = null;
while (Date.now() < deadline) {
  try {
    await requestHealth({ scheme, port });
    process.exit(0);
  } catch (error) {
    lastError = error;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}
throw new Error(`Speakeasy did not become healthy at ${scheme}://127.0.0.1:${port}/health within ${timeoutSeconds}s: ${lastError?.message || 'no response'}`);
NODE
  then
    echo "BLOCKER: speakeasy-self-host.service did not become ready." >&2
    systemctl status speakeasy-self-host.service --no-pager >&2 || true
    journalctl -u speakeasy-self-host.service -n 80 --no-pager >&2 || true
    return 2
  fi
  echo "Service readiness verified: ${env_path}"
}

uninstall_systemd() {
  choose_uninstall_data_policy
  if [[ "$needs_privilege" -eq 1 && "$YES" -ne 1 ]]; then
    read -r -p "Remove the Speakeasy service and application files (configuration and data are kept unless you chose to delete them)? [y/N] " reply
    if [[ ! "$reply" =~ ^[Yy]([Ee][Ss])?$ ]]; then
      echo "BLOCKER: uninstall was not approved." >&2
      exit 2
    fi
  fi

  if [[ -f "${SYSTEMD_DIR}/speakeasy-cert-renew.timer" ]]; then
    systemctl_if_available disable --now speakeasy-cert-renew.timer
    systemctl_if_available stop speakeasy-cert-renew.service
    rm -f -- "${SYSTEMD_DIR}/speakeasy-cert-renew."{timer,service}
  fi
  systemctl_if_available disable --now speakeasy-self-host.service
  rm -f -- "${SYSTEMD_DIR}/speakeasy-self-host.service"
  if [[ "$DRY_RUN" -eq 0 ]]; then
    rm -f -- /etc/sysctl.d/99-webrtc-tuning.conf
    if [[ -e /etc/chrony/conf.d/speakeasy-hyperv-phc.conf ]]; then
      rm -f -- /etc/chrony/conf.d/speakeasy-hyperv-phc.conf
      systemctl_if_available try-restart chrony.service
    fi
  else
    rm -f -- "${DATA_ROOT}/sysctl.d/99-webrtc-tuning.conf"
    rm -f -- "${DATA_ROOT}/chrony/conf.d/speakeasy-hyperv-phc.conf"
  fi
  if [[ "$PURGE_DATA" -eq 1 ]]; then
    safe_rm_rf "$INSTALL_ROOT"
    safe_rm_rf "$DATA_ROOT"
    echo "Uninstalled Speakeasy self-host and purged data."
  else
    local entry
    for entry in app node .release-previous .release-next .release-failed .release-swap .release-swap.tmp; do
      rm -rf -- "${INSTALL_ROOT:?}/${entry}"
    done
    echo "Uninstalled Speakeasy self-host. Kept data at ${DATA_ROOT} and configuration, including the server's sign-in secret, at ${INSTALL_ROOT}/config and ${INSTALL_ROOT}/control. Reinstall with the same roots to continue, or uninstall with --purge-data to delete everything."
  fi
  systemctl_if_available daemon-reload
}

if [[ "$ACTION" == "uninstall" ]]; then
  uninstall_systemd
  exit 0
fi

if [[ "$ACTION" == "install" ]]; then
  prompt_mode_if_needed
fi

if [[ "$needs_privilege" -eq 1 && "$YES" -ne 1 ]]; then
  read -r -p "Create system user, write ${INSTALL_ROOT}, ${DATA_ROOT}, systemd metadata, guided WebRTC sysctl tuning, and (on WSL2) clock-rate repair? [y/N] " reply
  if [[ ! "$reply" =~ ^[Yy]([Ee][Ss])?$ ]]; then
    echo "BLOCKER: privileged changes were not approved." >&2
    exit 2
  fi
fi

if [[ "$DRY_RUN" -eq 0 ]]; then
  if [[ -e /etc/speakeasy/speakeasy.env || -e /etc/systemd/system/speakeasy.service ]]; then
    echo "Conflicting Speakeasy configuration or systemd service detected. Archive or remove the conflicting installation before continuing." >&2
    exit 2
  fi
fi

install_certbot_with_apt() {
  if ! command -v apt-get >/dev/null 2>&1 || [[ ! -f /etc/debian_version ]]; then
    return 1
  fi
  if [[ "${EUID}" -ne 0 ]]; then
    echo "BLOCKER: Certbot is missing and apt installation requires root. Re-run with sudo or install certbot first." >&2
    exit 2
  fi
  if [[ "$YES" -ne 1 ]]; then
    read -r -p "Certbot is required for guided DNS-01 TLS. Install certbot with apt now? [y/N] " reply
    if [[ ! "$reply" =~ ^[Yy]([Ee][Ss])?$ ]]; then
      echo "BLOCKER: Certbot installation was not approved." >&2
      exit 2
    fi
  fi
  apt-get update
  DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends certbot
}

if [[ "$DRY_RUN" -eq 0 && "${MODE:-guided}" == "guided" && "$ACTION" == "install" && ! -x "${SCRIPT_DIR}/certbot" ]]; then
  if ! command -v certbot >/dev/null 2>&1; then
    if ! install_certbot_with_apt; then
      echo "BLOCKER: Certbot is missing. Install certbot before guided mode on this distribution." >&2
      exit 2
    fi
  fi
fi

if [[ "$ACTION" == "install" && "$DRY_RUN" -eq 0 && "$START_SERVICE" == "" ]]; then
  if [[ -t 0 && -t 1 ]]; then
    read -r -p "Start and enable speakeasy-self-host.service now? [y/N] " reply
    if [[ "$reply" =~ ^[Yy]([Ee][Ss])?$ ]]; then
      START_SERVICE="yes"
    else
      START_SERVICE="no"
    fi
  else
    echo "BLOCKER: noninteractive installs must pass --start-service=yes or --start-service=no." >&2
    exit 2
  fi
fi

if [[ "$DRY_RUN" -eq 0 && "$needs_privilege" -eq 1 ]]; then
  if ! id -u speakeasy >/dev/null 2>&1; then
    useradd --system --home-dir "$DATA_ROOT" --shell /usr/sbin/nologin speakeasy
  fi
fi

mkdir -p "$INSTALL_ROOT" "$DATA_ROOT" "$SYSTEMD_DIR"

RELEASE_STAGE="${INSTALL_ROOT}/.release-next"
PREVIOUS_RELEASE="${INSTALL_ROOT}/.release-previous"
FAILED_RELEASE="${INSTALL_ROOT}/.release-failed"
SWAP_JOURNAL="${INSTALL_ROOT}/.release-swap"

same_path() {
  [[ "$(cd -- "$1" && pwd -P)" == "$(cd -- "$2" && pwd -P)" ]]
}

abandon_stage() {
  rm -rf -- "${RELEASE_STAGE:?}"
  if [[ "$PAYLOAD_LAYOUT" == "deb" ]]; then
    echo "BLOCKER: $1. The package files were already replaced; reinstall the previous package version to keep running it." >&2
  else
    echo "BLOCKER: $1. The installed version was not replaced." >&2
  fi
  exit 2
}

stage_release() {
  rm -rf -- "${RELEASE_STAGE:?}"
  mkdir -p -- "$RELEASE_STAGE"
  cp -a -- "${SCRIPT_DIR}/app" "${RELEASE_STAGE}/app" || abandon_stage "the new version could not be copied into ${RELEASE_STAGE}"
  cp -a -- "${SCRIPT_DIR}/node" "${RELEASE_STAGE}/node" || abandon_stage "the new version could not be copied into ${RELEASE_STAGE}"
}

read_preflight_result() {
  PENDING_MIGRATIONS="$(printf '%s\n' "$PREFLIGHT_OUTPUT" | sed -n 's/^MIGRATION_SNAPSHOT_PREFLIGHT=.*"pending":\([0-9][0-9]*\).*$/\1/p' | tail -n 1)"
  PREFLIGHT_DIRECTORY="$(printf '%s\n' "$PREFLIGHT_OUTPUT" | sed -n 's/^MIGRATION_SNAPSHOT_PREFLIGHT=.*"directory":"\([^"]*\)".*$/\1/p' | tail -n 1)"
  [[ -n "$PENDING_MIGRATIONS" ]]
}

run_migration_preflight() {
  PREFLIGHT_OUTPUT="$(systemd-run --quiet --wait --pipe --collect --uid=speakeasy --gid=speakeasy \
    -p "EnvironmentFile=${INSTALL_ROOT}/config/server.env" \
    -p "WorkingDirectory=$1/mediasoupServer" \
    "$2" scripts/migrationSnapshotPreflight.js 2>&1)" || return 1
  read_preflight_result
}

validate_release() {
  local app_root="$1" node_bin="$2" required
  local worker="${app_root}/mediasoupServer/node_modules/mediasoup/worker/out/Release/mediasoup-worker"
  for required in "${app_root}/mediasoupServer/server.js" "${app_root}/scripts/self-host/self-host-contract.mjs" "$worker" "${worker}.speakeasy-receipt.json"; do
    if [[ ! -f "$required" ]]; then
      abandon_stage "the new version is incomplete: ${required} is missing"
    fi
  done
  if [[ ! -x "$node_bin" ]] || ! "$node_bin" --input-type=module -e 'const { SELF_HOST_CONTRACT } = await import(process.argv[1]); if (process.versions.node !== SELF_HOST_CONTRACT.nodeVersion) { console.error("bundled Node %s is not %s", process.versions.node, SELF_HOST_CONTRACT.nodeVersion); process.exit(1); }' "${app_root}/scripts/self-host/self-host-contract.mjs"; then
    abandon_stage "the new version's bundled Node runtime does not run or is the wrong version"
  fi
  PENDING_BEFORE=0
  SNAPSHOT_DIRECTORY=""
  if [[ "$DRY_RUN" -eq 0 && -s "${INSTALL_ROOT}/config/server.env" ]]; then
    if ! run_migration_preflight "$app_root" "$node_bin"; then
      abandon_stage "the new version cannot open this server's database: ${PREFLIGHT_OUTPUT}"
    fi
    PENDING_BEFORE="$PENDING_MIGRATIONS"
    SNAPSHOT_DIRECTORY="$PREFLIGHT_DIRECTORY"
  fi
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
  while IFS='=' read -r key value || [[ -n "$key$value" ]]; do
    case "$key" in
      PENDING_BEFORE) [[ "$value" =~ ^[0-9]+$ ]] || refuse_journal; PENDING_BEFORE="$value" ;;
      SERVICE_WAS_ACTIVE) [[ "$value" == 0 || "$value" == 1 ]] || refuse_journal; SERVICE_WAS_ACTIVE="$value" ;;
      START_NOW) [[ "$value" == 0 || "$value" == 1 ]] || refuse_journal; START_NOW="$value" ;;
      SNAPSHOT_DIRECTORY) SNAPSHOT_DIRECTORY="$value" ;;
      *) refuse_journal ;;
    esac
  done < "$SWAP_JOURNAL"
  [[ -n "$PENDING_BEFORE" && -n "$SERVICE_WAS_ACTIVE" && -n "$START_NOW" ]] || refuse_journal
}

write_swap_journal() {
  rm -rf -- "${PREVIOUS_RELEASE:?}"
  (umask 027
    printf 'PENDING_BEFORE=%s\nSERVICE_WAS_ACTIVE=%s\nSTART_NOW=%s\nSNAPSHOT_DIRECTORY=%s\n' "$PENDING_BEFORE" "$SERVICE_WAS_ACTIVE" "$START_NOW" "$SNAPSHOT_DIRECTORY" > "${SWAP_JOURNAL}.tmp"
  )
  sync -- "${SWAP_JOURNAL}.tmp"
  mv -T -- "${SWAP_JOURNAL}.tmp" "$SWAP_JOURNAL"
}

swap_release() {
  if [[ "$LIVE_COMPLETE" -eq 1 ]]; then
    mkdir -p -- "$PREVIOUS_RELEASE"
    mv -T -- "${INSTALL_ROOT}/app" "${PREVIOUS_RELEASE}/app"
    mv -T -- "${INSTALL_ROOT}/node" "${PREVIOUS_RELEASE}/node"
  else
    rm -rf -- "${INSTALL_ROOT:?}/app" "${INSTALL_ROOT:?}/node"
  fi
  mv -T -- "${RELEASE_STAGE}/app" "${INSTALL_ROOT}/app"
  mv -T -- "${RELEASE_STAGE}/node" "${INSTALL_ROOT}/node"
  rmdir -- "$RELEASE_STAGE"
}

restore_previous_release() {
  local component
  mkdir -p -- "$FAILED_RELEASE"
  for component in app node; do
    if [[ -e "${PREVIOUS_RELEASE}/${component}" ]]; then
      rm -rf -- "${FAILED_RELEASE:?}/${component}"
      if [[ -e "${INSTALL_ROOT}/${component}" ]]; then
        mv -T -- "${INSTALL_ROOT}/${component}" "${FAILED_RELEASE}/${component}"
      fi
      mv -T -- "${PREVIOUS_RELEASE}/${component}" "${INSTALL_ROOT}/${component}"
    fi
  done
}

rollback_release() {
  systemctl stop speakeasy-self-host.service
  if run_migration_preflight "${INSTALL_ROOT}/app" "${INSTALL_ROOT}/node/bin/node" && [[ "$PENDING_MIGRATIONS" == "$PENDING_BEFORE" ]]; then
    restore_previous_release
    systemctl start speakeasy-self-host.service
    if wait_for_service_readiness; then
      rm -f -- "$SWAP_JOURNAL"
      echo "BLOCKER: the new version did not become healthy, so the previous version was restored and is running. The failed version is kept at ${FAILED_RELEASE}. Logs: journalctl -u speakeasy-self-host.service" >&2
      exit 2
    fi
    echo "BLOCKER: the new version did not become healthy, and the restored previous version did not become healthy either. Logs: journalctl -u speakeasy-self-host.service" >&2
    exit 2
  fi
  if [[ -n "$SNAPSHOT_DIRECTORY" ]]; then
    echo "BLOCKER: the new version upgraded the database and then failed, so it was not rolled back. Speakeasy is stopped with the new version in place; the previous version is kept at ${PREVIOUS_RELEASE}. The pre-upgrade database backup and its restore command are in ${SNAPSHOT_DIRECTORY}. Logs: journalctl -u speakeasy-self-host.service" >&2
  else
    echo "BLOCKER: the new version upgraded the database and then failed, so it was not rolled back. Speakeasy is stopped with the new version in place; the previous version is kept at ${PREVIOUS_RELEASE}. Logs: journalctl -u speakeasy-self-host.service" >&2
  fi
  exit 2
}

start_and_verify() {
  if [[ "$START_NOW" -eq 0 ]]; then
    rm -f -- "$SWAP_JOURNAL"
    echo "Service start skipped. Start it with: systemctl start speakeasy-self-host.service"
    exit 0
  fi
  if [[ ! -s "${INSTALL_ROOT}/config/server.env" ]]; then
    echo "BLOCKER: ${INSTALL_ROOT}/config/server.env was not written, so the service cannot start." >&2
    exit 2
  fi
  if systemctl restart speakeasy-self-host.service && wait_for_service_readiness; then
    rm -f -- "$SWAP_JOURNAL"
    echo "speakeasy-self-host.service is running and healthy."
    exit 0
  fi
  if [[ -f "$SWAP_JOURNAL" ]]; then
    rollback_release
  fi
  systemctl stop speakeasy-self-host.service
  if [[ "$PAYLOAD_LAYOUT" == "deb" ]]; then
    echo "BLOCKER: Speakeasy did not become healthy, so it is stopped. To run the previous version, install the previous speakeasy-self-host package. Logs: journalctl -u speakeasy-self-host.service" >&2
  else
    echo "BLOCKER: Speakeasy did not become healthy, so it is stopped. Logs: journalctl -u speakeasy-self-host.service" >&2
  fi
  exit 2
}

recover_interrupted_upgrade() {
  read_swap_journal
  if [[ -d "${INSTALL_ROOT}/app" && -d "${INSTALL_ROOT}/node" && -d "${PREVIOUS_RELEASE}/app" && -d "${PREVIOUS_RELEASE}/node" ]]; then
    echo "Resuming an interrupted upgrade: the new version is in place but was not verified."
    if [[ "$DRY_RUN" -eq 1 ]]; then
      START_NOW=0
    fi
    start_and_verify
  fi
  restore_previous_release
  rm -f -- "$SWAP_JOURNAL"
  if [[ "$DRY_RUN" -eq 0 && "$SERVICE_WAS_ACTIVE" -eq 1 ]]; then
    systemctl start speakeasy-self-host.service
    if ! wait_for_service_readiness; then
      echo "BLOCKER: an interrupted upgrade was rolled back, but the previous version did not become healthy. Logs: journalctl -u speakeasy-self-host.service" >&2
      exit 2
    fi
  fi
  echo "An interrupted upgrade was rolled back; the previous version is restored."
}

decide_service_start() {
  START_NOW=0
  ENABLE_NOW=0
  if [[ "$ACTION" == "upgrade" ]]; then
    if [[ "$SERVICE_WAS_ACTIVE" -eq 1 && "$RESTART_POLICY" == "no" ]]; then
      echo "BLOCKER: an upgrade replaces the running files, so the service must restart; stop it first or omit --restart=no." >&2
      exit 2
    fi
    if [[ "$SERVICE_WAS_ACTIVE" -eq 1 || "$RESTART_POLICY" == "yes" ]]; then
      START_NOW=1
    fi
  else
    if [[ "$SERVICE_WAS_ACTIVE" -eq 1 || "$START_SERVICE" == "yes" ]]; then
      START_NOW=1
    fi
    if [[ "$START_SERVICE" == "yes" ]]; then
      ENABLE_NOW=1
    fi
  fi
}

detect_payload_layout() {
  if [[ -d "${SCRIPT_DIR}/app" ]] && same_path "$SCRIPT_DIR" "$INSTALL_ROOT"; then
    PAYLOAD_LAYOUT="deb"
  elif [[ -d "${SCRIPT_DIR}/app" ]]; then
    PAYLOAD_LAYOUT="tarball"
  else
    PAYLOAD_LAYOUT="source"
  fi
}

detect_payload_layout

if [[ -f "$SWAP_JOURNAL" ]]; then
  recover_interrupted_upgrade
fi

SERVICE_WAS_ACTIVE=0
if [[ "$DRY_RUN" -eq 0 ]] && systemctl is-active --quiet speakeasy-self-host.service 2>/dev/null; then
  SERVICE_WAS_ACTIVE=1
fi
decide_service_start

PENDING_BEFORE=0
SNAPSHOT_DIRECTORY=""
if [[ "$PAYLOAD_LAYOUT" == "tarball" ]]; then
  stage_release
  validate_release "${RELEASE_STAGE}/app" "${RELEASE_STAGE}/node/bin/node"
elif [[ "$PAYLOAD_LAYOUT" == "deb" ]]; then
  validate_release "${INSTALL_ROOT}/app" "${INSTALL_ROOT}/node/bin/node"
fi

SKIP_BOOTSTRAP=0
if [[ "$ACTION" == "upgrade" && "$CONFIG_ARG_COUNT" -eq 0 && -s "${INSTALL_ROOT}/config/server.env" ]]; then
  SKIP_BOOTSTRAP=1
fi

if [[ "$SKIP_BOOTSTRAP" -eq 0 ]]; then
  if [[ -z "$MODE" ]]; then
    prompt_mode_if_needed
  fi
  if [[ "$MODE" == "guided" ]]; then
    SYSCTL_ARGS=()
    if [[ "$DRY_RUN" -eq 1 ]]; then
      SYSCTL_ARGS+=(--dry-run "--target=${DATA_ROOT}/sysctl.d/99-webrtc-tuning.conf")
    fi
    if ! "$NODE_BIN" "$TOOL_ROOT/scripts/self-host/apply-linux-sysctl-tuning.mjs" "${SYSCTL_ARGS[@]}"; then
      abandon_stage "host network tuning did not complete; see the messages above"
    fi
    CLOCK_ARGS=()
    if [[ "$DRY_RUN" -eq 1 ]]; then
      CLOCK_ARGS+=(--dry-run "--target=${DATA_ROOT}/chrony/conf.d/speakeasy-hyperv-phc.conf")
    fi
    if ! "$NODE_BIN" "$TOOL_ROOT/scripts/self-host/wsl-clock-sync.mjs" "${CLOCK_ARGS[@]}"; then
      abandon_stage "host clock repair did not complete; see the messages above"
    fi
  fi
  if ! "$NODE_BIN" "$TOOL_ROOT/scripts/self-host/bootstrap-self-host-linux.mjs" "--tool-root=${TOOL_ROOT}" "${BOOTSTRAP_ARGS[@]}"; then
    abandon_stage "setup did not complete; see the messages above"
  fi
fi

LIVE_COMPLETE=0
if [[ "$PAYLOAD_LAYOUT" == "tarball" ]]; then
  if [[ -d "${INSTALL_ROOT}/app" && -d "${INSTALL_ROOT}/node" ]]; then
    LIVE_COMPLETE=1
    write_swap_journal
  fi
  if [[ "$SERVICE_WAS_ACTIVE" -eq 1 ]]; then
    systemctl stop speakeasy-self-host.service
  fi
  swap_release
fi

if [[ -f "$INSTALL_ROOT/config/server.env" ]] && grep -qx 'SELFHOST_SETUP_MODE=cloud' "$INSTALL_ROOT/config/server.env"; then
  MODE=cloud
fi
RELOAD_DIRECTIVE=""
if [[ "$MODE" == cloud ]]; then
  RELOAD_DIRECTIVE="ExecReload=/bin/kill -HUP \$MAINPID"
  cat > "$SYSTEMD_DIR/speakeasy-cert-renew.service" <<UNIT
[Unit]
Description=Renew the Speakeasy TLS certificate
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
EnvironmentFile=${INSTALL_ROOT}/config/server.env
Environment="SPEAKEASY_TLS_DIRECTORY=${INSTALL_ROOT}/control/served-tls"
ExecStart=/usr/bin/certbot renew --non-interactive --cert-name \${DOMAIN} --config-dir "${INSTALL_ROOT}/control/certs" --work-dir "${INSTALL_ROOT}/control/certbot-work" --logs-dir "${INSTALL_ROOT}/control/certbot-logs" --deploy-hook "/bin/bash '${INSTALL_ROOT}/app/scripts/self-host/deploy-cloud-certificate.sh'"
ExecStartPost=/usr/bin/env "RENEWED_LINEAGE=${INSTALL_ROOT}/control/certs/live/\${DOMAIN}" /bin/bash "${INSTALL_ROOT}/app/scripts/self-host/deploy-cloud-certificate.sh"
UNIT
  cat > "$SYSTEMD_DIR/speakeasy-cert-renew.timer" <<'UNIT'
[Unit]
Description=Check the Speakeasy TLS certificate twice daily

[Timer]
OnCalendar=*-*-* 00,12:00:00
RandomizedDelaySec=1h
Persistent=true

[Install]
WantedBy=timers.target
UNIT
fi
UNIT_PATH="$SYSTEMD_DIR/speakeasy-self-host.service"
cat > "$UNIT_PATH" <<UNIT
[Unit]
Description=Speakeasy self-host server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
Environment="SPEAKEASY_HOME=${DATA_ROOT}"
EnvironmentFile=${INSTALL_ROOT}/config/server.env
WorkingDirectory=${INSTALL_ROOT}/app/mediasoupServer
ExecStart=${INSTALL_ROOT}/node/bin/node server.js
${RELOAD_DIRECTIVE}
Restart=on-failure
RestartSec=5
User=speakeasy
Group=speakeasy
AmbientCapabilities=CAP_NET_BIND_SERVICE
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
UNIT

if [[ "$DRY_RUN" -eq 0 && "$needs_privilege" -eq 1 ]]; then
  readable=("${INSTALL_ROOT}/config")
  if [[ "$MODE" == cloud ]]; then
    chown root:speakeasy "${INSTALL_ROOT}/control"
    chmod 0750 "${INSTALL_ROOT}/control"
  else
    readable+=("${INSTALL_ROOT}/control")
  fi
  chown -R root:speakeasy "${readable[@]}"
  chmod -R g-w,o-rwx "${readable[@]}"
  chmod -R g+rX "${readable[@]}"
  chown -R speakeasy:speakeasy "$DATA_ROOT"
  systemctl daemon-reload
fi

echo "Rendered systemd unit: $UNIT_PATH"
write_install_record

if [[ "$DRY_RUN" -eq 1 ]]; then
  rm -f -- "$SWAP_JOURNAL"
  echo "Dry run complete; service start/restart skipped."
  exit 0
fi

if [[ "$MODE" == cloud ]]; then
  systemctl enable --now speakeasy-cert-renew.timer
fi

if [[ "$ENABLE_NOW" -eq 1 ]]; then
  systemctl enable speakeasy-self-host.service
fi
start_and_verify
