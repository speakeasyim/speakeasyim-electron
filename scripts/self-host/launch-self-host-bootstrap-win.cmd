@echo off
setlocal

set "SCRIPT_DIR=%~dp0"
set "NODE_BIN=%SCRIPT_DIR%..\..\runtime\node\node.exe"

if not exist "%NODE_BIN%" set "NODE_BIN=node"

"%NODE_BIN%" "%SCRIPT_DIR%interactive-self-host-bootstrap.mjs" --configure-firewall %*
exit /b %ERRORLEVEL%
