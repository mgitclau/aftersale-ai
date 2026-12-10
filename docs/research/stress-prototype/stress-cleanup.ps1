# AfterSale burn-in cleanup: call on staff disconnect / session end / before a new run. Safe to run any time.
param([string]$WorkRoot = "$env:TEMP\AfterSaleStress", [string]$ToolsDir = 'C:\st\tools', [string]$HwinfoDir = 'C:\st\hw860', [switch]$DeleteLogs)
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$isAdmin = (New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$r = New-Object System.Collections.Generic.List[string]
# 1) ask a running orchestrator to stop itself (it kills its tools and deletes the test file)
if (Test-Path "$WorkRoot\run.lock") { New-Item -ItemType File -Force "$WorkRoot\STOP" | Out-Null; $r.Add('STOP flag set'); Start-Sleep 5 }
# 2) kill whatever is still alive: orchestrator (lock pid) and any tool started from our tools dir
$lp = Get-Content "$WorkRoot\run.lock" -EA SilentlyContinue
if ($lp -and (Get-Process -Id $lp -EA SilentlyContinue)) { Stop-Process -Id $lp -Force -EA SilentlyContinue; $r.Add("killed orchestrator $lp") }
Get-Process -EA SilentlyContinue | ? { $_.Path -and $_.Path.StartsWith($ToolsDir, 'OrdinalIgnoreCase') } | % { Stop-Process -Id $_.Id -Force -EA SilentlyContinue; $r.Add("killed $($_.Name) $($_.Id)") }
$hw = Get-Process HWiNFO64, HWiNFO_ARM64 -EA SilentlyContinue
if ($hw) { if ($isAdmin) { $hw | Stop-Process -Force -EA SilentlyContinue; Start-Sleep 1; $r.Add('killed HWiNFO') } else { $r.Add('HWiNFO still running (needs admin to stop; it stops itself at -max_time)') } }
# 3) test data (big) always goes; logs only with -DeleteLogs
Get-ChildItem $WorkRoot -Recurse -File -Include 'fio-burnin.dat','*.state' -EA SilentlyContinue | % { Remove-Item $_.FullName -Force -EA SilentlyContinue; $r.Add("deleted $($_.Name)") }
Remove-Item "$WorkRoot\run.lock", "$WorkRoot\STOP" -Force -EA SilentlyContinue
if ($DeleteLogs) { Remove-Item $WorkRoot -Recurse -Force -EA SilentlyContinue; $r.Add("deleted $WorkRoot") }
# 4) HWiNFO kernel driver left behind by a crash/kill (admin only)
$drv = @(Get-CimInstance Win32_SystemDriver | ? { $_.PathName -match '\\HWiNFO' })
if ($drv.Count -and -not (Get-Process HWiNFO64, HWiNFO_ARM64 -EA SilentlyContinue)) {
  if ($isAdmin) { foreach ($d in $drv) { sc.exe stop $d.Name | Out-Null; sc.exe delete $d.Name | Out-Null; Remove-Item ($d.PathName -replace '^\\\?\?\\','') -Force -EA SilentlyContinue; $r.Add("removed driver $($d.Name)") } }
  else { $r.Add("driver $($drv.Name -join ',') still loaded (admin needed)") }
}
Remove-Item 'HKCU:\Software\HWiNFO64' -Recurse -Force -EA SilentlyContinue
$r
