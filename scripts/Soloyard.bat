@echo off
setlocal
set "AF_ENTRY=%USERPROFILE%\.agent-fleet\bin\agent-fleet.mjs"
set "AF_BIN=%USERPROFILE%\.local\bin\soloyard.cmd"

if not exist "%AF_ENTRY%" (
  echo Installing Soloyard...
  powershell -NoProfile -ExecutionPolicy Bypass -Command "irm https://raw.githubusercontent.com/zhangyanping987/soloyard/main/scripts/install.ps1 | iex"
  exit /b %ERRORLEVEL%
)

powershell -NoProfile -Command "try { Invoke-RestMethod http://127.0.0.1:4310/healthz -TimeoutSec 2 | Out-Null; exit 0 } catch { exit 1 }"
if errorlevel 1 (
  echo Starting Soloyard service...
  if exist "%AF_BIN%" (
    call "%AF_BIN%" install
  ) else (
    node "%AF_ENTRY%" install
  )
  timeout /t 2 /nobreak >nul
)

start "" "http://127.0.0.1:4310/"
endlocal
