#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
platform=${1:-linux}
case "$platform" in
  linux) manifest=config/stock-electron-runtime-linux-x64-manifest.json ;;
  win32) manifest=config/stock-electron-runtime-manifest.json ;;
  *) echo 'Expected linux or win32' >&2; exit 2 ;;
esac
read -r version archive digest < <(node -e 'const p=require("node:path"), f=process.argv[1], m=require("./"+f); console.log(m.runtimeVersions.electron,p.normalize(p.join(p.dirname(f),m.runtime.archive.path)),m.runtime.archive.sha256)' "$manifest")
if [[ ! -f $archive ]]; then
  mkdir -p "$(dirname "$archive")"
  download=$(mktemp "$archive.XXXXXX")
  trap 'rm -f -- "$download"' EXIT
  curl -fL --retry 3 "https://github.com/electron/electron/releases/download/v$version/${archive##*/}" -o "$download"
  echo "$digest  $download" | sha256sum -c -
  mv "$download" "$archive"
fi
node scripts/runtime/extract-stock-electron-runtime.js "--platform=$platform" --architecture=x64
