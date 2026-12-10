# AfterSale stress-test cleanup (tools bundle, version in VERSION). Windows PowerShell 5.1+, x64 and ARM64.
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File <dir>\stress-cleanup.ps1 [-WorkRoot "$env:TEMP\AfterSaleStress"] [-HwinfoDir <dir>]
# Run at session end, at program start, or any time: idempotent, quiet, always exit 0, finishes in about 10 s.
#  1. a stress-run.ps1 still running for this WorkRoot gets the STOP file, then is killed after 5 s;
#  2. kills every process started from this bundle's bin folder (and the bin folder recorded by the run);
#  3. kills HWiNFO started from -HwinfoDir or by the run (needs admin; without admin it stops itself at -max_time);
#  4. deletes the WorkRoot contents this bundle creates (fio test file, verify state, logs, progress/result files) -- only
#     when the WorkRoot folder is named AfterSaleStress (stress-run.ps1 refuses any other name), so a wrong -WorkRoot
#     can never delete other data;
#  5. when elevated and no HWiNFO is running: removes HWiNFO_* kernel drivers whose .sys is in -HwinfoDir or in a TEMP
#     folder HWiNFO may have used: the WorkRoot's parent (the agent's TEMP), the TEMP recorded by the run, this process's
#     and the user's TEMP/TMP, %WINDIR%\Temp.
# Prints one JSON line with what was done. Keep this file ASCII-only.
[CmdletBinding(PositionalBinding = $false)]
param(
  [string]$WorkRoot = "$env:TEMP\AfterSaleStress",
  [string]$HwinfoDir = '',
  [Parameter(ValueFromRemainingArguments = $true)][string[]]$Rest
)

$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
$actions = New-Object System.Collections.Generic.List[string]
$isAdmin = $false
try { $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) } catch { }
$ToolNames = @('7zr', 'MemoryChecker', 'memtest_vulkan', 'fio', 'smartctl')

function Invoke-Quiet([string]$Exe, [string]$Arguments) {
  try {
    $psi = New-Object Diagnostics.ProcessStartInfo
    $psi.FileName = $Exe; $psi.Arguments = $Arguments
    $psi.UseShellExecute = $false; $psi.CreateNoWindow = $true
    $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true
    $p = [Diagnostics.Process]::Start($psi)
    $o = $p.StandardOutput.ReadToEndAsync(); $e = $p.StandardError.ReadToEndAsync()
    if (-not $p.WaitForExit(15000)) { try { $p.Kill() } catch { } }
  } catch { }
}

function Stop-One($Id, [string]$What) {
  try { Stop-Process -Id $Id -Force -ErrorAction Stop } catch { }
  for ($i = 0; $i -lt 20 -and (Get-Process -Id $Id); $i++) { Start-Sleep -Milliseconds 100 }
  if (Get-Process -Id $Id) { $actions.Add("could not stop $What pid $Id (access denied: it runs elevated, needs admin)") }
  else { $actions.Add("killed $What pid $Id") }
}

function Test-Under([string]$Path, [string]$Dir) {
  if (-not $Path -or -not $Dir) { return $false }
  return $Path.StartsWith($Dir.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)
}

# Expands 8.3 short segments (C:\Users\RUNNER~1\...) so paths from different sources compare equal.
function Get-LongPath([string]$Path) {
  if (-not $Path) { return $null }
  $p = $null
  try { $p = [IO.Path]::GetFullPath([Environment]::ExpandEnvironmentVariables($Path)).TrimEnd('\') } catch { return $null }
  if ($p.IndexOf('~') -lt 0) { return $p }
  $parts = $p.Split('\'); $cur = $parts[0]
  for ($i = 1; $i -lt $parts.Count; $i++) {
    $next = $cur + '\' + $parts[$i]
    if ($parts[$i].IndexOf('~') -ge 0) {
      try { $hit = @([IO.Directory]::GetFileSystemEntries($cur + '\', $parts[$i])); if ($hit.Count -eq 1) { $next = $hit[0].TrimEnd('\') } } catch { }
    }
    $cur = $next
  }
  return $cur
}

function Expand-Dir([string]$Dir) {
  if (-not $Dir) { return $null }
  try { return [IO.Path]::GetFullPath([Environment]::ExpandEnvironmentVariables($Dir)).TrimEnd('\') } catch { return $null }
}

try {
  $root = Expand-Dir $WorkRoot
  $rootOk = $root -and ($root -match '^[A-Za-z]:\\.+') -and ((Split-Path $root -Leaf) -eq 'AfterSaleStress')
  if ($root -and -not $rootOk) { $actions.Add("WorkRoot $root not touched: only a folder named AfterSaleStress is cleaned") }
  $state = $null
  if ($rootOk) { try { $state = [IO.File]::ReadAllText((Join-Path $root 'run.json')) | ConvertFrom-Json } catch { } }
  $bins = @(Join-Path $PSScriptRoot 'bin')
  if ($state -and $state.scriptDir) { $b = Join-Path (Expand-Dir $state.scriptDir) 'bin'; if ($bins -notcontains $b) { $bins += $b } }
  $hwDirs = @()
  foreach ($d in @($HwinfoDir, $(if ($state) { $state.hwinfoDir } else { $null }))) { $x = Get-LongPath $d; if ($x -and $hwDirs -notcontains $x) { $hwDirs += $x } }
  $temps = @()
  $tempSources = @($env:TEMP, $env:TMP, [Environment]::GetEnvironmentVariable('TEMP', 'User'), [Environment]::GetEnvironmentVariable('TMP', 'User'), (Join-Path $env:WINDIR 'Temp'))
  if ($rootOk) { $tempSources += (Split-Path $root -Parent) }
  if ($state -and $state.tempDir) { $tempSources += [string]$state.tempDir }
  foreach ($d in $tempSources) { $x = Get-LongPath $d; if ($x -and $temps -notcontains $x) { $temps += $x } }

  # 1. a running orchestrator: ask it to stop, then kill it
  if ($state -and $state.pid -and [int]$state.pid -ne $PID) {
    $op = Get-CimInstance Win32_Process -Filter ("ProcessId={0}" -f [int]$state.pid)
    if ($op -and ([string]$op.CommandLine) -match 'stress-run\.ps1') {
      try { [IO.File]::WriteAllText((Join-Path $root 'STOP'), '') } catch { }
      $until = (Get-Date).AddSeconds(5)
      while ((Get-Date) -lt $until -and (Get-Process -Id ([int]$state.pid))) { Start-Sleep -Milliseconds 250 }
      if (Get-Process -Id ([int]$state.pid)) { Stop-One ([int]$state.pid) 'stress-run' }
      else { $actions.Add("stress-run pid $($state.pid) stopped via STOP") }
    }
  }

  # 2. tools started from the bundle (path match; recorded pids as a fallback when the path is not readable)
  $toolPids = @()
  if ($state -and $state.tools) { foreach ($pr in $state.tools.PSObject.Properties) { $toolPids += [int]$pr.Value } }
  $all = @(Get-CimInstance Win32_Process)
  foreach ($p in $all) {
    $path = [string]$p.ExecutablePath
    $mine = $false
    foreach ($b in $bins) { if (Test-Under $path $b) { $mine = $true } }
    if (-not $mine -and -not $path -and $toolPids -contains [int]$p.ProcessId -and $ToolNames -contains [IO.Path]::GetFileNameWithoutExtension([string]$p.Name)) { $mine = $true }
    if ($mine -and [int]$p.ProcessId -ne $PID) { Stop-One ([int]$p.ProcessId) ([string]$p.Name) }
  }

  # 3. HWiNFO started by us
  $hwPid = 0; if ($state -and $state.hwinfoPid) { $hwPid = [int]$state.hwinfoPid }
  foreach ($p in @($all | Where-Object { ([string]$_.Name) -like 'HWiNFO*' })) {
    $ours = ([int]$p.ProcessId -eq $hwPid)
    foreach ($d in $hwDirs) { if (Test-Under ([string]$p.ExecutablePath) $d) { $ours = $true } }
    if (-not $ours) { continue }
    if ($isAdmin) { Stop-One ([int]$p.ProcessId) ([string]$p.Name) }
    else { $actions.Add("$($p.Name) pid $($p.ProcessId) still running (needs admin to stop; it exits by itself at -max_time)") }
  }
  Start-Sleep -Milliseconds 500

  # 4. WorkRoot contents created by stress-run.ps1 (only known names, so a wrong -WorkRoot cannot delete other data)
  if ($rootOk -and [IO.Directory]::Exists($root)) {
    for ($i = 0; $i -lt 3; $i++) {
      foreach ($f in @(Get-ChildItem -LiteralPath $root -Recurse -File -Force | Where-Object { $_.Name -eq 'fio-burnin.dat' -or $_.Name -like '*.state' })) {
        try { [IO.File]::Delete($f.FullName); $actions.Add("deleted $($f.Name)") } catch { }
      }
      foreach ($d in @(Get-ChildItem -LiteralPath $root -Directory -Force -Filter 'run-*')) { Remove-Item -LiteralPath $d.FullName -Recurse -Force }
      foreach ($n in @('progress.json', 'result.json', 'run.json', 'STOP', 'progress.json.tmp', 'result.json.tmp', 'run.json.tmp')) {
        $f = Join-Path $root $n; if ([IO.File]::Exists($f)) { try { [IO.File]::Delete($f) } catch { } }
      }
      if (-not @(Get-ChildItem -LiteralPath $root -Force).Count) { break }
      Start-Sleep -Milliseconds 700
    }
    if (-not @(Get-ChildItem -LiteralPath $root -Force).Count) { Remove-Item -LiteralPath $root -Force; $actions.Add("deleted $root") }
    else { $actions.Add("left in $root`: " + ((@(Get-ChildItem -LiteralPath $root -Force | Select-Object -First 5 | ForEach-Object { $_.Name })) -join ', ')) }
  }

  # 5. HWiNFO kernel driver left by a killed or crashed HWiNFO (admin only, never while any HWiNFO runs)
  $drivers = @(Get-CimInstance Win32_SystemDriver | Where-Object { ([string]$_.Name) -like 'HWiNFO*' })
  foreach ($d in $drivers) {
    $img = ([string]$d.PathName) -replace '^\\\?\?\\', ''
    $imgDir = Get-LongPath (Split-Path $img -Parent)
    $ours = [bool]($imgDir -and $temps -contains $imgDir)
    foreach ($h in $hwDirs) { if ($imgDir -and (Test-Under ($imgDir + '\x') $h)) { $ours = $true } }
    if (-not $ours) { continue }
    if (-not $isAdmin) { $actions.Add("driver $($d.Name) still installed (admin needed)"); continue }
    if (Get-Process -Name 'HWiNFO*') { $actions.Add("driver $($d.Name) kept: HWiNFO is running"); continue }
    $sc = Join-Path $env:WINDIR 'System32\sc.exe'
    Invoke-Quiet $sc ('stop "{0}"' -f $d.Name)
    Invoke-Quiet $sc ('delete "{0}"' -f $d.Name)
    Start-Sleep -Milliseconds 300
    try { if ([IO.File]::Exists($img)) { [IO.File]::Delete($img) } } catch { }
    $actions.Add("removed driver $($d.Name)")
  }
  if ($isAdmin -and -not (Get-Process -Name 'HWiNFO*')) {
    foreach ($t in $temps) {
      foreach ($f in @(Get-ChildItem -LiteralPath $t -Filter 'HWiNFO*.sys' -File)) { try { [IO.File]::Delete($f.FullName); $actions.Add("deleted $($f.FullName)") } catch { } }
    }
  }
} catch { $actions.Add('error: ' + $_.Exception.Message) }

$out = [ordered]@{ ok = $true; admin = $isAdmin; actions = $actions.ToArray() }
$json = ConvertTo-Json -InputObject $out -Compress
[Console]::Out.WriteLine([regex]::Replace($json, '[^\x00-\x7e]', { param($m) '\u{0:x4}' -f [int][char]$m.Value }))
exit 0
