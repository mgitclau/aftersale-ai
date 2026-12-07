//! System restore point at the start of each session (admin only).

use std::sync::Arc;

use aftersale_core::restore_err::{parse_result, RestoreCause, RestoreOutcome};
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

/// Prints exactly one `RESULT:` line (see `aftersale_core::restore_err`): language-independent identifiers only.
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
  else { 'RESULT:skipped:' + (($w | Select-Object -First 1) -as [string]) }
} catch {
  $e = $_.Exception
  $hr = '0x{0:X8}' -f [BitConverter]::ToUInt32([BitConverter]::GetBytes([int]$e.HResult), 0)
  $diag = @()
  try { $p = Get-ItemProperty 'HKLM:\SOFTWARE\Policies\Microsoft\Windows NT\SystemRestore' -ErrorAction Stop; if ($p.DisableSR -eq 1 -or $p.DisableConfig -eq 1) { $diag += 'policy' } } catch {}
  foreach ($n in 'VSS', 'swprv', 'srservice') { try { if ((Get-Service $n -ErrorAction Stop).StartType -eq 'Disabled') { $diag += 'svc' } } catch {} }
  try { if (@(Get-CimInstance Win32_ShadowStorage -ErrorAction Stop).Count -eq 0) { $diag += 'noshadow' } } catch {}
  'RAW:' + ([string]$e.Message -replace '[\r\n]+', ' ')
  'RESULT:failed:' + $_.FullyQualifiedErrorId + '|' + $hr + '|' + ($diag -join ',')
}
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
    let text = match crate::win::powershell(SCRIPT) {
        Ok(t) => t,
        Err(e) => {
            log::warn!("restore point: cannot run PowerShell: {e}");
            return status_for(RestoreOutcome::Failed(RestoreCause::Other));
        }
    };
    // Raw Windows text (possibly Simplified Chinese) only goes to the log.
    for l in text.lines().map(str::trim).filter(|l| l.starts_with("RAW:") || l.starts_with("RESULT:")) {
        log::info!("restore point detail: {l}");
    }
    let line = text.lines().map(str::trim).find(|l| l.starts_with("RESULT:")).unwrap_or("");
    status_for(parse_result(line))
}

fn status_for(outcome: RestoreOutcome) -> RestoreStatus {
    match outcome {
        RestoreOutcome::Created => RestoreStatus { state: "created", at: Some(aftersale_core::util::iso_utc(now_ms())), message: None },
        RestoreOutcome::Skipped(c) => RestoreStatus { state: "skipped", at: None, message: Some(c.message().into()) },
        RestoreOutcome::Failed(c) => RestoreStatus { state: "failed", at: None, message: Some(c.message().into()) },
    }
}
