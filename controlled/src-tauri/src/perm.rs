//! 權限檢查 (3.3.1), Windows side: gathers the facts and lets `aftersale_core::perm` turn them into what the
//! customer reads in 設定.

use std::process::Command;
use std::sync::Arc;
use std::time::Duration;

use aftersale_core::perm::{self, CheckItem};
use serde::Serialize;

use crate::app::App;
use crate::store::now_ms;

/// Reading every firewall rule through COM takes a second or two; give up well before the customer would.
const SCRIPT_TIMEOUT: Duration = Duration::from_secs(40);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckResult {
    pub items: Vec<CheckItem>,
    pub checked_at: i64,
}

pub async fn check(app: Arc<App>) -> CheckResult {
    let admin = app.admin;
    let engine = app.paths.rd_engine.to_string_lossy().to_string();
    let script = perm::script(&engine, admin);
    let started = std::time::Instant::now();
    let run = tokio::task::spawn_blocking(move || crate::win::powershell(&script));
    let output = match tokio::time::timeout(SCRIPT_TIMEOUT, run).await {
        Ok(Ok(Ok(text))) => text,
        Ok(Ok(Err(e))) => {
            log::warn!("permission check: cannot run PowerShell: {e}");
            String::new()
        }
        Ok(Err(e)) => {
            log::warn!("permission check: {e}");
            String::new()
        }
        Err(_) => {
            log::warn!("permission check: PowerShell did not finish within {} s", SCRIPT_TIMEOUT.as_secs());
            String::new()
        }
    };
    // Only the FW:/SR: lines (0/1 flags and the drive letter) go to the log.
    for l in output.lines().map(str::trim).filter(|l| l.starts_with("FW:") || l.starts_with("SR:")) {
        log::info!("permission check detail: {l}");
    }
    let (fw, sr) = perm::parse(&output);
    let ui = app.ui_state();
    let items = vec![
        perm::admin_item(admin),
        perm::firewall_item(admin, fw),
        perm::restore_item(admin, sr.as_ref()),
        perm::server_item(ui.phase, ui.message.as_deref(), ui.http_error.as_deref(), &ui.active_name),
    ];
    log::info!(
        "permission check in {} ms: {}",
        started.elapsed().as_millis(),
        items.iter().map(|i| format!("{}={:?}", i.key, i.level)).collect::<Vec<_>>().join(" ")
    );
    CheckResult { items, checked_at: now_ms() }
}

/// Windows' 系統保護 dialog (System Properties → System Protection). Only offered when we run as administrator,
/// so it opens without another UAC prompt.
pub fn open_system_protection() -> Result<(), String> {
    Command::new(crate::win::system_dir().join("SystemPropertiesProtection.exe"))
        .spawn()
        .map(|_| ())
        .map_err(|e| {
            log::warn!("SystemPropertiesProtection.exe: {e}");
            "無法開啟「系統保護」視窗。".to_string()
        })
}
