//! 權限檢查 (3.3.1), since 3.5.1 就緒檢查, Windows side: gathers the facts and lets `aftersale_core::perm` turn
//! them into what the customer reads in 設定.

use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use aftersale_core::dshcfg::NODE_REL;
use aftersale_core::perm::{self, CheckItem, DshPermFacts, DshState};
use serde::Serialize;

use crate::app::App;
use crate::components;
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
    let started = std::time::Instant::now();
    let env = [(perm::ENGINE_ENV, engine.as_str())];
    // (3.5.1) the DSH test (count files, run node.exe) runs next to the PowerShell script
    let script = perm::script(admin);
    let (output, dsh) = tokio::join!(crate::win::powershell_async(&script, &env, SCRIPT_TIMEOUT), dsh_state(&app));
    let output = match output {
        Ok(text) => text,
        Err(e) => {
            log::warn!("permission check: PowerShell failed: {e}");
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
        perm::dsh_item(&dsh),
        perm::dsh_perm_item(&DshPermFacts {
            capture: match crate::sysinfo::capture_service() {
                "ok" if CAPTURE_RELOGIN.load(Ordering::SeqCst) => "relogin",
                c => c,
            },
            build: crate::sysinfo::os_build(),
            arm64: crate::win::native_arch() == "arm64",
            netfx: crate::win::reg_dword(r"SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full", "Release"),
            admin,
        }),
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

/// (3.5.1) 就緒檢查 → DSH. Installed: the file count of the unpack is still there and `node.exe --version` runs
/// (nothing is run while a session is open: the agent may be using it).
async fn dsh_state(app: &Arc<App>) -> DshState {
    let prep = app.components.dsh_prep();
    if prep.state == "running" {
        return DshState::Preparing { detail: prep.detail.unwrap_or_else(|| "準備 DSH".into()) };
    }
    let embedded = components::embedded_dsh_version(app).is_some();
    if let Some((version, dir)) = components::installed_dsh(app) {
        if app.session_active() {
            return DshState::Ready { version, in_use: true };
        }
        return match verify_dsh(&dir).await {
            Ok(()) => DshState::Ready { version, in_use: false },
            Err(why) => {
                log::warn!("readiness check: DSH {version}: {why}");
                DshState::Broken { why, embedded }
            }
        };
    }
    if prep.state == "error" {
        return DshState::Failed { error: prep.error.unwrap_or_else(|| "準備 DSH 失敗".into()), embedded };
    }
    if components::dsh_folder_exists(app) {
        return DshState::Broken { why: "找不到 node.exe 或 DSH".into(), embedded };
    }
    if embedded {
        // the unpack starts a few seconds after the program; otherwise it was cancelled (OpenCode session) or the
        // folder was deleted afterwards
        if app.components.startup_pending.load(std::sync::atomic::Ordering::SeqCst) {
            return DshState::Preparing { detail: "準備解壓程式裡的 DSH".into() };
        }
        return DshState::NotUnpacked;
    }
    let released = app.manifest.dsh_default().and_then(|v| app.manifest.dsh_asset(v, app.arch)).is_some_and(|a| a.is_pinned());
    if released {
        DshState::NotDownloaded
    } else {
        DshState::NotReleased
    }
}

async fn verify_dsh(dir: &std::path::Path) -> Result<(), String> {
    if let Some(expected) = components::dsh_expected_files(dir) {
        let d = dir.to_path_buf();
        let found = tokio::task::spawn_blocking(move || components::count_files(&d)).await.unwrap_or(0);
        if found < expected {
            return Err(format!("少了 {} 個檔案", expected - found));
        }
    }
    let mut cmd = tokio::process::Command::new(dir.join(NODE_REL));
    cmd.arg("--version")
        .current_dir(dir)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
        .kill_on_drop(true);
    let child = cmd.spawn().map_err(|e| format!("node.exe 無法啟動：{e}"))?;
    match tokio::time::timeout(Duration::from_secs(20), child.wait_with_output()).await {
        Ok(Ok(out)) if out.status.success() && out.stdout.starts_with(b"v") => Ok(()),
        Ok(Ok(out)) => Err(format!("node.exe 無法執行（結束碼 {:?}）", out.status.code())),
        Ok(Err(e)) => Err(format!("node.exe 無法執行：{e}")),
        Err(_) => Err("node.exe 20 秒沒有回應".into()),
    }
}

/// (3.5.1) 開啟畫面擷取服務 answered "at the next sign-in" in this run of the program.
static CAPTURE_RELOGIN: AtomicBool = AtomicBool::new(false);

/// (3.5.1) 就緒檢查 → DSH 權限 → 開啟畫面擷取服務 (as administrator). `Ok("ok")` = on now; `Ok("relogin")` = on,
/// but Windows applies it at the next sign-in.
pub async fn enable_capture_service() -> Result<&'static str, String> {
    log::info!("customer asked to turn on the screen capture service");
    let out = crate::win::powershell_async(&perm::capture_enable_script(), &[], SCRIPT_TIMEOUT).await.map_err(|e| {
        log::warn!("capture service: PowerShell failed: {e}");
        "無法開啟畫面擷取服務。".to_string()
    })?;
    let parsed = perm::parse_capture_enable(&out);
    log::info!("capture service: {parsed:?}, now {}", crate::sysinfo::capture_service());
    match parsed {
        Some(r) if r.failures > 0 => Err("有些設定改不了，可能被公司 IT 的原則鎖定，請聯絡 IT。".into()),
        Some(r) if r.effective_now() && crate::sysinfo::capture_service() == "ok" => Ok("ok"),
        Some(_) => {
            CAPTURE_RELOGIN.store(true, Ordering::SeqCst);
            Ok("relogin")
        }
        None => Err("無法開啟畫面擷取服務。".into()),
    }
}
