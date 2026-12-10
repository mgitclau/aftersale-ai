//! 權限檢查 (3.3.1): the customer presses 開始檢查 in 設定 and sees, item by item, whether the PC is ready for
//! remote support: administrator rights, Windows Firewall, System Restore, connection to the RustDesk server.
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
}
