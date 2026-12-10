//! (3.4.0) Diagnostic tools on the customer's PC: HWiNFO sent by the staff (`PUT /__as/v1/tools/hwinfo`) and the
//! stress-test bundle (manifest `stressTools`). Pure helpers: header decoding, destination checks, which exe to
//! take from the HWiNFO zip, its version, and the PowerShell that removes HWiNFO again. Unit-tested on any OS.

use crate::manifest::Arch;

/// Where the controller installs HWiNFO unless the staff chose another folder (unexpanded).
pub const DEFAULT_HWINFO_DIR: &str = r"%LOCALAPPDATA%\AfterSale\tools\HWiNFO";
/// HWiNFO only accepts its Pro key under this name, next to the exe (also the ARM64 build).
pub const HWINFO_KEY_FILE: &str = "HWiNFO64_KEY.txt";
pub const HWINFO_INI_FILE: &str = "HWiNFO64.INI";
/// Written into every folder we install, so we only ever replace or delete folders we created.
pub const HWINFO_MARKER: &str = ".aftersale-hwinfo";
/// Settings next to the exe: sensors only, no window, no update check, English column names.
/// Never `MinimalizeSensorsClose=1` (it disables `-max_time`, research/stress-hwinfo.md §2.4).
pub const HWINFO_INI: &str = "[Settings]\r\nSensorsOnly=1\r\nOpenSystemSummary=0\r\nShowWelcomeAndProgress=0\r\nAutoUpdate=0\r\nAutoUpdateBetaDisable=1\r\nMinimalizeSensors=1\r\nLang=English\r\n";
/// Upper limit of the uploaded zip (the official portable zip is about 20 MB).
pub const MAX_ZIP_BYTES: u64 = 64 * 1024 * 1024;
/// Upper limit of the key file.
pub const MAX_KEY_BYTES: usize = 64 * 1024;
/// Name of the stress-test work folder inside the agent's `%TEMP%` (`stress-run.ps1 -WorkRoot`).
pub const STRESS_WORK_DIR: &str = "AfterSaleStress";
pub const STRESS_RUN: &str = "stress-run.ps1";
pub const STRESS_CLEANUP: &str = "stress-cleanup.ps1";

/// The HWiNFO exe for the PC's native architecture.
pub fn hwinfo_exe(arch: Arch) -> &'static str {
    match arch {
        Arch::X64 => "HWiNFO64.exe",
        Arch::Arm64 => "HWiNFO_ARM64.exe",
    }
}

/// 64 hex digits.
pub fn is_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Decodes `%XX` escapes (UTF-8). `None` for broken escapes or invalid UTF-8. `+` stays `+`.
pub fn percent_decode(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let hex = s.get(i + 1..i + 3)?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Expands `%VAR%` with `lookup` (Windows: the variables of the user the program runs as). An unknown variable
/// is an error (we never create a folder literally named `%FOO%`); `%%` is not special.
pub fn expand_env(s: &str, lookup: impl Fn(&str) -> Option<String>) -> Result<String, String> {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(start) = rest.find('%') {
        out.push_str(&rest[..start]);
        let after = &rest[start + 1..];
        let Some(end) = after.find('%') else {
            return Err("unbalanced %".into());
        };
        let name = &after[..end];
        if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || "_()-".contains(c)) {
            return Err(format!("invalid variable %{name}%"));
        }
        match lookup(name) {
            Some(v) if !v.is_empty() => out.push_str(&v),
            _ => return Err(format!("unknown variable %{name}%")),
        }
        rest = &after[end + 1..];
    }
    out.push_str(rest);
    Ok(out)
}

fn norm(p: &str) -> String {
    p.replace('/', "\\").trim_end_matches('\\').to_lowercase()
}

/// `path` is `dir` or inside it (case-insensitive, `/` = `\`).
pub fn path_is_under(path: &str, dir: &str) -> bool {
    let (p, d) = (norm(path), norm(dir));
    !d.is_empty() && (p == d || p.starts_with(&format!("{d}\\")))
}

/// Checks the (already expanded) destination folder for HWiNFO: an absolute local path with a drive letter
/// (no UNC, no `\\?\`, no `..`), not a drive root, not inside one of `forbidden` (Windows, Program Files), and the
/// last folder name contains `hwinfo` (any case).
/// Returns it normalised (`\` separators, no trailing `\`).
pub fn validate_dest(path: &str, forbidden: &[String]) -> Result<String, &'static str> {
    let p = path.trim().replace('/', "\\");
    let p = p.trim_end_matches('\\');
    if p.len() > 240 {
        return Err("路徑太長");
    }
    let b = p.as_bytes();
    if b.len() < 4 || !b[0].is_ascii_alphabetic() || b[1] != b':' || b[2] != b'\\' {
        return Err("必須是本機磁碟上的完整路徑（例如 C:\\…），不能是網路路徑");
    }
    if p[3..].starts_with('\\') {
        return Err("路徑格式不正確");
    }
    for seg in p[3..].split('\\') {
        let t = seg.trim_end_matches([' ', '.']);
        if seg.is_empty() || t.is_empty() || seg == "." || seg == ".." {
            return Err("路徑不能包含空白段、「.」或「..」");
        }
        if seg.chars().any(|c| c.is_control() || "<>:\"|?*".contains(c)) {
            return Err("路徑包含不允許的字元");
        }
    }
    for f in forbidden.iter().filter(|f| !f.trim().is_empty()) {
        if path_is_under(p, f) {
            return Err("不能放在 Windows 或 Program Files 資料夾裡");
        }
    }
    // Same rule as the controller: a folder of its own, recognisable as HWiNFO's (the whole folder is deleted).
    if !p.rsplit('\\').next().unwrap_or("").to_lowercase().contains("hwinfo") {
        return Err("資料夾名稱必須包含 HWiNFO（整個資料夾在斷開時會被刪除）");
    }
    Ok(p.to_string())
}

/// Index of the zip entry to extract: the exe for `arch` (file name compared case-insensitively), preferring one
/// at the root of the zip. Directories are skipped.
pub fn pick_entry(names: &[String], exe: &str) -> Option<usize> {
    let base = |n: &str| n.rsplit(['/', '\\']).next().unwrap_or(n).to_string();
    let matches: Vec<usize> = names
        .iter()
        .enumerate()
        .filter(|(_, n)| !n.ends_with('/') && base(n).eq_ignore_ascii_case(exe))
        .map(|(i, _)| i)
        .collect();
    matches.iter().copied().find(|&i| !names[i].contains(['/', '\\'])).or_else(|| matches.first().copied())
}

fn utf16(s: &str) -> Vec<u8> {
    s.encode_utf16().chain(std::iter::once(0)).flat_map(|u| u.to_le_bytes()).collect()
}

fn find(hay: &[u8], needle: &[u8], from: usize) -> Option<usize> {
    if needle.is_empty() || hay.len() < needle.len() || from > hay.len() - needle.len() {
        return None;
    }
    hay[from..].windows(needle.len()).position(|w| w == needle).map(|i| i + from)
}

/// Version string of a PE file from its version resource: `FileVersion`, else `ProductVersion` (HWiNFO 8.60:
/// `8.60-6120`), else the numeric `VS_FIXEDFILEINFO` (`a.b.c.d`). Works on UPX-packed exes (the version resource
/// stays uncompressed).
pub fn pe_version(data: &[u8]) -> Option<String> {
    let from = find(data, &utf16("StringFileInfo"), 0).unwrap_or(0);
    for key in ["FileVersion", "ProductVersion"] {
        let k = utf16(key);
        let Some(pos) = find(data, &k, from) else { continue };
        let mut i = pos + k.len();
        // padding to the next 32-bit boundary
        while i + 1 < data.len() && data[i] == 0 && data[i + 1] == 0 && (i - pos) < k.len() + 4 {
            i += 2;
        }
        let mut units = Vec::new();
        while i + 1 < data.len() && units.len() < 64 {
            let u = u16::from_le_bytes([data[i], data[i + 1]]);
            if u == 0 {
                break;
            }
            units.push(u);
            i += 2;
        }
        let v: String = String::from_utf16_lossy(&units).chars().filter(|c| !c.is_control()).collect();
        let v = v.trim();
        if !v.is_empty() && v.chars().any(|c| c.is_ascii_digit()) {
            return Some(v.to_string());
        }
    }
    let sig = find(data, &[0xBD, 0x04, 0xEF, 0xFE], 0)?;
    let word = |o: usize| data.get(sig + o..sig + o + 4).map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]));
    let (ms, ls) = (word(8)?, word(12)?);
    Some(format!("{}.{}.{}.{}", ms >> 16, ms & 0xffff, ls >> 16, ls & 0xffff))
}

/// Environment variables carrying values into [`hwinfo_cleanup_script`] (never quoted into the script text).
pub const ENV_HW_DIR: &str = "AS_HW_DIR";
/// `;`-separated folders whose `HWiNFO*.sys` driver files belong to us (`%TEMP%` of the user and of the agent).
pub const ENV_HW_TEMPS: &str = "AS_HW_TEMPS";

/// As administrator, and only while no HWiNFO runs at all (a customer's own HWiNFO keeps its driver): removes
/// `HWiNFO*` kernel driver services whose image lies in one of `%AS_HW_TEMPS%` or the HWiNFO folder `%AS_HW_DIR%`
/// (`sc stop` + `sc delete`, then the `.sys` file) and the `HWiNFO*.sys` files in `%AS_HW_TEMPS%`.
/// Prints one line `HW:<drivers removed>|<drivers left>|<admin>`. Processes are stopped by the program before
/// (it can read the path of an elevated process, PowerShell 5.1 cannot), the folder is deleted after.
pub fn hwinfo_cleanup_script() -> &'static str {
    HW_CLEANUP
}

const HW_CLEANUP: &str = r#"[Console]::OutputEncoding = [Text.Encoding]::UTF8
$dir = [string][Environment]::GetEnvironmentVariable('AS_HW_DIR')
$temps = @(([string][Environment]::GetEnvironmentVariable('AS_HW_TEMPS')).Split(';') | Where-Object { $_ })
$admin = 0
try { if ((New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { $admin = 1 } } catch {}
function Under($p, $d) { if (-not $p -or -not $d) { return $false }; $d = $d.TrimEnd('\'); return ($p -ieq $d) -or $p.StartsWith($d + '\', [StringComparison]::OrdinalIgnoreCase) }
$names = 'HWiNFO64', 'HWiNFO_ARM64', 'HWiNFO32'
$running = [bool](Get-Process -Name $names -ErrorAction SilentlyContinue)
$removed = 0; $left = 0
$roots = @($temps) + @($dir)
try {
  foreach ($s in @(Get-ChildItem 'HKLM:\SYSTEM\CurrentControlSet\Services' -ErrorAction Stop | Where-Object { $_.PSChildName -like 'HWiNFO*' })) {
    $img = [string](Get-ItemProperty -LiteralPath $s.PSPath -ErrorAction SilentlyContinue).ImagePath
    $img = [Environment]::ExpandEnvironmentVariables(($img -replace '^\\\?\?\\', ''))
    $ours = $false; foreach ($r in $roots) { if (Under $img $r) { $ours = $true } }
    if (-not $ours) { continue }
    if ($admin -and -not $running) {
      & sc.exe stop $s.PSChildName 2>&1 | Out-Null
      & sc.exe delete $s.PSChildName 2>&1 | Out-Null
      Remove-Item -LiteralPath $img -Force -ErrorAction SilentlyContinue
      if (Test-Path -LiteralPath $s.PSPath) { $left++ } else { $removed++ }
    } else { $left++ }
  }
} catch {}
if ($admin -and -not $running) {
  foreach ($t in $temps) { Get-ChildItem -LiteralPath $t -Filter 'HWiNFO*.sys' -File -ErrorAction SilentlyContinue | ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue } }
}
"HW:$removed|$left|$admin"
"#;

/// Result of [`hwinfo_cleanup_script`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct HwCleanup {
    pub drivers_removed: u32,
    /// Our driver services still registered (not admin, or some HWiNFO still running).
    pub drivers_left: u32,
    pub admin: bool,
}

pub fn parse_hwinfo_cleanup(output: &str) -> Option<HwCleanup> {
    let line = output.lines().map(str::trim).find_map(|l| l.strip_prefix("HW:"))?;
    let n: Vec<u32> = line.split('|').map(|x| x.trim().parse().ok()).collect::<Option<Vec<u32>>>()?;
    if n.len() != 3 {
        return None;
    }
    Some(HwCleanup { drivers_removed: n[0], drivers_left: n[1], admin: n[2] == 1 })
}

/// After a failed HWiNFO install, which install record to keep: the current one if that install is complete, else
/// the previous one if it is (a failed re-send must not hide a good install), else the current one if something
/// of it is left on disk (a later cleanup must still find the key), else none.
pub fn keep_after_failure<T: Clone>(
    cur: Option<&T>,
    prev: Option<&T>,
    complete: impl Fn(&T) -> bool,
    leftovers: impl Fn(&T) -> bool,
) -> Option<T> {
    if let Some(c) = cur.filter(|c| complete(c)) {
        return Some(c.clone());
    }
    if let Some(p) = prev.filter(|p| complete(p)) {
        return Some(p.clone());
    }
    cur.filter(|c| leftovers(c)).cloned()
}

/// PowerShell treats these as single quotes too (‘ ’ ‚ ‛), e.g. in a user name like `Sam’s PC`.
const PS_SINGLE_QUOTES: [char; 5] = ['\'', '\u{2018}', '\u{2019}', '\u{201A}', '\u{201B}'];

/// Text for a PowerShell single-quoted string: every kind of single quote doubled.
pub fn ps_quote(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('\'');
    for c in s.chars() {
        out.push(c);
        if PS_SINGLE_QUOTES.contains(&c) {
            out.push(c);
        }
    }
    out.push('\'');
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn forbidden() -> Vec<String> {
        vec![r"C:\Windows".into(), r"C:\Program Files".into(), r"C:\Program Files (x86)".into(), String::new()]
    }

    #[test]
    fn exe_per_arch() {
        assert_eq!(hwinfo_exe(Arch::X64), "HWiNFO64.exe");
        assert_eq!(hwinfo_exe(Arch::Arm64), "HWiNFO_ARM64.exe");
    }

    #[test]
    fn percent_decoding() {
        assert_eq!(percent_decode("%25LOCALAPPDATA%25%5CAfterSale").as_deref(), Some(r"%LOCALAPPDATA%\AfterSale"));
        assert_eq!(percent_decode("C:%5C%E5%B7%A5%E5%85%B7").as_deref(), Some("C:\\工具"));
        assert_eq!(percent_decode("a+b c").as_deref(), Some("a+b c"));
        assert_eq!(percent_decode("%zz"), None);
        assert_eq!(percent_decode("%4"), None);
        assert_eq!(percent_decode("%FF%FE"), None, "not UTF-8");
    }

    #[test]
    fn env_expansion() {
        let env = |n: &str| match n.to_ascii_uppercase().as_str() {
            "LOCALAPPDATA" => Some(r"C:\Users\王\AppData\Local".to_string()),
            "EMPTY" => Some(String::new()),
            _ => None,
        };
        assert_eq!(expand_env(DEFAULT_HWINFO_DIR, env).unwrap(), r"C:\Users\王\AppData\Local\AfterSale\tools\HWiNFO");
        assert_eq!(expand_env("%localappdata%\\x", env).unwrap(), r"C:\Users\王\AppData\Local\x");
        assert_eq!(expand_env(r"D:\tools", env).unwrap(), r"D:\tools");
        assert!(expand_env("%NOPE%\\x", env).is_err());
        assert!(expand_env("%EMPTY%\\x", env).is_err());
        assert!(expand_env("C:\\50%", env).is_err());
        assert!(expand_env("%a b%", env).is_err());
    }

    #[test]
    fn destination_rules() {
        let f = forbidden();
        assert_eq!(validate_dest(r"C:\Users\u\AppData\Local\AfterSale\tools\HWiNFO\", &f).unwrap(), r"C:\Users\u\AppData\Local\AfterSale\tools\HWiNFO");
        assert_eq!(validate_dest("D:/tools/hwinfo", &f).unwrap(), r"D:\tools\hwinfo");
        assert!(validate_dest(r"D:\工具\HWiNFO", &f).is_ok());
        assert!(validate_dest(r"D:\tools\my-hwinfo-8.60", &f).is_ok());
        assert!(validate_dest(r"D:\HWiNFO\sub", &f).is_err(), "the last folder name must say hwinfo");
        assert!(validate_dest(r"C:\Users\u\Documents", &f).is_err());
        for bad in [
            r"C:\",
            "C:",
            r"\\server\share\hw",
            r"\\?\C:\hw",
            r"\\.\C:\hw",
            r"hw",
            r"\hw",
            r"C:hw",
            r"C:\tools\..\Windows",
            r"C:\tools\.\hw",
            r"C:\a\\b",
            r"C:\a\b:stream",
            r"C:\a\b*",
            r"C:\a\ \b",
            r"C:\a\..",
            r"C:\Windows",
            r"c:\windows\Temp\hw",
            r"C:\Program Files\HWiNFO",
            r"C:\PROGRAM FILES (X86)\x",
        ] {
            assert!(validate_dest(bad, &f).is_err(), "{bad:?} must be rejected");
        }
        // a prefix of a forbidden folder name is not inside it
        assert!(validate_dest(r"C:\WindowsTools\hwinfo", &f).is_ok());
        assert!(validate_dest(r"C:\Program Files Tools\HWiNFO", &f).is_ok());
        assert!(validate_dest(&format!(r"C:\{}", "a".repeat(300)), &f).is_err());
    }

    #[test]
    fn under() {
        assert!(path_is_under(r"C:\Users\u\Tools\HWiNFO\HWiNFO64.exe", r"c:\users\u\tools\hwinfo\"));
        assert!(path_is_under(r"C:\x", r"C:\x"));
        assert!(!path_is_under(r"C:\x2\a", r"C:\x"));
        assert!(!path_is_under(r"C:\x", ""));
    }

    #[test]
    fn zip_entry_choice() {
        let names: Vec<String> =
            ["HWiNFO32.exe", "sub/HWiNFO64.exe", "HWiNFO64.EXE", "HWiNFO_ARM64.exe", "docs/"].iter().map(|s| s.to_string()).collect();
        assert_eq!(pick_entry(&names, "HWiNFO64.exe"), Some(2), "root entry wins");
        assert_eq!(pick_entry(&names, "HWiNFO_ARM64.exe"), Some(3));
        let only_sub: Vec<String> = vec!["hwi_860/HWiNFO64.exe".into()];
        assert_eq!(pick_entry(&only_sub, "HWiNFO64.exe"), Some(0));
        assert_eq!(pick_entry(&names[..2], "HWiNFO_ARM64.exe"), None);
        assert_eq!(pick_entry(&["HWiNFO64.exe.txt".to_string()], "HWiNFO64.exe"), None);
    }

    fn version_resource(key: &str, value: &str) -> Vec<u8> {
        // garbage, "StringFileInfo", then one String structure: wLength, wValueLength, wType, key, padding, value
        let mut v = vec![0x4d, 0x5a, 1, 2, 3, 4, 5, 6];
        v.extend(utf16("StringFileInfo"));
        while v.len() % 4 != 0 {
            v.push(0);
        }
        v.extend([0u8; 6]);
        v.extend(utf16(key));
        while v.len() % 4 != 0 {
            v.push(0);
        }
        v.extend(utf16(value));
        v.extend([0u8; 8]);
        v
    }

    #[test]
    fn pe_version_strings() {
        assert_eq!(pe_version(&version_resource("FileVersion", "8.60-6120")).as_deref(), Some("8.60-6120"));
        assert_eq!(pe_version(&version_resource("ProductVersion", " 8.61 ")).as_deref(), Some("8.61"));
        // numeric VS_FIXEDFILEINFO only
        let mut fixed = vec![9u8; 16];
        fixed.extend([0xBD, 0x04, 0xEF, 0xFE, 0, 0, 1, 0]);
        fixed.extend(((8u32 << 16) | 60).to_le_bytes());
        fixed.extend(((0u32 << 16) | 6120).to_le_bytes());
        assert_eq!(pe_version(&fixed).as_deref(), Some("8.60.0.6120"));
        assert_eq!(pe_version(b"MZ nothing here"), None);
    }

    /// Run with `AS_TEST_HWINFO_EXE=<path to HWiNFO64.exe> cargo test -- --ignored` to check a real exe.
    #[test]
    #[ignore]
    fn pe_version_of_a_real_exe() {
        let path = std::env::var("AS_TEST_HWINFO_EXE").expect("AS_TEST_HWINFO_EXE");
        let data = std::fs::read(path).unwrap();
        assert_eq!(pe_version(&data).as_deref(), Some("8.60-6120"));
    }

    #[test]
    fn ini_and_cleanup_script() {
        assert!(HWINFO_INI.starts_with("[Settings]\r\n"));
        for k in ["SensorsOnly=1", "OpenSystemSummary=0", "ShowWelcomeAndProgress=0", "AutoUpdate=0", "AutoUpdateBetaDisable=1", "MinimalizeSensors=1", "Lang=English"] {
            assert!(HWINFO_INI.contains(&format!("{k}\r\n")), "{k}");
        }
        assert!(!HWINFO_INI.contains("MinimalizeSensorsClose"));
        let s = hwinfo_cleanup_script();
        assert!(s.contains("GetEnvironmentVariable('AS_HW_DIR')") && s.contains("GetEnvironmentVariable('AS_HW_TEMPS')"));
        assert!(s.contains("sc.exe delete"));
        assert!(s.contains("\"HW:$removed|$left|$admin\""));
        assert!(s.contains(r"'HKLM:\SYSTEM\CurrentControlSet\Services'"));
        assert!(s.contains(r"-replace '^\\\?\?\\', ''"), "strips the \\??\\ prefix of driver image paths");
    }

    #[test]
    fn cleanup_output() {
        assert_eq!(
            parse_hwinfo_cleanup("noise\r\nHW:2|0|1\r\n"),
            Some(HwCleanup { drivers_removed: 2, drivers_left: 0, admin: true })
        );
        assert_eq!(parse_hwinfo_cleanup("HW:0|1|0").map(|c| (c.drivers_left, c.admin)), Some((1, false)));
        assert_eq!(parse_hwinfo_cleanup("HW:1|x|0"), None);
        assert_eq!(parse_hwinfo_cleanup("HW:1|0|0|0|0"), None);
        assert_eq!(parse_hwinfo_cleanup(""), None);
    }

    #[test]
    fn quoting() {
        assert_eq!(ps_quote(r"C:\Users\O'Neil\x"), r"'C:\Users\O''Neil\x'");
        assert_eq!(ps_quote("C:\\Users\\Sam\u{2019}s PC\\x"), "'C:\\Users\\Sam\u{2019}\u{2019}s PC\\x'");
        assert_eq!(ps_quote("a\u{2018}b\u{201A}c\u{201B}d"), "'a\u{2018}\u{2018}b\u{201A}\u{201A}c\u{201B}\u{201B}d'");
        assert_eq!(ps_quote("\u{201C}x\u{201D}"), "'\u{201C}x\u{201D}'", "double quotes need nothing inside single quotes");
    }

    #[test]
    fn record_kept_after_a_failed_install() {
        // (dir, complete, leftovers)
        let rec = |d: &'static str, c: bool, l: bool| (d, c, l);
        let keep = |cur: Option<(&'static str, bool, bool)>, prev: Option<(&'static str, bool, bool)>| {
            keep_after_failure(cur.as_ref(), prev.as_ref(), |r| r.1, |r| r.2).map(|r| r.0)
        };
        // re-send to the same folder failed (in_use): the old install is still complete
        assert_eq!(keep(Some(rec("A", true, true)), Some(rec("A", true, true))), Some("A"));
        // new folder recorded, its install failed, the old one (kept on purpose) is still complete
        assert_eq!(keep(Some(rec("B", false, false)), Some(rec("A", true, true))), Some("A"));
        // the old one could not be removed completely (key gone, exe locked): keep it for the next start
        assert_eq!(keep(Some(rec("A", false, true)), Some(rec("A", false, true))), Some("A"));
        // new folder failed and nothing of it is left, the old one was deleted: no record
        assert_eq!(keep(Some(rec("B", false, false)), Some(rec("A", false, false))), None);
        // first install failed but left files behind: keep it so they are found
        assert_eq!(keep(Some(rec("B", false, true)), None), Some("B"));
        assert_eq!(keep(None, None), None);
    }
}
