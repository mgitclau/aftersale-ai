//! 權限檢查 (3.3.1), since 3.5.1 就緒檢查: the customer presses 開始檢查 in 設定 and sees, item by item, whether
//! the PC is ready for remote support: administrator rights, Windows Firewall, System Restore, connection to the
//! RustDesk server and (3.5.1) DSH: the bundle itself and what its screen operation (Computer Use) needs.
//!
//! The Windows side runs one PowerShell script ([`script`]) that prints language-independent facts only
//! (`FW:…` and `SR:…` lines, 0/1 flags); this module parses them and turns them into what the customer reads
//! (Traditional Chinese). Pure, so it is unit-tested on any OS.

use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Level {
    /// Fine.
    Ok,
    /// Works, but worse than it could (e.g. no direct connection, no restore point).
    Warn,
    /// Remote support is clearly limited or impossible.
    Bad,
    /// Could not be checked (no rights, still starting, script failed). Never shown as fine or as a problem.
    Na,
}

/// What the UI offers next to an item.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Action {
    /// 以管理員身分重新啟動 (UAC).
    Elevate,
    /// Open Windows' 系統保護 dialog.
    Sysprot,
    /// Reconnect to the RustDesk server.
    Retry,
    /// (3.5.1) Unpack the DSH carried inside the exe again.
    Unpack,
    /// (3.5.1) Download DSH again.
    Download,
    /// (3.5.1) Turn the Windows screen capture service (CaptureService) back on (as administrator).
    Capture,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CheckItem {
    pub key: &'static str,
    pub name: &'static str,
    pub level: Level,
    /// Short state next to the name (已開啟 / 未允許 / 無法檢查 …).
    pub state: &'static str,
    pub desc: String,
    pub action: Option<Action>,
    pub note: Option<&'static str>,
}

/// Facts about Windows Firewall for the engine exe, for the network profile(s) in use.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct FwFacts {
    /// Windows Firewall is on for at least one current profile.
    pub enabled: bool,
    /// "Block all incoming connections, including those in the list of allowed apps".
    pub block_all: bool,
    /// An enabled inbound allow rule for the engine exe applies to a current profile.
    pub allow: bool,
    /// An enabled inbound block rule for it applies (Windows adds one when the customer cancels its prompt).
    pub block: bool,
}

/// Facts about System Restore on the system drive (read as administrator).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct SrFacts {
    /// System protection is on for the system drive.
    pub on: bool,
    /// Turned off by group policy (`DisableSR`).
    pub policy: bool,
    /// A service System Restore needs (VSS, swprv) is disabled.
    pub svc: bool,
    /// The system drive, e.g. `C:`.
    pub drive: String,
}

/// Environment variable that carries the full path of `AfterSaleRD.exe` into the script (never quoted into the
/// script text: PowerShell also treats typographic quotes as quotes, and user names may contain them).
pub const ENGINE_ENV: &str = "AS_ENGINE_PATH";

/// The PowerShell script. System Restore is only read when `restore` is true (as administrator; without rights
/// the answer would not be reliable).
pub fn script(restore: bool) -> String {
    let mut s = String::from("[Console]::OutputEncoding = [Text.Encoding]::UTF8\n");
    s.push_str(&format!("$exe = [Environment]::GetEnvironmentVariable('{ENGINE_ENV}')\n"));
    s.push_str(FW_SCRIPT);
    if restore {
        s.push_str(SR_SCRIPT);
    }
    s
}

const FW_SCRIPT: &str = r#"
try {
  $fw = New-Object -ComObject HNetCfg.FwPolicy2
  $cur = [int]$fw.CurrentProfileTypes
  if ($cur -eq 0) { $cur = 7 }   # no network connected: look at all three profiles
  $en = 0; $ba = 0
  foreach ($p in 1, 2, 4) {
    if ($cur -band $p) {
      if ($fw.FirewallEnabled($p)) { $en = 1; if ($fw.BlockAllInboundTraffic($p)) { $ba = 1 } }
    }
  }
  $al = 0; $bl = 0
  foreach ($r in $fw.Rules) {
    if ($r.Direction -ne 1 -or -not $r.Enabled -or -not ($r.Profiles -band $cur)) { continue }
    $a = $r.ApplicationName
    if (-not $a) { continue }
    if ([Environment]::ExpandEnvironmentVariables($a) -ine $exe) { continue }
    if ($r.Action -eq 1) { $al = 1 } else { $bl = 1 }
  }
  "FW:$en|$ba|$al|$bl"
} catch { 'FW:error' }
"#;

const SR_SCRIPT: &str = r#"
try {
  $d = [string]$env:SystemDrive
  $pol = 0
  try { $p = Get-ItemProperty 'HKLM:\SOFTWARE\Policies\Microsoft\Windows NT\SystemRestore' -ErrorAction Stop; if ($p.DisableSR -eq 1) { $pol = 1 } } catch {}
  $svc = 0
  foreach ($n in 'VSS', 'swprv') { try { if ((Get-Service $n -ErrorAction Stop).StartType -eq 'Disabled') { $svc = 1 } } catch {} }
  $on = 0
  $tag = '(' + $d.ToUpper().Replace(':', '%3A') + ')'
  try {
    $v = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\SPP\Clients' -ErrorAction Stop).'{09F7EDC5-294E-4180-AF6A-FB0E6A0E9513}'
    foreach ($e in @($v)) { if ($e -and ([string]$e).ToUpper().Contains($tag)) { $on = 1 } }
  } catch {}
  "SR:$on|$pol|$svc|$d"
} catch { 'SR:error' }
"#;

/// (3.4.0) Run as administrator before the engine starts: deletes every **inbound block** rule of the local
/// firewall policy (`PersistentStore`, where Windows' "allow access?" prompt records a cancel) whose program is our
/// engine exe (`%AS_ENGINE_PATH%`; any name, any profile, path compared case-insensitively after expanding
/// environment variables). Each rule is found through its own program filter and removed as that object, so no
/// other rule is touched; rules from group
/// policy are not in that store and stay (the check then still says 已封鎖 → contact IT).
/// Prints `FWDEL:<deleted>|<failed>` (or `FWDEL:error`).
pub fn unblock_script() -> String {
    let mut s = String::from("[Console]::OutputEncoding = [Text.Encoding]::UTF8\n");
    s.push_str(&format!("$exe = [Environment]::GetEnvironmentVariable('{ENGINE_ENV}')\n"));
    s.push_str(UNBLOCK_SCRIPT);
    s
}

const UNBLOCK_SCRIPT: &str = r#"
try {
  if (-not $exe) { throw 'no engine path' }
  # Fast check through COM (as in 權限檢查): any inbound block rule for the engine at all? The NetSecurity cmdlets
  # below are slow on some PCs (25 s on the ARM64 CI runner), so they only run when there is something to delete.
  $found = 0
  try {
    $fw = New-Object -ComObject HNetCfg.FwPolicy2
    foreach ($r in $fw.Rules) {
      if ($r.Direction -ne 1 -or $r.Action -ne 0) { continue }
      $a = $r.ApplicationName
      if ($a -and ([Environment]::ExpandEnvironmentVariables($a) -ieq $exe)) { $found++ }
    }
  } catch { $found = -1 }
  $del = 0; $fail = 0
  if ($found -ne 0) {
    # One query for all program filters, then each matching filter's own rule through the CIM association and
    # removal of exactly that rule object: never by name (a display name may be shared with other programs' rules,
    # and -Name treats [ ] * ? in the unique name, which contains the path, as wildcards).
    $filters = @(Get-NetFirewallApplicationFilter -PolicyStore PersistentStore -ErrorAction Stop | Where-Object {
      $p = [string]$_.Program
      $p -and $p -ne 'Any' -and ([Environment]::ExpandEnvironmentVariables($p) -ieq $exe)
    })
    foreach ($f in $filters) {
      foreach ($r in @(Get-NetFirewallRule -AssociatedNetFirewallApplicationFilter $f -ErrorAction SilentlyContinue)) {
        if ([string]$r.Direction -ne 'Inbound' -or [string]$r.Action -ne 'Block') { continue }
        try { Remove-NetFirewallRule -InputObject $r -ErrorAction Stop; $del++ } catch { $fail++ }
      }
    }
  }
  "FWDEL:$del|$fail"
} catch { 'FWDEL:error' }
"#;

/// `(deleted, failed)` from [`unblock_script`]; `None` when the script failed.
pub fn parse_unblock(output: &str) -> Option<(u32, u32)> {
    let rest = output.lines().map(str::trim).find_map(|l| l.strip_prefix("FWDEL:"))?;
    let (a, b) = rest.split_once('|')?;
    Some((a.trim().parse().ok()?, b.trim().parse().ok()?))
}

fn flags(rest: &str, n: usize) -> Option<Vec<bool>> {
    let parts: Vec<&str> = rest.split('|').collect();
    if parts.len() < n {
        return None;
    }
    parts[..n]
        .iter()
        .map(|p| match p.trim() {
            "0" => Some(false),
            "1" => Some(true),
            _ => None,
        })
        .collect()
}

/// Parses the script output. `None` = that part failed or did not run.
pub fn parse(output: &str) -> (Option<FwFacts>, Option<SrFacts>) {
    let mut fw = None;
    let mut sr = None;
    for line in output.lines().map(str::trim) {
        if let Some(rest) = line.strip_prefix("FW:") {
            fw = flags(rest, 4).map(|f| FwFacts { enabled: f[0], block_all: f[1], allow: f[2], block: f[3] });
        } else if let Some(rest) = line.strip_prefix("SR:") {
            sr = flags(rest, 3).map(|f| SrFacts {
                on: f[0],
                policy: f[1],
                svc: f[2],
                drive: rest.split('|').nth(3).unwrap_or("").trim().to_string(),
            });
        }
    }
    (fw, sr)
}

pub fn admin_item(admin: bool) -> CheckItem {
    let (level, state, desc, action, note) = if admin {
        (Level::Ok, "已開啟", "客服可以直接操作「使用者帳戶控制」視窗，AI 也能做需要管理員的修復。", None, None)
    } else {
        (
            Level::Bad,
            "未開啟",
            "程式目前以一般權限執行（啟動時的系統詢問可能被按了「否」）。客服無法直接操作「使用者帳戶控制」視窗，部分修復也做不了。",
            Some(Action::Elevate),
            Some("重新啟動後 ID 和密碼不變。"),
        )
    };
    CheckItem { key: "admin", name: "管理員權限", level, state, desc: desc.into(), action, note }
}

const RELAY_STILL_WORKS: &str = "不允許也能經伺服器轉送連線，只是畫面可能較慢。";

pub fn firewall_item(admin: bool, fw: Option<FwFacts>) -> CheckItem {
    let item = |level, state, desc: String, note| CheckItem {
        key: "firewall",
        name: "Windows 防火牆",
        level,
        state,
        desc,
        action: None,
        note,
    };
    let Some(f) = fw else {
        return item(Level::Na, "無法檢查", "讀取防火牆設定失敗。".into(), None);
    };
    if !f.enabled {
        return item(
            Level::Ok,
            "未開啟",
            "目前網路的 Windows 防火牆沒有開啟，不會擋住客服連線（如果裝了其他防火牆軟體，以它的設定為準）。".into(),
            None,
        );
    }
    if f.block_all {
        return item(
            Level::Warn,
            "封鎖所有連入",
            format!("Windows 防火牆設定成封鎖所有連入連線。{RELAY_STILL_WORKS}"),
            None,
        );
    }
    // Block rules win over allow rules in Windows Firewall. (3.4.0) As administrator the program deletes the
    // engine's local block rules before it starts the engine, so one still there comes from group policy.
    if f.block {
        if admin {
            return item(
                Level::Warn,
                "已封鎖",
                format!("Windows 防火牆裡有封鎖這個程式的規則，程式無法自動解除，可能是公司 IT 統一設定的防火牆，請聯絡 IT。{RELAY_STILL_WORKS}"),
                None,
            );
        }
        return CheckItem {
            action: Some(Action::Elevate),
            ..item(
                Level::Warn,
                "已封鎖",
                format!("Windows 防火牆裡有封鎖這個程式的規則（通常是之前詢問時沒有按「允許」）。{RELAY_STILL_WORKS}"),
                Some("以管理員身分重新啟動後會自動解除。"),
            )
        };
    }
    if f.allow {
        return item(Level::Ok, "已允許", "客服可以直接連到這台電腦，畫面比較順。".into(), None);
    }
    item(
        Level::Warn,
        "未允許",
        format!("客服連入時，Windows 會詢問一次，請按「允許」。{RELAY_STILL_WORKS}"),
        (!admin).then_some("以管理員身分執行時會自動允許。"),
    )
}

pub fn restore_item(admin: bool, sr: Option<&SrFacts>) -> CheckItem {
    let item = |level, state, desc: String, action, note| CheckItem {
        key: "restore",
        name: "系統還原",
        level,
        state,
        desc,
        action,
        note,
    };
    if !admin {
        return item(Level::Na, "無法檢查", "需要管理員權限才能檢查和建立還原點。".into(), None, None);
    }
    let Some(s) = sr else {
        return item(Level::Na, "無法檢查", "讀取系統還原設定失敗。".into(), None, None);
    };
    let drive = if s.drive.is_empty() { "系統磁碟".to_string() } else { format!("{} 槽", s.drive.trim_end_matches(':')) };
    if s.policy {
        return item(Level::Warn, "已被停用", "系統管理員用原則停用了系統還原，客服連線時無法建立還原點。".into(), None, None);
    }
    if s.svc {
        return item(Level::Warn, "未開啟", "系統還原需要的 Windows 服務被停用，客服連線時無法建立還原點。".into(), None, None);
    }
    if !s.on {
        return item(
            Level::Warn,
            "未開啟",
            format!("{drive}沒有開啟系統保護，客服連線時無法建立還原點，出問題較難復原。"),
            Some(Action::Sysprot),
            Some("也可以請客服幫你開啟。"),
        );
    }
    item(Level::Ok, "已開啟", "客服連線開始時會先建立還原點（Windows 24 小時內最多建一個），出問題可以復原。".into(), None, None)
}

/// `phase` as in the UI state: starting / ready / offline / error.
pub fn server_item(phase: &str, message: Option<&str>, http_error: Option<&str>, server_name: &str) -> CheckItem {
    let item = |level, state, desc: String, action| CheckItem {
        key: "server",
        name: "伺服器連線",
        level,
        state,
        desc,
        action,
        note: None,
    };
    if let Some(e) = http_error {
        return item(Level::Bad, "無法使用", format!("{e}。請先關閉佔用這個埠的程式，再按「重試」。"), Some(Action::Retry));
    }
    match phase {
        "ready" => item(Level::Ok, "已連上", format!("「{server_name}」正常，客服可以用你的 ID 連進來。"), None),
        "starting" => item(Level::Na, "連線中", "正在連線伺服器，請稍後再檢查一次。".into(), None),
        "offline" => item(
            Level::Bad,
            "連不上",
            "客服現在無法連進來。請檢查網路，或在下方換一台伺服器。".into(),
            Some(Action::Retry),
        ),
        _ => item(
            Level::Bad,
            "無法啟動",
            message.filter(|m| !m.is_empty()).unwrap_or("遠端連線元件無法啟動。").to_string(),
            Some(Action::Retry),
        ),
    }
}

// ------------------------------------------------------------------ (3.5.1) DSH

/// What the program knows about its DSH bundle when the customer presses 開始檢查.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DshState {
    /// Unpacking (the DSH carried inside the exe) or downloading right now; `detail` e.g. `解壓 DSH（45%）`.
    Preparing { detail: String },
    /// Installed and `node.exe` runs. `in_use`: a session is open (nothing was run, the agent may be using it).
    Ready { version: String, in_use: bool },
    /// The last unpack/download failed.
    Failed { error: String, embedded: bool },
    /// A DSH folder is there but incomplete or does not run (e.g. an antivirus removed files).
    Broken { why: String, embedded: bool },
    /// Normal exe, nothing downloaded yet: it comes when staff connect with DSH.
    NotDownloaded,
    /// DSH edition, but its DSH is not unpacked (the unpack after start was cancelled for an OpenCode session, or the
    /// folder was deleted afterwards). Unpacked when staff connect with DSH, or now with 重新解壓.
    NotUnpacked,
    /// This build has no usable DSH release (manifest placeholder).
    NotReleased,
}

pub fn dsh_item(s: &DshState) -> CheckItem {
    let item = |level, state, desc: String, action, note| CheckItem { key: "dsh", name: "DSH", level, state, desc, action, note };
    let redo = |embedded: bool| if embedded { Action::Unpack } else { Action::Download };
    match s {
        DshState::Preparing { detail } => item(Level::Na, "準備中", format!("{detail}，完成後這裡會自動更新。"), None, None),
        DshState::Ready { version, in_use: true } => item(Level::Ok, "已就緒", format!("DSH {version} 正在使用中。"), None, None),
        DshState::Ready { version, .. } => {
            item(Level::Ok, "已就緒", format!("DSH {version} 已準備好，客服連上後 AI 可以直接使用。"), None, None)
        }
        DshState::Failed { error, embedded } => item(
            Level::Bad,
            "準備失敗",
            format!("{error}。客服連上後 AI 無法使用 DSH。"),
            Some(redo(*embedded)),
            (!embedded).then_some("下載約 170 MB。"),
        ),
        DshState::Broken { why, embedded } => item(
            Level::Bad,
            "不完整",
            format!("DSH 的檔案不完整或無法執行（{why}），可能被防毒軟體刪掉了部分檔案。"),
            Some(redo(*embedded)),
            (!embedded).then_some("下載約 170 MB。"),
        ),
        DshState::NotDownloaded => {
            item(Level::Na, "未下載", "客服連上並使用 DSH 時會自動下載（約 170 MB，第一次約需 1～2 分鐘）。".into(), None, None)
        }
        DshState::NotUnpacked => item(
            Level::Warn,
            "未解壓",
            "程式裡的 DSH 還沒有解壓。客服用 DSH 連上時會自動解壓（約 1 分鐘），也可以現在解壓。".into(),
            Some(Action::Unpack),
            None,
        ),
        DshState::NotReleased => item(Level::Na, "無法使用", "這個版本的程式沒有 DSH。".into(), None, None),
    }
}

/// `HKLM\SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full` `Release` of .NET Framework 4.8 (the DSH screen
/// operation helper `dsh-cua-windows.exe` targets net48).
pub const NETFX48_RELEASE: u32 = 528040;

/// What DSH's screen operation (Computer Use) needs from Windows (spec 3.5.0 §1.4, research/dsh.md Q7).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DshPermFacts {
    /// `ok` | `disabled` | `unknown` (`dshrun::capture_service_state`); `relogin` = turned on by 開啟畫面擷取服務 in this
    /// run of the program, but Windows applies it at the next sign-in.
    pub capture: &'static str,
    /// Windows build number (0 = unknown).
    pub build: u32,
    pub arm64: bool,
    /// .NET Framework 4.x `Release` (None = not installed / unreadable).
    pub netfx: Option<u32>,
    pub admin: bool,
}

pub fn dsh_perm_item(f: &DshPermFacts) -> CheckItem {
    let mut level = Level::Ok;
    let mut worst = |l: Level| {
        let rank = |l: Level| match l {
            Level::Ok => 0,
            Level::Na => 1,
            Level::Warn => 2,
            Level::Bad => 3,
        };
        if rank(l) > rank(level) {
            level = l;
        }
    };
    let mut desc = String::new();
    let (mut action, mut note) = (None, None);
    match f.capture {
        "disabled" => {
            worst(Level::Bad);
            desc.push_str("Windows 的「畫面擷取服務」（CaptureService）被停用，AI 看不到畫面，也無法操作。");
            if f.admin {
                action = Some(Action::Capture);
            } else {
                action = Some(Action::Elevate);
                note = Some("以管理員身分重新啟動後，可以在這裡開啟。");
            }
        }
        "ok" => {}
        "relogin" => {
            worst(Level::Warn);
            desc.push_str("「畫面擷取服務」已開啟，要登出再登入 Windows（或重新開機）後才生效。");
        }
        _ => {
            worst(Level::Na);
            desc.push_str("無法確認「畫面擷取服務」的狀態。");
        }
    }
    if f.netfx.is_none_or(|r| r < NETFX48_RELEASE) {
        worst(Level::Bad);
        desc.push_str("這台電腦缺少 .NET Framework 4.8，畫面操作無法啟動，請到微軟網站安裝後再檢查。");
    }
    if f.build > 0 && f.build < 19041 {
        worst(Level::Bad);
        desc.push_str("Windows 版本太舊，畫面操作需要 Windows 10 2004 以上。");
    } else if f.build > 0 && f.build < 22000 {
        worst(Level::Warn);
        desc.push_str("DSH 的畫面操作官方只支援 Windows 11，這台是 Windows 10，可能無法操作畫面。");
    }
    if f.arm64 {
        worst(Level::Warn);
        desc.push_str("ARM 電腦上畫面操作用 x64 模擬執行（未實測），可能較慢或無法使用。");
    }
    let state = match level {
        Level::Ok => {
            desc.push_str("AI 可以看畫面並操作；每個應用第一次被操作時，客服會先在 AI 介面確認。");
            "已就緒"
        }
        Level::Na => "無法確認",
        Level::Warn => "可能受限",
        Level::Bad => "未就緒",
    };
    if !f.admin && f.capture != "disabled" {
        desc.push_str("目前是一般權限，AI 操作不了以管理員身分執行的視窗。");
    }
    CheckItem { key: "dshperm", name: "DSH 權限", level, state, desc, action, note }
}

/// (3.5.1) Turns CaptureService back on (as administrator): `Start` 4 (disabled) → 3 (manual, the Windows default)
/// on the per-user service template (takes effect for the next sign-in) and on every per-user instance
/// `CaptureService_<luid>`, the live ones through the service control manager (`sc.exe config`, which also
/// rewrites the registry). Prints `CS:<registry failures>|<1 = no live instance is still disabled>|<live instances>`
/// (none = the instance for this sign-in does not exist yet: it comes with the next sign-in).
pub fn capture_enable_script() -> String {
    String::from(
        r#"$ErrorActionPreference = 'Continue'
$base = 'HKLM:\SYSTEM\CurrentControlSet\Services'
$names = @('CaptureService') + @(Get-ChildItem $base -ErrorAction SilentlyContinue | Where-Object { $_.PSChildName -like 'CaptureService_*' } | ForEach-Object { $_.PSChildName })
$fail = 0
foreach ($n in $names) {
  $k = Join-Path $base $n
  $start = (Get-ItemProperty -LiteralPath $k -Name Start -ErrorAction SilentlyContinue).Start
  if ($start -ne 4) { continue }
  if ($n -ne 'CaptureService') { & sc.exe config $n start= demand | Out-Null }
  try { Set-ItemProperty -LiteralPath $k -Name Start -Value 3 -Type DWord -ErrorAction Stop } catch { $fail++ }
}
$live = 1
$count = 0
Get-Service -Name 'CaptureService_*' -ErrorAction SilentlyContinue | ForEach-Object { $count++; if ([string]$_.StartType -eq 'Disabled') { $live = 0 } }
"CS:$fail|$live|$count"
"#,
    )
}

/// Result of [`capture_enable_script`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CaptureEnable {
    /// Registry values that could not be written (policy, rights).
    pub failures: u32,
    /// No live per-user instance is still disabled in the service control manager.
    pub live_ok: bool,
    pub instances: u32,
}

impl CaptureEnable {
    /// On for this sign-in already (else: at the next one).
    pub fn effective_now(&self) -> bool {
        self.failures == 0 && self.live_ok && self.instances > 0
    }
}

pub fn parse_capture_enable(output: &str) -> Option<CaptureEnable> {
    let rest = output.lines().map(str::trim).find_map(|l| l.strip_prefix("CS:"))?;
    let mut it = rest.split('|').map(str::trim);
    let failures = it.next()?.parse().ok()?;
    let live_ok = match it.next()? {
        "1" => true,
        "0" => false,
        _ => return None,
    };
    let instances = it.next()?.parse().ok()?;
    Some(CaptureEnable { failures, live_ok, instances })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn script_reads_the_path_from_the_environment_and_restore_only_as_admin() {
        let s = script(false);
        assert!(s.contains("$exe = [Environment]::GetEnvironmentVariable('AS_ENGINE_PATH')"));
        assert!(s.contains("FW:$en|$ba|$al|$bl"));
        assert!(!s.contains("SR:"));
        assert!(script(true).contains("SR:$on|$pol|$svc|$d"));
    }

    #[test]
    fn unblock_script_only_touches_engine_block_rules() {
        let s = unblock_script();
        assert!(s.contains("$exe = [Environment]::GetEnvironmentVariable('AS_ENGINE_PATH')"));
        assert!(s.contains("Get-NetFirewallApplicationFilter -PolicyStore PersistentStore"));
        // the slow cmdlets only run when the COM pre-check found a block rule (or could not read the rules)
        assert!(s.find("HNetCfg.FwPolicy2").unwrap() < s.find("Get-NetFirewallApplicationFilter").unwrap());
        assert!(s.contains("if ($found -ne 0) {"));
        assert!(s.contains("[Environment]::ExpandEnvironmentVariables($p) -ieq $exe"));
        assert!(s.contains("[string]$r.Direction -ne 'Inbound' -or [string]$r.Action -ne 'Block'"));
        // removed as the exact rule object found through its filter: never by display name (another program's rule
        // may share it) nor by -Name (wildcards in the unique name, which contains the path)
        assert!(s.contains("Get-NetFirewallRule -AssociatedNetFirewallApplicationFilter $f"));
        assert!(s.contains("Remove-NetFirewallRule -InputObject $r"));
        assert!(!s.contains("DisplayName"));
        assert!(!s.contains("Remove-NetFirewallRule -Name") && !s.contains("Get-NetFirewallRule -Name"));
        assert!(!s.contains("netsh"));
        assert!(s.contains("\"FWDEL:$del|$fail\""));
    }

    #[test]
    fn parses_unblock_output() {
        assert_eq!(parse_unblock("x\r\nFWDEL:2|0\r\n"), Some((2, 0)));
        assert_eq!(parse_unblock("FWDEL:0|1"), Some((0, 1)));
        assert_eq!(parse_unblock("FWDEL:error"), None);
        assert_eq!(parse_unblock(""), None);
    }

    #[test]
    fn parses_both_lines() {
        let (fw, sr) = parse("noise\r\nFW:1|0|1|0\r\nSR:0|0|1|C:\r\n");
        assert_eq!(fw, Some(FwFacts { enabled: true, block_all: false, allow: true, block: false }));
        assert_eq!(sr, Some(SrFacts { on: false, policy: false, svc: true, drive: "C:".into() }));
    }

    #[test]
    fn failed_or_garbled_parts_are_none() {
        assert_eq!(parse("FW:error\nSR:error"), (None, None));
        assert_eq!(parse("FW:1|0|x|0").0, None);
        assert_eq!(parse("FW:1|0").0, None);
        assert_eq!(parse(""), (None, None));
    }

    #[test]
    fn admin() {
        assert_eq!(admin_item(true).level, Level::Ok);
        let a = admin_item(false);
        assert_eq!((a.level, a.state, a.action), (Level::Bad, "未開啟", Some(Action::Elevate)));
    }

    #[test]
    fn firewall_cases() {
        let f = |enabled, block_all, allow, block| Some(FwFacts { enabled, block_all, allow, block });
        assert_eq!(firewall_item(false, None).level, Level::Na);
        assert_eq!(firewall_item(false, f(false, false, false, true)).state, "未開啟");
        assert_eq!(firewall_item(false, f(true, true, true, false)).state, "封鎖所有連入");
        // a block rule wins over an allow rule
        let b = firewall_item(true, f(true, false, true, true));
        assert_eq!((b.level, b.state), (Level::Warn, "已封鎖"));
        // (3.4.0) as administrator the block rules were deleted at start: one left = group policy → IT
        assert!(b.desc.contains("可能是公司 IT 統一設定的防火牆，請聯絡 IT"));
        assert_eq!((b.action, b.note), (None, None));
        // without rights: restart as administrator removes it
        let nb = firewall_item(false, f(true, false, false, true));
        assert_eq!((nb.level, nb.state, nb.action), (Level::Warn, "已封鎖", Some(Action::Elevate)));
        assert_eq!(nb.note, Some("以管理員身分重新啟動後會自動解除。"));
        assert!(!nb.desc.contains("IT"));
        assert_eq!(firewall_item(false, f(true, false, true, false)).level, Level::Ok);
        let none = firewall_item(false, f(true, false, false, false));
        assert_eq!((none.level, none.state, none.note), (Level::Warn, "未允許", Some("以管理員身分執行時會自動允許。")));
        assert_eq!(firewall_item(true, f(true, false, false, false)).note, None);
    }

    #[test]
    fn restore_cases() {
        let s = |on, policy, svc| SrFacts { on, policy, svc, drive: "C:".into() };
        let na = restore_item(false, Some(&s(true, false, false)));
        assert_eq!((na.level, na.state), (Level::Na, "無法檢查"));
        assert_eq!(restore_item(true, None).level, Level::Na);
        assert_eq!(restore_item(true, Some(&s(true, false, false))).level, Level::Ok);
        let off = restore_item(true, Some(&s(false, false, false)));
        assert_eq!((off.level, off.action), (Level::Warn, Some(Action::Sysprot)));
        assert!(off.desc.starts_with("C 槽沒有開啟系統保護"));
        // policy / disabled service: the 系統保護 dialog would not help
        assert_eq!(restore_item(true, Some(&s(false, true, false))).action, None);
        assert_eq!(restore_item(true, Some(&s(true, false, true))).level, Level::Warn);
    }

    #[test]
    fn server_cases() {
        let ok = server_item("ready", None, None, "內建售後伺服器");
        assert_eq!(ok.level, Level::Ok);
        assert!(ok.desc.contains("「內建售後伺服器」"));
        assert_eq!(server_item("starting", None, None, "x").level, Level::Na);
        assert_eq!(server_item("offline", None, None, "x").action, Some(Action::Retry));
        assert_eq!(server_item("error", Some("無法啟動 RustDesk：x"), None, "x").desc, "無法啟動 RustDesk：x");
        let port = server_item("ready", None, Some("連接埠 47321 已被其他程式佔用"), "x");
        assert_eq!((port.level, port.state), (Level::Bad, "無法使用"));
    }

    #[test]
    fn serializes_for_the_ui() {
        let v = serde_json::to_value(admin_item(false)).unwrap();
        assert_eq!(v["level"], "bad");
        assert_eq!(v["action"], "elevate");
        assert_eq!(v["key"], "admin");
    }

    #[test]
    fn dsh_cases() {
        let ready = dsh_item(&DshState::Ready { version: "0.3.0-rc.2".into(), in_use: false });
        assert_eq!((ready.key, ready.level, ready.state, ready.action), ("dsh", Level::Ok, "已就緒", None));
        assert!(ready.desc.contains("DSH 0.3.0-rc.2"));
        assert!(dsh_item(&DshState::Ready { version: "v".into(), in_use: true }).desc.contains("使用中"));
        let prep = dsh_item(&DshState::Preparing { detail: "解壓 DSH（45%）".into() });
        assert_eq!((prep.level, prep.state), (Level::Na, "準備中"));
        assert!(prep.desc.starts_with("解壓 DSH（45%）"));
        // embedded → unpack again; normal exe → download again
        let f = dsh_item(&DshState::Failed { error: "解壓 DSH 失敗：磁碟已滿".into(), embedded: true });
        assert_eq!((f.level, f.action, f.note), (Level::Bad, Some(Action::Unpack), None));
        let b = dsh_item(&DshState::Broken { why: "找不到 node.exe".into(), embedded: false });
        assert_eq!((b.level, b.state, b.action), (Level::Bad, "不完整", Some(Action::Download)));
        assert!(b.desc.contains("找不到 node.exe") && b.note.is_some());
        // nothing downloaded is not a problem
        let nd = dsh_item(&DshState::NotDownloaded);
        assert_eq!((nd.level, nd.state, nd.action), (Level::Na, "未下載", None));
        assert_eq!(dsh_item(&DshState::NotReleased).level, Level::Na);
        let nu = dsh_item(&DshState::NotUnpacked);
        assert_eq!((nu.level, nu.state, nu.action), (Level::Warn, "未解壓", Some(Action::Unpack)));
    }

    #[test]
    fn dsh_perm_cases() {
        let good = DshPermFacts { capture: "ok", build: 26300, arm64: false, netfx: Some(533320), admin: true };
        let ok = dsh_perm_item(&good);
        assert_eq!((ok.key, ok.level, ok.state, ok.action), ("dshperm", Level::Ok, "已就緒", None));
        assert!(!ok.desc.contains("一般權限"));
        // not admin: still ready, but said
        let user = dsh_perm_item(&DshPermFacts { admin: false, ..good.clone() });
        assert_eq!(user.level, Level::Ok);
        assert!(user.desc.contains("一般權限"));
        // capture service off: button as admin, restart as admin otherwise
        let off = dsh_perm_item(&DshPermFacts { capture: "disabled", ..good.clone() });
        assert_eq!((off.level, off.state, off.action), (Level::Bad, "未就緒", Some(Action::Capture)));
        assert!(off.desc.contains("CaptureService"));
        let off_user = dsh_perm_item(&DshPermFacts { capture: "disabled", admin: false, ..good.clone() });
        assert_eq!(off_user.action, Some(Action::Elevate));
        assert!(off_user.note.is_some() && !off_user.desc.contains("一般權限"));
        assert_eq!(dsh_perm_item(&DshPermFacts { capture: "unknown", ..good.clone() }).level, Level::Na);
        let relogin = dsh_perm_item(&DshPermFacts { capture: "relogin", ..good.clone() });
        assert_eq!((relogin.level, relogin.action), (Level::Warn, None));
        assert!(relogin.desc.contains("登出再登入"));
        // Windows 10 / ARM: warnings; too old or no .NET 4.8: not ready
        let w10 = dsh_perm_item(&DshPermFacts { build: 19045, ..good.clone() });
        assert_eq!((w10.level, w10.state), (Level::Warn, "可能受限"));
        assert!(w10.desc.contains("Windows 10"));
        assert_eq!(dsh_perm_item(&DshPermFacts { arm64: true, ..good.clone() }).level, Level::Warn);
        assert_eq!(dsh_perm_item(&DshPermFacts { build: 18363, ..good.clone() }).level, Level::Bad);
        assert_eq!(dsh_perm_item(&DshPermFacts { build: 0, ..good.clone() }).level, Level::Ok);
        assert_eq!(dsh_perm_item(&DshPermFacts { netfx: None, ..good.clone() }).level, Level::Bad);
        assert_eq!(dsh_perm_item(&DshPermFacts { netfx: Some(461814), ..good.clone() }).level, Level::Bad);
        // the worst one wins, every reason is listed
        let many = dsh_perm_item(&DshPermFacts { capture: "disabled", build: 19045, arm64: true, ..good });
        assert_eq!(many.level, Level::Bad);
        assert!(many.desc.contains("CaptureService") && many.desc.contains("Windows 10") && many.desc.contains("ARM"));
    }

    #[test]
    fn capture_enable_script_and_output() {
        let s = capture_enable_script();
        assert!(s.contains("$_.PSChildName -like 'CaptureService_*'"));
        // only disabled ones are touched, set to manual (3); live instances through the SCM
        assert!(s.contains("if ($start -ne 4) { continue }"));
        assert!(s.contains("& sc.exe config $n start= demand"));
        assert!(s.contains("-Name Start -Value 3 -Type DWord"));
        assert!(s.contains("\"CS:$fail|$live|$count\""));
        let now = parse_capture_enable("x\r\nCS:0|1|1\r\n").unwrap();
        assert_eq!(now, CaptureEnable { failures: 0, live_ok: true, instances: 1 });
        assert!(now.effective_now());
        // no instance for this sign-in yet / still disabled live / a value could not be written: not now
        assert!(!parse_capture_enable("CS:0|1|0").unwrap().effective_now());
        assert!(!parse_capture_enable("CS:0|0|2").unwrap().effective_now());
        assert!(!parse_capture_enable("CS:1|1|1").unwrap().effective_now());
        assert_eq!(parse_capture_enable("CS:x|1|1"), None);
        assert_eq!(parse_capture_enable("CS:0|2|1"), None);
        assert_eq!(parse_capture_enable("CS:0|1"), None);
        assert_eq!(parse_capture_enable(""), None);
    }

    #[test]
    fn serializes_new_actions() {
        assert_eq!(serde_json::to_value(Action::Unpack).unwrap(), "unpack");
        assert_eq!(serde_json::to_value(Action::Download).unwrap(), "download");
        assert_eq!(serde_json::to_value(Action::Capture).unwrap(), "capture");
    }
}
