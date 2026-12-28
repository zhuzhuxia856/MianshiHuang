$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$electron = Join-Path $root 'node_modules\electron\dist\electron.exe'
$launcher = Join-Path $PSScriptRoot 'start-local-test-backend.cjs'
$hashFile = Join-Path $env:APPDATA 'InterviewCoachDev\admin-hash.enc'
$statusFile = Join-Path $env:APPDATA 'InterviewCoachDev\provider-start-status.json'
$baseUrl = 'http://127.0.0.1:8791'

function Test-BackendReady {
  try {
    $health = Invoke-RestMethod "$baseUrl/health" -TimeoutSec 2
    if (-not $health.ok) { return $false }
    $plans = Invoke-RestMethod "$baseUrl/v1/plans" -TimeoutSec 2
    return [bool]$plans.devAuth -and [bool]$plans.auth.emailLogin
  } catch { return $false }
}

try {
  if (Test-BackendReady) { exit 0 }
  if (Get-NetTCPConnection -State Listen -LocalPort 8791 -ErrorAction SilentlyContinue) {
    throw 'Port 8791 is occupied by an older or different service. Back up its database, stop that backend, build the updated backend, then retry. Existing admin credentials are preserved.'
  }
  if (-not (Test-Path -LiteralPath $hashFile)) {
    $secure = Read-Host 'Set a local administrator password (at least 12 characters)' -AsSecureString
    $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try { $env:COACH_ADMIN_PASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer) }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
    try {
      $env:COACH_ADMIN_PASSWORD_HASH = & node (Join-Path $root '面试皇后端\scripts\hash-password.mjs')
      if ($LASTEXITCODE -ne 0) { throw 'Failed to hash the administrator password.' }
    } finally { Remove-Item Env:COACH_ADMIN_PASSWORD -ErrorAction SilentlyContinue }
    & $electron $launcher '--save-admin-hash-only'
    for ($attempt = 0; $attempt -lt 20 -and -not (Test-Path -LiteralPath $hashFile); $attempt++) {
      Start-Sleep -Milliseconds 250
    }
    Remove-Item Env:COACH_ADMIN_PASSWORD_HASH -ErrorAction SilentlyContinue
    if (-not (Test-Path -LiteralPath $hashFile)) { throw 'Administrator configuration was not saved.' }
  }
  $startedAt = Get-Date
  & $electron $launcher
  for ($attempt = 0; $attempt -lt 40; $attempt++) {
    if (Test-BackendReady) { exit 0 }
    if (Test-Path -LiteralPath $statusFile) {
      $status = Get-Item -LiteralPath $statusFile
      if ($status.LastWriteTime -ge $startedAt -and -not ((Get-Content -LiteralPath $statusFile | ConvertFrom-Json).ok)) {
        throw (Get-Content -LiteralPath $statusFile)
      }
    }
    Start-Sleep -Milliseconds 500
  }
  throw 'The local backend did not start. Check the saved ASR and model settings.'
} catch {
  Write-Error "Local backend startup failed: $($_.Exception.Message)"
  exit 1
}
