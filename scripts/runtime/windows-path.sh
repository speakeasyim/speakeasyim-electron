WINDOWS_PATH_MODULE="$(dirname -- "${BASH_SOURCE[0]}")/windowsPath.js"
to_windows_path() {
    node "$WINDOWS_PATH_MODULE" toWindowsPath "$@"
}
to_wsl_path() {
    node "$WINDOWS_PATH_MODULE" toWslPath "$@"
}
to_windows_cwd_path() {
    node "$WINDOWS_PATH_MODULE" toWindowsCwdPath "$@"
}
