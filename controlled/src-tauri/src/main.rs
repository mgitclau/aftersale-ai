//! 售後 AI 助手 — the controlled program (被控端) of the AfterSale remote-support system.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod agent;
mod api;
mod app;
mod components;
mod embedded;
mod logging;
mod paths;
mod perm;
mod restore;
mod rustdesk;
mod server;
mod store;
mod sysinfo;
mod tools;
mod win;

use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use tauri::Emitter;

use crate::app::{App, CloseReason, RdPhase, UiState};
use crate::paths::Paths;
use crate::rustdesk::RdCmd;
use crate::store::{CustomServer, BUILTIN_ID};

const WINDOW_TITLE: &str = "售後 AI 助手";
const MUTEX_NAME: &str = "Local\\AfterSaleAssistant.Instance";

fn handoff_event(pid: u32) -> String {
    format!("Local\\AfterSaleAssistant.Handoff.{pid}")
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    // (3.5.1) CI check of the DSH edition; nothing else runs
    if let Some(i) = args.iter().position(|a| a == "--selftest-dsh") {
        let dest = args.get(i + 1).map(std::path::PathBuf::from).unwrap_or_else(|| std::env::temp_dir().join("aftersale-selftest-dsh"));
        std::process::exit(components::selftest_embedded(&dest));
    }
    let no_elevate = args.iter().any(|a| a == "--no-elevate");
    let elevated_from: Option<(u32, String)> = args
        .iter()
        .position(|a| a == "--elevated-from")
        .and_then(|i| args.get(i + 1))
        .and_then(|v| v.split_once(':'))
        .and_then(|(p, s)| p.parse::<u32>().ok().map(|p| (p, s.to_string())));

    let paths = Paths::new();
    paths.ensure_dirs();
    logging::init(&paths.logs);
    log::info!("AfterSaleAssistant {} ({}) start, args={:?}", env!("CARGO_PKG_VERSION"), std::env::consts::ARCH, &args[1..]);

    if let Some((ppid, psid)) = &elevated_from {
        // We are the elevated copy. Only take over if UAC elevated the same Windows user
        // (an over-the-shoulder admin login would run us in another user's profile).
        let me = win::current_user_sid();
        if me.as_deref() != Some(psid.as_str()) {
            log::warn!("elevated as a different user ({me:?}); the original instance continues");
            return;
        }
        win::signal_event(&handoff_event(*ppid));
        // The original instance now exits (at start: at once; from 設定 → 權限檢查: after stopping its engine).
        if let Some(h) = win::open_process_wait(*ppid) {
            win::handle_signaled(&h, 60_000);
        }
    }

    let (mutex, exists) = win::create_mutex(MUTEX_NAME);
    if exists {
        log::info!("already running");
        win::focus_window_by_title(WINDOW_TITLE);
        return;
    }
    let _mutex = mutex;

    let admin = win::is_elevated();
    if !admin && !no_elevate && elevated_from.is_none() && try_elevate() {
        log::info!("elevated instance took over");
        return;
    }
    run(paths, win::is_elevated());
}

/// Asks once for administrator rights (UAC). `true` = the elevated copy took over and we must exit.
fn try_elevate() -> bool {
    matches!(elevate_handoff(), Elevation::TookOver)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Elevation {
    /// The elevated copy runs as the same Windows user and waits for us to exit.
    TookOver,
    /// The customer answered 否 in the UAC prompt.
    Declined,
    /// UAC elevated another Windows account (over-the-shoulder login); that copy quit.
    OtherUser,
    Failed,
}

/// Starts an elevated copy of us through UAC (`--elevated-from <pid>:<sid>`) and waits until it says it takes over.
/// Used at start and by 以管理員身分重新啟動 (設定 → 權限檢查).
fn elevate_handoff() -> Elevation {
    let pid = win::current_pid();
    let Some(sid) = win::current_user_sid() else { return Elevation::Failed };
    let Some(event) = win::create_event(&handoff_event(pid)) else { return Elevation::Failed };
    let exe = match std::env::current_exe() {
        Ok(p) => p.to_string_lossy().to_string(),
        Err(_) => return Elevation::Failed,
    };
    match win::shell_execute_runas(&exe, &format!("--elevated-from {pid}:{sid}")) {
        Ok(child) => match win::wait_any(&[event.raw(), child.raw()], 30_000) {
            Some(0) => Elevation::TookOver,
            Some(1) => {
                log::info!("the elevated copy quit without taking over (another Windows user)");
                Elevation::OtherUser
            }
            _ => {
                log::warn!("the elevated copy did not answer within 30 s");
                Elevation::Failed
            }
        },
        Err(e) => {
            log::info!("elevation declined or failed (error {e}); continuing without admin");
            if e == ERROR_CANCELLED {
                Elevation::Declined
            } else {
                Elevation::Failed
            }
        }
    }
}

/// `ShellExecuteEx` error when the customer answers 否 in the UAC prompt.
const ERROR_CANCELLED: u32 = 1223;

fn run(paths: Paths, admin: bool) {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .thread_name("as-rt")
        .enable_all()
        .build()
        .expect("tokio runtime");
    let rt: &'static tokio::runtime::Runtime = Box::leak(Box::new(rt));
    tauri::async_runtime::set(rt.handle().clone());

    let app = Arc::new(App::new(paths, admin, rt.handle().clone()));
    log::info!("admin={admin} arch={} machine={}", app.arch.as_str(), app.machine_name);
    {
        let mut st = app.store.lock().unwrap();
        if st.password_due() {
            st.new_password();
        }
    }
    cleanup_stale_connection_dirs(&app);
    // (3.5.0) DSH: stress cleanup of its WorkRoot, then conn-*, home secrets, TEMP, CU log (spec 3.5.0 §3.6)
    agent::startup_cleanup(&app);
    tools::startup(&app);
    // (3.5.1) the DSH edition unpacks the DSH it carries (a few seconds after start, in the background)
    components::prepare_embedded_dsh(&app);
    sysinfo::spawn(app.sys.clone());
    *app.rd_tx.lock().unwrap() = Some(rustdesk::spawn(app.clone()));
    app.rd_send(RdCmd::Restart);
    rt.spawn(server::serve(app.clone()));
    {
        let app = app.clone();
        rt.spawn(async move {
            let mut iv = tokio::time::interval(Duration::from_secs(1));
            loop {
                iv.tick().await;
                app.tick();
            }
        });
    }

    // 3.3.1: the elevated program uses its own WebView2 folder. After 以管理員身分重新啟動 the non-elevated
    // instance's WebView2 processes may still hold the shared folder for a moment, and WebView2 refuses a user
    // data folder in use at another integrity level.
    let webview_dir = if app.admin { app.paths.webview.with_file_name("webview-admin") } else { app.paths.webview.clone() };
    let app_for_events = app.clone();
    let app_for_exit = app.clone();
    let built = tauri::Builder::default()
        .manage(app.clone())
        .invoke_handler(tauri::generate_handler![
            ui_state,
            disconnect,
            add_server,
            use_server,
            remove_server,
            retry_rustdesk,
            dismiss_notices,
            exit_app,
            refresh_password,
            check_permissions,
            elevate_restart,
            open_system_protection,
            prepare_dsh,
            enable_capture_service
        ])
        .setup(move |tapp| {
            tauri::WebviewWindowBuilder::new(tapp, "main", tauri::WebviewUrl::App("index.html".into()))
                .title(WINDOW_TITLE)
                .inner_size(560.0, 600.0)
                // Small enough for an 800×600 screen (BUG-8); the page scrolls / goes compact when short.
                .min_inner_size(360.0, 260.0)
                .resizable(true)
                .maximizable(false)
                // Never taller/wider than the monitor's work area (screen minus taskbar), with a small margin.
                .prevent_overflow_with_margin(tauri::LogicalSize::new(24.0, 24.0))
                .center()
                .data_directory(webview_dir.clone())
                .background_color(tauri::window::Color(17, 23, 32, 255))
                .build()?;
            Ok(())
        })
        .on_window_event(move |window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let busy = app_for_events.session_active() || app_for_events.rd.lock().unwrap().connections;
                if busy && !app_for_events.exiting.load(Ordering::SeqCst) {
                    api.prevent_close();
                    let _ = window.emit("confirm-close", ());
                }
            }
        })
        .build(tauri::generate_context!());
    let tauri_app = match built {
        Ok(a) => a,
        Err(e) => {
            log::error!("UI start failed: {e}");
            win::message_box(
                &format!("售後 AI 助手無法開啟視窗。\n請安裝或更新 Microsoft Edge WebView2 Runtime 後再試。\n\n{e}"),
                WINDOW_TITLE,
                true,
            );
            shutdown(&app);
            return;
        }
    };
    tauri_app.run(move |_handle, event| {
        if let tauri::RunEvent::Exit = event {
            shutdown(&app_for_exit);
        }
    });
}

/// Removes per-connection OpenCode config dirs left behind by a crash. (3.5.0) DSH's leftovers: `agent::startup_cleanup`.
fn cleanup_stale_connection_dirs(app: &App) {
    if let Ok(rd) = std::fs::read_dir(&app.paths.oc) {
        for e in rd.flatten() {
            if e.file_name().to_string_lossy().starts_with("conn-") {
                paths::remove_dir_retry(&e.path());
            }
        }
    }
}

/// Stops the agent (deleting the per-connection config and the API key) and RustDesk.
fn shutdown(app: &Arc<App>) {
    if app.exiting.swap(true, Ordering::SeqCst) {
        return;
    }
    log::info!("shutting down");
    let a = app.clone();
    let _ = app.rt.block_on(async move {
        tokio::time::timeout(Duration::from_secs(10), a.close_session(CloseReason::Exit)).await
    });
    // (3.4.0) stress-test leftovers and HWiNFO (with the key) when it is to be deleted
    let a = app.clone();
    if app.rt.block_on(async move { tokio::time::timeout(Duration::from_secs(40), tools::on_exit(&a)).await }).is_err() {
        log::warn!("tools cleanup did not finish at exit; it is repeated at the next start");
    }
    let (tx, rx) = std::sync::mpsc::channel();
    app.rd_send(RdCmd::Shutdown(tx));
    let _ = rx.recv_timeout(Duration::from_secs(15));
    log::info!("bye");
    log::logger().flush();
}

// ------------------------------------------------------------------ UI commands

#[tauri::command]
fn ui_state(app: tauri::State<'_, Arc<App>>) -> UiState {
    app.ui_state()
}

/// Customer pressed 斷開: end the session, new password, drop every RustDesk connection.
#[tauri::command]
fn disconnect(app: tauri::State<'_, Arc<App>>) {
    let a = app.inner().clone();
    log::info!("customer pressed disconnect");
    app.rt.spawn(async move { a.close_session(CloseReason::Customer).await });
}

#[tauri::command]
fn add_server(app: tauri::State<'_, Arc<App>>, name: String, host: String, key: String) -> Result<(), String> {
    let name = name.trim().to_string();
    let host = host.trim().to_string();
    let key = key.trim().to_string();
    if name.is_empty() || name.chars().count() > 40 {
        return Err("請填寫配置名稱（最多 40 字）。".into());
    }
    aftersale_core::util::validate_server_host(&host)?;
    aftersale_core::util::validate_server_key(&key)?;
    let mut st = app.store.lock().unwrap();
    let builtin = &app.manifest.rustdesk_server;
    if (host == builtin.host && key == builtin.key) || st.data.servers.iter().any(|s| s.host == host && s.key == key) {
        return Err("這份伺服器配置已經存在。".into());
    }
    if st.data.servers.len() >= 20 {
        return Err("最多只能新增 20 個伺服器。".into());
    }
    st.data.servers.push(CustomServer { id: aftersale_core::util::random_hex(8), name, host, key });
    st.save();
    Ok(())
}

#[tauri::command]
fn use_server(app: tauri::State<'_, Arc<App>>, id: String) -> Result<(), String> {
    if app.session_active() || app.rd.lock().unwrap().connections {
        return Err("請先斷開遠端連線，再切換伺服器。".into());
    }
    {
        let mut st = app.store.lock().unwrap();
        if id != BUILTIN_ID && !st.data.servers.iter().any(|s| s.id == id) {
            return Err("找不到這個伺服器配置。".into());
        }
        if st.data.active == id {
            return Ok(());
        }
        st.data.active = id;
        st.save();
    }
    log::info!("server switched");
    app.rd_send(RdCmd::Restart);
    Ok(())
}

#[tauri::command]
fn remove_server(app: tauri::State<'_, Arc<App>>, id: String) -> Result<(), String> {
    if id == BUILTIN_ID {
        return Err("內建伺服器不能刪除。".into());
    }
    let busy = app.session_active() || app.rd.lock().unwrap().connections;
    let was_active = {
        let mut st = app.store.lock().unwrap();
        if !st.data.servers.iter().any(|s| s.id == id) {
            return Err("找不到這個伺服器配置。".into());
        }
        let was_active = st.data.active == id;
        if was_active && busy {
            return Err("請先斷開遠端連線，再刪除正在使用的伺服器。".into());
        }
        st.data.servers.retain(|s| s.id != id);
        if was_active {
            st.data.active = BUILTIN_ID.into();
        }
        st.save();
        was_active
    };
    if was_active {
        app.rd_send(RdCmd::Restart);
    }
    Ok(())
}

#[tauri::command]
fn retry_rustdesk(app: tauri::State<'_, Arc<App>>) {
    // Port 47321 busy: try to bind again right now.
    if app.http_error.lock().unwrap().is_some() {
        app.server_retry.notify_one();
    }
    let (phase, connections) = {
        let r = app.rd.lock().unwrap();
        (r.phase, r.connections)
    };
    // 3.3.1: also from 權限檢查 → 伺服器連線 → 重試 while the server cannot be reached (nobody can be connected
    // then, but never drop a connection).
    if phase == RdPhase::Error || (phase == RdPhase::Offline && !connections && !app.session_active()) {
        log::info!("customer pressed retry ({phase:?})");
        app.rd_send(RdCmd::Restart);
    }
}

/// 立即更新 (3.3.1): new password now, the 24 h period starts again. Same as the rotation after 斷開: the engine
/// applies it live. Refused while somebody is connected (it would drop the staff; 斷開 does that on purpose).
#[tauri::command]
fn refresh_password(app: tauri::State<'_, Arc<App>>) -> Result<(), String> {
    let (phase, connections) = {
        let r = app.rd.lock().unwrap();
        (r.phase, r.connections)
    };
    if app.session_active() || connections {
        return Err("連線中不能手動更新；按「斷開連線」時會自動換新密碼。".into());
    }
    if phase == RdPhase::Starting {
        return Err("遠端連線元件還在準備，請稍後再試。".into());
    }
    log::info!("customer pressed 立即更新 (new password)");
    app.rotate_password();
    Ok(())
}

/// 設定 → 權限檢查 (3.3.1), since 3.5.1 就緒檢查.
#[tauri::command]
async fn check_permissions(app: tauri::State<'_, Arc<App>>) -> Result<perm::CheckResult, String> {
    Ok(perm::check(app.inner().clone()).await)
}

/// 設定 → 權限檢查 → 以管理員身分重新啟動 (3.3.1). `Ok("restarting")`: the elevated copy takes over and we exit;
/// `Ok("declined")`: the customer answered 否; `Err`: what to tell the customer.
#[tauri::command]
async fn elevate_restart(app: tauri::State<'_, Arc<App>>, handle: tauri::AppHandle) -> Result<&'static str, String> {
    let a = app.inner().clone();
    if a.admin {
        return Err("程式已經是管理員身分。".into());
    }
    if a.session_active() || a.rd.lock().unwrap().connections {
        return Err("連線中不能重新啟動，請先斷開連線。".into());
    }
    log::info!("customer asked to restart as administrator");
    let result = tokio::task::spawn_blocking(elevate_handoff).await.unwrap_or(Elevation::Failed);
    match result {
        Elevation::TookOver => {
            log::info!("elevated instance takes over; exiting");
            handle.exit(0);
            Ok("restarting")
        }
        Elevation::Declined => Ok("declined"),
        Elevation::OtherUser => Err("系統詢問裡用的是其他 Windows 帳戶，程式只能用你自己的帳戶執行。仍以一般權限執行。".into()),
        Elevation::Failed => Err("無法以管理員身分重新啟動，仍以一般權限執行。".into()),
    }
}

#[tauri::command]
fn open_system_protection(app: tauri::State<'_, Arc<App>>) -> Result<(), String> {
    if !app.admin {
        return Err("需要管理員權限。".into());
    }
    perm::open_system_protection()
}

/// (3.5.1) 就緒檢查 → DSH → 重新解壓 / 重新下載 (runs in the background; `UiState.dshPrep` shows it).
#[tauri::command]
fn prepare_dsh(app: tauri::State<'_, Arc<App>>) -> Result<(), String> {
    components::redo_dsh(app.inner().clone())
}

/// (3.5.1) 就緒檢查 → DSH 權限 → 開啟畫面擷取服務: `Ok("ok")` or `Ok("relogin")` (on at the next sign-in).
#[tauri::command]
async fn enable_capture_service(app: tauri::State<'_, Arc<App>>) -> Result<&'static str, String> {
    if !app.admin {
        return Err("需要管理員權限。".into());
    }
    perm::enable_capture_service().await
}

#[tauri::command]
fn dismiss_notices(app: tauri::State<'_, Arc<App>>) {
    app.dismiss_sticky_notices();
}

#[tauri::command]
fn exit_app(handle: tauri::AppHandle) {
    log::info!("customer closed the program");
    handle.exit(0);
}
