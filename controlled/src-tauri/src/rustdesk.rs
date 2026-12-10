//! RustDesk lifecycle on the customer side. Since 3.3.0 we embed the **AfterSaleRD engine**: RustDesk 1.5.3
//! renamed and built without any UI (`mgitclau/rustdesk`, tag `1.5.3-as2`, feature `aftersale-headless`). Own
//! config dir `%APPDATA%\AfterSaleRD\config`, own IPC pipes, own process name `AfterSaleRD.exe`, own device ID,
//! and no window ever: the connection manager runs inside the engine without UI, so the customer only sees our
//! window. A RustDesk the customer already has (process, service, `%APPDATA%\RustDesk`) is never touched.
//!
//! One worker thread owns the engine: it writes the config (only while the engine is stopped, because RustDesk
//! keeps its config in memory and rewrites the files), starts `AfterSaleRD.exe --server`, and then talks to it
//! through its control pipe ([`aftersale_core::rdapi`]): ID, online state, connections, live password change and
//! disconnect. It restarts the engine if it exits.

use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Write};
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::AsRawHandle;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender};
use std::sync::Arc;
use std::time::{Duration, Instant};

use aftersale_core::rdapi::{self, Status};
use aftersale_core::rdconfig::{self, RootValue};
use aftersale_core::{perm, rdpass, util};
use sha2::{Digest, Sha256};

use crate::app::{App, RdPhase};
use crate::paths::{same_path, write_atomic};
use crate::win;

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const CREATE_SUSPENDED: u32 = 0x0000_0004;
const ERROR_PIPE_BUSY: i32 = 231;
const FIREWALL_RULE: &str = "AfterSaleRD";
/// (3.4.0) Longest the engine start waits for the deletion of the engine's firewall block rules.
const UNBLOCK_TIMEOUT: Duration = Duration::from_secs(40);
/// Rule name used up to 3.2.3 (only left behind by a crashed run of ours); deleted when we add the new one.
const FIREWALL_RULE_OLD: &str = "AfterSale-RustDesk";
/// Process name of the engine (also of its SYSTEM "portable service" when we run elevated).
const RD_EXE_NAME: &str = "AfterSaleRD.exe";
/// Files in `%APPDATA%\AfterSaleRD\config` (same formats as RustDesk.toml / RustDesk2.toml / RustDesk_local.toml).
const CFG_MAIN: &str = "AfterSaleRD.toml";
const CFG_OPTIONS: &str = "AfterSaleRD2.toml";
const CFG_LOCAL: &str = "AfterSaleRD_local.toml";
/// Ready → Offline only after the engine has reported "not registered" this long (one missed re-registration
/// is normal and recovers by itself).
const OFFLINE_AFTER: Duration = Duration::from_secs(20);
/// One control-pipe request (connect + answer).
const PIPE_TIMEOUT: Duration = Duration::from_secs(3);
/// The engine runs but its control pipe has not answered for this long: restart it.
const PIPE_SILENT_RESTART: Duration = Duration::from_secs(15);
/// `SECURITY_IDENTIFICATION`: the pipe server may identify us but never impersonate us (we may be elevated).
const SECURITY_IDENTIFICATION: u32 = 0x0001_0000;

/// The engine, brotli-compressed by build.rs; unpacked size and SHA256 of the unpacked exe.
static EMBEDDED_BR: &[u8] = include_bytes!(env!("AS_RUSTDESK_BR"));
const EMBEDDED_SIZE: &str = env!("AS_RUSTDESK_SIZE");
const EMBEDDED_SHA256: &str = env!("AS_RUSTDESK_SHA256");
pub const RUSTDESK_VERSION: &str = env!("AS_RUSTDESK_VERSION");

pub enum RdCmd {
    /// (Re)write the config with the current password/server and (re)start the engine.
    Restart,
    /// The stored password changed (customer pressed 斷開, or the 24 h rotation): apply it live and drop every
    /// connection. Falls back to [`RdCmd::Restart`] when the engine does not answer.
    Rotate,
    /// Stop the engine for good (program exit). The sender is signalled when done.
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
    /// Kill-on-close Job holding the engine: it dies with us, even on a crash.
    job: Option<win::Job>,
    desired: bool,
    restarts: VecDeque<Instant>,
    firewall_rule: bool,
    /// Control-pipe token of the running engine (new for every start).
    token: String,
    /// Since when the engine has been reporting "not registered" while we show 已就緒.
    offline_since: Option<Instant>,
    /// Since when the control pipe has not answered (None = it answers).
    pipe_silent_since: Option<Instant>,
}

fn run(app: Arc<App>, rx: Receiver<RdCmd>) {
    let mut cx = Ctx {
        app,
        main: None,
        job: None,
        desired: false,
        restarts: VecDeque::new(),
        firewall_rule: false,
        token: String::new(),
        offline_since: None,
        pipe_silent_since: None,
    };
    loop {
        match rx.recv_timeout(Duration::from_secs(1)) {
            Ok(RdCmd::Restart) => {
                cx.desired = true;
                restart(&mut cx);
            }
            Ok(RdCmd::Rotate) => {
                cx.desired = true;
                rotate(&mut cx);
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

const OFFLINE_MESSAGE: &str = "無法連線到 RustDesk 伺服器，請檢查網路（仍在重試）";

fn restart(cx: &mut Ctx) {
    let app = cx.app.clone();
    // Restarting the engine ends every connection.
    app.rd.lock().unwrap().connections = false;
    cx.offline_since = None;
    cx.pipe_silent_since = None;
    set_status(&app, RdPhase::Starting, Some("正在啟動遠端連線元件…".into()));
    // Only our own AfterSaleRD.exe (left over from a crashed run, or 3.2.4's). The customer's RustDesk is left alone.
    cx.job = None;
    kill_ours(&app);
    cx.main = None;
    remove_old_files(&app);
    let engine = match ensure_engine(&app) {
        Ok(p) => p,
        Err(e) => {
            log::error!("embedded RustDesk: {e}");
            set_status(&app, RdPhase::Error, Some(format!("無法準備 RustDesk：{e}")));
            return;
        }
    };
    if let Err(e) = write_config(&app) {
        log::error!("writing RustDesk config: {e}");
        set_status(&app, RdPhase::Error, Some(format!("無法寫入 RustDesk 設定：{e}")));
        return;
    }
    if app.admin && !cx.firewall_rule {
        add_firewall_rule(&engine);
        cx.firewall_rule = true;
    }
    cx.token = util::random_alnum(32);
    log::info!("starting RustDesk engine {} --server", engine.display());
    let spawned = Command::new(&engine)
        .arg("--server")
        .current_dir(engine.parent().unwrap_or(Path::new(".")))
        .env(rdapi::TOKEN_ENV, &cx.token)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED)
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
    let pid = child.id();
    win::resume_process(pid);
    drop(child);
    match win::open_process_wait(pid) {
        Some(h) => cx.main = Some((pid, h)),
        None => log::warn!("cannot open RustDesk pid {pid}"),
    }
    // Wait for the control pipe and the registration with the selected server.
    let host = util::rendezvous_with_port(&app.server_settings().host);
    let deadline = Instant::now() + Duration::from_secs(30);
    let mut registered = false;
    let mut answered = false;
    while Instant::now() < deadline {
        if !engine_alive(cx) {
            break;
        }
        if let Ok(st) = status(cx, &host) {
            answered = true;
            if let Some(id) = st.valid_id() {
                app.rd.lock().unwrap().id = Some(id);
            }
            if st.registered() {
                registered = true;
                break;
            }
        }
        std::thread::sleep(Duration::from_millis(300));
    }
    if !answered && engine_alive(cx) {
        log::warn!("RustDesk engine control pipe did not answer within 30 s");
    }
    let id = app.rd.lock().unwrap().id.clone();
    log::info!("RustDesk engine pid {pid} registered={registered} id={id:?}");
    {
        let mut s = app.rd.lock().unwrap();
        if registered {
            s.phase = RdPhase::Ready;
            s.message = None;
        } else {
            s.phase = RdPhase::Offline;
            s.message = Some(OFFLINE_MESSAGE.into());
        }
        s.applied_password = Some(app.store.lock().unwrap().data.password.clone());
    }
}

/// Applies the stored password through the control pipe and ends every connection, without restarting the
/// engine (no re-registration, the ID stays online).
fn rotate(cx: &mut Ctx) {
    let app = cx.app.clone();
    let password = app.store.lock().unwrap().data.password.clone();
    let usable = engine_alive(cx) && app.rd.lock().unwrap().phase != RdPhase::Error;
    if usable {
        let applied = call(cx, &rdapi::set_password_request(&cx.token, &password)).and_then(|l| rdapi::parse_response(&l));
        match applied {
            Ok(_) => {
                app.rd.lock().unwrap().applied_password = Some(password);
                match call(cx, &rdapi::disconnect_all_request(&cx.token)).and_then(|l| rdapi::parse_response(&l)) {
                    Ok(v) => {
                        log::info!("password applied live; connections closed: {}", v["closed"]);
                        wait_no_clients(cx);
                        return;
                    }
                    Err(e) => log::warn!("control pipe: disconnect_all failed ({e}); restarting the engine"),
                }
            }
            Err(e) => log::warn!("control pipe: set_password failed ({e}); restarting the engine"),
        }
    }
    restart(cx);
}

/// After disconnect_all: wait (≤ 3 s) until the engine lists no connection, so the next sample does not show the
/// closing connection again. Closes again what is still listed (a connection that logged in with the old password
/// just before the change reaches the list a moment later).
fn wait_no_clients(cx: &mut Ctx) {
    let host = util::rendezvous_with_port(&cx.app.server_settings().host);
    let deadline = Instant::now() + Duration::from_secs(3);
    let mut last_close = Instant::now();
    while Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(200));
        match status(cx, &host) {
            Ok(st) if st.clients.is_empty() => return,
            Ok(_) if last_close.elapsed() >= Duration::from_millis(600) => {
                let _ = call(cx, &rdapi::disconnect_all_request(&cx.token));
                last_close = Instant::now();
            }
            Ok(_) => {}
            Err(_) => return,
        }
    }
    log::warn!("connections still listed 3 s after disconnect_all");
}

fn engine_alive(cx: &Ctx) -> bool {
    match &cx.main {
        Some((_, h)) => win::process_alive(h),
        None => false,
    }
}

fn monitor(cx: &mut Ctx) {
    let app = cx.app.clone();
    if app.rd.lock().unwrap().phase == RdPhase::Error {
        return; // waits for a new Restart command (e.g. customer re-opens / switches server)
    }
    if !engine_alive(cx) {
        recover(cx, "RustDesk engine is not running");
        return;
    }
    let host = util::rendezvous_with_port(&app.server_settings().host);
    let st = match status(cx, &host) {
        Ok(st) => {
            if let Some(since) = cx.pipe_silent_since.take() {
                log::info!("control pipe answers again after {} ms", since.elapsed().as_millis());
            }
            st
        }
        Err(e) => {
            let since = *cx.pipe_silent_since.get_or_insert_with(|| {
                log::warn!("control pipe: {e}");
                Instant::now()
            });
            if since.elapsed() >= PIPE_SILENT_RESTART {
                recover(cx, &format!("control pipe silent for {} s ({e})", since.elapsed().as_secs()));
            }
            return;
        }
    };
    let connected = st.connected();
    let (was_connected, phase) = {
        let mut s = app.rd.lock().unwrap();
        let was = s.connections;
        s.connections = connected;
        if let Some(id) = st.valid_id() {
            s.id = Some(id);
        }
        (was, s.phase)
    };
    if connected && !was_connected {
        let who: Vec<String> = st.clients.iter().map(|c| format!("{}:{}", c.kind, c.peer_id)).collect();
        log::info!("remote connection started ({}); bringing our window to the front", who.join(", "));
        win::bring_to_front_by_title(crate::WINDOW_TITLE);
    } else if !connected && was_connected {
        log::info!("remote connections ended");
    }
    if st.registered() {
        cx.offline_since = None;
        if phase == RdPhase::Offline {
            log::info!("RustDesk engine registered");
            set_status(&app, RdPhase::Ready, None);
        }
    } else if phase == RdPhase::Ready {
        let since = *cx.offline_since.get_or_insert_with(Instant::now);
        if since.elapsed() >= OFFLINE_AFTER {
            log::warn!("RustDesk engine not registered for {} s", OFFLINE_AFTER.as_secs());
            set_status(&app, RdPhase::Offline, Some(OFFLINE_MESSAGE.into()));
            cx.offline_since = None;
        }
    }
}

/// Restarts the engine, at most 5 times in 10 minutes; then shows an error until the customer acts.
fn recover(cx: &mut Ctx, why: &str) {
    let now = Instant::now();
    while cx.restarts.front().map(|t| now.duration_since(*t) > Duration::from_secs(600)).unwrap_or(false) {
        cx.restarts.pop_front();
    }
    if cx.restarts.len() >= 5 {
        log::error!("{why}; giving up after 5 restarts in 10 min");
        cx.job = None;
        kill_ours(&cx.app);
        cx.main = None;
        cx.app.rd.lock().unwrap().connections = false;
        set_status(&cx.app, RdPhase::Error, Some("RustDesk 一再停止，請重新開啟本程式".into()));
        return;
    }
    log::warn!("{why}; restarting the engine");
    cx.restarts.push_back(now);
    restart(cx);
}

fn status(cx: &Ctx, host: &str) -> Result<Status, String> {
    rdapi::parse_status(&call(cx, &rdapi::status_request(&cx.token, host))?)
}

/// One request line → one answer line over the engine's control pipe. Refuses a pipe served by any other process
/// than our engine (a squatter would otherwise receive the token and the password). Runs on its own thread so a
/// hung engine cannot block us; a late answer is dropped (the thread ends when the engine is restarted).
fn call(cx: &Ctx, line: &str) -> Result<String, String> {
    let Some((pid, _)) = &cx.main else { return Err("engine not running".into()) };
    let pid = *pid;
    let line = format!("{line}\n");
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(call_blocking(pid, &line));
    });
    rx.recv_timeout(PIPE_TIMEOUT).unwrap_or_else(|_| Err("control pipe timeout".into()))
}

fn call_blocking(engine_pid: u32, line: &str) -> Result<String, String> {
    let mut last = String::from("control pipe busy");
    for _ in 0..10 {
        match std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .security_qos_flags(SECURITY_IDENTIFICATION)
            .open(rdapi::PIPE_NAME)
        {
            Ok(mut f) => {
                match win::pipe_server_pid(f.as_raw_handle() as _) {
                    Some(p) if p == engine_pid => {}
                    other => return Err(format!("control pipe served by pid {other:?}, not by our engine {engine_pid}")),
                }
                f.write_all(line.as_bytes()).map_err(|e| format!("write: {e}"))?;
                let mut answer = String::new();
                BufReader::new(f).read_line(&mut answer).map_err(|e| format!("read: {e}"))?;
                if answer.trim().is_empty() {
                    return Err("control pipe closed without answer".into());
                }
                return Ok(answer);
            }
            Err(e) if e.raw_os_error() == Some(ERROR_PIPE_BUSY) => {
                last = e.to_string();
                std::thread::sleep(Duration::from_millis(100));
            }
            Err(e) => return Err(e.to_string()),
        }
    }
    Err(last)
}

fn shutdown(cx: &mut Ctx) {
    cx.job = None;
    kill_ours(&cx.app);
    cx.main = None;
    if cx.firewall_rule {
        delete_firewall_rule();
    }
}

/// Unpacks the embedded engine to `%LOCALAPPDATA%\AfterSale\rustdesk\<version>\AfterSaleRD.exe` unless an identical
/// copy is already there (verified by SHA256 either way).
fn ensure_engine(app: &App) -> Result<PathBuf, String> {
    let path = app.paths.rd_engine.clone();
    let size: u64 = EMBEDDED_SIZE.parse().unwrap_or(0);
    if let Ok(meta) = std::fs::metadata(&path) {
        if meta.len() == size {
            if let Ok(data) = std::fs::read(&path) {
                if hex_sha256(&data) == EMBEDDED_SHA256 {
                    return Ok(path);
                }
            }
        }
    }
    let mut data = Vec::with_capacity(size as usize);
    let mut input: &[u8] = EMBEDDED_BR;
    brotli::BrotliDecompress(&mut input, &mut data).map_err(|e| format!("解壓失敗：{e}"))?;
    if hex_sha256(&data) != EMBEDDED_SHA256 {
        return Err("內建的 RustDesk 校驗失敗".into());
    }
    write_atomic(&path, &data).map_err(|e| e.to_string())?;
    log::info!("unpacked RustDesk engine {} ({} bytes)", path.display(), data.len());
    Ok(path)
}

/// Our own leftovers only: other engine versions and the portable shells of 3.2.x in `%LOCALAPPDATA%\AfterSale\rustdesk`,
/// and 3.2.4's unpacked Flutter build in `%LOCALAPPDATA%\aftersalerd` (about 80 MB).
fn remove_old_files(app: &App) {
    let keep = app.paths.rd_engine.parent().map(Path::to_path_buf).unwrap_or_default();
    if let Ok(entries) = std::fs::read_dir(&app.paths.rustdesk) {
        for e in entries.flatten() {
            let p = e.path();
            if same_path(&p, &keep) {
                continue;
            }
            let name = e.file_name().to_string_lossy().to_string();
            let res = if p.is_dir() { std::fs::remove_dir_all(&p) } else { std::fs::remove_file(&p) };
            match res {
                Ok(()) => log::info!("removed old embedded RustDesk {name}"),
                Err(err) => log::warn!("could not remove old embedded RustDesk {name}: {err}"),
            }
        }
    }
    if app.paths.rd_old_unpack.exists() {
        crate::paths::remove_dir_retry(&app.paths.rd_old_unpack);
        log::info!("removed 3.2.4's unpacked AfterSaleRD ({})", app.paths.rd_old_unpack.display());
    }
}

fn hex_sha256(data: &[u8]) -> String {
    let d = Sha256::digest(data);
    d.iter().map(|b| format!("{b:02x}")).collect()
}

fn is_rd_name(name: &str) -> bool {
    name.eq_ignore_ascii_case(RD_EXE_NAME)
}

/// `AfterSaleRD.exe` processes started from our folders: any engine version under `%LOCALAPPDATA%\AfterSale\rustdesk`
/// or 3.2.4's `%LOCALAPPDATA%\aftersalerd`.
fn our_pids(app: &App) -> Vec<u32> {
    let under = |path: &Path, dir: &Path| {
        let p = path.to_string_lossy().replace('/', "\\").to_lowercase();
        let d = format!("{}\\", dir.to_string_lossy().replace('/', "\\").trim_end_matches('\\').to_lowercase());
        p.starts_with(&d)
    };
    win::list_processes()
        .into_iter()
        .filter(|p| is_rd_name(&p.name))
        .filter(|p| {
            win::process_path(p.pid)
                .map(|path| under(&path, &app.paths.rustdesk) || under(&path, &app.paths.rd_old_unpack))
                .unwrap_or(false)
        })
        .map(|p| p.pid)
        .collect()
}

fn kill_ours(app: &App) {
    for _ in 0..3 {
        let pids = our_pids(app);
        if pids.is_empty() {
            return;
        }
        for pid in pids {
            win::kill_process(pid);
        }
        std::thread::sleep(Duration::from_millis(300));
    }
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

/// Merges our keys into our RustDesk's config `%APPDATA%\AfterSaleRD\config` (RustDesk must not be running).
fn write_config(app: &App) -> Result<(), String> {
    let dir = &app.paths.rd_config;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let server = app.server_settings();
    let password = app.store.lock().unwrap().data.password.clone();
    let guid = win::machine_guid().ok_or("無法讀取 MachineGuid")?;

    let p2 = dir.join(CFG_OPTIONS);
    let t2 = read_or_empty(&p2)?;
    write_merged(&p2, rdconfig::merge_options(&t2, &rdconfig::controlled_options(&server)), &t2)?;

    let pl = dir.join(CFG_LOCAL);
    let tl = read_or_empty(&pl)?;
    write_merged(&pl, rdconfig::merge_options(&tl, &rdconfig::local_options()), &tl)?;

    let p1 = dir.join(CFG_MAIN);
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

/// Pre-allows our AfterSaleRD.exe in Windows Firewall (admin only) so the customer does not get the
/// "allow network access" dialog at the first connection. Removed again on exit. (3.4.0) First deletes the engine's
/// inbound block rules: a block rule wins over any allow rule.
fn add_firewall_rule(inner: &Path) {
    unblock_engine(inner);
    let old = format!("name={FIREWALL_RULE_OLD}");
    netsh(&["advfirewall", "firewall", "delete", "rule", old.as_str()]);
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

/// (3.4.0, V3.3.2-需求) Runs as administrator once per program start, before the engine starts (also after the
/// elevated hand-over): deletes every inbound block rule of the local firewall policy whose program is our engine
/// (Windows records one when the customer cancels its "allow access?" prompt), whatever its name or profile. Other
/// programs' rules are never touched (`aftersale_core::perm::unblock_script`). Group-policy rules cannot be deleted
/// here; 權限檢查 then still shows 已封鎖 and tells the customer to contact IT.
fn unblock_engine(engine: &Path) {
    let exe = engine.to_string_lossy().to_string();
    let env = [(perm::ENGINE_ENV, exe.as_str())];
    let started = Instant::now();
    // Usually a few seconds (one COM pass over the rules); deleting through NetSecurity took 26 s on a slow ARM64
    // CI runner. Bounded so the engine start is never held up longer than that.
    let res = win::powershell_env_timeout(&perm::unblock_script(), &env, UNBLOCK_TIMEOUT);
    let ms = started.elapsed().as_millis();
    match res {
        Ok(out) => match perm::parse_unblock(&out) {
            Some((deleted, failed)) => {
                log::info!("firewall: deleted {deleted} inbound block rule(s) for the engine (failed {failed}) in {ms} ms")
            }
            None => log::warn!(
                "firewall: block rules not checked ({}) after {ms} ms",
                out.lines().map(str::trim).find(|l| l.starts_with("FWDEL:")).unwrap_or("no answer")
            ),
        },
        Err(e) => log::warn!("firewall: block-rule cleanup failed after {ms} ms: {e}"),
    }
}

fn delete_firewall_rule() {
    let name = format!("name={FIREWALL_RULE}");
    netsh(&["advfirewall", "firewall", "delete", "rule", name.as_str()]);
}
