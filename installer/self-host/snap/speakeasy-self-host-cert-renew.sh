#!/usr/bin/env bash
set -euo pipefail

: "${SNAP:?SNAP must be set by snapd.}"
: "${SNAP_COMMON:?SNAP_COMMON must be set by snapd.}"

INSTALL_ROOT="${SNAP}/opt/speakeasy-self-host"
NODE_BIN="${INSTALL_ROOT}/node/bin/node"
ENV_FILE="${SNAP_COMMON}/server.env"
HOME_ROOT="${SNAP_COMMON}/home"
TMP_ROOT="${SNAP_COMMON}/tmp"
CERT_ROOT="${SNAP_COMMON}/certs"
CERTBOT_CONFIG_FILE="${SNAP_COMMON}/certbot-cli.ini"
WORK_ROOT="${SNAP_COMMON}/certbot-work"
LOGS_ROOT="${SNAP_COMMON}/certbot-logs"
MARKER="${SNAP_COMMON}/cert-renewed.marker"
DEPLOY_HOOK="${SNAP_COMMON}/cert-renew-deploy.sh"

if [[ ! -f "${ENV_FILE}" ]]; then
  echo "BLOCKER: ${ENV_FILE} is missing. Run speakeasy-self-host.setup before certificate renewal." >&2
  exit 2
fi

if ! command -v python3 >/dev/null 2>&1; then
  echo "BLOCKER: python3 is required to run bundled Certbot." >&2
  exit 2
fi

mkdir -p "${HOME_ROOT}" "${TMP_ROOT}" "${CERT_ROOT}" "${WORK_ROOT}" "${LOGS_ROOT}"
touch "${CERTBOT_CONFIG_FILE}"
chmod 0640 "${CERTBOT_CONFIG_FILE}"
export HOME="${HOME_ROOT}"
export TMPDIR="${TMP_ROOT}"
export PATH="${INSTALL_ROOT}/node/bin:${SNAP}/usr/bin:${PATH}"
export PYTHONPATH="${SNAP}/usr/lib/python3/dist-packages:${SNAP}/usr/lib/python3.12/dist-packages:${PYTHONPATH:-}"
export SPEAKEASY_CERT_RENEW_MARKER="${MARKER}"

cat > "${DEPLOY_HOOK}" <<'HOOK'
#!/usr/bin/env bash
set -euo pipefail
: "${SPEAKEASY_CERT_RENEW_MARKER:?SPEAKEASY_CERT_RENEW_MARKER must be set.}"
touch "${SPEAKEASY_CERT_RENEW_MARKER}"
HOOK
chmod 0750 "${DEPLOY_HOOK}"

rm -f "${MARKER}"
"${NODE_BIN}" "--env-file=${ENV_FILE}" --input-type=module - \
  "${CERTBOT_CONFIG_FILE}" \
  renew \
  --non-interactive \
  --config-dir "${CERT_ROOT}" \
  --work-dir "${WORK_ROOT}" \
  --logs-dir "${LOGS_ROOT}" \
  --deploy-hook "${DEPLOY_HOOK}" <<'NODE'
import childProcess from 'node:child_process';

const [configFile, ...args] = process.argv.slice(2);
if (!configFile) {
  throw new Error('Certbot CLI config path is required.');
}

const launcher = `
import sys
from certbot._internal import constants
constants.CLI_DEFAULTS['config_files'] = [sys.argv[1]]
from certbot.main import main
raise SystemExit(main(sys.argv[2:]) or 0)
`;

const result = childProcess.spawnSync('python3', ['-c', launcher, configFile, ...args], {
  stdio: 'inherit',
  env: process.env
});

if (result.error) {
  throw result.error;
}

process.exit(result.status ?? 1);
NODE

if [[ -f "${MARKER}" ]]; then
  rm -f "${MARKER}"
  snapctl restart speakeasy-self-host.daemon
fi
