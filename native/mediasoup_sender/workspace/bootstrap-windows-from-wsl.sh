#!/usr/bin/env bash
set -euo pipefail

# Thin WSL wrapper for the Windows dependency workspace bootstrap.
#
# Usage:
#   ./bootstrap-windows-from-wsl.sh
#   ./bootstrap-windows-from-wsl.sh --workspace-root /path/to/workspace
#   ./bootstrap-windows-from-wsl.sh --build-only
#   ./bootstrap-windows-from-wsl.sh --dry-run

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/../../../scripts/runtime/windows-path.sh"

POWERSHELL_EXE=${POWERSHELL_EXE:-"powershell.exe"}
BOOTSTRAP_SCRIPT_WIN="$(to_windows_path "$SCRIPT_DIR/bootstrap-windows.ps1")"

if ! command -v "$POWERSHELL_EXE" >/dev/null; then
  echo "ERROR: powershell.exe not found/executable at: $POWERSHELL_EXE"
  exit 1
fi

PS_ARGS=()
while [ "$#" -gt 0 ]; do
  arg="$1"
  case "$arg" in
    --workspace-root)
      if [ "$#" -lt 2 ]; then
        echo "ERROR: --workspace-root requires a path"
        exit 1
      fi
      workspace_root="$2"
      if [[ "$workspace_root" == /* ]]; then
        workspace_root="$(to_windows_cwd_path "$workspace_root")"
      fi
      PS_ARGS+=("-WorkspaceRoot" "$workspace_root")
      shift 2
      ;;
    --workspace-root=*)
      workspace_root="${arg#--workspace-root=}"
      if [ -z "$workspace_root" ]; then
        echo "ERROR: --workspace-root requires a path"
        exit 1
      fi
      if [[ "$workspace_root" == /* ]]; then
        workspace_root="$(to_windows_cwd_path "$workspace_root")"
      fi
      PS_ARGS+=("-WorkspaceRoot" "$workspace_root")
      shift
      ;;
    --build-only)
      PS_ARGS+=("-BuildOnly")
      shift
      ;;
    --dry-run)
      PS_ARGS+=("-DryRun")
      shift
      ;;
    *)
      echo "ERROR: Unsupported argument: $arg"
      echo "Supported arguments: --workspace-root <path>, --build-only, --dry-run"
      exit 1
      ;;
  esac
done

echo "Windows bootstrap script: ${BOOTSTRAP_SCRIPT_WIN}"
echo "Using PowerShell: ${POWERSHELL_EXE}"
echo ""

"$POWERSHELL_EXE" -NoProfile -ExecutionPolicy Bypass -File "$BOOTSTRAP_SCRIPT_WIN" "${PS_ARGS[@]}"
