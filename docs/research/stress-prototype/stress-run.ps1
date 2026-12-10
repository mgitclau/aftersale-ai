# AfterSale burn-in orchestrator (prototype, tested on Win11 ARM64 VM, PS 5.1)
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File stress-run.ps1 -Seconds 600 -Tests cpu,ram,ssd
# Stop early: create the file  <WorkRoot>\STOP  (stress-stop), or kill the process tree.
param(
  [int]$Seconds = 600,
  [string]$Tests = 'cpu,ram,ssd',
  [int]$RamPercent = 50,
  [int]$SsdFileMB = 4096,
  [int]$SsdRateMBps = 200,
  [int]$MaxCpuTempC = 95,
  [string]$TempRegex = '\|(CPU Package|CPU \(Tctl/Tdie\)|Core Max|CPU Die \(average\)|CPU) \[°C\]$',
  [int]$PollMs = 2000,
  [string]$ToolsDir = 'C:\st\tools',
  [string]$HwinfoDir = 'C:\st\hw860',
  [string]$WorkRoot = "$env:TEMP\AfterSaleStress"
)
$ErrorActionPreference = 'Continue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$arm = ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64')
$testList = $Tests.ToLower() -split '[,; ]+' | ? { $_ }
$isAdmin = (New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
New-Item -ItemType Directory -Force $WorkRoot | Out-Null
$lock = Join-Path $WorkRoot 'run.lock'
if (Test-Path $lock) { $old = Get-Content $lock -EA SilentlyContinue; if ($old -and (Get-Process -Id $old -EA SilentlyContinue)) { Write-Output "ERROR: another run is active (pid $old)"; exit 3 } }
$PID | Set-Content $lock
$stopFlag = Join-Path $WorkRoot 'STOP'; Remove-Item $stopFlag -EA SilentlyContinue
$work = Join-Path $WorkRoot (Get-Date -Format 'yyyyMMdd-HHmmss'); New-Item -ItemType Directory -Force $work | Out-Null
$events = New-Object System.Collections.Generic.List[string]
function Ev($m) { $s = "{0:HH:mm:ss} {1}" -f (Get-Date), $m; $events.Add($s); Add-Content (Join-Path $work 'events.log') $s -Encoding UTF8 }
$logical = [Environment]::ProcessorCount

# ---- SMART before (smartctl, NVMe works without admin; SATA may need admin)
$smartctl = Join-Path $ToolsDir 'smart\bin\smartctl.exe'
function Get-Smart {
  if (-not (Test-Path $smartctl)) { return @() }
  $scan = (& $smartctl -j --scan-open 2>$null | Out-String | ConvertFrom-Json -EA SilentlyContinue)
  foreach ($d in $scan.devices) {
    $j = (& $smartctl -j -x $d.name 2>$null | Out-String | ConvertFrom-Json -EA SilentlyContinue)
    $n = $j.nvme_smart_health_information_log
    [pscustomobject]@{ dev = $d.name; model = $j.model_name; passed = $j.smart_status.passed; tempC = $j.temperature.current
      pctUsed = $n.percentage_used; mediaErrors = $n.media_errors; critWarn = $n.critical_warning; dataUnitsWritten = $n.data_units_written
      exitStatus = $j.smartctl.exit_status }
  }
}
$smartBefore = @(Get-Smart)

# ---- HWiNFO (Pro key HWiNFO64_KEY.txt must be next to the exe)
$hwExe = Join-Path $HwinfoDir ($(if ($arm) { 'HWiNFO_ARM64.exe' } else { 'HWiNFO64.exe' }))
$csv = Join-Path $work 'hwinfo.csv'
$hw = $null
if (Test-Path $hwExe) {
  Set-Content (Join-Path $HwinfoDir 'HWiNFO64.INI') -Encoding ascii -Value @('[Settings]','SensorsOnly=1','OpenSystemSummary=0','ShowWelcomeAndProgress=0','AutoUpdate=0','AutoUpdateBetaDisable=1','MinimalizeSensors=1','Lang=English')
  $maxTime = $Seconds + 20   # dead-man switch: HWiNFO stops itself even if we die; +20 s records cool-down
  try {
    # must be ShellExecute (Start-Process): manifest requireAdministrator+uiAccess -> CreateProcess gives error 740
    $hw = Start-Process -FilePath $hwExe -ArgumentList "-l`"$csv`" -poll_rate=$PollMs -log_format=1 -max_time=$maxTime" -WorkingDirectory $HwinfoDir -PassThru -EA Stop
    $null = $hw.Handle; Ev "hwinfo started pid=$($hw.Id) max_time=$maxTime"
  } catch { Ev "hwinfo NOT started: $($_.Exception.Message)" }
} else { Ev "hwinfo not found: $hwExe" }

# ---- stress tools (console apps; inherit our hidden console / job)
$procs = @{}
function Start-Tool($name, $exe, $argList, $wd) {
  $o = Join-Path $work "$name.out"; $e = Join-Path $work "$name.err"
  $p = Start-Process -FilePath $exe -ArgumentList $argList -WorkingDirectory $wd -RedirectStandardOutput $o -RedirectStandardError $e -NoNewWindow -PassThru
  $null = $p.Handle   # keep handle so ExitCode is available later (PS 5.1 quirk)
  $procs[$name] = $p; Ev "$name started pid=$($p.Id): $exe $argList"
}
if ($testList -contains 'cpu') {
  $z = Join-Path $ToolsDir ($(if ($arm) { 'lzma\bin\arm64\7zr.exe' } else { 'lzma\bin\x64\7zr.exe' }))
  Start-Tool 'cpu' $z "b 100000 -mmt$logical" $work
}
if ($testList -contains 'ram') {
  $env:MEMCHCK_PASSES = '1000000'
  Start-Tool 'ram' (Join-Path $ToolsDir 'memchk\MemoryChecker.exe') "--batch --continuous $RamPercent% $([Math]::Max(1,[int]($logical/2)))" $work
}
if ($testList -contains 'ssd') {
  $freeMB = [int]((Get-PSDrive ($work.Substring(0,1))).Free / 1MB)
  $size = [Math]::Min($SsdFileMB, [int](($freeMB - 2048) / 2))
  if ($size -lt 256) { Ev "ssd skipped: only $freeMB MB free" } else {
    Start-Tool 'ssd' (Join-Path $ToolsDir 'fio7z\fio.exe') ("--name=ssd --filename=fio-burnin.dat --size=${size}m --rw=randwrite --bs=128k --ioengine=windowsaio --thread --direct=1 --iodepth=16 " +
      "--verify=crc32c --verify_backlog=1024 --serialize_overlap=1 --verify_fatal=1 --rate=${SsdRateMBps}m --time_based --runtime=$Seconds --output-format=json --output=fio.json") $work
  }
}

# ---- monitor loop
$t0 = Get-Date; $deadline = $t0.AddSeconds($Seconds); $reason = 'completed'; $hot = 0; $hdr = $null; $tempIdx = @(); $lastTemp = $null
while ((Get-Date) -lt $deadline) {
  Start-Sleep -Milliseconds 2000
  if (Test-Path $stopFlag) { $reason = 'stopped-by-request'; break }
  foreach ($k in @($procs.Keys)) { $p = $procs[$k]; if ($p.HasExited -and ($k -ne 'ssd' -or $p.ExitCode -ne 0)) { $reason = "$k-exited-early(code $($p.ExitCode))"; break } }
  if ($reason -ne 'completed') { break }
  if (Test-Path $csv) {
    try {
      $fs = [IO.File]::Open($csv, 'Open', 'Read', 'ReadWrite'); $sr = New-Object IO.StreamReader($fs, [Text.Encoding]::UTF8)
      $all = $sr.ReadToEnd(); $sr.Close()
      $lines = $all -split "`n" | ? { $_.Trim() }
      if (-not $hdr -and $lines.Count -ge 1) {
        $hdr = ($lines[0].Trim() -replace '^\uFEFF','') -split ',(?=(?:[^"]*"[^"]*")*[^"]*$)' | % { $_.Trim('"') }
        $tempIdx = @(0..($hdr.Count-1) | ? { $hdr[$_] -match $TempRegex })
        Ev ("cpu temp columns: " + (($tempIdx | % { $hdr[$_] }) -join '; '))
      }
      if ($tempIdx.Count -gt 0 -and $lines.Count -ge 2) {
        $cells = $lines[-1] -split ','
        $vals = @($tempIdx | % { if ($_ -lt $cells.Count) { $cells[$_] -as [double] } } | ? { $_ -ne $null })
        if ($vals.Count) { $lastTemp = ($vals | Measure-Object -Maximum).Maximum; if ($lastTemp -ge $MaxCpuTempC) { $hot++ } else { $hot = 0 } }
        if ($hot -ge 2) { $reason = "abort-cpu-temp>=${MaxCpuTempC}C($lastTemp)"; break }
      }
    } catch { }
  }
  [pscustomobject]@{ elapsed = [int]((Get-Date)-$t0).TotalSeconds; total = $Seconds; cpuTempC = $lastTemp
    tools = @($procs.Keys | % { "$_=" + $(if ($procs[$_].HasExited) { "exit $($procs[$_].ExitCode)" } else { 'running' }) }) } | ConvertTo-Json -Compress | Set-Content (Join-Path $work 'progress.json')
}
Ev "loop ended: $reason"

# ---- stop tools, collect verdicts
$verdict = @{}
foreach ($k in @($procs.Keys)) {
  $p = $procs[$k]; $killed = $false
  if (-not $p.HasExited) {
    if ($k -eq 'ssd' -and $reason -eq 'completed') { $null = $p.WaitForExit(30000) }
    if (-not $p.HasExited) { Stop-Process -Id $p.Id -Force -EA SilentlyContinue; $null = $p.WaitForExit(5000); $killed = $true; Ev "$k killed" }
  }
  $out = (Get-Content (Join-Path $work "$k.out") -Raw -EA SilentlyContinue) + (Get-Content (Join-Path $work "$k.err") -Raw -EA SilentlyContinue)
  $errText = switch ($k) { 'cpu' { $out -cmatch 'ERROR' } 'ram' { $out -match 'hash check\(s\) have failed|Memory corrupted' } 'ssd' { $out -match 'verify failed|bad magic|verify:' } }
  $early = ($reason -like "$k-exited*")
  $verdict[$k] = if ($errText -or $early) { 'FAIL' } elseif ($reason -ne 'completed' -and $killed) { 'INCOMPLETE' } else { 'PASS' }
  if ($k -eq 'ssd') {
    $j = Get-Content (Join-Path $work 'fio.json') -Raw -EA SilentlyContinue | ConvertFrom-Json -EA SilentlyContinue
    if ($j) { $verdict.ssdDetail = "written {0} MB, verified {1} MB, write {2} MB/s" -f [int]($j.jobs[0].write.io_bytes/1MB), [int]($j.jobs[0].read.io_bytes/1MB), [int]($j.jobs[0].write.bw/1024) }
  }
}
if ($reason -like 'abort*' -or $reason -like 'stopped*') { $verdict.note = $reason }

# ---- HWiNFO: let max_time end it (works without admin); kill only if we can
if ($hw) {
  if ($reason -eq 'completed') { $null = $hw.WaitForExit(45000) }
  if (-not $hw.HasExited -and $isAdmin) { Stop-Process -Id $hw.Id -Force -EA SilentlyContinue; Ev 'hwinfo killed (admin)' }
  if ($hw.HasExited) { Ev "hwinfo exited code=$($hw.ExitCode)" } else { Ev 'hwinfo still running (non-admin cannot stop it; it stops itself at max_time)' }
}
# ---- cleanup test data
Remove-Item (Join-Path $work 'fio-burnin.dat'), (Join-Path $work '*.state') -Force -EA SilentlyContinue
if ($isAdmin -and -not (Get-Process HWiNFO* -EA SilentlyContinue)) {
  Get-CimInstance Win32_SystemDriver | ? { $_.PathName -match '\\HWiNFO' } | % { sc.exe stop $_.Name | Out-Null; sc.exe delete $_.Name | Out-Null; Remove-Item ($_.PathName -replace '^\\\?\?\\','') -Force -EA SilentlyContinue; Ev "removed leftover driver $($_.Name)" }
}
$smartAfter = @(Get-Smart)
Remove-Item $lock -Force -EA SilentlyContinue

# ---- summarise HWiNFO CSV (log_format=1 header = 'Group|Sensor [unit]'; prefer the footer header written at clean exit)
$sum = [ordered]@{}
if (Test-Path $csv) {
  $lines = [IO.File]::ReadAllLines($csv, [Text.Encoding]::UTF8) | ? { $_.Trim() }
  $split = { param($l) ($l -replace '^\uFEFF','') -split ',(?=(?:[^"]*"[^"]*")*[^"]*$)' | % { $_.Trim('"') } }
  $hdrIdx = @(0..($lines.Count-1) | ? { $lines[$_] -match '^\uFEFF?Date,Time,' })
  $h = & $split $lines[$hdrIdx[-1]]
  $data = @($lines | ? { $_ -match '^\d{1,2}\.\d{1,2}\.\d{4},' } | % { ,(& $split $_) })
  $sum.samples = $data.Count
  $col = { param($re) @(0..($h.Count-1) | ? { $h[$_] -match $re }) }
  $stat = { param($i) $v = @($data | % { if ($i -lt $_.Count) { $_[$i] -as [double] } } | ? { $_ -ne $null }); if ($v.Count) { $m = $v | Measure-Object -Min -Max -Average; [ordered]@{ name = $h[$i]; min = $m.Minimum; avg = [Math]::Round($m.Average,1); max = $m.Maximum } } }
  $sum.cpuTemp   = @(& $col '\|(CPU Package|CPU \(Tctl/Tdie\)|Core Max|CPU Die \(average\)|CPU) \[°C\]$' | % { & $stat $_ })
  $sum.cpuClock  = @(& $col '\|Core Clocks \(avg\) \[MHz\]$|\|Core \d+ Clock.*\[MHz\]$' | % { & $stat $_ })
  $sum.cpuUsage  = @(& $col '\|Total CPU Usage \[%\]$' | % { & $stat $_ })
  $sum.cpuPower  = @(& $col '\|(CPU Package Power|CPU PPT|IA Cores Power) \[W\]$' | % { & $stat $_ })
  $sum.gpu       = @(& $col '^GPU.*\|(GPU Temperature|GPU Hot Spot Temperature|GPU Memory Junction Temperature|GPU Clock|GPU Power|GPU Core Load) ' | % { & $stat $_ })
  $sum.fans      = @(& $col '\[RPM\]$' | % { & $stat $_ })
  $sum.driveTemp = @(& $col '\|Drive Temperature \[°C\]$' | % { & $stat $_ })
  $sum.memLoad   = @(& $col '\|Physical Memory Load \[%\]$' | % { & $stat $_ })
  $sum.throttleYes = @(& $col '(Throttling|PROCHOT|Limit|Critical Temperature|Thermal Event).*\[Yes/No\]$' | % { $i = $_; $n = @($data | ? { $i -lt $_.Count -and $_[$i] -eq 'Yes' }).Count; if ($n) { "$($h[$i]): $n samples" } })
  $wi = & $col '^Windows Hardware Errors \(WHEA\)\|Total Errors'
  if ($wi) { $w = @($data | % { $_[$wi[0]] -as [int] }); $sum.wheaNewErrors = ($w[-1] - $w[0]) }
}
$result = [ordered]@{ reason = $reason; seconds = [int]((Get-Date)-$t0).TotalSeconds; isAdmin = $isAdmin; verdict = $verdict; hwinfo = $sum; smartBefore = $smartBefore; smartAfter = $smartAfter; workDir = $work; events = $events }
$result | ConvertTo-Json -Depth 6 | Set-Content (Join-Path $work 'summary.json') -Encoding UTF8
$result | ConvertTo-Json -Depth 6
