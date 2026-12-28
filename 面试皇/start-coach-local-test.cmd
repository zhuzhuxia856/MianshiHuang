@echo off
setlocal
pushd "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File ".\scripts\ensure-local-test-backend.ps1"
if errorlevel 1 (
  popd
  exit /b 1
)
set "COACH_BACKEND_URL=http://127.0.0.1:8791"
call "%~dp0start-coach.cmd"
popd
