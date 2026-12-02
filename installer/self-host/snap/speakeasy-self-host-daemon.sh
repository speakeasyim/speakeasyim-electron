#!/usr/bin/env bash
set -euo pipefail

: "${SNAP:?SNAP must be set by snapd.}"
: "${SNAP_COMMON:?SNAP_COMMON must be set by snapd.}"

INSTALL_ROOT="${SNAP}/opt/speakeasy-self-host"
APP_ROOT="${INSTALL_ROOT}/app"
NODE_BIN="${INSTALL_ROOT}/node/bin/node"
ENV_FILE="${SNAP_COMMON}/server.env"
HOME_ROOT="${SNAP_COMMON}/home"
TMP_ROOT="${SNAP_COMMON}/tmp"

if [[ ! -f "${ENV_FILE}" ]]; then
  echo "BLOCKER: ${ENV_FILE} is missing. Run speakeasy-self-host.setup before starting the daemon." >&2
  exit 2
fi

mkdir -p "${HOME_ROOT}" "${TMP_ROOT}"
export SPEAKEASY_HOME="${SNAP_COMMON}"
export HOME="${HOME_ROOT}"
export TMPDIR="${TMP_ROOT}"
export PATH="${INSTALL_ROOT}/node/bin:${SNAP}/usr/bin:${PATH}"

cd "${APP_ROOT}/mediasoupServer"
exec "${NODE_BIN}" "--env-file=${ENV_FILE}" server.js
