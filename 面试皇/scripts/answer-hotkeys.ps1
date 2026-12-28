param(
  [ValidateRange(0, 2147483647)]
  [int]$ParentPid = 0,
  [switch]$SelfTest
)

$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class AnswerHotkeyNative
{
    [DllImport("user32.dll")]
    public static extern short GetAsyncKeyState(int virtualKey);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern IntPtr OpenProcess(uint desiredAccess, bool inheritHandle, uint processId);

    [DllImport("kernel32.dll")]
    public static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);

    [DllImport("kernel32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool CloseHandle(IntPtr handle);
}
'@ | Out-Null

function Test-KeyDown([int]$virtualKey) {
  return ([AnswerHotkeyNative]::GetAsyncKeyState($virtualKey) -band 0x8000) -ne 0
}

function Get-ElapsedMs([long]$startedAt, [long]$now) {
  return [long](($now - $startedAt) * 1000 / [Diagnostics.Stopwatch]::Frequency)
}

function New-HotkeyState {
  return @{ ChordStartedAt = [long]0; TripleStartedAt = [long]0; SawD = $false; Latched = $false; QWStartedAt = [long]0; QWEStartedAt = [long]0; VisionSawE = $false; VisionLatched = $false }
}

function Step-HotkeyState($state, [bool]$a, [bool]$s, [bool]$d, [long]$now) {
  $both = $a -and $s
  if (-not $a -and -not $s) {
    $result = $null
    if (-not $state.Latched -and $state.ChordStartedAt -ne 0 -and -not $state.SawD -and
        (Get-ElapsedMs $state.ChordStartedAt $now) -ge 150) {
      $result = 'standard'
    }
    $state.ChordStartedAt = [long]0
    $state.TripleStartedAt = [long]0
    $state.SawD = $false
    $state.Latched = $false
    return $result
  }
  if ($state.Latched) { return $null }

  if ($both) {
    if ($state.ChordStartedAt -eq 0) { $state.ChordStartedAt = $now }
    if ($d) {
      $state.SawD = $true
      if ($state.TripleStartedAt -eq 0) { $state.TripleStartedAt = $now }
      if ((Get-ElapsedMs $state.TripleStartedAt $now) -ge 150) {
        $state.Latched = $true
        return 'resume'
      }
    } else {
      $state.TripleStartedAt = [long]0
    }
  } elseif ($state.ChordStartedAt -ne 0) {
    $result = $null
    if (-not $state.SawD -and (Get-ElapsedMs $state.ChordStartedAt $now) -ge 150) {
      $result = 'standard'
    }
    $state.Latched = $true
    return $result
  }
  return $null
}

function Step-VisionHotkeyState($state, [bool]$q, [bool]$w, [bool]$e, [long]$now) {
  if ($state.VisionLatched) {
    if (-not $q -and -not $w -and -not $e) {
      $state.VisionLatched = $false
      $state.VisionSawE = $false
    }
    return $null
  }

  if ($q -and $w) {
    if ($state.QWStartedAt -eq 0) { $state.QWStartedAt = $now }
    if ($e) {
      $state.VisionSawE = $true
      if ($state.QWEStartedAt -eq 0) { $state.QWEStartedAt = $now }
      if ((Get-ElapsedMs $state.QWEStartedAt $now) -ge 150) {
        $state.VisionLatched = $true
        return 'vision-standard'
      }
    } else {
      $state.QWEStartedAt = [long]0
    }
    return $null
  }

  $result = $null
  if ($state.QWStartedAt -ne 0) {
    if (-not $state.VisionSawE -and (Get-ElapsedMs $state.QWStartedAt $now) -ge 150) {
      $result = 'vision-deep'
    }
    $state.VisionLatched = $true
  }
  $state.QWStartedAt = [long]0
  $state.QWEStartedAt = [long]0
  if (-not $q -and -not $w -and -not $e) {
    $state.VisionLatched = $false
    $state.VisionSawE = $false
  }
  return $result
}

if ($SelfTest) {
  $unit = [long][Diagnostics.Stopwatch]::Frequency
  $origin = $unit
  $state = New-HotkeyState
  [void](Step-HotkeyState $state $true $false $false $origin)
  [void](Step-HotkeyState $state $true $true $false ($origin + [long]($unit * 0.02)))
  if ((Step-HotkeyState $state $false $false $false ($origin + [long]($unit * 0.22))) -ne 'standard') { throw 'A+S simultaneous release failed.' }
  if ((Step-HotkeyState $state $false $false $false ($origin + [long]($unit * 0.24))) -ne $null) { throw 'A+S repeated after release.' }

  $state = New-HotkeyState
  [void](Step-HotkeyState $state $true $true $false $origin)
  if ((Step-HotkeyState $state $false $false $false ($origin + [long]($unit * 0.08))) -ne $null) { throw 'Brief typing overlap triggered A+S.' }

  $state = New-HotkeyState
  [void](Step-HotkeyState $state $true $true $false $origin)
  [void](Step-HotkeyState $state $true $true $true ($origin + [long]($unit * 0.02)))
  if ((Step-HotkeyState $state $true $true $true ($origin + [long]($unit * 0.20))) -ne 'resume') { throw 'A+S+D failed.' }
  if ((Step-HotkeyState $state $false $false $false ($origin + [long]($unit * 0.23))) -ne $null) { throw 'A+S+D triggered A+S on release.' }

  $state = New-HotkeyState
  if ((Step-VisionHotkeyState $state $true $true $false $origin) -ne $null) { throw 'Q+W triggered before release.' }
  if ((Step-VisionHotkeyState $state $true $true $false ($origin + [long]($unit * 0.20))) -ne $null) { throw 'Held Q+W triggered early.' }
  if ((Step-VisionHotkeyState $state $false $true $false ($origin + [long]($unit * 0.22))) -ne 'vision-deep') { throw 'Q+W failed.' }
  if ((Step-VisionHotkeyState $state $true $true $false ($origin + [long]($unit * 0.40))) -ne $null) { throw 'Held Q+W repeated.' }
  [void](Step-VisionHotkeyState $state $false $false $false ($origin + [long]($unit * 0.42)))
  if ((Step-VisionHotkeyState $state $true $true $false ($origin + [long]($unit * 0.44))) -ne $null) { throw 'Q+W triggered immediately after rearm.' }
  if ((Step-VisionHotkeyState $state $false $false $false ($origin + [long]($unit * 0.64))) -ne 'vision-deep') { throw 'Q+W did not rearm.' }

  $state = New-HotkeyState
  if ((Step-VisionHotkeyState $state $true $true $false $origin) -ne $null) { throw 'Brief Q+W triggered immediately.' }
  if ((Step-VisionHotkeyState $state $false $false $false ($origin + [long]($unit * 0.08))) -ne $null) { throw 'Brief Q+W triggered on release.' }

  $state = New-HotkeyState
  if ((Step-VisionHotkeyState $state $true $true $true $origin) -ne $null) { throw 'Q+W+E triggered immediately.' }
  if ((Step-VisionHotkeyState $state $true $true $true ($origin + [long]($unit * 0.19))) -ne 'vision-standard') { throw 'Q+W+E failed.' }
  if ((Step-VisionHotkeyState $state $true $true $false ($origin + [long]($unit * 0.22))) -ne $null) { throw 'Q+W+E also triggered Q+W.' }
  if ((Step-VisionHotkeyState $state $false $false $false ($origin + [long]($unit * 0.24))) -ne $null) { throw 'Q+W+E repeated on release.' }

  $state = New-HotkeyState
  if ((Step-VisionHotkeyState $state $true $true $false $origin) -ne $null) { throw 'Q+W triggered before adding E.' }
  if ((Step-VisionHotkeyState $state $true $true $true ($origin + [long]($unit * 0.20))) -ne $null) { throw 'Q+W triggered when E was added.' }
  if ((Step-VisionHotkeyState $state $true $true $true ($origin + [long]($unit * 0.39))) -ne 'vision-standard') { throw 'Q+W+E did not take precedence.' }
  if ((Step-VisionHotkeyState $state $false $false $false ($origin + [long]($unit * 0.41))) -ne $null) { throw 'Q+W triggered after Q+W+E.' }

  $state = New-HotkeyState
  if ((Step-VisionHotkeyState $state $true $true $true $origin) -ne $null) { throw 'Brief Q+W+E triggered immediately.' }
  if ((Step-VisionHotkeyState $state $false $false $false ($origin + [long]($unit * 0.08))) -ne $null) { throw 'Brief Q+W+E triggered Q+W on release.' }

  [Console]::Out.WriteLine('answer hotkey state tests passed')
  exit 0
}

if ($ParentPid -eq 0) { throw 'ParentPid is required.' }
$parentHandle = [AnswerHotkeyNative]::OpenProcess(0x00100000, $false, [uint32]$ParentPid)
if ($parentHandle -eq [IntPtr]::Zero) {
  throw 'Cannot monitor the parent process for global shortcuts.'
}

try {
  [Console]::Out.WriteLine('ready')
  [Console]::Out.Flush()

  $state = New-HotkeyState
  $lastParentCheck = [Diagnostics.Stopwatch]::GetTimestamp()

  while ($true) {
    $now = [Diagnostics.Stopwatch]::GetTimestamp()
    if ((Get-ElapsedMs $lastParentCheck $now) -ge 500) {
      if ([AnswerHotkeyNative]::WaitForSingleObject($parentHandle, 0) -ne 258) { break }
      $lastParentCheck = $now
    }

    $a = Test-KeyDown 0x41
    $s = Test-KeyDown 0x53
    $d = Test-KeyDown 0x44
    $mode = Step-HotkeyState $state $a $s $d $now
    if ($mode) {
      [Console]::Out.WriteLine($mode)
      [Console]::Out.Flush()
    }

    $visionMode = Step-VisionHotkeyState $state (Test-KeyDown 0x51) (Test-KeyDown 0x57) (Test-KeyDown 0x45) $now
    if ($visionMode) {
      [Console]::Out.WriteLine($visionMode)
      [Console]::Out.Flush()
    }

    Start-Sleep -Milliseconds 20
  }
} finally {
  [void][AnswerHotkeyNative]::CloseHandle($parentHandle)
}
