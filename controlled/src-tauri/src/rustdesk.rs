//! RustDesk (portable 1.5.3, embedded in our exe) lifecycle on the customer side.
//!
//! One worker thread owns the process: it writes the config (only while RustDesk is stopped,
//! because RustDesk keeps its config in memory and rewrites the files), starts the portable exe,
//! waits for registration, reads the ID, hides the main window and restarts RustDesk if it exits.

use std::collections::VecDeque;
use std::io::Read;
use std::os::windows::io::AsRawHandle;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender};
use std::sync::Arc;
use std::time::{Duration, Instant};

use aftersale_core::rdconfig::{self, RootValue};
use aftersale_core::{rdpass, util};
use sha2::{Digest, Sha256};

use crate::app::{App, RdPhase};
use crate::paths::{same_path, write_atomic};
use crate::win;

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const CREATE_SUSPENDED: u32 = 0x0000_0004;
const FIREWALL_RULE: &str = "AfterSale-RustDesk";
/// BUG-4: shown (until dismissed) when we had to close the customer's own RustDesk.
const NOTICE_FOREIGN_STOPPED: &str = "偵測到電腦上原本開著 RustDesk，已暫時關閉它，才能讓售後客服連線。";
const NOTICE_SERVICE_STOPPED: &str = "偵測到電腦上安裝了 RustDesk 服務，已暫時停止它，才能讓售後客服連線（關閉本程式後會自動恢復）。";

static EMBEDDED: &[u8] = include_bytes!(env!("AS_RUSTDESK_EXE"));
const EMBEDDED_SHA256: &str = env!("AS_RUSTDESK_SHA256");
pub const RUSTDESK_VERSION: &str = env!("AS_RUSTDESK_VERSION");

pub enum RdCmd {
    /// (Re)write the config with the current password/server and (re)start RustDesk.
    Restart,
    /// Stop RustDesk for good (program exit). The sender is signalled when done.
    Shutdown(Sender<()>),
}

pub fn spawn(app: Arc<App>) -> Sender<RdCmd> {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::Builder::new()
        .name("rustdesk".into())
        .spawn(move || run(app, rx))
        .expect("spawn rustdesk thread");
    tx
}

struct Ctx {
    app: Arc<App>,
    main: Option<(u32, win::OwnedHandle)>,
    /// Kill-on-close Job holding the RustDesk processes we started: they die with us, even on a crash.
    job: Option<win::Job>,
    desired: bool,
    restarts: VecDeque<Instant>,
    stopped_service: bool,
    firewall_rule: bool,
    last_hide_check: Instant,
    /// The "we closed your RustDesk" notice is shown once per program run.
    foreign_notified: bool,
    service_notified: bool,
}

fn run(app: Arc<App>, rx: Receiver<RdCmd>) {
    let mut cx = Ctx {
        app,
        main: None,
        job: None,
        desired: false,
        restarts: VecDeque::new(),
        stopped_service: false,
        firewall_rule: false,
        last_hide_check: Instant::now(),
        foreign_notified: false,
        service_notified: false,
    };
    loop {
        match rx.recv_timeout(Duration::from_secs(1)) {
            Ok(RdCmd::Restart) => {
                cx.desired = true;
                restart(&mut cx);
            }
            Ok(RdCmd::Shutdown(ack)) => {
                shutdown(&mut cx);
                let _ = ack.send(());
                return;
            }
            Err(RecvTimeoutError::Timeout) => {
                if cx.desired {
                    monitor(&mut cx);
                }
            }
            Err(RecvTimeoutError::Disconnected) => {
                shutdown(&mut cx);
                return;
            }
        }
    }
}

fn set_status(app: &App, phase: RdPhase, message: Option<String>) {
    let mut s = app.rd.lock().unwrap();
    s.phase = phase;
    s.message = message;
}

fn restart(cx: &mut Ctx) {
    let app = cx.app.clone();
    // Restarting RustDesk ends every connection.
    app.rd.lock().unwrap().connections = false;
    set_status(&app, RdPhase::Starting, Some("正在啟動遠端連線元件…".into()));
    let shell = match ensure_shell(&app) {
        Ok(p) => p,
        Err(e) => {
            log::error!("embedded RustDesk: {e}");
            set_status(&app, RdPhase::Error, Some(format!("無法準備 RustDesk：{e}")));
            return;
        }
    };
    if let Err(msg) = clear_foreign(cx) {
        log::warn!("foreign RustDesk: {msg}");
        set_status(&app, RdPhase::Error, Some(msg));
        return;
    }
    cx.job = None;
    kill_ours(&app.paths.rd_inner_exe);
    cx.main = None;
    if let Err(e) = write_config(&app) {
        log::error!("writing RustDesk config: {e}");
        set_status(&app, RdPhase::Error, Some(format!("無法寫入 RustDesk 設定：{e}")));
        return;
    }
    if app.admin && !cx.firewall_rule {
        add_firewall_rule(&app.paths.rd_inner_exe);
        cx.firewall_rule = true;
    }
    log::info!("starting RustDesk {}", shell.display());
    let spawned = Command::new(&shell)
        .current_dir(shell.parent().unwrap_or(Path::new(".")))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_SUSPENDED)
        .spawn();
    let child = match spawned {
        Ok(c) => c,
        Err(e) => {
            set_status(&app, RdPhase::Error, Some(format!("無法啟動 RustDesk：{e}")));
            return;
        }
    };
    match win::Job::new() {
        Ok(job) => {
            if let Err(e) = job.assign(child.as_raw_handle()) {
                log::warn!("RustDesk not in job: {e}");
            }
            cx.job = Some(job);
        }
        Err(e) => log::warn!("job: {e}"),
    }
    win::resume_process(child.id());
    drop(child);
    // The portable shell unpacks to %LOCALAPPDATA%\rustdesk and starts the inner rustdesk.exe.
    let deadline = Instant::now() + Duration::from_secs(60);
    let main_pid = loop {
        if let Some(pid) = our_pids(&app.paths.rd_inner_exe).into_iter().next() {
            break Some(pid);
        }
        if Instant::now() > deadline {
            break None;
        }
        std::thread::sleep(Duration::from_millis(300));
    };
    let Some(main_pid) = main_pid else {
        set_status(&app, RdPhase::Error, Some("RustDesk 沒有啟動，請重新開啟本程式".into()));
        return;
    };
    match win::open_process_wait(main_pid) {
        Some(h) => cx.main = Some((main_pid, h)),
        None => log::warn!("cannot open RustDesk pid {main_pid}"),
    }
    let rendezvous = util::rendezvous_with_port(&app.server_settings().host);
    let toml_path = app.paths.rd_config.join("RustDesk.toml");
    let deadline = Instant::now() + Duration::from_secs(30);
    let mut registered = false;
    while Instant::now() < deadline {
        hide_main_window(main_pid);
        let text = std::fs::read_to_string(&toml_path).unwrap_or_default();
        if rdconfig::is_registered(&text, &rendezvous) {
            registered = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(300));
    }
    // The window usually appears within a second or two of start; keep hiding for a bit.
    for _ in 0..10 {
        if hide_main_window(main_pid) {
            break;
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    let id = get_id(&app.paths.rd_inner_exe);
    log::info!("RustDesk pid {main_pid} registered={registered} id={:?}", id);
    {
        let mut s = app.rd.lock().unwrap();
        if id.is_some() {
            s.id = id;
        }
        if registered {
            s.phase = RdPhase::Ready;
            s.message = None;
        } else {
            s.phase = RdPhase::Offline;
            s.message = Some("無法連線到 RustDesk 伺服器，請檢查網路（仍在重試）".into());
        }
        s.applied_password = Some(app.store.lock().unwrap().data.password.clone());
    }
}

fn monitor(cx: &mut Ctx) {
    let app = cx.app.clone();
    let alive = match &cx.main {
        Some((_, h)) => win::process_alive(h),
        None => false,
    };
    if !alive {
        let phase = app.rd.lock().unwrap().phase;
        if phase == RdPhase::Error {
            return; // waits for a new Restart command (e.g. customer re-opens / switches server)
        }
        let now = Instant::now();
        while cx.restarts.front().map(|t| now.duration_since(*t) > Duration::from_secs(600)).unwrap_or(false) {
            cx.restarts.pop_front();
        }
        if cx.restarts.len() >= 5 {
            set_status(&app, RdPhase::Error, Some("RustDesk 一再停止，請重新開啟本程式".into()));
            return;
        }
        log::warn!("RustDesk is not running; restarting");
        cx.restarts.push_back(now);
        restart(cx);
        return;
    }
    let main_pid = cx.main.as_ref().map(|m| m.0).unwrap_or(0);
    if cx.last_hide_check.elapsed() >= Duration::from_secs(2) {
        hide_main_window(main_pid);
        cx.last_hide_check = Instant::now();
    }
    // The connection window (`rustdesk.exe --cm`, a child of the main process) exists while someone is
    // connected. (When elevated, RustDesk also runs a SYSTEM "portable service" rustdesk.exe — not a child.)
    let others = win::list_processes()
        .into_iter()
        .filter(|p| p.parent == main_pid && is_rustdesk_name(&p.name))
        .count();
    let offline = {
        let mut s = app.rd.lock().unwrap();
        s.connections = others > 0;
        s.phase == RdPhase::Offline
    };
    if offline {
        let rendezvous = util::rendezvous_with_port(&app.server_settings().host);
        let text = std::fs::read_to_string(app.paths.rd_config.join("RustDesk.toml")).unwrap_or_default();
        if rdconfig::is_registered(&text, &rendezvous) {
            let id = get_id(&app.paths.rd_inner_exe);
            let mut s = app.rd.lock().unwrap();
            if id.is_some() {
                s.id = id;
            }
            s.phase = RdPhase::Ready;
            s.message = None;
        }
    }
}

fn shutdown(cx: &mut Ctx) {
    cx.job = None;
    kill_ours(&cx.app.paths.rd_inner_exe);
    cx.main = None;
    if cx.stopped_service {
        if let Some(svc) = win::Service::open("RustDesk", true) {
            let ok = svc.start();
            log::info!("restarted the customer's RustDesk service: {ok}");
        }
    }
    if cx.firewall_rule {
        delete_firewall_rule();
    }
}

/// Writes the embedded portable exe to `%LOCALAPPDATA%\AfterSale\rustdesk\` (verified by SHA256).
fn ensure_shell(app: &App) -> Result<PathBuf, String> {
    let path = app.paths.rustdesk.join(format!("rustdesk-{}-{}.exe", RUSTDESK_VERSION, app.arch.as_str()));
    if let Ok(meta) = std::fs::metadata(&path) {
        if meta.len() == EMBEDDED.len() as u64 {
            if let Ok(data) = std::fs::read(&path) {
                if hex_sha256(&data) == EMBEDDED_SHA256 {
                    return Ok(path);
                }
            }
        }
    }
    if hex_sha256(EMBEDDED) != EMBEDDED_SHA256 {
        return Err("內建的 RustDesk 校驗失敗".into());
    }
    write_atomic(&path, EMBEDDED).map_err(|e| e.to_string())?;
    Ok(path)
}

fn hex_sha256(data: &[u8]) -> String {
    let d = Sha256::digest(data);
    d.iter().map(|b| format!("{b:02x}")).collect()
}

fn is_rustdesk_name(name: &str) -> bool {
    name.eq_ignore_ascii_case("rustdesk.exe")
}

/// PIDs of `rustdesk.exe` processes running from our unpack location (oldest first).
fn our_pids(inner: &Path) -> Vec<u32> {
    win::list_processes()
        .into_iter()
        .filter(|p| is_rustdesk_name(&p.name))
        .filter(|p| win::process_path(p.pid).map(|path| same_path(&path, inner)).unwrap_or(false))
        .map(|p| p.pid)
        .collect()
}

fn kill_ours(inner: &Path) {
    for _ in 0..3 {
        let pids = our_pids(inner);
        if pids.is_empty() {
            return;
        }
        for pid in pids {
            win::kill_process(pid);
        }
        std::thread::sleep(Duration::from_millis(300));
    }
}

/// Stops an installed RustDesk service and any other RustDesk process: they would take over the
/// ID / server (the portable instance attaches to an installed service's IPC).
fn clear_foreign(cx: &mut Ctx) -> Result<(), String> {
    let app = cx.app.clone();
    if let Some(svc) = win::Service::open("RustDesk", app.admin) {
        if svc.is_running() {
            if !app.admin {
                return Err("這台電腦已安裝並執行 RustDesk 服務，會和本程式衝突。請在本程式圖示上按右鍵「以系統管理員身分執行」，或請電腦管理員先停止 RustDesk 服務。".into());
            }
            if svc.stop(Duration::from_secs(20)) {
                cx.stopped_service = true;
                log::info!("stopped the installed RustDesk service");
                if !cx.service_notified {
                    cx.service_notified = true;
                    app.add_sticky_notice(NOTICE_SERVICE_STOPPED);
                }
            } else {
                return Err("無法停止電腦上已安裝的 RustDesk 服務，請先手動停止它再重新開啟本程式。".into());
            }
        }
    }
    let mut stopped = 0;
    for p in win::list_processes().into_iter().filter(|p| is_rustdesk_name(&p.name)) {
        let path = win::process_path(p.pid);
        if path.as_deref().map(|x| same_path(x, &app.paths.rd_inner_exe)).unwrap_or(false) {
            continue; // ours (from a previous run) – restarted below
        }
        log::info!("stopping foreign RustDesk pid {} ({:?})", p.pid, path);
        if win::kill_process(p.pid) {
            stopped += 1;
        } else {
            return Err("偵測到另一個 RustDesk 正在執行，且無法自動關閉。請先關閉它（可在工作管理員中結束 RustDesk），再重新開啟本程式。".into());
        }
    }
    if stopped > 0 && !cx.foreign_notified {
        cx.foreign_notified = true;
        app.add_sticky_notice(NOTICE_FOREIGN_STOPPED);
    }
    Ok(())
}

fn read_or_empty(path: &Path) -> Result<String, String> {
    match std::fs::read_to_string(path) {
        Ok(s) => Ok(s),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(e) => Err(format!("{}: {e}", path.display())),
    }
}

fn write_merged(path: &Path, merged: rdconfig::Merged, original: &str) -> Result<(), String> {
    if !merged.parsed_ok && !original.trim().is_empty() {
        log::warn!("{} was not valid TOML; keeping a backup", path.display());
        let _ = std::fs::write(path.with_extension("toml.bak"), original);
    }
    write_atomic(path, merged.text.as_bytes()).map_err(|e| format!("{}: {e}", path.display()))
}

/// Merges our keys into RustDesk's config (RustDesk must not be running).
fn write_config(app: &App) -> Result<(), String> {
    let dir = &app.paths.rd_config;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let server = app.server_settings();
    let password = app.store.lock().unwrap().data.password.clone();
    let guid = win::machine_guid().ok_or("無法讀取 MachineGuid")?;

    let p2 = dir.join("RustDesk2.toml");
    let t2 = read_or_empty(&p2)?;
    write_merged(&p2, rdconfig::merge_options(&t2, &rdconfig::controlled_options(&server)), &t2)?;

    let pl = dir.join("RustDesk_local.toml");
    let tl = read_or_empty(&pl)?;
    write_merged(&pl, rdconfig::merge_options(&tl, &rdconfig::local_options()), &tl)?;

    let p1 = dir.join("RustDesk.toml");
    let t1 = read_or_empty(&p1)?;
    let salt = rdpass::new_salt();
    let storage = rdpass::encode_storage(&password, &salt, &guid);
    let merged = rdconfig::merge_root(
        &t1,
        &[
            ("password", RootValue::Str(storage)),
            ("salt", RootValue::Str(salt)),
            // RustDesk sets this back to true once it has registered with the (possibly new) server.
            ("key_confirmed", RootValue::Bool(false)),
        ],
    );
    write_merged(&p1, merged, &t1)?;

    // Read back and verify the password really authenticates.
    let back = std::fs::read_to_string(&p1).map_err(|e| e.to_string())?;
    let s = rdconfig::root_str(&back, "password").unwrap_or_default();
    let salt = rdconfig::root_str(&back, "salt").unwrap_or_default();
    if !rdpass::verify(&s, &salt, &guid, &password) {
        return Err("密碼寫入後校驗失敗".into());
    }
    log::info!("RustDesk config written (server {})", server.host);
    Ok(())
}

fn hide_main_window(main_pid: u32) -> bool {
    if main_pid == 0 {
        return false;
    }
    let mut found = false;
    for w in win::top_level_windows() {
        if w.pid == main_pid && w.class == "FLUTTER_RUNNER_WIN32_WINDOW" && w.title == "RustDesk" {
            found = true;
            if w.visible {
                win::hide_window(w.hwnd);
            }
        }
    }
    found
}

/// `rustdesk.exe --get-id` (asks the running instance over IPC; ~250 ms).
fn get_id(inner: &Path) -> Option<String> {
    let mut child = Command::new(inner)
        .arg("--get-id")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .ok()?;
    let mut out = child.stdout.take()?;
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut s = String::new();
        let _ = out.read_to_string(&mut s);
        let _ = tx.send(s);
    });
    let text = match rx.recv_timeout(Duration::from_secs(15)) {
        Ok(s) => s,
        Err(_) => {
            let _ = child.kill();
            return None;
        }
    };
    let _ = child.wait();
    text.lines()
        .rev()
        .map(str::trim)
        .find(|l| !l.is_empty() && l.len() <= 32 && l.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'))
        .map(String::from)
}

fn netsh(args: &[&str]) -> bool {
    Command::new(win::system_dir().join("netsh.exe"))
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

/// Pre-allows RustDesk in Windows Firewall (admin only) so the customer does not get the
/// "allow network access" dialog at the first connection. Removed again on exit.
fn add_firewall_rule(inner: &Path) {
    let name = format!("name={FIREWALL_RULE}");
    netsh(&["advfirewall", "firewall", "delete", "rule", name.as_str()]);
    let program = format!("program={}", inner.display());
    let ok = netsh(&[
        "advfirewall",
        "firewall",
        "add",
        "rule",
        name.as_str(),
        "dir=in",
        "action=allow",
        program.as_str(),
        "enable=yes",
        "profile=any",
    ]);
    log::info!("firewall rule added: {ok}");
}

fn delete_firewall_rule() {
    let name = format!("name={FIREWALL_RULE}");
    netsh(&["advfirewall", "firewall", "delete", "rule", name.as_str()]);
}
