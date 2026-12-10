# Stress-test tools bundle (maintainers)

What the controlled program downloads for 壓力測試: our two PowerShell scripts plus unmodified, SHA256-pinned
upstream tools. Spec: `docs/spec-3.4.0.md` §4. Research and tool choice: `docs/research/stress-hwinfo.md`.

```
stress-run.ps1  stress-cleanup.ps1  VERSION  SOURCES.md  licenses/*.txt
bin/7zr.exe (native per arch)  bin/MemoryChecker.exe  bin/memtest_vulkan.exe  bin/fio.exe  bin/smartctl.exe   (x64, emulated on ARM64; no DLLs)
```

## Release

1. Change the scripts and/or the pins in `build.sh` (download SHA256 *and* extracted-file SHA256; update `SOURCES.md` and `licenses/`).
2. Bump `VERSION` (an integer; the zip names and the tag follow it).
3. Merge, then push the tag `stress-v<VERSION>`. `.github/workflows/stress-tools.yml` builds on ubuntu, smoke-tests both zips
   with Windows PowerShell 5.1 on `windows-2025` and `windows-11-arm`, and publishes the release (not marked latest) with
   `aftersale-stress-<v>-x64.zip`, `-arm64.zip`, `.sha256` files and the GPL source archives.
4. Put url / sha256 / size of both zips into `components/manifest.json` → `stressTools`.

Local build (macOS or Linux): `tools/stress/build.sh <out-dir>`. The zips are deterministic (fixed timestamps, sorted entries).
The scripts must stay ASCII-only (PowerShell 5.1 reads BOM-less files in the ANSI code page); `build.sh` enforces it.

## stress-run.ps1 (interface fixed by spec §4.2)

```
powershell.exe -NoProfile -ExecutionPolicy Bypass -File <dir>\stress-run.ps1 -Seconds <n> -Tests <cpu,ram,gpu,ssd>
  [-HwinfoDir <dir>] [-RamPercent 50] [-SsdFileMB 4096] [-SsdRateMBps 200] [-MaxCpuTempC 95] [-WorkRoot "$env:TEMP\AfterSaleStress"]
```
`-Seconds` 10–86400 and `-Tests` (any subset, comma separated) are required. Env vars in `-HwinfoDir` / `-WorkRoot` are expanded.
`-WorkRoot` must be a folder named `AfterSaleStress` on a local drive (the controlled program passes
`<agent TEMP>\AfterSaleStress`); any other name is refused with exit 2, so neither script can ever prune or delete files in
a folder that is not ours (chosen over a marker file because v1 created WorkRoots without one). One run per WorkRoot
(`run.json` is the lock).

| Test | Tool and command | FAIL when | Notes |
|---|---|---|---|
| cpu | `7zr.exe b 100000 -mmt<logical CPUs>` | 7-Zip exits with 2 / prints `ERROR` (CRC mismatch) or crashes | still running at the end = PASS |
| ram | `MemoryChecker.exe --batch --continuous <bytes> <logical/2>` | `N hash check(s) have failed` or a crash | bytes = min(RamPercent % of RAM, available − 1 GB); allocation failure → retry at 70 % (twice), then INCOMPLETE |
| gpu | `memtest_vulkan.exe 1 [maxBytes]` (best GPU, discrete first) | `Error found` in its output (checked live) | no `vulkan-1.dll` or exit 64 → SKIPPED; allocation failure (exit 68) → retry 2 GB / 1 GB / 512 MB; < 300 s noted as shorter than its standard test |
| ssd | `fio.exe` 128k randwrite, `--verify=crc32c --verify_backlog=1024 --verify_fatal=1 --rate=<SsdRateMBps>m --time_based` | verify failure or I/O error | file = min(SsdFileMB, (free − 2 GB)/2) in the run folder, < 256 MB → SKIPPED; file and verify state deleted at the end |

- Tools run at BelowNormal priority so the remote session stays responsive; a FAIL stops all tests (`abortReason: test-failed`).
- HWiNFO: only when `-HwinfoDir` is given **and** the script is elevated, only via `Start-Process` (manifest needs ShellExecute),
  `-l"<run>\hwinfo.csv" -poll_rate=2000 -log_format=1 -max_time=<Seconds+30>`; needs `HWiNFO_ARM64.exe` (ARM64) or
  `HWiNFO64.exe` and `HWiNFO64_KEY.txt` in that folder; writes the spec INI only if `HWiNFO64.INI` is missing; never starts a
  second copy. Not elevated → no UAC prompt, `sensors:false` with the reason. The load starts after the first sample (≤ 10 s);
  after a completed run the script lets `-max_time` end HWiNFO (≈ 20–30 s cool-down samples), on an early stop it kills it.
  Then (admin) it removes a leftover `HWiNFO_*` kernel driver (ARM64 8.60 often crashes on exit, see research §2.6).
  HWiNFO extracts its `.sys` into the TEMP of the process that started it — under the controlled program that is the
  agent's TEMP `%LOCALAPPDATA%\AfterSale\oc\tmp`, not the user's TEMP — so a driver counts as ours when its `.sys` is in
  `-HwinfoDir`, the WorkRoot's parent, this process's TEMP/TMP, the user's TEMP/TMP or `%WINDIR%\Temp` (8.3 short names expanded).
- Temperature guard: hottest CPU temperature column (`CPU Package`, `CPU (Tctl/Tdie)`, `CPU Die (average)`, `Core Max`, `CPU`)
  ≥ `-MaxCpuTempC` on 2 consecutive samples → all tests stop (`abortReason: cpu-temp`). Without sensors there is no guard.
- STOP: `<WorkRoot>\STOP` is checked every 0.5 s; all tools are killed at once (measured 1.8 s from file to processes gone).

### Files in WorkRoot
- `progress.json` (rewritten every 2 s, atomically): `phase` (`starting|running|stopping|cooldown|done`), `elapsed`, `total`,
  `remaining`, `tests` {name: `pending|running|PASS|FAIL|INCOMPLETE|SKIPPED`}, `temps` {`cpuC`,`gpuC`,`driveC`}, `sensors`,
  `abortReason`, `stopFile`, `updatedAt`, `pid`.
- `result.json` = the stdout JSON. `run-<yyyyMMdd-HHmmss>\` = tool output, `events.log`, `hwinfo.csv` (last 3 runs kept).
- `run.json` = lock and state for `stress-cleanup.ps1` (pids, bundle dir, HWiNFO dir, the run's TEMP), deleted at the end.

### Result (one JSON line on stdout, non-ASCII escaped as `\uXXXX`)
`ok`, `version`, `startedAt`, `endedAt`, `secondsRequested`, `duration` (load seconds), `completed`,
`abortReason` (`null|stop-requested|cpu-temp|test-failed`), `abortDetail`,
`tests.<name>` {`result`, `errors`, `detail`, + per test: cpu `threads`; ram `testedMB`, `requestedPercent`, `passes`;
gpu `standardTestDone`, `limitMB`; ssd `drive`, `fileMB`, `writtenMB`, `verifiedMB`, `writeMBps`, `rateMBps`},
`sensors` (true only when HWiNFO logged samples), `sensorsNote` (why not), `hwinfo` {`exe`,`csv`,`samples`,`loadSamples`,`exitCode`,
`stoppedByScript`,`driverCleanup`}, `tempGuard` {`maxCpuTempC`,`active`,`peakCpuTempC`,`triggered`},
`stats.<cpuTemp|cpuClock|cpuUsage|cpuPower|gpuTemp|gpuClock|gpuLoad|gpuPower|memLoad|driveTemp|fans>` = list of
{`name` ("Device|Sensor [unit]"), `idle`, `min`, `avg`, `max` (during the load), `end` (after cool-down)},
`flags` = throttling / PROCHOT / power-limit / drive-failure `[Yes/No]` columns that were Yes during the load {`name`,`yesSamples`,`samples`},
`whea` {`delta` (WHEA-Logger events in the System log since the load started), `sensorDelta` (HWiNFO WHEA counter), `last30Days`, `events`},
`smart` {`before`, `after` (per device: model, passed, tempC, NVMe percentageUsed/mediaErrors/criticalWarning/dataUnitsWritten,
SATA attributes 5/187/188/196/197/198/199), `changes` (worsened values)}, `system` {`os`,`arch`,`cpu`,`cores`,`threads`,`baseMHz`,
`ramMB`,`isAdmin`,`power`,`batteryPercent`}, `workDir`, `error`, `events` (last 60 log lines).

Exit code 0 whenever the script worked (tests may FAIL; OpenCode keeps the process tree only on exit 0 — see research §3.2),
2 on script failure (bad arguments, another run active, unexpected error) — stdout still carries the JSON with `ok:false, error`.

## stress-cleanup.ps1
`[-WorkRoot …] [-HwinfoDir …]`: STOP + kill a running stress-run (via `run.json`), kill processes started from the bundle `bin`,
kill HWiNFO started from `-HwinfoDir` or by the run (admin), delete only the names stress-run creates in WorkRoot (and WorkRoot if
empty) and only when WorkRoot is named `AfterSaleStress`, remove `HWiNFO_*` drivers whose `.sys` is in `-HwinfoDir` or one of the
TEMP folders above (WorkRoot's parent, the TEMP recorded in `run.json`, its own and the user's TEMP/TMP, `%WINDIR%\Temp`) and loose
`HWiNFO*.sys` there (admin, only while no HWiNFO runs). Prints one JSON line `{ok, admin, actions[]}`, always exit 0, ≈ 4 s. Without admin it cannot stop elevated processes or
remove the driver and says so in `actions`. It does not delete the HWiNFO folder or key (the controlled program does, §3.4).

## Verified / not verified
Verified in the Win11 ARM64 VM (no GPU acceleration, QEMU NVMe): cpu/ram/ssd PASS, gpu SKIPPED, elevated HWiNFO run with stats and
driver cleanup, non-elevated run (no UAC), STOP, simulated temperature guard, lock, kill + cleanup; v2: driver cleanup with the
agent's TEMP set to `...\AfterSale\oc\tmp` (by stress-run after STOP, and by stress-cleanup from the WorkRoot parent alone),
WorkRoot name rule. Smoke-tested on GitHub x64 and
ARM64 runners. **Not verified**: memtest_vulkan on a real GPU (FAIL/PASS parsing, allocation retries), HWiNFO64.exe on real x64
hardware (column names for CPU temperature / throttling, driver name), real-hardware temperatures and throttling.
