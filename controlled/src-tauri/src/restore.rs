//! System restore point at the start of each session (admin only).

use std::os::windows::process::CommandExt;
use std::process::{Command, Stdio};
use std::sync::Arc;

use base64::{engine::general_purpose::STANDARD as B64, Engine};
use serde::Serialize;

use crate::app::App;
use crate::store::now_ms;

#[derive(Debug, Clone, Serialize)]
pub struct RestoreStatus {
    pub state: &'static str,
    pub at: Option<String>,
    pub message: Option<String>,
}

impl RestoreStatus {
    pub fn pending() -> Self {
        RestoreStatus { state: "pending", at: None, message: None }
    }
    pub fn skipped(msg: &str) -> Self {
        RestoreStatus { state: "skipped", at: None, message: Some(msg.into()) }
    }
}

const SCRIPT: &str = r#"
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
try {
  $before = $null
  try { $before = Get-ComputerRestorePoint | Sort-Object SequenceNumber | Select-Object -Last 1 } catch {}
  $w = $null
  Checkpoint-Computer -Description 'AfterSale remote support' -RestorePointType 'MODIFY_SETTINGS' -WarningAction SilentlyContinue -WarningVariable w
  $after = $null
  try { $after = Get-ComputerRestorePoint | Sort-Object SequenceNumber | Select-Object -Last 1 } catch {}
  if ($after -and ((-not $before) -or ($after.SequenceNumber -gt $before.SequenceNumber))) { 'RESULT:created' }
  elseif ($w) { 'RESULT:skipped:' + (($w | Select-Object -First 1) -as [string]) }
  else { 'RESULT:skipped:' }
} catch { 'RESULT:failed:' + $_.Exception.Message }
"#;

/// Starts creating a restore point in the background (no-op if not admin or already running).
pub fn start(app: &Arc<App>) {
    if !app.admin {
        return;
    }
    {
        let mut g = app.restore.lock().unwrap();
        if g.state == "creating" {
            return;
        }
        *g = RestoreStatus { state: "creating", at: None, message: None };
    }
    let app2 = app.clone();
    app.rt.spawn_blocking(move || {
        let result = run();
        log::info!("restore point: {} {:?}", result.state, result.message);
        *app2.restore.lock().unwrap() = result;
    });
}

fn run() -> RestoreStatus {
    let utf16: Vec<u8> = SCRIPT.encode_utf16().flat_map(|u| u.to_le_bytes()).collect();
    let ps = crate::win::system_dir().join(r"WindowsPowerShell\v1.0\powershell.exe");
    let encoded = B64.encode(utf16);
    let out = Command::new(ps)
        .args(["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded.as_str()])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .creation_flags(0x0800_0000)
        .output();
    let text = match out {
        Ok(o) => String::from_utf8_lossy(&o.stdout).to_string(),
        Err(e) => return RestoreStatus { state: "failed", at: None, message: Some(format!("無法執行 PowerShell：{e}")) },
    };
    let line = text.lines().map(str::trim).find(|l| l.starts_with("RESULT:")).unwrap_or("RESULT:failed:沒有結果");
    let rest = &line["RESULT:".len()..];
    if rest == "created" {
        return RestoreStatus { state: "created", at: Some(aftersale_core::util::iso_utc(now_ms())), message: None };
    }
    if let Some(msg) = rest.strip_prefix("skipped:") {
        let detail = if msg.trim().is_empty() { String::new() } else { format!("（{}）", msg.trim()) };
        return RestoreStatus {
            state: "skipped",
            at: None,
            message: Some(format!("Windows 限制 24 小時內只建立一個還原點，這次沒有建立新的還原點{detail}")),
        };
    }
    let msg = rest.strip_prefix("failed:").unwrap_or(rest).trim().to_string();
    let lower = msg.to_lowercase();
    let message = if lower.contains("disabled") || msg.contains("禁用") || msg.contains("停用") || msg.contains("关闭") {
        format!("系統還原未啟用：{msg}")
    } else {
        msg
    };
    RestoreStatus { state: "failed", at: None, message: Some(message) }
}
