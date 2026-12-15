# Prototype of how the controlled program would start DSH (research only, not product code).
# Starts `node dsh web` CREATE_SUSPENDED|CREATE_NO_WINDOW inside a kill-on-close Job object (no breakaway),
# with an explicit environment block, stdout/stderr to files, then waits:
#   <RunDir>\stop        -> graceful attempt (CTRL_C through AttachConsole when -Graceful), then close the Job
#   <RunDir>\list        -> writes <RunDir>\job-pids.txt (every process id in the Job, with image path)
# Exit of node also ends the launcher (after closing the Job).
#
# Run it in the interactive desktop session (VM: scheduled task with /IT), like the controlled program.
param(
  [Parameter(Mandatory)] [string] $NodeExe,
  [Parameter(Mandatory)] [string] $DshBin,          # ...\node_modules\@deepseek-ai\dsh\lib\bin.js
  [Parameter(Mandatory)] [string] $RunDir,          # per-connection folder (home, tmp, work, logs inside)
  [int] $Port = 47900,
  [string] $Profile = 'web',
  [string[]] $Patch = @(),                         # --patch overlays (our generated config), applied after the profile layer
  [string[]] $ExtraArgs = @(),
  [string] $EnvFile = '',                           # optional JSON object of extra env vars (e.g. API key for tests)
  [switch] $Graceful
)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class JobLaunch {
  [StructLayout(LayoutKind.Sequential)] struct IO_COUNTERS { public ulong a,b,c,d,e,f; }
  [StructLayout(LayoutKind.Sequential)] struct BASIC_LIMIT { public long PerProcessUserTimeLimit, PerJobUserTimeLimit; public uint LimitFlags; public UIntPtr MinWs, MaxWs; public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass, SchedulingClass; }
  [StructLayout(LayoutKind.Sequential)] struct EXT_LIMIT { public BASIC_LIMIT Basic; public IO_COUNTERS Io; public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct STARTUPINFO { public int cb; public string lpReserved, lpDesktop, lpTitle; public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags; public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError; }
  [StructLayout(LayoutKind.Sequential)] struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
  [StructLayout(LayoutKind.Sequential)] struct SECURITY_ATTRIBUTES { public int nLength; public IntPtr lpSecurityDescriptor; public int bInheritHandle; }

  [DllImport("kernel32", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr a, string name);
  [DllImport("kernel32", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int cls, ref EXT_LIMIT info, int len);
  [DllImport("kernel32", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr proc);
  [DllImport("kernel32", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr job, int cls, IntPtr buf, int len, IntPtr ret);
  [DllImport("kernel32", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32", SetLastError = true)] static extern uint ResumeThread(IntPtr t);
  [DllImport("kernel32", SetLastError = true)] public static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32", SetLastError = true)] public static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr h, out uint code);
  [DllImport("kernel32", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateFileW(string name, uint access, uint share, ref SECURITY_ATTRIBUTES sa, uint disp, uint flags, IntPtr tmpl);
  [DllImport("kernel32", SetLastError = true)] static extern bool FreeConsole();
  [DllImport("kernel32", SetLastError = true)] static extern bool AttachConsole(int pid);
  [DllImport("kernel32", SetLastError = true)] static extern bool SetConsoleCtrlHandler(IntPtr h, bool add);
  [DllImport("kernel32", SetLastError = true)] static extern bool GenerateConsoleCtrlEvent(uint ev, uint group);

  public static IntPtr Job, Proc; public static int Pid;

  static IntPtr OutFile(string path) {
    var sa = new SECURITY_ATTRIBUTES { nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)), bInheritHandle = 1 };
    IntPtr h = CreateFileW(path, 0x40000000 /*GENERIC_WRITE*/, 3, ref sa, 2 /*CREATE_ALWAYS*/, 0x80, IntPtr.Zero);
    if (h == new IntPtr(-1)) throw new Win32Exception();
    return h;
  }
  static IntPtr InNul() {
    var sa = new SECURITY_ATTRIBUTES { nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)), bInheritHandle = 1 };
    IntPtr h = CreateFileW("NUL", 0x80000000 /*GENERIC_READ*/, 3, ref sa, 3 /*OPEN_EXISTING*/, 0, IntPtr.Zero);
    if (h == new IntPtr(-1)) throw new Win32Exception();
    return h;
  }

  public static void Start(string exe, string cmdline, string cwd, IDictionary<string, string> env, string stdout, string stderr) {
    Job = CreateJobObject(IntPtr.Zero, null);
    if (Job == IntPtr.Zero) throw new Win32Exception();
    var info = new EXT_LIMIT(); info.Basic.LimitFlags = 0x2000; // KILL_ON_JOB_CLOSE, no BREAKAWAY_OK
    if (!SetInformationJobObject(Job, 9, ref info, Marshal.SizeOf(typeof(EXT_LIMIT)))) throw new Win32Exception();
    var keys = new List<string>(env.Keys); keys.Sort(StringComparer.OrdinalIgnoreCase);
    var sb = new StringBuilder(); foreach (var k in keys) { sb.Append(k).Append('=').Append(env[k]).Append('\0'); } sb.Append('\0');
    IntPtr block = Marshal.StringToHGlobalUni(sb.ToString());
    var si = new STARTUPINFO(); si.cb = Marshal.SizeOf(typeof(STARTUPINFO)); si.dwFlags = 0x100; // STARTF_USESTDHANDLES
    si.hStdInput = InNul(); si.hStdOutput = OutFile(stdout); si.hStdError = OutFile(stderr);
    PROCESS_INFORMATION pi;
    uint flags = 0x4 /*SUSPENDED*/ | 0x08000000 /*NO_WINDOW*/ | 0x400 /*UNICODE_ENV*/;
    if (!CreateProcessW(exe, new StringBuilder(cmdline), IntPtr.Zero, IntPtr.Zero, true, flags, block, cwd, ref si, out pi)) throw new Win32Exception();
    CloseHandle(si.hStdInput); CloseHandle(si.hStdOutput); CloseHandle(si.hStdError);
    if (!AssignProcessToJobObject(Job, pi.hProcess)) throw new Win32Exception();
    ResumeThread(pi.hThread); CloseHandle(pi.hThread);
    Proc = pi.hProcess; Pid = pi.dwProcessId;
  }

  public static int[] JobPids() {
    int size = 8 + 4096 * IntPtr.Size; IntPtr buf = Marshal.AllocHGlobal(size);
    try {
      if (!QueryInformationJobObject(Job, 3, buf, size, IntPtr.Zero)) throw new Win32Exception();
      int n = Marshal.ReadInt32(buf, 4); var r = new int[n];
      for (int i = 0; i < n; i++) r[i] = (int)Marshal.ReadIntPtr(buf, 8 + i * IntPtr.Size).ToInt64();
      return r;
    } finally { Marshal.FreeHGlobal(buf); }
  }

  // CTRL_C to the child's (hidden) console: detach from ours, attach to its console, ignore the event ourselves.
  public static string CtrlC() {
    FreeConsole();
    if (!AttachConsole(Pid)) return "AttachConsole failed " + Marshal.GetLastWin32Error();
    SetConsoleCtrlHandler(IntPtr.Zero, true);
    bool ok = GenerateConsoleCtrlEvent(0, 0);
    int err = Marshal.GetLastWin32Error();
    System.Threading.Thread.Sleep(200);
    FreeConsole();
    return ok ? "CTRL_C sent" : ("GenerateConsoleCtrlEvent failed " + err);
  }

  public static uint ExitCode() { uint c; GetExitCodeProcess(Proc, out c); return c; }
}
'@

$RunDir = [IO.Path]::GetFullPath($RunDir)
foreach ($d in 'home', 'tmp', 'work', 'logs') { New-Item -ItemType Directory -Force (Join-Path $RunDir $d) | Out-Null }
Remove-Item -Force -ErrorAction SilentlyContinue (Join-Path $RunDir 'stop'), (Join-Path $RunDir 'list'), (Join-Path $RunDir 'launcher.done')

# Environment: the user's environment minus anything that could change the shell, export telemetry,
# activate other providers or inject code into node; then our own variables.
$envMap = New-Object 'System.Collections.Generic.Dictionary[string,string]' ([StringComparer]::OrdinalIgnoreCase)
foreach ($e in [Environment]::GetEnvironmentVariables().GetEnumerator()) {
  $k = [string]$e.Key; $u = $k.ToUpperInvariant()
  if ($u -eq 'SHELL' -or $u.StartsWith('OTEL_') -or $u.StartsWith('DSH_') -or $u.EndsWith('_API_KEY') -or $u.EndsWith('_BASE_URL') -or
      $u.StartsWith('NODE_') -or $u -eq 'TEMP' -or $u -eq 'TMP' -or $u.StartsWith('XDG_') -or $u.StartsWith('NPM_CONFIG_') -or
      $u -in 'HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY') { continue }
  $envMap[$k] = [string]$e.Value
}
$envMap['DSH_HOME'] = Join-Path $RunDir 'home'
$envMap['TEMP'] = Join-Path $RunDir 'tmp'
$envMap['TMP'] = Join-Path $RunDir 'tmp'
$envMap['DSH_TELEMETRY_DISABLED'] = '1'
if ($EnvFile -and (Test-Path $EnvFile)) {
  $extra = Get-Content -Raw -Encoding UTF8 $EnvFile | ConvertFrom-Json
  foreach ($p in $extra.PSObject.Properties) { $envMap[$p.Name] = [string]$p.Value }
}

function Q([string]$s) { if ($s -match '[\s"]') { '"' + ($s -replace '"', '\"') + '"' } else { $s } }
$argv = @($NodeExe, $DshBin, $Profile)
foreach ($p in $Patch) { $argv += @('--patch', $p) }
$argv += @('--no-open', '--host', '127.0.0.1', '--port', "$Port") + $ExtraArgs
$cmdline = ($argv | ForEach-Object { Q $_ }) -join ' '
"cmdline: $cmdline" | Set-Content -Encoding UTF8 (Join-Path $RunDir 'logs\launcher.txt')
[JobLaunch]::Start($NodeExe, $cmdline, (Join-Path $RunDir 'work'), $envMap, (Join-Path $RunDir 'logs\stdout.txt'), (Join-Path $RunDir 'logs\stderr.txt'))
"pid: $([JobLaunch]::Pid) at $(Get-Date -Format o)" | Add-Content -Encoding UTF8 (Join-Path $RunDir 'logs\launcher.txt')

$stopFile = Join-Path $RunDir 'stop'; $listFile = Join-Path $RunDir 'list'
while ($true) {
  if ([JobLaunch]::WaitForSingleObject([JobLaunch]::Proc, 500) -eq 0) {
    "node exited code $([JobLaunch]::ExitCode()) at $(Get-Date -Format o)" | Add-Content -Encoding UTF8 (Join-Path $RunDir 'logs\launcher.txt'); break
  }
  if (Test-Path $listFile) {
    Remove-Item -Force $listFile
    $lines = foreach ($id in [JobLaunch]::JobPids()) {
      $p = Get-CimInstance Win32_Process -Filter "ProcessId=$id" -ErrorAction SilentlyContinue
      "$id`t$($p.ParentProcessId)`t$($p.ExecutablePath)`t$($p.CommandLine)"
    }
    $lines | Set-Content -Encoding UTF8 (Join-Path $RunDir 'job-pids.txt')
  }
  if (Test-Path $stopFile) {
    Remove-Item -Force $stopFile
    $t0 = Get-Date
    if ($Graceful) {
      $r = [JobLaunch]::CtrlC()
      "graceful: $r at $(Get-Date -Format o)" | Add-Content -Encoding UTF8 (Join-Path $RunDir 'logs\launcher.txt')
      $w = [JobLaunch]::WaitForSingleObject([JobLaunch]::Proc, 6000)
      "after ctrl-c wait=$w exit=$([JobLaunch]::ExitCode()) ms=$([int]((Get-Date)-$t0).TotalMilliseconds)" | Add-Content -Encoding UTF8 (Join-Path $RunDir 'logs\launcher.txt')
    }
    break
  }
}
$before = try { ([JobLaunch]::JobPids() | ForEach-Object { $_ }) -join ',' } catch { '?' }
[JobLaunch]::CloseHandle([JobLaunch]::Job) | Out-Null   # kills whatever is still in the Job
"job closed (pids still in job before close: $before) at $(Get-Date -Format o)" | Add-Content -Encoding UTF8 (Join-Path $RunDir 'logs\launcher.txt')
New-Item -ItemType File -Force (Join-Path $RunDir 'launcher.done') | Out-Null
