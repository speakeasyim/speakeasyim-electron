@echo off
setlocal
set "SCRIPT_DIR=%~dp0"
set "BUNDLED_NODE=%SCRIPT_DIR%..\..\runtime\node\node.exe"

if exist "%BUNDLED_NODE%" (
  "%BUNDLED_NODE%" "%SCRIPT_DIR%cloudflare-dns-hook.mjs" %*
) else (
  node "%SCRIPT_DIR%cloudflare-dns-hook.mjs" %*
)

exit /b %ERRORLEVEL%
