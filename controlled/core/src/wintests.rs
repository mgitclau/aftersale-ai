//! Windows-only tests of the PowerShell scripts in this crate (they run in CI on the Windows runners, which are
//! elevated): every script parses with Windows PowerShell 5.1, and the firewall unblock deletes exactly the engine's
//! inbound block rules.

use std::io::Write;
use std::process::Command;

use base64::Engine;

/// Runs a script with Windows PowerShell 5.1 (`-EncodedCommand`, like the program does); returns (success, stdout).
fn ps(script: &str, env: &[(&str, &str)]) -> (bool, String) {
    let utf16: Vec<u8> = script.encode_utf16().flat_map(|u| u.to_le_bytes()).collect();
    let encoded = base64::engine::general_purpose::STANDARD.encode(utf16);
    let mut c = Command::new("powershell.exe");
    c.args(["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", &encoded]);
    for (k, v) in env {
        c.env(k, v);
    }
    let out = c.output().expect("powershell.exe");
    (out.status.success(), String::from_utf8_lossy(&out.stdout).into_owned())
}

fn parses(name: &str, script: &str) {
    let check = r#"$e = $null; $t = $null
[void][System.Management.Automation.Language.Parser]::ParseInput($env:AS_TEST_SCRIPT, [ref]$t, [ref]$e)
if ($e.Count) { $e | ForEach-Object { $_.Message + ' @ ' + $_.Extent.StartLineNumber }; exit 1 }
'PARSE-OK'"#;
    let (ok, out) = ps(check, &[("AS_TEST_SCRIPT", script)]);
    assert!(ok && out.contains("PARSE-OK"), "{name} does not parse:\n{out}");
}

fn elevated() -> bool {
    let (_, out) = ps(
        "([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)",
        &[],
    );
    out.trim().eq_ignore_ascii_case("true")
}

#[test]
fn scripts_parse() {
    parses("perm::script(true)", &crate::perm::script(true));
    parses("perm::unblock_script", &crate::perm::unblock_script());
    parses("tools::hwinfo_cleanup_script", crate::tools::hwinfo_cleanup_script());
}

#[test]
fn hwinfo_cleanup_runs_without_touching_anything() {
    let (_, out) = ps(
        crate::tools::hwinfo_cleanup_script(),
        &[(crate::tools::ENV_HW_DIR, r"C:\AfterSaleTest\no\HWiNFO"), (crate::tools::ENV_HW_TEMPS, r"C:\AfterSaleTest\no\temp")],
    );
    let r = crate::tools::parse_hwinfo_cleanup(&out).unwrap_or_else(|| panic!("no HW: line in {out:?}"));
    assert_eq!((r.drivers_removed, r.drivers_left), (0, 0));
}

#[test]
fn unblock_deletes_only_the_engines_inbound_block_rules() {
    let script = crate::perm::unblock_script();
    let env_key = crate::perm::ENGINE_ENV;
    // Nothing matches a path that does not exist (the usual case at every start: only the fast COM check runs).
    let started = std::time::Instant::now();
    let (_, out) = ps(&script, &[(env_key, r"C:\AfterSaleTest\none\AfterSaleRD.exe")]);
    assert_eq!(crate::perm::parse_unblock(&out), Some((0, 0)), "{out}");
    let _ = writeln!(std::io::stderr(), "unblock script without matching rules took {} ms", started.elapsed().as_millis());
    if !elevated() {
        return;
    }
    let setup = r#"$ErrorActionPreference = 'Stop'
$g = 'AfterSaleUnblockTest'
Remove-NetFirewallRule -Group $g -ErrorAction SilentlyContinue
$exe = 'C:\AfterSaleTest\Engine\AfterSaleRD.exe'
# unique name with wildcard characters, like Windows' "TCP Query User{…}C:\…" names built from a path
New-NetFirewallRule -Group $g -Name 'AfterSaleTest TCP Query User{1}C:\[x]\AfterSaleRD.exe' -DisplayName 'afterSaleRD.exe' -Direction Inbound -Action Block -Program $exe -Protocol TCP | Out-Null
New-NetFirewallRule -Group $g -DisplayName 'afterSaleRD.exe' -Direction Inbound -Action Block -Program $exe -Protocol UDP -Profile Private | Out-Null
New-NetFirewallRule -Group $g -DisplayName 'other name' -Direction Inbound -Action Block -Program '%SystemDrive%\AfterSaleTest\Engine\AfterSaleRD.exe' | Out-Null
New-NetFirewallRule -Group $g -DisplayName 'afterSaleRD.exe' -Direction Inbound -Action Block -Program 'C:\AfterSaleTest\Other\Other.exe' | Out-Null
New-NetFirewallRule -Group $g -DisplayName 'afterSaleRD.exe' -Direction Outbound -Action Block -Program $exe | Out-Null
New-NetFirewallRule -Group $g -DisplayName 'allow engine' -Direction Inbound -Action Allow -Program $exe | Out-Null
'SETUP-OK'"#;
    let (ok, out) = ps(setup, &[]);
    assert!(ok && out.contains("SETUP-OK"), "setup failed: {out}");
    // case differs from the rules: compared case-insensitively
    let started = std::time::Instant::now();
    let (_, out) = ps(&script, &[(env_key, r"c:\aftersaletest\engine\aftersalerd.exe")]);
    // Not captured by the test harness: shows in the CI log how long the unblock takes before the engine starts.
    let _ = writeln!(std::io::stderr(), "unblock script took {} ms", started.elapsed().as_millis());
    let left = r#"Get-NetFirewallRule -Group 'AfterSaleUnblockTest' | ForEach-Object {
  $p = ($_ | Get-NetFirewallApplicationFilter).Program
  "RULE:$($_.Direction)|$($_.Action)|$p"
}
Remove-NetFirewallRule -Group 'AfterSaleUnblockTest' -ErrorAction SilentlyContinue"#;
    let (_, rest) = ps(left, &[]);
    assert_eq!(crate::perm::parse_unblock(&out), Some((3, 0)), "unblock output: {out}\nleft: {rest}");
    let mut rules: Vec<&str> = rest.lines().map(str::trim).filter(|l| l.starts_with("RULE:")).collect();
    rules.sort();
    assert_eq!(
        rules,
        vec![
            r"RULE:Inbound|Allow|C:\AfterSaleTest\Engine\AfterSaleRD.exe",
            r"RULE:Inbound|Block|C:\AfterSaleTest\Other\Other.exe",
            r"RULE:Outbound|Block|C:\AfterSaleTest\Engine\AfterSaleRD.exe",
        ],
        "only the engine's inbound block rules may go"
    );
}

#[test]
fn ps_quote_round_trips_in_powershell() {
    for original in ["C:\\Users\\O'Neil\\x", "C:\\Users\\Sam\u{2019}s PC\\AfterSale", "a\u{2018}b\u{201A}c\u{201B}d''e", "plain"] {
        let script = format!(
            "[Console]::OutputEncoding = [Text.Encoding]::UTF8\n$x = {}\n[Console]::Out.Write('<' + $x + '>')",
            crate::tools::ps_quote(original)
        );
        let (ok, out) = ps(&script, &[]);
        assert!(ok, "{original:?}: {out}");
        assert_eq!(out.trim(), format!("<{original}>"), "PowerShell read {original:?} back differently");
    }
}
