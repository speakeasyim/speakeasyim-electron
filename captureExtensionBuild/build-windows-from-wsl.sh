#!/usr/bin/env bash
set -euo pipefail

# Paths to Windows toolchain; adjust if installed elsewhere.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/../scripts/runtime/windows-path.sh"
POWERSHELL_EXE=${POWERSHELL_EXE:-"powershell.exe"}
VCVARS_BAT=${VCVARS_BAT:-"C:\\Program Files\\Microsoft Visual Studio\\2022\\Community\\VC\\Auxiliary\\Build\\vcvars64.bat"}
NODE_EXE=${WINDOWS_NODE_EXE:-${NODE_EXE:-node.exe}}

usage() {
  echo "Usage: bash captureExtensionBuild/build-windows-from-wsl.sh [--windows-sdk-version <version>]"
  echo "Defaults:"
  echo "  --windows-sdk-version 10.0.26100.0"
}

require_value() {
  local flag="$1"
  local value="$2"
  if [[ -z "$value" ]]; then
    echo "Missing value for ${flag}" >&2
    usage >&2
    exit 1
  fi
}

WINDOWS_SDK_VERSION=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --windows-sdk-version)
      require_value "$1" "${2:-}"
      WINDOWS_SDK_VERSION="$2"
      shift 2
      ;;
    --windows-sdk-version=*)
      WINDOWS_SDK_VERSION="${1#*=}"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

# Convert the captureExtensionBuild directory to a Windows path for PowerShell.
PROJECT_WIN_PATH=$(to_windows_cwd_path "$SCRIPT_DIR")

if ! command -v "$POWERSHELL_EXE" >/dev/null; then
  echo "powershell.exe not found/executable at: $POWERSHELL_EXE"
  exit 1
fi

for output_dir in "$SCRIPT_DIR/build" "$SCRIPT_DIR/../buildVersions/build_Latest"; do
  rm -rf -- "$output_dir"
  if [ -e "$output_dir" ]; then
    echo "NATIVE_BUILD_OUTPUT_PRESENT ${output_dir}: Linux-side removal did not complete" >&2
    exit 1
  fi
done

echo "Project (Windows path): ${PROJECT_WIN_PATH}"
echo "Using powershell: ${POWERSHELL_EXE}"
echo "Using vcvars: ${VCVARS_BAT}"
echo "Using node: ${NODE_EXE}"
if [[ -n "$WINDOWS_SDK_VERSION" ]]; then
  echo "Using Windows SDK version: ${WINDOWS_SDK_VERSION}"
fi

TMP_SCRIPT=$(mktemp --suffix=.ps1)
TMP_SCRIPT_WIN=$(to_windows_path "$TMP_SCRIPT")
trap 'rm -f "$TMP_SCRIPT"' EXIT

cat > "$TMP_SCRIPT" <<EOF
\$ErrorActionPreference = 'Stop'
if (-not (Test-Path "${VCVARS_BAT}")) { Write-Error "vcvars64.bat not found: ${VCVARS_BAT}"; exit 1 }
if (-not (Get-Command -CommandType Application -Name "${NODE_EXE}" -ErrorAction SilentlyContinue)) { Write-Error "node.exe not found: ${NODE_EXE}"; exit 1 }
& "${VCVARS_BAT}"
Set-Location "${PROJECT_WIN_PATH}"
\$buildArgs = @('build-addon.js')
if ('${WINDOWS_SDK_VERSION}' -ne '') {
  \$buildArgs += @('--windows-sdk-version', '${WINDOWS_SDK_VERSION}')
}
& "${NODE_EXE}" @buildArgs
exit \$LASTEXITCODE
EOF

"$POWERSHELL_EXE" -NoProfile -ExecutionPolicy Bypass -File "$TMP_SCRIPT_WIN"
