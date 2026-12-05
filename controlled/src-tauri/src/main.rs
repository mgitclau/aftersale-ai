//! 售後 AI 助手 — the controlled program (被控端) of the AfterSale remote-support system.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod agent;
mod api;
mod app;
mod components;
mod logging;
mod paths;
mod restore;
mod rustdesk;
mod server;
mod store;
mod sysinfo;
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
        if let Some(h) = win::open_process_wait(*ppid) {
            win::handle_signaled(&h, 20_000);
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
    let pid = win::current_pid();
    let Some(sid) = win::current_user_sid() else { return false };
    let Some(event) = win::create_event(&handoff_event(pid)) else { return false };
    let exe = match std::env::current_exe() {
        Ok(p) => p.to_string_lossy().to_string(),
        Err(_) => return false,
    };
    match win::shell_execute_runas(&exe, &format!("--elevated-from {pid}:{sid}")) {
        Ok(child) => matches!(win::wait_any(&[event.raw(), child.raw()], 30_000), Some(0)),
        Err(e) => {
            log::info!("elevation declined or failed (error {e}); continuing without admin");
            false
        }
    }
}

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

    let webview_dir = app.paths.webview.clone();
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
            exit_app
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

/// Removes per-connection OpenCode config dirs left behind by a crash.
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

/// Customer pressed 斷開: end the session, new password, restart RustDesk (drops every connection).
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
    if app.rd.lock().unwrap().phase == RdPhase::Error {
        app.rd_send(RdCmd::Restart);
    }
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
