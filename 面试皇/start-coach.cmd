@echo off
setlocal
pushd "%~dp0"
if not exist "out\renderer\index.html" (
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File ".\scripts\build-workaround.ps1" -Minify
  if errorlevel 1 (
    echo Build failed.
    popd
    exit /b 1
  )
)
start "AI Interview Coach" ".\node_modules\electron\dist\electron.exe" "."
popd
