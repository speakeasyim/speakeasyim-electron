#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'USAGE'
Usage: speakeasy-self-host.setup --mode=guided|advanced [options]

Guided setup writes server.env, bootstrap-state.json, ddns-state.json,
tls-state.json, and port-state.json under $SNAP_COMMON.

Modes:
  guided    Recommended first install. Prompts for domain, email, DDNS token, and uses local SQLite.
  advanced  Uses config JSON. Use for Postgres/DATABASE_URL, custom TLS, static DNS,
            reverse proxy, or externally managed services.
            In a terminal, omit --config and choose edit or walkthrough to create one.

Examples:
  sudo speakeasy-self-host.setup --mode=guided --ddns-provider=desec \
    --domain=speakeasy.example.dedyn.io --email=admin@example.com \
    --env-file=/root/speakeasy-self-host.env

  sudo speakeasy-self-host.setup --mode=advanced --config=$SNAP_COMMON/advanced.json

  sudo speakeasy-self-host.setup --mode=advanced --advanced-config-mode=walkthrough

  sudo speakeasy-self-host.setup --mode=advanced --advanced-config-mode=edit \
    --advanced-config-output=$SNAP_COMMON/advanced.json

After setup writes server.env, start the disabled-by-default daemon with:
  sudo snap start --enable speakeasy-self-host.daemon

For guided Certbot-managed TLS, enable the disabled-by-default renewal timer with:
  sudo snap start --enable speakeasy-self-host.cert-renew

Strict Snap cannot apply host WebRTC UDP sysctl tuning. Apply it on the host/VM
before starting the daemon:
  /etc/sysctl.d/99-webrtc-tuning.conf
USAGE
}

if [[ "${1:-}" == "--help" || "${1:-}" == "-h" ]]; then
  usage
  exit 0
fi

for arg in "$@"; do
  case "$arg" in
    --ddns-token=*|--better-auth-secret=*|--better-auth-secrets=*)
      echo "BLOCKER: secrets must be supplied through --env-file, not command-line arguments." >&2
      exit 2
      ;;
  esac
done

: "${SNAP:?SNAP must be set by snapd.}"
: "${SNAP_COMMON:?SNAP_COMMON must be set by snapd.}"

if [[ "${EUID}" -ne 0 ]]; then
  echo "BLOCKER: Snap setup writes system data under ${SNAP_COMMON}. Re-run with sudo." >&2
  exit 2
fi

INSTALL_ROOT="${SNAP}/opt/speakeasy-self-host"
APP_ROOT="${INSTALL_ROOT}/app"
NODE_BIN="${INSTALL_ROOT}/node/bin/node"
CERTBOT_BIN="${SNAP}/usr/bin/certbot"
HOME_ROOT="${SNAP_COMMON}/home"
TMP_ROOT="${SNAP_COMMON}/tmp"

mkdir -p "${SNAP_COMMON}" "${HOME_ROOT}" "${TMP_ROOT}"
export HOME="${HOME_ROOT}"
export TMPDIR="${TMP_ROOT}"
export PATH="${INSTALL_ROOT}/node/bin:${SNAP}/usr/bin:${PATH}"
export PYTHONPATH="${SNAP}/usr/lib/python3/dist-packages:${SNAP}/usr/lib/python3.12/dist-packages:${PYTHONPATH:-}"

ADVANCED_MODE=0
for arg in "$@"; do
  if [[ "$arg" == "--mode=advanced" ]]; then
    ADVANCED_MODE=1
  fi
done

if [[ "$ADVANCED_MODE" -eq 0 ]]; then
  cat >&2 <<'SYSCTL'
Strict Snap cannot apply host WebRTC UDP sysctl tuning.
For live media, apply this on the host/VM before starting the daemon:

/etc/sysctl.d/99-webrtc-tuning.conf
net.core.rmem_max = 33554432
net.core.wmem_max = 33554432
net.core.netdev_max_backlog = 5000
net.ipv4.udp_rmem_min = 131072
net.ipv4.udp_wmem_min = 131072

Then reload with: sudo sysctl --system
SYSCTL
fi

exec "${NODE_BIN}" "${APP_ROOT}/scripts/self-host/bootstrap-self-host-linux.mjs" \
  "--install-root=${INSTALL_ROOT}" \
  "--data-root=${SNAP_COMMON}" \
  "--tool-root=${APP_ROOT}" \
  "--certbot-runner=snap" \
  "--host-sysctl-context=snap" \
  "--snap-root=${SNAP}" \
  "--snap-install-root=${INSTALL_ROOT}" \
  "--snap-tool-root=${APP_ROOT}" \
  "--snap-node=${NODE_BIN}" \
  "--snap-certbot=${CERTBOT_BIN}" \
  "$@"
