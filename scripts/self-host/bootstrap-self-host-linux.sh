#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO_ROOT=$(cd "$SCRIPT_DIR/../.." && pwd)
CONTRACT_PATH="$REPO_ROOT/installer/self-host/bootstrap-contract.json"
PROFILE_PATH="$REPO_ROOT/installer/self-host/linux/runtime-profile.json"
NODE_CLI_PATH="${SELFHOST_BOOTSTRAP_NODE_CLI:-$REPO_ROOT/scripts/self-host/bootstrap-self-host.mjs}"
NODE_BIN="${NODE_BIN:-}"

PUBLIC_HOSTNAME="${PUBLIC_HOSTNAME:-}"
ADMIN_EMAIL="${ADMIN_EMAIL:-}"
ACME_EMAIL="${ACME_EMAIL:-}"
DDNS_MODE="${DDNS_MODE:-}"
DDNS_PROVIDER="${DDNS_PROVIDER:-}"
DDNS_HOSTNAME="${DDNS_HOSTNAME:-}"
DDNS_TOKEN_FILE="${DDNS_TOKEN_FILE:-}"
SELFHOST_INSTALL_ROOT="${SELFHOST_INSTALL_ROOT:-}"
SELFHOST_DATA_ROOT="${SELFHOST_DATA_ROOT:-}"
SELFHOST_CONFIG_ROOT="${SELFHOST_CONFIG_ROOT:-}"
SELFHOST_LOG_ROOT="${SELFHOST_LOG_ROOT:-}"
SELFHOST_CERT_ROOT="${SELFHOST_CERT_ROOT:-}"
SELFHOST_DATABASE_ROOT="${SELFHOST_DATABASE_ROOT:-}"
SELFHOST_SERVICE_ROOT="${SELFHOST_SERVICE_ROOT:-}"
SELFHOST_HOME="${SELFHOST_HOME:-${SPEAKEASY_HOME:-}}"
SELFHOST_CONFIG_PATH="${SELFHOST_CONFIG_PATH:-}"
SELFHOST_SERVICE_METADATA="${SELFHOST_SERVICE_METADATA:-}"
SELFHOST_SERVICE_ACTION="${SELFHOST_SERVICE_ACTION:-none}"
SELFHOST_SERVICE_NAME="${SELFHOST_SERVICE_NAME:-}"
SELFHOST_SERVICE_UNIT="${SELFHOST_SERVICE_UNIT:-}"
SELFHOST_SERVICE_DESCRIPTION="${SELFHOST_SERVICE_DESCRIPTION:-}"
SELFHOST_SERVICE_EXEC_START="${SELFHOST_SERVICE_EXEC_START:-}"
SELFHOST_SERVICE_WORKING_DIRECTORY="${SELFHOST_SERVICE_WORKING_DIRECTORY:-}"
SELFHOST_SERVICE_USER="${SELFHOST_SERVICE_USER:-}"
SELFHOST_SERVICE_GROUP="${SELFHOST_SERVICE_GROUP:-}"
SELFHOST_SERVICE_RESTART="${SELFHOST_SERVICE_RESTART:-on-failure}"
SELFHOST_INSTALL_SERVICE=false
SELFHOST_ENABLE_SERVICE=false
SELFHOST_START_SERVICE=false
SELFHOST_SHOW_CONTRACT=false

unit_name_from_service_name() {
  local service_name=$1
  if [[ "$service_name" == *.service ]]; then
    printf '%s\n' "$service_name"
    return
  fi

  printf '%s.service\n' "$service_name"
}

bootstrap_arg() {
  local key=$1
  local value=$2

  if [[ -n "$value" ]]; then
    NODE_ARGS+=("--$key=$value")
  fi
}

parse_bool() {
  case "${1:-}" in
    1|true|TRUE|yes|YES|on|ON) return 0 ;;
    *) return 1 ;;
  esac
}

require_command() {
  local command_name=$1
  if ! command -v "$command_name" >/dev/null 2>&1; then
    echo "Missing required command: $command_name" >&2
    exit 1
  fi
}

resolve_default_node_bin() {
  local packaged_node_bin="$REPO_ROOT/runtime/node/bin/node"
  local flat_packaged_node_bin="$REPO_ROOT/runtime/node"

  if [[ -n "$NODE_BIN" ]]; then
    printf '%s\n' "$NODE_BIN"
    return
  fi

  if [[ -n "${SELFHOST_NODE_BIN:-}" ]]; then
    printf '%s\n' "$SELFHOST_NODE_BIN"
    return
  fi

  if [[ -x "$packaged_node_bin" ]]; then
    printf '%s\n' "$packaged_node_bin"
    return
  fi

  if [[ -x "$flat_packaged_node_bin" ]]; then
    printf '%s\n' "$flat_packaged_node_bin"
    return
  fi

  printf 'node\n'
}

require_node_bin() {
  if [[ "$NODE_BIN" == */* ]]; then
    if [[ ! -x "$NODE_BIN" ]]; then
      echo "Node runtime is not executable: $NODE_BIN" >&2
      exit 1
    fi
    return
  fi

  require_command "$NODE_BIN"
}

json_value() {
  local file_path=$1
  local query=$2

  "$NODE_BIN" --input-type=module - "$file_path" "$query" <<'NODE'
import fs from 'fs';

const [filePath, query] = process.argv.slice(2);
const payload = JSON.parse(fs.readFileSync(filePath, 'utf8'));
const value = query.split('.').reduce((current, key) => current?.[key], payload);

if (value === undefined || value === null) {
  process.exit(2);
}

if (typeof value === 'object') {
  process.stdout.write(JSON.stringify(value));
} else {
  process.stdout.write(String(value));
}
NODE
}

resolve_service_metadata_path() {
  if [[ -n "$SELFHOST_SERVICE_METADATA" ]]; then
    printf '%s\n' "$SELFHOST_SERVICE_METADATA"
    return
  fi

  if [[ -n "$SELFHOST_HOME" ]]; then
    printf '%s\n' "$SELFHOST_HOME/service/service-config.json"
    return
  fi

  if [[ -n "$SELFHOST_DATA_ROOT" ]]; then
    printf '%s\n' "$SELFHOST_DATA_ROOT/service/service-config.json"
    return
  fi

  echo ""
}

load_service_defaults_from_metadata() {
  local metadata_path=$1

  if [[ ! -f "$metadata_path" ]]; then
    return
  fi

  SELFHOST_SERVICE_NAME="${SELFHOST_SERVICE_NAME:-$(json_value "$metadata_path" service.name 2>/dev/null || true)}"
  SELFHOST_SERVICE_UNIT="${SELFHOST_SERVICE_UNIT:-$(json_value "$metadata_path" service.unitPath 2>/dev/null || true)}"
  SELFHOST_SERVICE_DESCRIPTION="${SELFHOST_SERVICE_DESCRIPTION:-$(json_value "$metadata_path" service.description 2>/dev/null || true)}"
  SELFHOST_SERVICE_EXEC_START="${SELFHOST_SERVICE_EXEC_START:-$(json_value "$metadata_path" service.execStart 2>/dev/null || true)}"
  SELFHOST_SERVICE_WORKING_DIRECTORY="${SELFHOST_SERVICE_WORKING_DIRECTORY:-$(json_value "$metadata_path" service.workingDirectory 2>/dev/null || true)}"
  SELFHOST_SERVICE_USER="${SELFHOST_SERVICE_USER:-$(json_value "$metadata_path" service.user 2>/dev/null || true)}"
  SELFHOST_SERVICE_GROUP="${SELFHOST_SERVICE_GROUP:-$(json_value "$metadata_path" service.group 2>/dev/null || true)}"
  SELFHOST_SERVICE_RESTART="${SELFHOST_SERVICE_RESTART:-$(json_value "$metadata_path" service.restart 2>/dev/null || true)}"
}

write_systemd_unit() {
  local metadata_path=$1
  local service_name=$2
  local unit_path=$3
  local exec_start=$4
  local working_directory=$5
  local description=$6
  local service_user=$7
  local service_group=$8
  local service_restart=$9

  if [[ -z "$service_name" ]]; then
    echo "Service metadata is missing service.name." >&2
    exit 1
  fi

  if [[ -z "$exec_start" ]]; then
    echo "Service metadata is missing service.execStart; cannot generate a systemd unit." >&2
    exit 1
  fi

  if [[ -z "$unit_path" ]]; then
    unit_path="/etc/systemd/system/$(unit_name_from_service_name "$service_name")"
  fi

  local tmp_unit
  tmp_unit=$(mktemp)

  {
    echo "[Unit]"
    echo "Description=${description:-Speakeasy Self Host}"
    echo "Wants=network-online.target"
    echo "After=network-online.target"
    echo
    echo "[Service]"
    echo "Type=simple"
    if [[ -n "$working_directory" ]]; then
      echo "WorkingDirectory=${working_directory}"
    fi
    if [[ -f "${SELFHOST_CONFIG_PATH:-}" ]]; then
      echo "EnvironmentFile=${SELFHOST_CONFIG_PATH}"
    elif [[ -n "$SELFHOST_HOME" && -f "$SELFHOST_HOME/config/server.env" ]]; then
      echo "EnvironmentFile=$SELFHOST_HOME/config/server.env"
    fi
    if [[ -n "$service_user" ]]; then
      echo "User=${service_user}"
    fi
    if [[ -n "$service_group" ]]; then
      echo "Group=${service_group}"
    fi
    echo "ExecStart=${exec_start}"
    echo "Restart=${service_restart:-on-failure}"
    echo "RestartSec=5"
    echo
    echo "[Install]"
    echo "WantedBy=multi-user.target"
  } > "$tmp_unit"

  if [[ "$(id -u)" -eq 0 ]]; then
    install -D -m 0644 "$tmp_unit" "$unit_path"
  else
    require_command sudo
    sudo install -D -m 0644 "$tmp_unit" "$unit_path"
  fi

  rm -f "$tmp_unit"

  printf '%s\n' "$unit_path"
}

run_systemctl() {
  local action=$1
  local unit_name=$2

  if [[ "$(id -u)" -eq 0 ]]; then
    systemctl "$action" "$unit_name"
    return
  fi

  require_command sudo
  sudo systemctl "$action" "$unit_name"
}

if [[ $# -gt 0 ]]; then
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --show-contract)
        SELFHOST_SHOW_CONTRACT=true
        shift
        ;;
      --home=*)
        SELFHOST_HOME="${1#*=}"
        shift
        ;;
      --home)
        SELFHOST_HOME="${2:-}"
        shift 2
        ;;
      --config=*)
        SELFHOST_CONFIG_PATH="${1#*=}"
        shift
        ;;
      --config)
        SELFHOST_CONFIG_PATH="${2:-}"
        shift 2
        ;;
      --public-hostname=*)
        PUBLIC_HOSTNAME="${1#*=}"
        shift
        ;;
      --public-hostname)
        PUBLIC_HOSTNAME="${2:-}"
        shift 2
        ;;
      --admin-email=*)
        ADMIN_EMAIL="${1#*=}"
        shift
        ;;
      --admin-email)
        ADMIN_EMAIL="${2:-}"
        shift 2
        ;;
      --acme-email=*)
        ACME_EMAIL="${1#*=}"
        shift
        ;;
      --acme-email)
        ACME_EMAIL="${2:-}"
        shift 2
        ;;
      --ddns-mode=*)
        DDNS_MODE="${1#*=}"
        shift
        ;;
      --ddns-mode)
        DDNS_MODE="${2:-}"
        shift 2
        ;;
      --ddns-provider=*)
        DDNS_PROVIDER="${1#*=}"
        shift
        ;;
      --ddns-provider)
        DDNS_PROVIDER="${2:-}"
        shift 2
        ;;
      --ddns-hostname=*)
        DDNS_HOSTNAME="${1#*=}"
        shift
        ;;
      --ddns-hostname)
        DDNS_HOSTNAME="${2:-}"
        shift 2
        ;;
      --ddns-token-file=*)
        DDNS_TOKEN_FILE="${1#*=}"
        shift
        ;;
      --ddns-token-file)
        DDNS_TOKEN_FILE="${2:-}"
        shift 2
        ;;
      --install-root=*)
        SELFHOST_INSTALL_ROOT="${1#*=}"
        shift
        ;;
      --install-root)
        SELFHOST_INSTALL_ROOT="${2:-}"
        shift 2
        ;;
      --data-root=*)
        SELFHOST_DATA_ROOT="${1#*=}"
        shift
        ;;
      --data-root)
        SELFHOST_DATA_ROOT="${2:-}"
        shift 2
        ;;
      --config-root=*)
        SELFHOST_CONFIG_ROOT="${1#*=}"
        shift
        ;;
      --config-root)
        SELFHOST_CONFIG_ROOT="${2:-}"
        shift 2
        ;;
      --log-root=*)
        SELFHOST_LOG_ROOT="${1#*=}"
        shift
        ;;
      --log-root)
        SELFHOST_LOG_ROOT="${2:-}"
        shift 2
        ;;
      --cert-root=*)
        SELFHOST_CERT_ROOT="${1#*=}"
        shift
        ;;
      --cert-root)
        SELFHOST_CERT_ROOT="${2:-}"
        shift 2
        ;;
      --database-root=*)
        SELFHOST_DATABASE_ROOT="${1#*=}"
        shift
        ;;
      --database-root)
        SELFHOST_DATABASE_ROOT="${2:-}"
        shift 2
        ;;
      --service-root=*)
        SELFHOST_SERVICE_ROOT="${1#*=}"
        shift
        ;;
      --service-root)
        SELFHOST_SERVICE_ROOT="${2:-}"
        shift 2
        ;;
      --service-action=*)
        SELFHOST_SERVICE_ACTION="${1#*=}"
        shift
        ;;
      --service-action)
        SELFHOST_SERVICE_ACTION="${2:-}"
        shift 2
        ;;
      --service-metadata=*)
        SELFHOST_SERVICE_METADATA="${1#*=}"
        shift
        ;;
      --service-metadata)
        SELFHOST_SERVICE_METADATA="${2:-}"
        shift 2
        ;;
      --service-name=*)
        SELFHOST_SERVICE_NAME="${1#*=}"
        shift
        ;;
      --service-name)
        SELFHOST_SERVICE_NAME="${2:-}"
        shift 2
        ;;
      --service-unit=*)
        SELFHOST_SERVICE_UNIT="${1#*=}"
        shift
        ;;
      --service-unit)
        SELFHOST_SERVICE_UNIT="${2:-}"
        shift 2
        ;;
      --service-description=*)
        SELFHOST_SERVICE_DESCRIPTION="${1#*=}"
        shift
        ;;
      --service-description)
        SELFHOST_SERVICE_DESCRIPTION="${2:-}"
        shift 2
        ;;
      --service-exec=*)
        SELFHOST_SERVICE_EXEC_START="${1#*=}"
        shift
        ;;
      --service-exec)
        SELFHOST_SERVICE_EXEC_START="${2:-}"
        shift 2
        ;;
      --service-working-directory=*)
        SELFHOST_SERVICE_WORKING_DIRECTORY="${1#*=}"
        shift
        ;;
      --service-working-directory)
        SELFHOST_SERVICE_WORKING_DIRECTORY="${2:-}"
        shift 2
        ;;
      --service-user=*)
        SELFHOST_SERVICE_USER="${1#*=}"
        shift
        ;;
      --service-user)
        SELFHOST_SERVICE_USER="${2:-}"
        shift 2
        ;;
      --service-group=*)
        SELFHOST_SERVICE_GROUP="${1#*=}"
        shift
        ;;
      --service-group)
        SELFHOST_SERVICE_GROUP="${2:-}"
        shift 2
        ;;
      --service-restart=*)
        SELFHOST_SERVICE_RESTART="${1#*=}"
        shift
        ;;
      --service-restart)
        SELFHOST_SERVICE_RESTART="${2:-}"
        shift 2
        ;;
      --install-service)
        SELFHOST_INSTALL_SERVICE=true
        shift
        ;;
      --enable-service)
        SELFHOST_ENABLE_SERVICE=true
        shift
        ;;
      --start-service)
        SELFHOST_START_SERVICE=true
        shift
        ;;
      --)
        shift
        break
        ;;
      *)
        echo "Unknown argument: $1" >&2
        exit 1
        ;;
    esac
  done
fi

if $SELFHOST_SHOW_CONTRACT; then
  echo "Linux self-host bootstrap wrapper"
  echo "Contract: $CONTRACT_PATH"
  echo "Profile:  $PROFILE_PATH"
  echo
  cat "$CONTRACT_PATH"
  exit 0
fi

if [[ -z "$PUBLIC_HOSTNAME" ]]; then
  echo "PUBLIC_HOSTNAME is required. Pass --public-hostname or set PUBLIC_HOSTNAME." >&2
  exit 1
fi

if [[ -z "$ADMIN_EMAIL" ]]; then
  echo "ADMIN_EMAIL is required. Pass --admin-email or set ADMIN_EMAIL." >&2
  exit 1
fi

if [[ -z "$ACME_EMAIL" ]]; then
  echo "ACME_EMAIL is required. Pass --acme-email or set ACME_EMAIL." >&2
  exit 1
fi

if [[ ! -f "$NODE_CLI_PATH" ]]; then
  echo "Shared Node bootstrap CLI not found at: $NODE_CLI_PATH" >&2
  exit 1
fi

NODE_BIN=$(resolve_default_node_bin)
require_node_bin

NODE_ARGS=()
bootstrap_arg "platform" "linux"
bootstrap_arg "data-root" "${SELFHOST_DATA_ROOT:-$SELFHOST_HOME}"
bootstrap_arg "public-hostname" "$PUBLIC_HOSTNAME"
bootstrap_arg "admin-email" "$ADMIN_EMAIL"
bootstrap_arg "acme-email" "$ACME_EMAIL"
bootstrap_arg "ddns-mode" "$DDNS_MODE"
bootstrap_arg "ddns-provider" "$DDNS_PROVIDER"
bootstrap_arg "ddns-hostname" "$DDNS_HOSTNAME"
bootstrap_arg "ddns-token-file" "$DDNS_TOKEN_FILE"
bootstrap_arg "install-root" "$SELFHOST_INSTALL_ROOT"
bootstrap_arg "config-root" "$SELFHOST_CONFIG_ROOT"
bootstrap_arg "log-root" "$SELFHOST_LOG_ROOT"
bootstrap_arg "cert-root" "$SELFHOST_CERT_ROOT"
bootstrap_arg "database-root" "$SELFHOST_DATABASE_ROOT"
bootstrap_arg "service-root" "$SELFHOST_SERVICE_ROOT"
bootstrap_arg "service-name" "$SELFHOST_SERVICE_NAME"
bootstrap_arg "service-description" "$SELFHOST_SERVICE_DESCRIPTION"
bootstrap_arg "service-user" "$SELFHOST_SERVICE_USER"
bootstrap_arg "service-group" "$SELFHOST_SERVICE_GROUP"
bootstrap_arg "service-restart" "$SELFHOST_SERVICE_RESTART"
bootstrap_arg "service-unit" "$SELFHOST_SERVICE_UNIT"
bootstrap_arg "service-metadata-path" "$SELFHOST_SERVICE_METADATA"

echo "Bootstrapping Linux self-host runtime for ${PUBLIC_HOSTNAME}..."
echo "Node runtime: $NODE_BIN"
BOOTSTRAP_JSON=$("$NODE_BIN" "$NODE_CLI_PATH" --json "${NODE_ARGS[@]}")

SERVICE_METADATA_PATH=$(printf '%s' "$BOOTSTRAP_JSON" | "$NODE_BIN" --input-type=module -e "const chunks=[]; for await (const chunk of process.stdin) chunks.push(chunk); const payload=JSON.parse(chunks.join('')); process.stdout.write(payload.serviceMetadataPath || '');")
if [[ -z "$SERVICE_METADATA_PATH" ]]; then
  SERVICE_METADATA_PATH=$(resolve_service_metadata_path)
fi
if [[ -n "$SERVICE_METADATA_PATH" ]]; then
  load_service_defaults_from_metadata "$SERVICE_METADATA_PATH"
fi

if parse_bool "${SELFHOST_INSTALL_SERVICE}" || parse_bool "${SELFHOST_ENABLE_SERVICE}" || parse_bool "${SELFHOST_START_SERVICE}" || [[ "$SELFHOST_SERVICE_ACTION" != "none" ]]; then
  if [[ -z "$SERVICE_METADATA_PATH" ]]; then
    echo "Service actions requested, but no service metadata path is available." >&2
    exit 1
  fi

  if [[ ! -f "$SERVICE_METADATA_PATH" ]]; then
    echo "Service metadata not found: $SERVICE_METADATA_PATH" >&2
    exit 1
  fi

  if [[ -z "$SELFHOST_SERVICE_NAME" ]]; then
    echo "Service metadata is missing service.name." >&2
    exit 1
  fi

  if [[ -z "$SELFHOST_SERVICE_EXEC_START" ]]; then
    echo "Service metadata is missing service.execStart; cannot manage systemd." >&2
    exit 1
  fi

  if [[ "$SELFHOST_SERVICE_ACTION" == "install" || "$SELFHOST_SERVICE_ACTION" == "install-enable-start" || "$SELFHOST_SERVICE_ACTION" == "install-enable" || "$SELFHOST_SERVICE_ACTION" == "install-start" ]]; then
    UNIT_PATH=$(write_systemd_unit \
      "$SERVICE_METADATA_PATH" \
      "$SELFHOST_SERVICE_NAME" \
      "$SELFHOST_SERVICE_UNIT" \
      "$SELFHOST_SERVICE_EXEC_START" \
      "$SELFHOST_SERVICE_WORKING_DIRECTORY" \
      "$SELFHOST_SERVICE_DESCRIPTION" \
      "$SELFHOST_SERVICE_USER" \
      "$SELFHOST_SERVICE_GROUP" \
      "$SELFHOST_SERVICE_RESTART")
    echo "Installed systemd unit: $UNIT_PATH"
  fi

  if parse_bool "${SELFHOST_ENABLE_SERVICE}" || [[ "$SELFHOST_SERVICE_ACTION" == "enable" || "$SELFHOST_SERVICE_ACTION" == "install-enable-start" || "$SELFHOST_SERVICE_ACTION" == "install-enable" ]]; then
    local_unit_name=$(unit_name_from_service_name "$SELFHOST_SERVICE_NAME")
    if [[ "$(id -u)" -eq 0 ]]; then
      systemctl daemon-reload
    else
      require_command sudo
      sudo systemctl daemon-reload
    fi
    run_systemctl enable "$local_unit_name"
    echo "Enabled systemd service: $local_unit_name"
  fi

  if parse_bool "${SELFHOST_START_SERVICE}" || [[ "$SELFHOST_SERVICE_ACTION" == "start" || "$SELFHOST_SERVICE_ACTION" == "install-enable-start" || "$SELFHOST_SERVICE_ACTION" == "install-start" ]]; then
    local_unit_name=$(unit_name_from_service_name "$SELFHOST_SERVICE_NAME")
    run_systemctl start "$local_unit_name"
    echo "Started systemd service: $local_unit_name"
  fi
fi

echo "Linux self-host bootstrap complete."
echo "Runtime home: ${SELFHOST_HOME:-${SELFHOST_DATA_ROOT:-<shared runtime default>}}"
echo "Public hostname: ${PUBLIC_HOSTNAME}"
echo "Bootstrap contract: $CONTRACT_PATH"
echo "Linux profile: $PROFILE_PATH"
