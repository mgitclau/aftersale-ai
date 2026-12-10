# AfterSale stress-test orchestrator (tools bundle, version in VERSION). Windows PowerShell 5.1+, x64 and ARM64.
# Fixed interface (docs/spec-3.4.0.md section 4.2; result fields in README.md):
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File <dir>\stress-run.ps1 -Seconds <n> -Tests <cpu,ram,gpu,ssd>
#     [-HwinfoDir <dir>] [-RamPercent 50] [-SsdFileMB 4096] [-SsdRateMBps 200] [-MaxCpuTempC 95] [-WorkRoot "$env:TEMP\AfterSaleStress"]
# While running: <WorkRoot>\progress.json. Stop early: create <WorkRoot>\STOP (honoured within 2 s).
# End: one JSON object on stdout, also written to <WorkRoot>\result.json.
# -WorkRoot must be a folder named AfterSaleStress (so stress-cleanup.ps1 can never delete other data); default as above.
# Exit code 0 whenever the script itself worked (tests may still FAIL), 2 on script failure.
# Keep this file ASCII-only: PowerShell 5.1 reads BOM-less scripts in the ANSI code page.
[CmdletBinding(PositionalBinding = $false)]
param(
  [int]$Seconds = 0,
  [string]$Tests = '',
  [string]$HwinfoDir = '',
  [int]$RamPercent = 50,
  [int]$SsdFileMB = 4096,
  [int]$SsdRateMBps = 200,
  [int]$MaxCpuTempC = 95,
  [string]$WorkRoot = "$env:TEMP\AfterSaleStress",
  [Parameter(ValueFromRemainingArguments = $true)][string[]]$Rest
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Set-StrictMode -Off

# ---------------------------------------------------------------- constants
$PollMs = 2000                # HWiNFO sample period (-poll_rate)
$HwinfoExtraSeconds = 30      # -max_time = Seconds + 30: idle baseline + cool-down, and a dead-man switch
$BaselineWaitSeconds = 10     # wait this long for the first HWiNFO sample before starting the load
$HwinfoNoLogKillSeconds = 60  # HWiNFO running but no CSV after this long -> probably a dialog; stop it
# CPU temperature columns (HWiNFO -log_format=1 header "Device|Sensor [unit]"); the guard uses the hottest one.
$CpuTempPattern = '\|(CPU Package|CPU \(Tctl/Tdie\)|CPU Die \(average\)|Core Max|CPU) \[\u00B0C\]$'
$GroupDefs = @(
  @{ key = 'cpuTemp';   re = $CpuTempPattern; max = 8 },
  @{ key = 'cpuClock';  re = '\|(Core Clocks \(avg\)|Average Effective Clock) \[MHz\]$'; max = 4 },
  @{ key = 'cpuUsage';  re = '\|Total CPU Usage \[%\]$'; max = 2 },
  @{ key = 'cpuPower';  re = '\|(CPU Package Power|CPU PPT|IA Cores Power|CPU Power) \[W\]$'; max = 4 },
  @{ key = 'gpuTemp';   re = '^GPU[^|]*\|(GPU Temperature|GPU Hot Spot Temperature|GPU Memory Junction Temperature) \[\u00B0C\]$'; max = 6 },
  @{ key = 'gpuClock';  re = '^GPU[^|]*\|GPU Clock \[MHz\]$'; max = 4 },
  @{ key = 'gpuLoad';   re = '^GPU[^|]*\|GPU Core Load \[%\]$'; max = 4 },
  @{ key = 'gpuPower';  re = '^GPU[^|]*\|(GPU Power|GPU Package Power|Total Board Power|Total Graphics Power) \[W\]$'; max = 4 },
  @{ key = 'memLoad';   re = '\|Physical Memory Load \[%\]$'; max = 1 },
  @{ key = 'driveTemp'; re = '\|Drive Temperature( \d)? \[\u00B0C\]$'; max = 6 },
  @{ key = 'fans';      re = '\[RPM\]$'; max = 12 }
)
$FlagPattern = '(Throttling|PROCHOT|Thermal Event|Critical Temperature|Power Limit|Performance Limit|Limit Reasons|Drive Failure|Drive Warning).*\[Yes/No\]$'
$WheaPattern = '^Windows Hardware Errors \(WHEA\)\|Total Errors'
$HwinfoIni = @('[Settings]', 'SensorsOnly=1', 'OpenSystemSummary=0', 'ShowWelcomeAndProgress=0', 'AutoUpdate=0', 'AutoUpdateBetaDisable=1', 'MinimalizeSensors=1', 'Lang=English')
$TestNames = @('cpu', 'ram', 'gpu', 'ssd')

# ---------------------------------------------------------------- state
$BundleDir = $PSScriptRoot
$BinDir = Join-Path $BundleDir 'bin'
$SmartctlExe = Join-Path $BinDir 'smartctl.exe'
$BundleVersion = $null
try { $BundleVersion = ([IO.File]::ReadAllText((Join-Path $BundleDir 'VERSION'))).Trim() } catch { }
$IsAdmin = $false
try { $IsAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) } catch { }

$script:Events = New-Object System.Collections.Generic.List[string]
$script:EventLog = $null
$script:LockHeld = $false
$script:LoadStart = $null
$script:LoadEnd = $null
$script:Deadline = $null
$script:Abort = $null          # stop-requested | cpu-temp | test-failed
$script:AbortDetail = $null
$script:RunDir = $null
$script:WorkParent = $null    # parent of WorkRoot = the agent's TEMP when the controlled program starts us
$script:RunJson = $null
$script:ProgressJson = $null
$script:StopFile = $null
$Ts = [ordered]@{}              # test name -> state
$H = @{ requested = $false; started = $false; active = $false; proc = $null; exe = $null; dir = $null; csv = $null; startedAt = $null
        maxTime = 0; exitCode = $null; killed = $false; note = $null; pos = [long]0; header = $null; aggs = @(); flags = @(); cpuIdx = @()
        gpuIdx = @(); driveIdx = @(); wheaIdx = -1; wheaFirst = $null; wheaLast = $null; rows = 0; loadRows = 0; hot = 0
        lastCpuC = $null; lastGpuC = $null; lastDriveC = $null; peakCpuC = $null; driver = $null }
$started = Get-Date
$result = [ordered]@{
  ok = $false; version = $BundleVersion; startedAt = $started.ToString('yyyy-MM-ddTHH:mm:sszzz'); endedAt = $null
  secondsRequested = $Seconds; duration = 0; completed = $false; abortReason = $null; abortDetail = $null
  tests = [ordered]@{}; sensors = $false; sensorsNote = $null; hwinfo = $null; tempGuard = $null; stats = $null; flags = @()
  whea = $null; smart = $null; system = $null; workDir = $null; error = $null; events = $null
}

# ---------------------------------------------------------------- helpers
function Write-Event([string]$Message) {
  $line = '{0:HH:mm:ss} {1}' -f (Get-Date), $Message
  $script:Events.Add($line)
  if ($script:EventLog) { try { [IO.File]::AppendAllText($script:EventLog, $line + "`r`n") } catch { } }
}

function ConvertTo-AsciiJson($Object) {
  $json = ConvertTo-Json -InputObject $Object -Depth 12 -Compress
  return [regex]::Replace($json, '[^\x00-\x7e]', { param($m) '\u{0:x4}' -f [int][char]$m.Value })
}

function Write-TextFile([string]$Path, [string]$Text) {
  $tmp = $Path + '.tmp'
  [IO.File]::WriteAllText($tmp, $Text, (New-Object Text.UTF8Encoding($false)))
  for ($i = 0; $i -lt 5; $i++) {
    try {
      if ([IO.File]::Exists($Path)) { [IO.File]::Replace($tmp, $Path, $null) } else { [IO.File]::Move($tmp, $Path) }
      return
    } catch { Start-Sleep -Milliseconds 100 }
  }
  try { [IO.File]::WriteAllText($Path, $Text, (New-Object Text.UTF8Encoding($false))) } catch { }
  try { [IO.File]::Delete($tmp) } catch { }
}

function Round1($v) { if ($null -eq $v) { return $null }; return [Math]::Round([double]$v, 1) }

function ConvertTo-Number([string]$s) {
  $d = 0.0
  if ([double]::TryParse($s, [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$d)) { return $d }
  return $null
}

function Test-StopFile {
  if (-not $script:Abort -and $script:StopFile -and [IO.File]::Exists($script:StopFile)) {
    $script:Abort = 'stop-requested'; $script:AbortDetail = 'STOP file found'
    Write-Event 'STOP file found'
  }
  return [bool]$script:Abort
}

# Sleeps up to $Ms, checking the STOP file; returns $true when the run must stop.
function Wait-Interruptible([int]$Ms) {
  $until = (Get-Date).AddMilliseconds($Ms)
  while ((Get-Date) -lt $until) {
    if (Test-StopFile) { return $true }
    Start-Sleep -Milliseconds 250
  }
  return (Test-StopFile)
}

function Invoke-Native([string]$Exe, [string]$Arguments, [int]$TimeoutSec) {
  $r = @{ code = $null; out = ''; err = ''; timedOut = $false }
  $psi = New-Object Diagnostics.ProcessStartInfo
  $psi.FileName = $Exe; $psi.Arguments = $Arguments
  $psi.UseShellExecute = $false; $psi.CreateNoWindow = $true
  $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true
  $p = [Diagnostics.Process]::Start($psi)
  $o = $p.StandardOutput.ReadToEndAsync(); $e = $p.StandardError.ReadToEndAsync()
  if (-not $p.WaitForExit($TimeoutSec * 1000)) {
    try { $p.Kill() } catch { }
    $r.timedOut = $true
    return $r
  }
  $p.WaitForExit()
  $r.code = $p.ExitCode; $r.out = $o.Result; $r.err = $e.Result
  return $r
}

# Reads the complete lines appended to $Path since byte offset $State.pos (file may be open for writing).
function Read-NewText([string]$Path, $State) {
  if (-not $Path -or -not [IO.File]::Exists($Path)) { return $null }
  $bytes = $null; $read = 0
  try {
    $fs = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]'ReadWrite, Delete')
    try {
      $len = $fs.Length
      if ($len -le $State.pos) { return $null }
      [void]$fs.Seek($State.pos, [IO.SeekOrigin]::Begin)
      $count = [int][Math]::Min($len - $State.pos, 8MB)
      $bytes = New-Object byte[] $count
      while ($read -lt $count) { $n = $fs.Read($bytes, $read, $count - $read); if ($n -le 0) { break }; $read += $n }
    } finally { $fs.Dispose() }
  } catch { return $null }
  if ($read -le 0) { return $null }
  $last = [Array]::LastIndexOf($bytes, [byte]10, $read - 1)
  if ($last -lt 0) { return $null }
  $State.pos += ($last + 1)
  return [Text.Encoding]::UTF8.GetString($bytes, 0, $last + 1)
}

function Read-AllText([string]$Path) {
  if (-not $Path -or -not [IO.File]::Exists($Path)) { return '' }
  try {
    $fs = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]'ReadWrite, Delete')
    try {
      if ($fs.Length -gt 1MB) { [void]$fs.Seek(-1MB, [IO.SeekOrigin]::End) }
      $sr = New-Object IO.StreamReader($fs, [Text.Encoding]::UTF8)
      return $sr.ReadToEnd()
    } finally { $fs.Dispose() }
  } catch { return '' }
}

function Get-LastLine([string]$Text) {
  $lines = @($Text -split "`r?`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ })
  if ($lines.Count) { $l = $lines[-1]; if ($l.Length -gt 200) { $l = $l.Substring(0, 200) }; return $l }
  return $null
}

function Format-ExitCode($Code) {
  if ($null -eq $Code) { return 'unknown' }
  if ($Code -lt 0 -or $Code -gt 255) { return ('0x{0:X8}' -f ([long]$Code -band 0xFFFFFFFFL)) }
  return [string]$Code
}

function Save-RunState {
  if (-not $script:LockHeld) { return }
  $tools = [ordered]@{}
  foreach ($t in $Ts.Values) { if ($t.proc) { $tools[$t.name] = $t.proc.Id } }
  $s = [ordered]@{ pid = $PID; startedAt = $result.startedAt; scriptDir = $BundleDir; runDir = $script:RunDir
                   tempDir = $env:TEMP; hwinfoDir = $H.dir; hwinfoPid = $(if ($H.proc) { $H.proc.Id } else { $null }); tools = $tools }
  try { Write-TextFile $script:RunJson (ConvertTo-AsciiJson $s) } catch { }
}

function Save-Progress([string]$Phase) {
  if (-not $script:ProgressJson) { return }
  $now = Get-Date
  $el = 0
  if ($script:LoadStart) { $end = $now; if ($script:LoadEnd) { $end = $script:LoadEnd }; $el = [int]($end - $script:LoadStart).TotalSeconds }
  $tstate = [ordered]@{}
  foreach ($t in $Ts.Values) { if ($t.result) { $tstate[$t.name] = $t.result } else { $tstate[$t.name] = $t.state } }
  $p = [ordered]@{
    phase = $Phase; elapsed = $el; total = $Seconds; remaining = [Math]::Max(0, $Seconds - $el); tests = $tstate
    temps = [ordered]@{ cpuC = $H.lastCpuC; gpuC = $H.lastGpuC; driveC = $H.lastDriveC }; sensors = [bool]$H.active
    abortReason = $script:Abort; stopFile = $script:StopFile; updatedAt = $now.ToString('yyyy-MM-ddTHH:mm:ss'); pid = $PID
  }
  try { Write-TextFile $script:ProgressJson (ConvertTo-AsciiJson $p) } catch { }
}

# ---------------------------------------------------------------- system info, SMART, WHEA
function Get-SystemInfo {
  $s = [ordered]@{ os = $null; arch = $null; cpu = $null; cores = $null; threads = [Environment]::ProcessorCount; baseMHz = $null
                   ramMB = $null; isAdmin = $IsAdmin; power = 'unknown'; batteryPercent = $null }
  try { $s.arch = (Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\Environment' -Name PROCESSOR_ARCHITECTURE).PROCESSOR_ARCHITECTURE } catch { }
  if (-not $s.arch) { $s.arch = $env:PROCESSOR_ARCHITECTURE }
  try { $os = Get-CimInstance Win32_OperatingSystem; $s.os = ('{0} {1}' -f $os.Caption, $os.Version).Trim() } catch { }
  try {
    $cpus = @(Get-CimInstance Win32_Processor)
    if ($cpus.Count) { $s.cpu = ([string]$cpus[0].Name).Trim(); $s.baseMHz = $cpus[0].MaxClockSpeed; $s.cores = ($cpus | Measure-Object NumberOfCores -Sum).Sum }
  } catch { }
  try { $s.ramMB = [int]((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory / 1MB) } catch { }
  try {
    $b = @(Get-CimInstance Win32_Battery)
    if (-not $b.Count) { $s.power = 'ac' }
    else {
      $s.batteryPercent = $b[0].EstimatedChargeRemaining
      if ($b[0].BatteryStatus -eq 1) { $s.power = 'battery' } elseif ($b[0].BatteryStatus -ge 2) { $s.power = 'ac' }
    }
  } catch { }
  return $s
}

function Get-SmartInfo {
  $r = [ordered]@{ devices = @(); error = $null }
  if (-not [IO.File]::Exists($SmartctlExe)) { $r.error = 'smartctl.exe missing'; return $r }
  $devs = New-Object System.Collections.Generic.List[object]
  try {
    $scan = Invoke-Native $SmartctlExe '-j --scan-open' 30
    if ($scan.timedOut) { $r.error = 'smartctl --scan-open timed out'; return $r }
    $sj = $scan.out | ConvertFrom-Json
    foreach ($d in @($sj.devices | Select-Object -First 8)) {
      if (-not $d.name) { continue }
      $a = '-j -x ' + $d.name
      if ($d.type) { $a = '-j -x -d ' + $d.type + ' ' + $d.name }
      $x = Invoke-Native $SmartctlExe $a 30
      $e = [ordered]@{ dev = [string]$d.name; type = [string]$d.type; model = $null; capacityGB = $null; passed = $null; tempC = $null
                       powerOnHours = $null; exitStatus = $x.code; error = $null }
      if ($x.timedOut) { $e.error = 'timed out'; $devs.Add($e); continue }
      $j = $null
      try { $j = $x.out | ConvertFrom-Json } catch { $e.error = 'unreadable smartctl output'; $devs.Add($e); continue }
      $e.model = $j.model_name
      $cap = $j.user_capacity.bytes; if (-not $cap) { $cap = $j.nvme_total_capacity }
      if ($cap) { $e.capacityGB = [Math]::Round($cap / 1e9, 0) }
      $e.passed = $j.smart_status.passed
      $e.tempC = $j.temperature.current
      $e.powerOnHours = $j.power_on_time.hours
      $n = $j.nvme_smart_health_information_log
      if ($n) {
        $e.percentageUsed = $n.percentage_used; $e.mediaErrors = $n.media_errors; $e.criticalWarning = $n.critical_warning
        $e.dataUnitsWritten = $n.data_units_written; $e.unsafeShutdowns = $n.unsafe_shutdowns; $e.errorLogEntries = $n.num_err_log_entries
      }
      $tab = @($j.ata_smart_attributes.table)
      if ($tab.Count) {
        $attrs = [ordered]@{}
        foreach ($at in $tab) { if (@(5, 187, 188, 196, 197, 198, 199) -contains [int]$at.id) { $attrs[('{0}_{1}' -f $at.id, $at.name)] = $at.raw.value } }
        $e.ataAttributes = $attrs
      }
      $msgs = @($j.smartctl.messages | ForEach-Object { $_.string } | Where-Object { $_ } | Select-Object -First 2)
      if ($msgs.Count -and ($x.code -band 7)) { $e.error = ($msgs -join ' | ') }
      $devs.Add($e)
    }
  } catch { $r.error = $_.Exception.Message }
  $r.devices = $devs.ToArray()
  return $r
}

function Compare-Smart($Before, $After) {
  $changes = New-Object System.Collections.Generic.List[string]
  foreach ($a in @($After.devices)) {
    $b = @($Before.devices | Where-Object { $_.dev -eq $a.dev }) | Select-Object -First 1
    if (-not $b) { continue }
    if ($b.passed -eq $true -and $a.passed -eq $false) { $changes.Add("$($a.dev): SMART overall-health changed to FAILED") }
    foreach ($k in @('mediaErrors', 'criticalWarning', 'errorLogEntries')) {
      if ($null -ne $a[$k] -and $null -ne $b[$k] -and [double]$a[$k] -gt [double]$b[$k]) { $changes.Add("$($a.dev): $k $($b[$k]) -> $($a[$k])") }
    }
    if ($a.ataAttributes -and $b.ataAttributes) {
      foreach ($k in @($a.ataAttributes.Keys)) {
        if ($null -ne $b.ataAttributes[$k] -and [double]$a.ataAttributes[$k] -gt [double]$b.ataAttributes[$k]) { $changes.Add("$($a.dev): $k $($b.ataAttributes[$k]) -> $($a.ataAttributes[$k])") }
      }
    }
  }
  return ,$changes.ToArray()
}

function Get-WheaEvents([datetime]$Since) {
  try {
    return ,@(Get-WinEvent -FilterHashtable @{ LogName = 'System'; ProviderName = 'Microsoft-Windows-WHEA-Logger'; StartTime = $Since } -MaxEvents 500 -ErrorAction Stop)
  } catch {
    if ($_.FullyQualifiedErrorId -like 'NoMatching*') { return ,@() }
    return $null
  }
}

# ---------------------------------------------------------------- HWiNFO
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

# Folders HWiNFO may have extracted its driver to: it uses the TEMP of the process that started it (the agent's TEMP,
# e.g. %LOCALAPPDATA%\AfterSale\oc\tmp, which is also the WorkRoot's parent), or the user's / Windows' TEMP.
function Get-TempDirs([string[]]$Extra) {
  $out = @()
  foreach ($d in (@($env:TEMP, $env:TMP, [Environment]::GetEnvironmentVariable('TEMP', 'User'), [Environment]::GetEnvironmentVariable('TMP', 'User'),
                    (Join-Path $env:WINDIR 'Temp')) + @($Extra))) {
    $l = Get-LongPath $d
    if ($l -and $out -notcontains $l) { $out += $l }
  }
  return ,$out
}

function Remove-HwinfoDriver([string]$Dir) {
  # Kernel driver left behind when HWiNFO is killed or crashes on exit. Admin only; never while any HWiNFO runs.
  if (-not $IsAdmin) { return 'not elevated' }
  if (Get-Process -Name 'HWiNFO*' -ErrorAction SilentlyContinue) { return 'HWiNFO still running' }
  $done = @()
  try {
    $temps = Get-TempDirs @($script:WorkParent)
    $hwDir = Get-LongPath $Dir
    foreach ($d in @(Get-CimInstance Win32_SystemDriver -ErrorAction SilentlyContinue | Where-Object { $_.Name -like 'HWiNFO*' })) {
      $img = ([string]$d.PathName) -replace '^\\\?\?\\', ''
      $imgDir = Get-LongPath (Split-Path $img -Parent)
      $inDir = $hwDir -and $imgDir -and ($imgDir + '\').StartsWith($hwDir + '\', [StringComparison]::OrdinalIgnoreCase)
      if (-not ($inDir -or ($imgDir -and $temps -contains $imgDir))) { continue }
      $sc = Join-Path $env:WINDIR 'System32\sc.exe'
      [void](Invoke-Native $sc ('stop "{0}"' -f $d.Name) 15)
      [void](Invoke-Native $sc ('delete "{0}"' -f $d.Name) 15)
      Start-Sleep -Milliseconds 300
      try { if ([IO.File]::Exists($img)) { [IO.File]::Delete($img) } } catch { }
      $done += $d.Name
    }
    foreach ($t in $temps) {
      Get-ChildItem -LiteralPath $t -Filter 'HWiNFO*.sys' -File -ErrorAction SilentlyContinue | ForEach-Object { try { Remove-Item -LiteralPath $_.FullName -Force } catch { } }
    }
  } catch { return ('error: ' + $_.Exception.Message) }
  if ($done.Count) { return ('removed ' + ($done -join ',')) }
  return 'none'
}

function Start-Hwinfo {
  $H.requested = [bool]$HwinfoDir
  if (-not $HwinfoDir) { $H.note = 'no -HwinfoDir given: ran without sensors (no temperatures, clocks or throttling data)'; return }
  $dir = [Environment]::ExpandEnvironmentVariables($HwinfoDir).TrimEnd('\')
  $H.dir = $dir
  if (-not $IsAdmin) { $H.note = 'not elevated: HWiNFO needs administrator rights, so it was not started (no UAC prompt); ran without sensors'; return }
  $exeName = 'HWiNFO64.exe'
  if ($result.system.arch -eq 'ARM64') { $exeName = 'HWiNFO_ARM64.exe' }
  $exe = Join-Path $dir $exeName
  if (-not [IO.File]::Exists($exe)) { $H.note = "$exeName not found in $dir; ran without sensors"; return }
  if (-not [IO.File]::Exists((Join-Path $dir 'HWiNFO64_KEY.txt'))) { $H.note = "HWiNFO64_KEY.txt missing in $dir (Pro key needed for logging); ran without sensors"; return }
  if (Get-Process -Name 'HWiNFO*' -ErrorAction SilentlyContinue) { $H.note = 'HWiNFO is already running; did not start a second copy; ran without sensors'; return }
  $ini = Join-Path $dir 'HWiNFO64.INI'
  if (-not [IO.File]::Exists($ini)) { try { [IO.File]::WriteAllLines($ini, $HwinfoIni) } catch { } }
  $H.exe = $exe
  $H.csv = Join-Path $script:RunDir 'hwinfo.csv'
  $H.maxTime = $Seconds + $HwinfoExtraSeconds
  try {
    # ShellExecute (Start-Process) is required: the manifest is requireAdministrator + uiAccess, CreateProcess fails with 740.
    $p = Start-Process -FilePath $exe -ArgumentList ('-l"{0}" -poll_rate={1} -log_format=1 -max_time={2}' -f $H.csv, $PollMs, $H.maxTime) -WorkingDirectory $dir -PassThru
    $null = $p.Handle
    $H.proc = $p; $H.started = $true; $H.startedAt = Get-Date
    Write-Event ("HWiNFO started pid=$($p.Id) max_time=$($H.maxTime) exe=$exe")
    Save-RunState
  } catch {
    $H.note = 'HWiNFO could not be started: ' + $_.Exception.Message
    Write-Event $H.note
  }
}

function Split-CsvLine([string]$Line) {
  if ($Line.IndexOf('"') -lt 0) { return ,$Line.Split(',') }
  $cells = New-Object System.Collections.Generic.List[string]
  $sb = New-Object System.Text.StringBuilder
  $inQ = $false
  for ($i = 0; $i -lt $Line.Length; $i++) {
    $ch = $Line[$i]
    if ($ch -eq [char]'"') {
      if ($inQ -and $i + 1 -lt $Line.Length -and $Line[$i + 1] -eq [char]'"') { [void]$sb.Append('"'); $i++ } else { $inQ = -not $inQ }
    } elseif ($ch -eq [char]',' -and -not $inQ) { $cells.Add($sb.ToString()); [void]$sb.Clear() }
    else { [void]$sb.Append($ch) }
  }
  $cells.Add($sb.ToString())
  return ,$cells.ToArray()
}

function Initialize-HwinfoHeader([string[]]$Cols) {
  $H.header = $Cols
  $aggs = @(); $flags = @(); $used = @{}
  foreach ($g in $GroupDefs) {
    $n = 0
    for ($i = 2; $i -lt $Cols.Count -and $n -lt $g.max; $i++) {
      if ($Cols[$i] -match $g.re -and -not $used.ContainsKey($i)) {
        $used[$i] = $true; $n++
        $aggs += @{ key = $g.key; idx = $i; name = $Cols[$i]; idle = $null; min = $null; max = $null; sum = 0.0; n = 0; end = $null }
      }
    }
  }
  for ($i = 2; $i -lt $Cols.Count; $i++) {
    if ($Cols[$i] -match $FlagPattern) { $flags += @{ idx = $i; name = $Cols[$i]; yes = 0; n = 0 } }
    if ($H.wheaIdx -lt 0 -and $Cols[$i] -match $WheaPattern) { $H.wheaIdx = $i }
  }
  $H.aggs = $aggs; $H.flags = $flags
  $H.cpuIdx = @($aggs | Where-Object { $_.key -eq 'cpuTemp' } | ForEach-Object { $_.idx })
  $H.gpuIdx = @($aggs | Where-Object { $_.key -eq 'gpuTemp' } | ForEach-Object { $_.idx })
  $H.driveIdx = @($aggs | Where-Object { $_.key -eq 'driveTemp' } | ForEach-Object { $_.idx })
  $H.active = $true
  Write-Event ("HWiNFO log: {0} columns, CPU temperature columns: {1}" -f $Cols.Count, (@($aggs | Where-Object { $_.key -eq 'cpuTemp' } | ForEach-Object { $_.name }) -join '; '))
}

function Get-MaxOf([string[]]$Cells, $Indexes) {
  $m = $null
  foreach ($i in $Indexes) { if ($i -lt $Cells.Count) { $v = ConvertTo-Number $Cells[$i]; if ($null -ne $v -and ($null -eq $m -or $v -gt $m)) { $m = $v } } }
  return $m
}

function Add-HwinfoRow([string[]]$Cells) {
  $rowTime = $null
  $dt = [datetime]::MinValue
  if ([datetime]::TryParseExact(($Cells[0] + ' ' + $Cells[1]), [string[]]@('d.M.yyyy H:m:s.fff', 'd.M.yyyy H:m:s.ff', 'd.M.yyyy H:m:s.f', 'd.M.yyyy H:m:s'),
      [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::None, [ref]$dt)) { $rowTime = $dt } else { $rowTime = Get-Date }
  $phase = 'load'
  if (-not $script:LoadStart -or $rowTime -lt $script:LoadStart) { $phase = 'idle' } elseif ($script:LoadEnd -and $rowTime -gt $script:LoadEnd) { $phase = 'cool' }
  $H.rows++
  if ($phase -eq 'load') { $H.loadRows++ }
  foreach ($a in $H.aggs) {
    if ($a.idx -ge $Cells.Count) { continue }
    $v = ConvertTo-Number $Cells[$a.idx]
    if ($null -eq $v) { continue }
    $a.end = $v
    if ($phase -eq 'idle') { $a.idle = $v }
    elseif ($phase -eq 'load') {
      if ($null -eq $a.min -or $v -lt $a.min) { $a.min = $v }
      if ($null -eq $a.max -or $v -gt $a.max) { $a.max = $v }
      $a.sum += $v; $a.n++
    }
  }
  if ($phase -eq 'load') { foreach ($f in $H.flags) { if ($f.idx -lt $Cells.Count) { $f.n++; if ($Cells[$f.idx] -eq 'Yes') { $f.yes++ } } } }
  if ($H.wheaIdx -ge 0 -and $H.wheaIdx -lt $Cells.Count) {
    $w = ConvertTo-Number $Cells[$H.wheaIdx]
    if ($null -ne $w) { if ($null -eq $H.wheaFirst) { $H.wheaFirst = $w }; $H.wheaLast = $w }
  }
  $H.lastGpuC = Get-MaxOf $Cells $H.gpuIdx
  $H.lastDriveC = Get-MaxOf $Cells $H.driveIdx
  $cpu = Get-MaxOf $Cells $H.cpuIdx
  $H.lastCpuC = $cpu
  if ($null -ne $cpu) {
    if ($null -eq $H.peakCpuC -or $cpu -gt $H.peakCpuC) { $H.peakCpuC = $cpu }
    if ($phase -ne 'cool' -and -not $script:LoadEnd) {
      if ($cpu -ge $MaxCpuTempC) { $H.hot++ } else { $H.hot = 0 }
      if ($H.hot -ge 2 -and -not $script:Abort) {
        $script:Abort = 'cpu-temp'
        $script:AbortDetail = ('CPU temperature {0} C >= {1} C on 2 consecutive samples' -f $cpu, $MaxCpuTempC)
        Write-Event ('temperature guard: ' + $script:AbortDetail)
      }
    }
  }
}

function Read-Hwinfo {
  if (-not $H.started) { return }
  $text = Read-NewText $H.csv $H
  if (-not $text) { return }
  foreach ($raw in $text.Split("`n")) {
    $line = $raw.TrimEnd("`r").TrimStart([char]0xFEFF)
    if (-not $line) { continue }
    if (-not $H.header) {
      if ($line -match '^"?Date"?,"?Time"?,') { Initialize-HwinfoHeader (Split-CsvLine $line) }
      continue
    }
    $cells = Split-CsvLine $line
    if ($cells.Count -ge 3 -and $cells[1] -match '^\d{1,2}:\d{1,2}:\d') { Add-HwinfoRow $cells }
  }
}

function Stop-Hwinfo([string]$Why) {
  if (-not $H.proc) { return }
  try {
    if (-not $H.proc.HasExited) {
      $H.proc.Kill(); [void]$H.proc.WaitForExit(10000); $H.killed = $true
      Write-Event "HWiNFO stopped ($Why)"
    }
  } catch { Write-Event ('HWiNFO could not be stopped: ' + $_.Exception.Message) }
}

function Get-HwinfoSummary {
  $stats = [ordered]@{}
  foreach ($g in $GroupDefs) {
    $list = @()
    foreach ($a in @($H.aggs | Where-Object { $_.key -eq $g.key })) {
      if ($a.n -eq 0 -and $null -eq $a.idle) { continue }
      $avg = $null; if ($a.n) { $avg = Round1 ($a.sum / $a.n) }
      $list += [ordered]@{ name = $a.name; idle = (Round1 $a.idle); min = (Round1 $a.min); avg = $avg; max = (Round1 $a.max); end = (Round1 $a.end) }
    }
    if ($list.Count) { $stats[$g.key] = $list }
  }
  $flags = @($H.flags | Where-Object { $_.yes -gt 0 } | Sort-Object { $_.yes } -Descending | Select-Object -First 20 |
             ForEach-Object { [ordered]@{ name = $_.name; yesSamples = $_.yes; samples = $_.n } })
  return @{ stats = $stats; flags = $flags }
}

# ---------------------------------------------------------------- tests
function New-TestState([string]$Name) {
  return @{ name = $Name; state = 'pending'; result = $null; errors = 0; detail = $null; reason = $null; proc = $null; out = $null; err = $null
            startedAt = $null; endedAt = $null; exitCode = $null; attempt = 0; inited = $false; scan = @{ pos = [long]0 }; extra = [ordered]@{}; prioDone = $false }
}

function Set-TestResult($t, [string]$Res, [string]$Detail) {
  if ($t.result) { return }
  $t.result = $Res; $t.state = 'done'; $t.detail = $Detail
  if (-not $t.endedAt) { $t.endedAt = Get-Date }
  Write-Event ("{0}: {1} - {2}" -f $t.name, $Res, $Detail)
  if ($Res -eq 'FAIL' -and -not $script:Abort) { $script:Abort = 'test-failed'; $script:AbortDetail = "$($t.name): $Detail" }
}

function Start-Tool($t, [string]$Exe, [string]$Arguments) {
  $t.attempt++
  $suffix = ''; if ($t.attempt -gt 1) { $suffix = '-' + $t.attempt }
  $t.out = Join-Path $script:RunDir ($t.name + $suffix + '.out.txt')
  $t.err = Join-Path $script:RunDir ($t.name + $suffix + '.err.txt')
  $t.scan = @{ pos = [long]0 }; $t.inited = $false; $t.prioDone = $false; $t.exitCode = $null
  $p = Start-Process -FilePath $Exe -ArgumentList $Arguments -WorkingDirectory $script:RunDir -RedirectStandardOutput $t.out -RedirectStandardError $t.err -NoNewWindow -PassThru
  $null = $p.Handle   # keeps ExitCode available after exit (PS 5.1)
  $t.proc = $p; $t.state = 'running'; $t.startedAt = Get-Date
  try { $p.PriorityClass = [Diagnostics.ProcessPriorityClass]::BelowNormal } catch { }
  Write-Event ("{0} started pid={1}: {2} {3}" -f $t.name, $p.Id, (Split-Path $Exe -Leaf), $Arguments)
  Save-RunState
}

function Stop-Tool($t) {
  if (-not $t.proc) { return }
  try { if (-not $t.proc.HasExited) { $t.proc.Kill(); [void]$t.proc.WaitForExit(5000); Write-Event "$($t.name) stopped" } } catch { }
  try { if ($t.proc.HasExited) { $t.exitCode = $t.proc.ExitCode } } catch { }
}

function Start-CpuTest($t) {
  $exe = Join-Path $BinDir '7zr.exe'
  if (-not [IO.File]::Exists($exe)) { Set-TestResult $t 'SKIPPED' 'bin\7zr.exe missing from the tools bundle'; return }
  $threads = [Environment]::ProcessorCount
  $t.extra.threads = $threads
  try { Start-Tool $t $exe "b 100000 -mmt$threads" } catch { Set-TestResult $t 'SKIPPED' ('could not start 7-Zip: ' + $_.Exception.Message) }
}

function Start-RamTest($t, [long]$Bytes) {
  $exe = Join-Path $BinDir 'MemoryChecker.exe'
  if (-not [IO.File]::Exists($exe)) { Set-TestResult $t 'SKIPPED' 'bin\MemoryChecker.exe missing from the tools bundle'; return }
  if ($Bytes -le 0) {
    $total = 0L; $avail = 0L
    try { $total = [long](Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory; $avail = [long](Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory * 1KB } catch { }
    if ($total -le 0) { Set-TestResult $t 'SKIPPED' 'could not read the memory size'; return }
    $Bytes = [long][Math]::Min($total * $RamPercent / 100.0, $avail - 1GB)
    $t.extra.requestedPercent = $RamPercent
    $t.extra.availableMBAtStart = [int]($avail / 1MB)
  }
  $Bytes = [long]([Math]::Floor($Bytes / 1MB) * 1MB)
  if ($Bytes -lt 256MB) { Set-TestResult $t 'SKIPPED' ('not enough free memory to test ({0} MB available)' -f $t.extra.availableMBAtStart); return }
  $threads = [Math]::Max(1, [int][Math]::Floor([Environment]::ProcessorCount / 2))
  $t.extra.testedMB = [int]($Bytes / 1MB); $t.extra.threads = $threads
  try { Start-Tool $t $exe "--batch --continuous $Bytes $threads" } catch { Set-TestResult $t 'SKIPPED' ('could not start MemoryChecker: ' + $_.Exception.Message) }
}

$GpuLadder = @(0L, 2GB, 1GB, 512MB)
function Start-GpuTest($t) {
  $exe = Join-Path $BinDir 'memtest_vulkan.exe'
  if (-not [IO.File]::Exists($exe)) { Set-TestResult $t 'SKIPPED' 'bin\memtest_vulkan.exe missing from the tools bundle'; return }
  if ($t.attempt -eq 0 -and -not [IO.File]::Exists((Join-Path $env:WINDIR 'System32\vulkan-1.dll'))) {
    Set-TestResult $t 'SKIPPED' 'no Vulkan runtime (vulkan-1.dll) on this PC: no GPU driver with Vulkan support'; return
  }
  $size = $GpuLadder[[Math]::Min($t.attempt, $GpuLadder.Count - 1)]
  $a = '1'; if ($size -gt 0) { $a = "1 $size"; $t.extra.limitMB = [int]($size / 1MB) }
  try { Start-Tool $t $exe $a } catch { Set-TestResult $t 'SKIPPED' ('could not start memtest_vulkan: ' + $_.Exception.Message) }
}

function Start-SsdTest($t) {
  $exe = Join-Path $BinDir 'fio.exe'
  if (-not [IO.File]::Exists($exe)) { Set-TestResult $t 'SKIPPED' 'bin\fio.exe missing from the tools bundle'; return }
  $drive = $script:RunDir.Substring(0, 2)
  $freeMB = 0L
  try { $freeMB = [long]((New-Object IO.DriveInfo($drive)).AvailableFreeSpace / 1MB) } catch { }
  $sizeMB = [long][Math]::Min($SsdFileMB, [Math]::Floor(($freeMB - 2048) / 2))
  $t.extra.drive = $drive; $t.extra.freeMBAtStart = $freeMB; $t.extra.rateMBps = $SsdRateMBps
  if ($sizeMB -lt 256) { Set-TestResult $t 'SKIPPED' ('not enough free space on {0} ({1} MB free)' -f $drive, $freeMB); return }
  $t.extra.fileMB = $sizeMB
  $runtime = [Math]::Max(5, [int]($script:Deadline - (Get-Date)).TotalSeconds)
  $t.extra.runtime = $runtime
  $a = ('--name=ssd --filename=fio-burnin.dat --size={0}m --rw=randwrite --bs=128k --ioengine=windowsaio --thread --direct=1 --iodepth=16 ' +
        '--verify=crc32c --verify_backlog=1024 --serialize_overlap=1 --verify_fatal=1 --rate={1}m --time_based --runtime={2} ' +
        '--output-format=json --output=fio.json') -f $sizeMB, $SsdRateMBps, $runtime
  try { Start-Tool $t $exe $a } catch { Set-TestResult $t 'SKIPPED' ('could not start fio: ' + $_.Exception.Message) }
}

# Called while the load runs: live error scan (GPU) and early-exit handling.
function Watch-Tool($t) {
  if ($t.result -or -not $t.proc) { return }
  if (-not $t.prioDone -and ((Get-Date) - $t.startedAt).TotalSeconds -ge 2) {
    try { $t.proc.PriorityClass = [Diagnostics.ProcessPriorityClass]::BelowNormal } catch { }   # MemoryChecker raises its own priority
    $t.prioDone = $true
  }
  if ($t.name -eq 'gpu') {
    $txt = Read-NewText $t.out $t.scan
    if ($txt) {
      if ($txt -match 'Standard 5-minute test of') { if (-not $t.inited) { $t.inited = $true; Write-Event 'gpu: memtest_vulkan initialised' } }
      $c = ([regex]::Matches($txt, 'Error found')).Count
      if ($c -gt 0) { $t.errors += $c; Stop-Tool $t; Set-TestResult $t 'FAIL' ('memtest_vulkan found GPU memory errors ({0} reports)' -f $t.errors); return }
    }
  }
  if (-not $t.proc.HasExited) { return }
  $t.exitCode = $t.proc.ExitCode
  Complete-Tool $t 'exited'
}

# $How: exited (ended by itself during the load), deadline (load time over), aborted (run stopped early).
function Complete-Tool($t, [string]$How) {
  if ($t.result) { return }
  if ($How -ne 'exited') { Stop-Tool $t }
  $code = $t.exitCode
  $out = (Read-AllText $t.out) + "`n" + (Read-AllText $t.err)
  $secs = 0; if ($t.startedAt) { $secs = [int]((Get-Date) - $t.startedAt).TotalSeconds }
  $t.extra.seconds = $secs
  switch ($t.name) {
    'cpu' {
      if ($How -eq 'exited') {
        if ($out -cmatch 'ERROR' -or $code -eq 2) { $t.errors = 1; Set-TestResult $t 'FAIL' ('7-Zip benchmark found a calculation error (exit {0})' -f (Format-ExitCode $code)) }
        elseif ($code -lt 0) { Set-TestResult $t 'FAIL' ('7-Zip crashed under load (exit {0})' -f (Format-ExitCode $code)) }
        elseif ($code -eq 8) { Set-TestResult $t 'INCOMPLETE' '7-Zip stopped: not enough memory (exit 8)' }
        else { Set-TestResult $t 'INCOMPLETE' ('7-Zip ended early (exit {0})' -f (Format-ExitCode $code)) }
      } elseif ($out -cmatch 'ERROR') { $t.errors = 1; Set-TestResult $t 'FAIL' '7-Zip benchmark found a calculation error' }
      elseif ($How -eq 'deadline') { Set-TestResult $t 'PASS' ('7-Zip benchmark ran {0} s on {1} threads without errors' -f $secs, $t.extra.threads) }
      else { Set-TestResult $t 'INCOMPLETE' ('stopped after {0} s without errors' -f $secs) }
    }
    'ram' {
      $passes = ([regex]::Matches($out, 'Pass completed after')).Count
      $t.extra.passes = $passes
      if ($out -match 'Error: (\d+) hash check\(s\) have failed') { $t.errors = [int]$Matches[1]; Set-TestResult $t 'FAIL' ('MemoryChecker: {0} hash check(s) failed, memory corrupted' -f $t.errors) }
      elseif ($How -eq 'exited' -and $out -match 'Failed to allocate') {
        $next = [long]($t.extra.testedMB * 0.7) * 1MB
        if ($t.attempt -lt 3 -and $next -ge 256MB) {
          Write-Event ("ram: could not allocate {0} MB, retrying with {1} MB" -f $t.extra.testedMB, [int]($next / 1MB))
          $t.proc = $null
          if (-not $script:Abort) { Start-RamTest $t $next }
          if (-not $t.proc -and -not $t.result) { Set-TestResult $t 'INCOMPLETE' 'stopped before the memory test could start' }
          return
        }
        Set-TestResult $t 'INCOMPLETE' ('MemoryChecker could not allocate {0} MB of memory' -f $t.extra.testedMB)
      }
      elseif ($How -eq 'exited') {
        if ($out -match 'EXCEPTION' -or $code -lt 0) { Set-TestResult $t 'FAIL' ('MemoryChecker crashed under load (exit {0})' -f (Format-ExitCode $code)) }
        else { Set-TestResult $t 'INCOMPLETE' ('MemoryChecker ended early (exit {0}): {1}' -f (Format-ExitCode $code), (Get-LastLine $out)) }
      }
      elseif ($How -eq 'deadline') {
        $d = 'MemoryChecker tested {0} MB for {1} s ({2} complete write/verify passes) without errors' -f $t.extra.testedMB, $secs, $passes
        if ($passes -lt 1) { $d += '; the first pass had not finished, so only part of the memory was verified' }
        Set-TestResult $t 'PASS' $d
      }
      else { Set-TestResult $t 'INCOMPLETE' ('stopped after {0} s ({1} complete passes) without errors' -f $secs, $passes) }
    }
    'gpu' {
      if ($out -match 'Standard 5-minute test of') { $t.inited = $true }
      $errs = ([regex]::Matches($out, 'Error found')).Count
      $t.extra.standardTestDone = ($out -match 'Standard 5-minute test PASSed')
      if ($errs -gt 0 -or ($How -eq 'exited' -and $null -ne $code -and $code -ge 64 -and $code -le 95 -and ($code -band 2))) {
        $t.errors = [Math]::Max($errs, 1); Set-TestResult $t 'FAIL' ('memtest_vulkan found GPU memory errors ({0} reports)' -f $t.errors)
      }
      elseif ($How -eq 'exited' -and -not $t.inited) {
        if ($code -eq 64) { Set-TestResult $t 'SKIPPED' 'no usable Vulkan GPU found (memtest_vulkan exit 64)' }
        elseif ($code -eq 68 -and $t.attempt -lt $GpuLadder.Count) {
          Write-Event ('gpu: memtest_vulkan could not allocate GPU memory, retrying with a smaller size')
          $t.proc = $null
          if (-not $script:Abort) { Start-GpuTest $t }
          if (-not $t.proc -and -not $t.result) { Set-TestResult $t 'INCOMPLETE' 'stopped before the GPU test could start' }
          return
        }
        else { Set-TestResult $t 'INCOMPLETE' ('memtest_vulkan could not initialise the GPU (exit {0})' -f (Format-ExitCode $code)) }
      }
      elseif ($How -eq 'exited') { Set-TestResult $t 'INCOMPLETE' ('memtest_vulkan stopped unexpectedly (exit {0}); possibly a GPU driver reset' -f (Format-ExitCode $code)) }
      elseif (-not $t.inited) { Set-TestResult $t 'INCOMPLETE' 'memtest_vulkan had not finished initialising' }
      elseif ($How -eq 'deadline') {
        $d = 'memtest_vulkan ran {0} s without errors' -f $secs
        if ($secs -lt 300) { $d += ' (shorter than its standard 5-minute test)' }
        Set-TestResult $t 'PASS' $d
      }
      else { Set-TestResult $t 'INCOMPLETE' ('stopped after {0} s without errors' -f $secs) }
    }
    'ssd' {
      $j = $null
      try { $j = [IO.File]::ReadAllText((Join-Path $script:RunDir 'fio.json')) | ConvertFrom-Json } catch { }
      if ($j -and $j.jobs) {
        $job = @($j.jobs)[0]
        $t.extra.writtenMB = [int]($job.write.io_bytes / 1MB); $t.extra.verifiedMB = [int]($job.read.io_bytes / 1MB); $t.extra.writeMBps = [int]($job.write.bw / 1024)
      }
      $verr = ([regex]::Matches($out, 'verify failed|bad magic|verify: bad|bad header')).Count
      if ($verr -gt 0) { $t.errors = $verr; Set-TestResult $t 'FAIL' ('fio data verification failed ({0} errors): {1}' -f $verr, (Get-LastLine $out)) }
      elseif ($out -match 'io_u error|Input/output error|I/O error') { $t.errors = 1; Set-TestResult $t 'FAIL' ('fio I/O error: ' + (Get-LastLine $out)) }
      elseif ($How -eq 'exited' -and $code -eq 0 -and $secs -ge ($t.extra.runtime - 5)) {
        Set-TestResult $t 'PASS' ('fio wrote {0} MB and verified {1} MB ({2} MB file, {3} MB/s) without errors' -f $t.extra.writtenMB, $t.extra.verifiedMB, $t.extra.fileMB, $t.extra.writeMBps)
      }
      elseif ($How -eq 'exited') { Set-TestResult $t 'INCOMPLETE' ('fio ended early (exit {0}): {1}' -f (Format-ExitCode $code), (Get-LastLine $out)) }
      elseif ($How -eq 'deadline') { Set-TestResult $t 'INCOMPLETE' 'fio did not finish within 60 s after the test time' }
      else { Set-TestResult $t 'INCOMPLETE' ('stopped after {0} s without errors' -f $secs) }
    }
  }
}

function Remove-TestFiles {
  if (-not $script:RunDir) { return }
  for ($i = 0; $i -lt 20; $i++) {
    $left = @(Get-ChildItem -LiteralPath $script:RunDir -File -ErrorAction SilentlyContinue | Where-Object { $_.Name -eq 'fio-burnin.dat' -or $_.Name -like '*.state' })
    if (-not $left.Count) { return }
    foreach ($f in $left) { try { [IO.File]::Delete($f.FullName) } catch { } }
    Start-Sleep -Milliseconds 250
  }
  Write-Event 'could not delete the fio test file (stress-cleanup.ps1 will retry)'
}

# ---------------------------------------------------------------- main
$exitCode = 0
try {
  # --- arguments
  $want = @((((@($Tests) + @($Rest)) -join ',').ToLowerInvariant()) -split '[,; ]+' | Where-Object { $_ })
  $bad = @($want | Where-Object { $TestNames -notcontains $_ })
  if (-not $PSBoundParameters.ContainsKey('Seconds') -or -not $want) { throw 'usage: stress-run.ps1 -Seconds <n> -Tests <cpu,ram,gpu,ssd> [-HwinfoDir <dir>] [-RamPercent 50] [-SsdFileMB 4096] [-SsdRateMBps 200] [-MaxCpuTempC 95] [-WorkRoot <dir>]' }
  if ($bad.Count) { throw ('unknown -Tests value(s): {0} (valid: cpu, ram, gpu, ssd)' -f ($bad -join ', ')) }
  if ($Seconds -lt 10 -or $Seconds -gt 86400) { throw '-Seconds must be between 10 and 86400' }
  if ($RamPercent -lt 5 -or $RamPercent -gt 90) { throw '-RamPercent must be between 5 and 90' }
  if ($SsdFileMB -lt 256) { throw '-SsdFileMB must be at least 256' }
  if ($SsdRateMBps -lt 1 -or $SsdRateMBps -gt 10000) { throw '-SsdRateMBps must be between 1 and 10000' }
  if ($MaxCpuTempC -lt 50 -or $MaxCpuTempC -gt 120) { throw '-MaxCpuTempC must be between 50 and 120' }
  $selected = @($TestNames | Where-Object { $want -contains $_ })
  $root = [IO.Path]::GetFullPath([Environment]::ExpandEnvironmentVariables($WorkRoot)).TrimEnd('\')
  if ($root -notmatch '^[A-Za-z]:\\.+') { throw "-WorkRoot must be a folder on a local drive (not a drive root): $root" }
  if ((Split-Path $root -Leaf) -ne 'AfterSaleStress') { throw "-WorkRoot must be a folder named AfterSaleStress (e.g. $env:TEMP\AfterSaleStress), got: $root" }
  $script:WorkParent = Split-Path $root -Parent
  $result.workDir = $root

  # --- lock: one run per WorkRoot
  [void][IO.Directory]::CreateDirectory($root)
  $script:RunJson = Join-Path $root 'run.json'
  if ([IO.File]::Exists($script:RunJson)) {
    $prev = $null
    try { $prev = [IO.File]::ReadAllText($script:RunJson) | ConvertFrom-Json } catch { }
    if ($prev -and $prev.pid -and [int]$prev.pid -ne $PID) {
      $pp = Get-CimInstance Win32_Process -Filter ("ProcessId={0}" -f [int]$prev.pid) -ErrorAction SilentlyContinue
      if ($pp -and ([string]$pp.CommandLine) -match 'stress-run\.ps1') { throw ("another stress run is active (pid {0}); stop it by creating {1}\STOP" -f $prev.pid, $root) }
    }
  }
  $script:LockHeld = $true
  $script:StopFile = Join-Path $root 'STOP'
  $script:ProgressJson = Join-Path $root 'progress.json'
  foreach ($f in @($script:StopFile, (Join-Path $root 'result.json'))) { try { [IO.File]::Delete($f) } catch { } }
  Get-ChildItem -LiteralPath $root -Directory -Filter 'run-*' -ErrorAction SilentlyContinue | Sort-Object Name -Descending | Select-Object -Skip 2 |
    ForEach-Object { try { Remove-Item -LiteralPath $_.FullName -Recurse -Force } catch { } }
  $script:RunDir = Join-Path $root ('run-' + $started.ToString('yyyyMMdd-HHmmss'))
  [void][IO.Directory]::CreateDirectory($script:RunDir)
  $result.workDir = $script:RunDir
  $script:EventLog = Join-Path $script:RunDir 'events.log'
  foreach ($n in $selected) { $Ts[$n] = New-TestState $n }
  Save-RunState
  Write-Event ("stress-run {0}: tests={1} seconds={2} admin={3} bundle={4}" -f $BundleVersion, ($selected -join ','), $Seconds, $IsAdmin, $BundleDir)
  Save-Progress 'starting'

  # --- before the load
  $result.system = Get-SystemInfo
  $smartBefore = Get-SmartInfo
  Write-Event ("SMART before: {0} device(s){1}" -f @($smartBefore.devices).Count, $(if ($smartBefore.error) { ', ' + $smartBefore.error } else { '' }))
  $whea30 = Get-WheaEvents ($started.AddDays(-30))
  Start-Hwinfo
  if ($H.started) {
    $until = (Get-Date).AddSeconds($BaselineWaitSeconds)
    while ((Get-Date) -lt $until -and $H.rows -lt 1) {
      if (Wait-Interruptible 500) { break }
      Read-Hwinfo
      if ($H.proc.HasExited) { break }
    }
    if ($H.rows -lt 1) { Write-Event 'no HWiNFO sample yet; starting the load anyway' }
  }

  # --- load
  $script:LoadStart = Get-Date
  $script:Deadline = $script:LoadStart.AddSeconds($Seconds)
  Save-Progress 'running'
  if (-not (Test-StopFile)) {
    if ($Ts.Contains('gpu')) { Start-GpuTest $Ts['gpu'] }
    if ($Ts.Contains('cpu')) { Start-CpuTest $Ts['cpu'] }
    if ($Ts.Contains('ram') -and -not (Wait-Interruptible 3000)) { Start-RamTest $Ts['ram'] 0 }
    if ($Ts.Contains('ssd') -and -not (Test-StopFile)) { Start-SsdTest $Ts['ssd'] }
  }
  $nextProgress = Get-Date
  while (-not $script:Abort -and (Get-Date) -lt $script:Deadline) {
    Start-Sleep -Milliseconds 500
    if (Test-StopFile) { break }
    Read-Hwinfo
    foreach ($t in @($Ts.Values)) { Watch-Tool $t }
    if ($H.started -and -not $H.header -and $H.proc -and -not $H.proc.HasExited -and ((Get-Date) - $H.startedAt).TotalSeconds -ge $HwinfoNoLogKillSeconds) {
      Stop-Hwinfo 'no log after 60 s'
      $H.note = 'HWiNFO started but wrote no log within 60 s (key not accepted or a dialog was shown); ran without sensors'
    }
    if (-not @($Ts.Values | Where-Object { -not $_.result }).Count) { Write-Event 'all tests ended'; break }
    if ((Get-Date) -ge $nextProgress) { Save-Progress 'running'; $nextProgress = (Get-Date).AddSeconds(2) }
  }
  $completed = -not $script:Abort
  Save-Progress 'stopping'

  # --- stop the load
  if ($completed -and $Ts.Contains('ssd') -and $Ts['ssd'].proc -and -not $Ts['ssd'].result) {
    $until = (Get-Date).AddSeconds(60)   # fio is time-based and stops by itself; let it write its JSON
    while ((Get-Date) -lt $until -and -not $Ts['ssd'].proc.HasExited) {
      if (Test-StopFile) { break }
      foreach ($t in @($Ts.Values | Where-Object { $_.name -ne 'ssd' })) { Stop-Tool $t; Complete-Tool $t 'deadline' }
      Start-Sleep -Milliseconds 250
    }
    if ($Ts['ssd'].proc.HasExited) { $Ts['ssd'].exitCode = $Ts['ssd'].proc.ExitCode; Complete-Tool $Ts['ssd'] 'exited' }
  }
  if ($script:Abort) { $completed = $false }
  $how = 'deadline'; if (-not $completed) { $how = 'aborted' }
  foreach ($t in @($Ts.Values)) { if ($t.proc -and -not $t.result) { try { if (-not $t.proc.HasExited) { $t.proc.Kill() } } catch { } } }   # all at once
  foreach ($t in @($Ts.Values)) { if (-not $t.result) { Complete-Tool $t $how } }
  foreach ($t in @($Ts.Values)) { if (-not $t.result) { Set-TestResult $t 'INCOMPLETE' 'not started' } }
  $script:LoadEnd = Get-Date
  Remove-TestFiles
  Save-Progress 'cooldown'

  # --- after the load
  $smartAfter = Get-SmartInfo
  if ($H.started -and $H.proc -and -not $H.proc.HasExited) {
    if ($script:Abort) { Stop-Hwinfo $script:Abort }
    else {
      # let -max_time end it: complete log with cool-down samples and a clean driver unload
      $until = $H.startedAt.AddSeconds($H.maxTime + 20)
      if ($script:LoadEnd.AddSeconds(40) -lt $until) { $until = $script:LoadEnd.AddSeconds(40) }   # load ended early
      if (-not @($Ts.Values | Where-Object { $_.startedAt }).Count) { $until = Get-Date }                # nothing ran
      while ((Get-Date) -lt $until -and -not $H.proc.HasExited) {
        if (Test-StopFile) { break }
        Read-Hwinfo
        Start-Sleep -Milliseconds 500
        if ((Get-Date) -ge $nextProgress) { Save-Progress 'cooldown'; $nextProgress = (Get-Date).AddSeconds(2) }
      }
      if (-not $H.proc.HasExited) { Stop-Hwinfo 'cool-down over' }
    }
  }
  if ($H.started) {
    try { if ($H.proc.HasExited) { $H.exitCode = $H.proc.ExitCode } } catch { }
    Read-Hwinfo
    $H.driver = Remove-HwinfoDriver $H.dir
    Write-Event ("HWiNFO exit={0} rows={1} driver cleanup: {2}" -f (Format-ExitCode $H.exitCode), $H.rows, $H.driver)
  }
  $wheaRun = Get-WheaEvents $script:LoadStart

  # --- result
  $result.completed = $completed
  $result.abortReason = $script:Abort
  $result.abortDetail = $script:AbortDetail
  $result.duration = [int]($script:LoadEnd - $script:LoadStart).TotalSeconds
  foreach ($t in $Ts.Values) {
    $o = [ordered]@{ result = $t.result; errors = $t.errors; detail = $t.detail }
    foreach ($k in $t.extra.Keys) { $o[$k] = $t.extra[$k] }
    $result.tests[$t.name] = $o
  }
  $result.sensors = ($H.started -and $H.rows -gt 0)
  if ($H.started -and $H.rows -eq 0 -and -not $H.note) { $H.note = 'HWiNFO started but logged no samples; ran without sensors' }
  if ($result.sensors) { $H.note = $null }
  $result.sensorsNote = $H.note
  if ($H.requested) {
    $result.hwinfo = [ordered]@{ exe = $H.exe; csv = $H.csv; samples = $H.rows; loadSamples = $H.loadRows; exitCode = (Format-ExitCode $H.exitCode)
                                 stoppedByScript = $H.killed; driverCleanup = $H.driver }
  }
  $result.tempGuard = [ordered]@{ maxCpuTempC = $MaxCpuTempC; active = ($H.cpuIdx.Count -gt 0); peakCpuTempC = $H.peakCpuC; triggered = ($script:Abort -eq 'cpu-temp') }
  if (-not $result.tempGuard.active) {
    if ($result.sensors) { $result.tempGuard.note = 'no CPU temperature sensor in the HWiNFO log' } else { $result.tempGuard.note = 'no sensors' }
  }
  if ($result.sensors) { $sum = Get-HwinfoSummary; $result.stats = $sum.stats; $result.flags = $sum.flags }
  $whea = [ordered]@{ delta = $null; sensorDelta = $null; last30Days = $null; events = @() }
  if ($null -ne $wheaRun) {
    $whea.delta = @($wheaRun).Count
    $whea.events = @($wheaRun | Select-Object -First 5 | ForEach-Object {
      $m = ([string]$_.Message -split "`r?`n")[0]; if ($m.Length -gt 160) { $m = $m.Substring(0, 160) }
      [ordered]@{ time = $_.TimeCreated.ToString('yyyy-MM-ddTHH:mm:ss'); id = $_.Id; level = $_.LevelDisplayName; message = $m } })
  }
  if ($null -ne $whea30) { $whea.last30Days = @($whea30).Count }
  if ($null -ne $H.wheaFirst -and $null -ne $H.wheaLast) { $whea.sensorDelta = [int]($H.wheaLast - $H.wheaFirst) }
  $result.whea = $whea
  $result.smart = [ordered]@{ before = $smartBefore.devices; after = $smartAfter.devices; changes = (Compare-Smart $smartBefore $smartAfter); error = $smartAfter.error }
  $result.ok = $true
} catch {
  $exitCode = 2
  $result.ok = $false
  $result.error = $_.Exception.Message
  if ($script:LockHeld) { Write-Event ('script error: ' + $_.Exception.Message + ' at line ' + $_.InvocationInfo.ScriptLineNumber) }
} finally {
  if ($script:LockHeld) {
    foreach ($t in @($Ts.Values)) { Stop-Tool $t }
    foreach ($t in @($Ts.Values)) { if ($t.proc) { foreach ($q in @(Get-CimInstance Win32_Process -Filter ("ParentProcessId={0}" -f $t.proc.Id) -ErrorAction SilentlyContinue)) { try { Stop-Process -Id $q.ProcessId -Force } catch { } } } }
    Remove-TestFiles
    if ($H.proc -and -not $H.proc.HasExited -and $exitCode -ne 0) { Stop-Hwinfo 'script error'; [void](Remove-HwinfoDriver $H.dir) }
  }
}

$result.endedAt = (Get-Date).ToString('yyyy-MM-ddTHH:mm:sszzz')
$result.events = @($script:Events | Select-Object -Last 60)
$json = ConvertTo-AsciiJson $result
if ($script:LockHeld) {
  try { Write-TextFile (Join-Path (Split-Path $script:RunJson) 'result.json') $json } catch { }
  try { [IO.File]::WriteAllText((Join-Path $script:RunDir 'result.json'), $json) } catch { }
  Save-Progress 'done'
  try { [IO.File]::Delete($script:RunJson) } catch { }
  try { [IO.File]::Delete($script:StopFile) } catch { }
}
[Console]::Out.WriteLine($json)
[Console]::Out.Flush()
exit $exitCode
