#!/usr/bin/env bash
set -euo pipefail

# Thin WSL wrapper for the Windows mediasoup sender build.
#
# Usage:
#   ./build-windows-from-wsl.sh
#   ./build-windows-from-wsl.sh --nodejs
#   ./build-windows-from-wsl.sh --deps-root /path/to/workspace
#   ./build-windows-from-wsl.sh --nodejs --deps-root /path/to/workspace

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/../../scripts/runtime/windows-path.sh"

# Paths to Windows toolchain
POWERSHELL_EXE=${POWERSHELL_EXE:-"powershell.exe"}
BUILD_SCRIPT_WIN="$(to_windows_cwd_path "$SCRIPT_DIR")\\build.ps1"

if ! command -v "$POWERSHELL_EXE" >/dev/null; then
  echo "ERROR: powershell.exe not found/executable at: $POWERSHELL_EXE"
  exit 1
fi

PS_ARGS=()
if [ "$#" -gt 0 ]; then
  while [ "$#" -gt 0 ]; do
    arg="$1"
    case "$arg" in
      --nodejs)
        PS_ARGS+=("-NodeJS")
        shift
        ;;
      --deps-root)
        if [ "$#" -lt 2 ]; then
          echo "ERROR: --deps-root requires a path"
          exit 1
        fi
        deps_root="$2"
        if [[ "$deps_root" == /* ]]; then
          deps_root="$(to_windows_path "$deps_root")"
        fi
        PS_ARGS+=("-DepsRoot" "$deps_root")
        shift 2
        ;;
      --deps-root=*)
        deps_root="${arg#--deps-root=}"
        if [[ "$deps_root" == /* ]]; then
          deps_root="$(to_windows_path "$deps_root")"
        fi
        PS_ARGS+=("-DepsRoot" "$deps_root")
        shift
        ;;
      *)
        echo "ERROR: Unsupported argument: $arg"
        echo "Supported arguments: --nodejs, --deps-root <path>"
        exit 1
        ;;
    esac
  done
fi

SENDER_BUILD_DIR="$SCRIPT_DIR/build"
rm -rf -- "$SENDER_BUILD_DIR"
if [ -e "$SENDER_BUILD_DIR" ]; then
  echo "NATIVE_BUILD_OUTPUT_PRESENT ${SENDER_BUILD_DIR}: Linux-side removal did not complete" >&2
  exit 1
fi

echo "Windows build script: ${BUILD_SCRIPT_WIN}"
echo "Using PowerShell: ${POWERSHELL_EXE}"
echo ""

echo "Starting build..."
echo "=================================================="

"$POWERSHELL_EXE" -NoProfile -ExecutionPolicy Bypass -File "$BUILD_SCRIPT_WIN" "${PS_ARGS[@]}"
BUILD_EXIT_CODE=$?

echo "=================================================="
if [ $BUILD_EXIT_CODE -eq 0 ]; then
    echo "Build completed successfully!"
else
    echo "Build failed with exit code: $BUILD_EXIT_CODE"
fi

exit $BUILD_EXIT_CODE
