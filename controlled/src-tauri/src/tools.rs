//! (3.4.0) Tools for the agent on the customer's PC (spec 3.4.0 §3–§4, contract §3):
//! - HWiNFO, sent by the staff through the tunnel (`PUT /__as/v1/tools/hwinfo`): streamed to a temp file, both
//!   SHA256 checked, only the exe for this PC's architecture is unpacked, next to the Pro key and our INI;
//! - the stress-test bundle (manifest `stressTools`), downloaded after `session/open` like the other components;
//! - cleanup on every session end and at program start/exit: `stress-cleanup.ps1`, HWiNFO processes started from
//!   our folder, its kernel driver, and the folder with the key (when the staff chose 斷開時刪除).
//!
//! The HWiNFO key is never logged and never written anywhere but `HWiNFO64_KEY.txt` in the target folder.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use aftersale_core::agentcfg::{AgentConfig, RulesEnv};
use aftersale_core::manifest::Arch;
use aftersale_core::tools::{self as ct, HWINFO_INI, HWINFO_INI_FILE, HWINFO_KEY_FILE, HWINFO_MARKER};
use aftersale_core::util;
use base64::Engine;
use http_body_util::BodyExt;
use hyper::body::Incoming;
use hyper::header::CONTENT_LENGTH;
use hyper::{HeaderMap, Request, Response, StatusCode};
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;
use tokio::sync::OwnedMutexGuard;

use crate::app::{App, CloseReason};
use crate::components;
use crate::paths::remove_dir_retry;
use crate::server::{json_resp, Body};
use crate::store::{now_ms, HwinfoRecord};
use crate::win;

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
/// `stress-cleanup.ps1` usually needs 3–5 s, but once took 40 s under full load (PowerShell itself starting slowly
/// while the PC was paging). Spec §4.4's 20 s is soft: it runs in the background and never blocks the UI or the
/// session end; whatever it did not finish, the next program start (which always runs it) does.
const STRESS_CLEANUP_TIMEOUT: Duration = Duration::from_secs(90);
/// At program exit only this long (the exit waits for it).
const STRESS_CLEANUP_EXIT_TIMEOUT: Duration = Duration::from_secs(20);
const HW_CLEANUP_TIMEOUT: Duration = Duration::from_secs(30);
/// (3.5.0) DSH's WorkRoot cleanup runs inside the agent stop (the session close waits for it).
const DSH_STRESS_CLEANUP_TIMEOUT: Duration = Duration::from_secs(45);
/// No data from the controller for this long: the upload is given up.
const UPLOAD_IDLE: Duration = Duration::from_secs(60);
/// An upload waits at most this long for a cleanup that is still running.
const UPLOAD_WAIT: Duration = Duration::from_secs(60);
const HWINFO_PROCESSES: [&str; 3] = ["HWiNFO64.exe", "HWiNFO_ARM64.exe", "HWiNFO32.exe"];
/// Staging folders next to the target (same volume, so the final step is a rename).
const NEW_SUFFIX: &str = ".as-new";
const OLD_SUFFIX: &str = ".as-old";

/// `Status.tools.hwinfo` (contract §3).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HwinfoStatus {
    /// none | receiving | ready | error
    pub state: &'static str,
    pub version: Option<String>,
    pub dir: Option<String>,
    pub exe: Option<String>,
    /// ISO time of the install.
    pub at: Option<String>,
    pub error: Option<String>,
    /// Deleted when the session ends.
    pub cleanup: bool,
    /// While `receiving`: bytes of the zip written to the temp file so far (the controller's own count only says
    /// what went into its local RustDesk port, which buffers), and the request's `Content-Length`. Otherwise null.
    pub received: Option<u64>,
    pub total: Option<u64>,
}

impl HwinfoStatus {
    fn none() -> HwinfoStatus {
        HwinfoStatus {
            state: "none",
            version: None,
            dir: None,
            exe: None,
            at: None,
            error: None,
            cleanup: true,
            received: None,
            total: None,
        }
    }
    fn from_record(r: &HwinfoRecord) -> HwinfoStatus {
        HwinfoStatus {
            state: "ready",
            version: r.version.clone(),
            dir: Some(r.dir.clone()),
            exe: r.exe.clone(),
            at: (r.at_ms > 0).then(|| util::iso_utc(r.at_ms)),
            error: None,
            cleanup: r.cleanup,
            received: None,
            total: None,
        }
    }
}

/// `Status.tools.stress` (contract §3).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StressStatus {
    /// none | downloading | ready | error
    pub state: &'static str,
    pub version: Option<String>,
    pub dir: Option<String>,
    pub progress: Option<f64>,
    pub error: Option<String>,
}

pub struct Tools {
    /// HWiNFO upload/install and every cleanup run one at a time (owned guards: an install finishing after the
    /// controller went away still holds it).
    op: Arc<tokio::sync::Mutex<()>>,
    /// One stress-tools download at a time (separate from the OpenCode/Windows-MCP lock: never delays the agent).
    stress_op: tokio::sync::Mutex<()>,
    hwinfo: Mutex<HwinfoStatus>,
    stress: Mutex<StressStatus>,
    /// A session ran since the last stress cleanup (program exit only cleans then).
    stress_dirty: AtomicBool,
}

impl Tools {
    pub fn new() -> Tools {
        Tools {
            op: Arc::new(tokio::sync::Mutex::new(())),
            stress_op: tokio::sync::Mutex::new(()),
            hwinfo: Mutex::new(HwinfoStatus::none()),
            stress: Mutex::new(StressStatus { state: "none", version: None, dir: None, progress: None, error: None }),
            stress_dirty: AtomicBool::new(false),
        }
    }

    pub fn status(&self) -> Value {
        json!({ "hwinfo": self.hwinfo.lock().unwrap().clone(), "stress": self.stress.lock().unwrap().clone() })
    }

    fn set_hw(&self, s: HwinfoStatus) {
        *self.hwinfo.lock().unwrap() = s;
    }

    fn set_stress(&self, state: &'static str, progress: Option<f64>, error: Option<String>, ready: Option<(String, PathBuf)>) {
        let mut s = self.stress.lock().unwrap();
        s.state = state;
        s.progress = progress;
        s.error = error;
        if let Some((v, d)) = ready {
            s.version = Some(v);
            s.dir = Some(d.display().to_string());
        }
    }
}

/// The PC's own architecture (HWiNFO loads a kernel driver: an x64 build under emulation on ARM64 would not work).
pub fn native_arch() -> Arch {
    Arch::from_name(win::native_arch())
}

fn expand(s: &str) -> Result<String, String> {
    ct::expand_env(s, |name| std::env::var(name).ok())
}

/// The agent's `%TEMP%` (agent.rs sets `TEMP` for OpenCode).
fn agent_temp(app: &App) -> PathBuf {
    app.paths.oc.join("tmp")
}

/// `stress-run.ps1 -WorkRoot` as written into AGENTS.md.
fn stress_work_root(app: &App) -> PathBuf {
    agent_temp(app).join(ct::STRESS_WORK_DIR)
}

/// (3.5.0) DSH's `TEMP` (agent.rs sets it; DSH gives every shell a private subfolder of it).
fn dsh_temp(app: &App) -> PathBuf {
    app.paths.dsh.join("tmp")
}

/// (3.5.0) `stress-run.ps1 -WorkRoot` in DSH mode (explicit in the rules, spec 3.5.0 §3.5).
fn dsh_stress_work_root(app: &App) -> PathBuf {
    dsh_temp(app).join(ct::STRESS_WORK_DIR)
}

/// Folders whose `HWiNFO*.sys` driver files are ours: the user's `%TEMP%` and the agents' (OpenCode, DSH).
fn temp_dirs(app: &App) -> Vec<String> {
    let mut v: Vec<String> = Vec::new();
    for d in [std::env::var("TEMP").ok().map(PathBuf::from), Some(agent_temp(app)), Some(dsh_temp(app))].into_iter().flatten() {
        let s = d.display().to_string();
        if !s.is_empty() && !v.iter().any(|x| x.eq_ignore_ascii_case(&s)) {
            v.push(s);
        }
    }
    v
}

/// Windows and Program Files: never a target for HWiNFO.
fn forbidden_roots() -> Vec<String> {
    let mut v: Vec<String> = ["SystemRoot", "windir", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"]
        .iter()
        .filter_map(|n| std::env::var(n).ok())
        .collect();
    if let Some(p) = win::system_dir().parent() {
        v.push(p.display().to_string());
    }
    v.extend([r"C:\Windows", r"C:\Program Files", r"C:\Program Files (x86)"].map(String::from));
    v
}

fn hex(d: &[u8]) -> String {
    d.iter().map(|b| format!("{b:02x}")).collect()
}

fn sibling(dir: &Path, suffix: &str) -> PathBuf {
    let name = dir.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    dir.with_file_name(format!("{name}{suffix}"))
}

/// The folder may be replaced (and later deleted) by us: it does not exist, is empty, or is one we installed.
/// Protects against a target like `Documents`, whose content a cleanup would otherwise delete.
/// Our staging folders next to the target (`<dest>.as-new` / `.as-old`) may only be removed when we created them.
fn staging_ok(dir: &Path) -> bool {
    std::fs::symlink_metadata(dir).is_err() || (dir.is_dir() && dir.join(HWINFO_MARKER).is_file())
}

fn replaceable(dir: &Path) -> Result<(), &'static str> {
    match std::fs::symlink_metadata(dir) {
        Err(_) => Ok(()),
        Ok(m) if m.file_type().is_symlink() => Err("目標位置是連結（捷徑），請換一個資料夾"),
        Ok(m) if !m.is_dir() => Err("目標位置是一個檔案，不是資料夾"),
        Ok(_) if dir.join(HWINFO_MARKER).is_file() => Ok(()),
        Ok(_) => match std::fs::read_dir(dir).map(|mut it| it.next().is_none()) {
            Ok(true) => Ok(()),
            Ok(false) => Err("目標資料夾已存在且裡面有其他檔案，請換一個新的資料夾"),
            Err(_) => Err("無法讀取目標資料夾"),
        },
    }
}

/// The HWiNFO folder an agent config stands for: `tools.hwinfoDir` (or the default) expanded and normalised; the
/// default when the configured one cannot be expanded.
fn effective_dir(raw: Option<&str>) -> String {
    let raw = raw.unwrap_or(ct::DEFAULT_HWINFO_DIR);
    expand(raw)
        .or_else(|_| expand(ct::DEFAULT_HWINFO_DIR))
        .map(|d| d.replace('/', "\\").trim_end_matches('\\').to_string())
        .unwrap_or_else(|_| raw.to_string())
}

/// (3.5.0) What DSH's system rules (persona) need: like OpenCode's, with DSH's `TEMP` and no Windows-MCP.
pub fn rules_env_dsh(app: &App, cfg: &AgentConfig) -> RulesEnv {
    RulesEnv { temp_dir: dsh_temp(app).display().to_string(), ..rules_env(app, cfg, false) }
}

/// What AGENTS.md and the OpenCode config need. The config's HWiNFO folder is authoritative: uploads while that
/// config is active must go there (`upload_hwinfo`), so the rules never point at another folder.
pub fn rules_env(app: &App, cfg: &AgentConfig, with_mcp: bool) -> RulesEnv {
    RulesEnv {
        admin: app.admin,
        with_mcp,
        hwinfo_dir: effective_dir(cfg.hwinfo_dir()),
        hwinfo_exe: ct::hwinfo_exe(native_arch()).to_string(),
        stress_dir: components::stress_dir(app).unwrap_or_else(|| app.paths.components.join("stress")).display().to_string(),
        temp_dir: agent_temp(app).display().to_string(),
    }
}

// ------------------------------------------------------------------ PUT /__as/v1/tools/hwinfo

fn err(status: StatusCode, code: &str, message: &str) -> Response<Body> {
    json_resp(status, &json!({ "error": code, "message": message }))
}

fn header<'a>(h: &'a HeaderMap, name: &str) -> Option<&'a str> {
    h.get(name)?.to_str().ok().map(str::trim)
}

struct Upload {
    dest: PathBuf,
    cleanup: bool,
    zip_sha: String,
    /// The Pro key file. Never logged.
    key: Vec<u8>,
}

/// Reads the X-AS-* headers. Error messages never contain header values (one of them is the key).
fn parse_upload(h: &HeaderMap) -> Result<Upload, Response<Body>> {
    let bad_dest = |m: &str| err(StatusCode::BAD_REQUEST, "bad_dest", m);
    let bad_key = |m: &str| err(StatusCode::BAD_REQUEST, "bad_key", m);
    let raw = header(h, "x-as-dest").filter(|s| !s.is_empty()).ok_or_else(|| bad_dest("缺少 HWiNFO 位置"))?;
    let decoded = ct::percent_decode(raw).ok_or_else(|| bad_dest("HWiNFO 位置的編碼不正確"))?;
    let expanded = expand(&decoded).map_err(|_| bad_dest("HWiNFO 位置裡有無法展開的環境變數"))?;
    let dest = ct::validate_dest(&expanded, &forbidden_roots()).map_err(bad_dest)?;
    let cleanup = header(h, "x-as-cleanup").map(|v| v != "0").unwrap_or(true);
    let zip_sha = header(h, "x-as-zip-sha256")
        .map(str::to_ascii_lowercase)
        .filter(|s| ct::is_sha256_hex(s))
        .ok_or_else(|| err(StatusCode::BAD_REQUEST, "bad_request", "缺少或不正確的 X-AS-Zip-Sha256"))?;
    let key_b64 = header(h, "x-as-key").filter(|s| !s.is_empty()).ok_or_else(|| bad_key("缺少金鑰檔"))?;
    if key_b64.len() > (ct::MAX_KEY_BYTES / 3 + 2) * 4 {
        return Err(bad_key("金鑰檔太大（上限 64 KB）"));
    }
    let key = base64::engine::general_purpose::STANDARD.decode(key_b64).map_err(|_| bad_key("金鑰檔的編碼不正確"))?;
    if key.is_empty() || key.len() > ct::MAX_KEY_BYTES {
        return Err(bad_key("金鑰檔是空的或太大（上限 64 KB）"));
    }
    let key_sha = header(h, "x-as-key-sha256")
        .map(str::to_ascii_lowercase)
        .filter(|s| ct::is_sha256_hex(s))
        .ok_or_else(|| bad_key("缺少或不正確的 X-AS-Key-Sha256"))?;
    if hex(&Sha256::digest(&key)) != key_sha {
        return Err(err(StatusCode::UNPROCESSABLE_ENTITY, "hash_mismatch", "金鑰檔的 SHA256 不符"));
    }
    Ok(Upload { dest: PathBuf::from(dest), cleanup, zip_sha, key })
}

/// While the zip streams in: deletes the partial file and reports the abort if the upload does not finish
/// (also when hyper drops the request because the controller disconnected).
struct Receiving {
    app: Arc<App>,
    part: Option<PathBuf>,
    prev: HwinfoStatus,
}

impl Receiving {
    fn fail(&mut self, status: StatusCode, code: &str, message: &str) -> Response<Body> {
        self.finish(Some(message));
        err(status, code, message)
    }
    fn finish(&mut self, message: Option<&str>) {
        if let Some(p) = self.part.take() {
            let _ = std::fs::remove_file(&p);
        }
        let mut s = self.prev.clone();
        s.received = None;
        s.total = None;
        if let Some(m) = message {
            if s.state != "ready" {
                s.state = "error";
            }
            s.error = Some(m.to_string());
        }
        self.app.tools.set_hw(s);
    }
}

impl Drop for Receiving {
    fn drop(&mut self) {
        if self.part.is_some() {
            log::warn!("HWiNFO upload aborted (connection closed)");
            self.finish(Some("傳送中斷"));
        }
    }
}

pub async fn upload_hwinfo(app: &Arc<App>, req: Request<Incoming>) -> Response<Body> {
    let up = match parse_upload(req.headers()) {
        Ok(u) => u,
        Err(r) => return r,
    };
    let declared = header(req.headers(), CONTENT_LENGTH.as_str()).and_then(|v| v.parse::<u64>().ok());
    if declared.is_some_and(|n| n > ct::MAX_ZIP_BYTES) {
        return err(StatusCode::PAYLOAD_TOO_LARGE, "body_too_large", "壓縮檔太大（上限 64 MB）");
    }
    if !app.session_active() {
        return err(StatusCode::CONFLICT, "no_session", "沒有進行中的連線");
    }
    // (3.4.0 review) With an agent config active, its HWiNFO folder is the only target: AGENTS.md and the
    // OpenCode policies name it. A different one means the staff changed 位置 after connecting.
    if let Some(raw) = app.agent.config_hwinfo_dir() {
        let configured = effective_dir(raw.as_deref());
        if !crate::paths::same_path(Path::new(&configured), &up.dest) {
            log::warn!("HWiNFO upload to {} refused: the agent config says {configured}", up.dest.display());
            return err(StatusCode::BAD_REQUEST, "bad_dest", "位置已變更，請重新連線後再傳送");
        }
    }
    if let Err(m) = replaceable(&up.dest) {
        return err(StatusCode::BAD_REQUEST, "bad_dest", m);
    }
    if !staging_ok(&sibling(&up.dest, NEW_SUFFIX)) || !staging_ok(&sibling(&up.dest, OLD_SUFFIX)) {
        return err(StatusCode::BAD_REQUEST, "bad_dest", "目標資料夾旁邊有同名的 .as-new / .as-old 資料夾，請換一個位置");
    }
    let op = match tokio::time::timeout(UPLOAD_WAIT, app.tools.op.clone().lock_owned()).await {
        Ok(g) => g,
        Err(_) => return err(StatusCode::CONFLICT, "busy", "正在清理上一次的工具，請稍後再傳"),
    };
    if !app.session_active() {
        return err(StatusCode::CONFLICT, "no_session", "沒有進行中的連線");
    }
    log::info!("HWiNFO upload to {} (cleanup={}, {:?} bytes)", up.dest.display(), up.cleanup, declared);
    let prev = app.tools.hwinfo.lock().unwrap().clone();
    {
        let mut s = prev.clone();
        s.state = "receiving";
        s.error = None;
        s.received = Some(0);
        s.total = declared;
        app.tools.set_hw(s);
    }
    let _ = std::fs::create_dir_all(&app.paths.downloads);
    let part = app.paths.downloads.join(format!("hwinfo-{}.zip.part", util::random_hex(4)));
    let mut rx = Receiving { app: app.clone(), part: Some(part.clone()), prev };
    let mut file = match tokio::fs::File::create(&part).await {
        Ok(f) => f,
        Err(e) => return rx.fail(StatusCode::INTERNAL_SERVER_ERROR, "install_failed", &format!("無法建立暫存檔：{e}")),
    };
    let started = Instant::now();
    let mut body = req.into_body();
    let mut hasher = Sha256::new();
    let mut total: u64 = 0;
    loop {
        let frame = match tokio::time::timeout(UPLOAD_IDLE, body.frame()).await {
            Err(_) => return rx.fail(StatusCode::BAD_REQUEST, "upload_aborted", "傳送逾時"),
            Ok(None) => break,
            Ok(Some(Err(e))) => {
                log::warn!("HWiNFO upload aborted after {total} bytes: {e}");
                return rx.fail(StatusCode::BAD_REQUEST, "upload_aborted", "傳送中斷");
            }
            Ok(Some(Ok(f))) => f,
        };
        if let Ok(data) = frame.into_data() {
            total += data.len() as u64;
            if total > ct::MAX_ZIP_BYTES {
                return rx.fail(StatusCode::PAYLOAD_TOO_LARGE, "body_too_large", "壓縮檔太大（上限 64 MB）");
            }
            hasher.update(&data);
            if let Err(e) = file.write_all(&data).await {
                return rx.fail(StatusCode::INTERNAL_SERVER_ERROR, "install_failed", &format!("寫入暫存檔失敗：{e}"));
            }
            app.tools.hwinfo.lock().unwrap().received = Some(total);
        }
        if !app.session_active() {
            return rx.fail(StatusCode::CONFLICT, "no_session", "連線已結束");
        }
    }
    if let Err(e) = file.flush().await {
        return rx.fail(StatusCode::INTERNAL_SERVER_ERROR, "install_failed", &format!("寫入暫存檔失敗：{e}"));
    }
    drop(file);
    log::info!("HWiNFO zip received: {total} bytes in {} ms", started.elapsed().as_millis());
    if hex(&hasher.finalize()) != up.zip_sha {
        return rx.fail(StatusCode::UNPROCESSABLE_ENTITY, "hash_mismatch", "壓縮檔的 SHA256 不符");
    }
    // From here on the install runs to its end even if the controller goes away.
    {
        let mut h = app.tools.hwinfo.lock().unwrap();
        h.received = None;
        h.total = None;
    }
    rx.part = None;
    let prev = rx.prev.clone();
    drop(rx);
    let app2 = app.clone();
    let done = tokio::task::spawn_blocking(move || install(&app2, op, &part, up, prev)).await;
    match done {
        Ok(Ok(r)) => json_resp(StatusCode::OK, &json!({ "ok": true, "version": r.version, "exe": r.exe, "dir": r.dir })),
        Ok(Err(e)) => err(e.status, e.code, &e.message),
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, "install_failed", &e.to_string()),
    }
}

struct Installed {
    version: Option<String>,
    exe: String,
    dir: String,
}

struct InstallError {
    status: StatusCode,
    code: &'static str,
    message: String,
}

fn install_err(status: StatusCode, code: &'static str, message: impl Into<String>) -> InstallError {
    InstallError { status, code, message: message.into() }
}

/// The install really there: the exe and the key exist.
fn complete(r: &HwinfoRecord) -> bool {
    r.exe.as_deref().is_some_and(|x| Path::new(x).is_file()) && Path::new(&r.dir).join(HWINFO_KEY_FILE).is_file()
}

/// Something of ours is still in or next to the folder (a later cleanup has to find it).
fn leftovers(dir: &Path) -> bool {
    [dir.to_path_buf(), sibling(dir, NEW_SUFFIX), sibling(dir, OLD_SUFFIX)].iter().any(|d| d.join(HWINFO_MARKER).is_file())
}

fn install(app: &App, _op: OwnedMutexGuard<()>, zip: &Path, up: Upload, prev: HwinfoStatus) -> Result<Installed, InstallError> {
    let prev_rec = app.store.lock().unwrap().data.hwinfo.clone();
    let res = install_inner(app, zip, &up);
    let _ = std::fs::remove_file(zip);
    match &res {
        Ok(r) => {
            log::info!("HWiNFO {} installed in {}", r.version.as_deref().unwrap_or("?"), r.dir);
            let rec = app.store.lock().unwrap().data.hwinfo.clone();
            if let Some(rec) = rec {
                app.tools.set_hw(HwinfoStatus::from_record(&rec));
                // (review) The session ended while we installed: its cleanup may already have run.
                if rec.cleanup && !app.session_active() {
                    log::info!("session ended during the HWiNFO install; removing it again");
                    remove_recorded(app);
                }
            }
        }
        Err(e) => {
            log::warn!("HWiNFO install failed: {} {}", e.code, e.message);
            let staging = sibling(&up.dest, NEW_SUFFIX);
            if staging.join(HWINFO_MARKER).is_file() {
                let _ = std::fs::remove_file(staging.join(HWINFO_KEY_FILE));
                remove_dir_retry(&staging);
            }
            // Keep the record of whatever install really exists; never forget one that still has leftovers.
            let mut st = app.store.lock().unwrap();
            let cur = st.data.hwinfo.clone();
            let keep = ct::keep_after_failure(cur.as_ref(), prev_rec.as_ref(), complete, |r: &HwinfoRecord| leftovers(Path::new(&r.dir)));
            let changed = keep.as_ref().map(|r| (&r.id, &r.dir)) != cur.as_ref().map(|r| (&r.id, &r.dir));
            st.data.hwinfo = keep.clone();
            if changed {
                st.save();
            }
            drop(st);
            let mut s = match keep.as_ref().filter(|r| complete(r)) {
                Some(r) => HwinfoStatus::from_record(r),
                None => {
                    let mut st = HwinfoStatus::none();
                    st.state = "error";
                    st.cleanup = prev.cleanup;
                    st
                }
            };
            s.error = Some(e.message.clone());
            app.tools.set_hw(s);
        }
    }
    res
}

fn install_inner(app: &App, zip_path: &Path, up: &Upload) -> Result<Installed, InstallError> {
    let fail = |m: String| install_err(StatusCode::INTERNAL_SERVER_ERROR, "install_failed", m);
    let bad_dest = |m: &str| install_err(StatusCode::BAD_REQUEST, "bad_dest", m);
    let exe_name = ct::hwinfo_exe(native_arch());
    // 1. the exe for this PC from the zip
    let f = std::fs::File::open(zip_path).map_err(|e| fail(e.to_string()))?;
    let mut ar = zip::ZipArchive::new(std::io::BufReader::new(f))
        .map_err(|_| install_err(StatusCode::UNPROCESSABLE_ENTITY, "bad_zip", "不是有效的 zip 壓縮檔"))?;
    let names: Vec<String> = (0..ar.len()).map(|i| ar.by_index_raw(i).map(|e| e.name().to_string()).unwrap_or_default()).collect();
    let idx = ct::pick_entry(&names, exe_name).ok_or_else(|| {
        install_err(StatusCode::UNPROCESSABLE_ENTITY, "no_exe_for_arch", format!("壓縮檔裡沒有這台電腦需要的 {exe_name}"))
    })?;
    let mut exe = Vec::new();
    {
        use std::io::Read;
        let entry = ar.by_index(idx).map_err(|_| install_err(StatusCode::UNPROCESSABLE_ENTITY, "bad_zip", "壓縮檔損壞"))?;
        entry
            .take(ct::MAX_ZIP_BYTES + 1)
            .read_to_end(&mut exe)
            .map_err(|_| install_err(StatusCode::UNPROCESSABLE_ENTITY, "bad_zip", "壓縮檔損壞，無法解出 HWiNFO"))?;
    }
    if exe.len() as u64 > ct::MAX_ZIP_BYTES || exe.len() < 2 || &exe[..2] != b"MZ" {
        return Err(install_err(StatusCode::UNPROCESSABLE_ENTITY, "bad_zip", format!("壓縮檔裡的 {exe_name} 不正確")));
    }
    let version = ct::pe_version(&exe);

    let dest = up.dest.clone();
    let dest_s = dest.display().to_string();
    let staging = sibling(&dest, NEW_SUFFIX);
    let old_dir = sibling(&dest, OLD_SUFFIX);
    replaceable(&dest).map_err(bad_dest)?;
    if !staging_ok(&staging) || !staging_ok(&old_dir) {
        return Err(bad_dest("目標資料夾旁邊有同名的 .as-new / .as-old 資料夾，請換一個位置"));
    }
    let exe_path = dest.join(exe_name);
    let new_record = |exe: Option<String>| HwinfoRecord {
        id: util::random_hex(8),
        dir: dest_s.clone(),
        exe,
        version: version.clone(),
        at_ms: now_ms(),
        cleanup: up.cleanup,
    };

    // 2. A previous install in another folder: removed first when it was to be deleted (its record stays if that
    //    fails). Then this folder is recorded before the key is written anywhere (a crash cannot leave the key
    //    behind unnoticed). Same folder: the old record stays until the new install is in place.
    let old = app.store.lock().unwrap().data.hwinfo.clone();
    let same = old.as_ref().is_some_and(|o| crate::paths::same_path(Path::new(&o.dir), &dest));
    if !same {
        if let Some(o) = old.as_ref().filter(|o| o.cleanup) {
            if !remove_install(app, Path::new(&o.dir)) {
                return Err(install_err(
                    StatusCode::CONFLICT,
                    "in_use",
                    "舊位置的 HWiNFO 仍在執行，無法刪除；請等它結束後再傳",
                ));
            }
        }
        let mut st = app.store.lock().unwrap();
        st.data.hwinfo = Some(new_record(None));
        st.save();
    }

    // 3. staging folder next to the target (marker first), then swap by renaming
    if staging.exists() {
        remove_dir_retry(&staging);
    }
    std::fs::create_dir_all(&staging).map_err(|e| fail(format!("無法建立資料夾：{e}")))?;
    let write = |name: &str, data: &[u8]| std::fs::write(staging.join(name), data).map_err(|e| fail(format!("寫入 {name} 失敗：{e}")));
    write(HWINFO_MARKER, b"AfterSale HWiNFO folder; deleted by the AfterSale program\r\n")?;
    write(exe_name, &exe)?;
    write(HWINFO_INI_FILE, HWINFO_INI.as_bytes())?;
    // ripgrep (OpenCode's grep / glob from a parent folder) skips what `.ignore` lists
    write(".ignore", format!("{HWINFO_KEY_FILE}\r\n").as_bytes())?;
    write(HWINFO_KEY_FILE, &up.key)?;
    let had_old = dest.exists();
    if had_old {
        if old_dir.exists() {
            remove_dir_retry(&old_dir);
        }
        if std::fs::rename(&dest, &old_dir).is_err() {
            return Err(install_err(StatusCode::CONFLICT, "in_use", "舊的 HWiNFO 正在執行或被佔用，無法取代；請等它結束後再傳"));
        }
    }
    if let Err(e) = std::fs::rename(&staging, &dest) {
        if had_old {
            let _ = std::fs::rename(&old_dir, &dest);
        }
        return Err(fail(format!("安裝失敗：{e}")));
    }
    if had_old {
        let _ = std::fs::remove_file(old_dir.join(HWINFO_KEY_FILE));
        remove_dir_retry(&old_dir);
    }
    {
        let mut st = app.store.lock().unwrap();
        st.data.hwinfo = Some(new_record(Some(exe_path.display().to_string())));
        st.save();
    }
    Ok(Installed { version, exe: exe_path.display().to_string(), dir: dest_s })
}

// ------------------------------------------------------------------ cleanup

fn hwinfo_pids_under(dir: &Path) -> Vec<u32> {
    let d = dir.display().to_string();
    win::list_processes()
        .into_iter()
        .filter(|p| HWINFO_PROCESSES.iter().any(|n| p.name.eq_ignore_ascii_case(n)))
        .filter(|p| win::process_path(p.pid).is_some_and(|path| ct::path_is_under(&path.display().to_string(), &d)))
        .map(|p| p.pid)
        .collect()
}

/// Removes an HWiNFO folder we installed: stops HWiNFO started from it, removes its kernel driver (administrator
/// only), deletes the key first, then the folder and our staging folders next to it. `true` = nothing left.
fn remove_install(app: &App, dir: &Path) -> bool {
    let pids = hwinfo_pids_under(dir);
    for pid in &pids {
        win::kill_process(*pid);
    }
    if !pids.is_empty() {
        std::thread::sleep(Duration::from_millis(1500));
    }
    let running = hwinfo_pids_under(dir).len();
    let d = dir.display().to_string();
    let temps = temp_dirs(app).join(";");
    let env = [(ct::ENV_HW_DIR, d.as_str()), (ct::ENV_HW_TEMPS, temps.as_str())];
    let drivers = match win::powershell_env_timeout(ct::hwinfo_cleanup_script(), &env, HW_CLEANUP_TIMEOUT) {
        Ok(out) => ct::parse_hwinfo_cleanup(&out),
        Err(e) => {
            log::warn!("HWiNFO driver cleanup: {e}");
            None
        }
    };
    let ours = dir.join(HWINFO_MARKER).is_file();
    let _ = std::fs::remove_file(dir.join(HWINFO_KEY_FILE));
    for s in [sibling(dir, NEW_SUFFIX), sibling(dir, OLD_SUFFIX)] {
        if s.join(HWINFO_MARKER).is_file() {
            let _ = std::fs::remove_file(s.join(HWINFO_KEY_FILE));
            remove_dir_retry(&s);
        }
    }
    if ours {
        remove_dir_retry(dir);
    } else {
        // Not created by us (should not happen): only what we put there.
        for f in [HWINFO_KEY_FILE, HWINFO_INI_FILE, "HWiNFO64.exe", "HWiNFO_ARM64.exe"] {
            let _ = std::fs::remove_file(dir.join(f));
        }
        let _ = std::fs::remove_dir(dir);
    }
    let gone = !dir.exists();
    log::info!(
        "HWiNFO cleanup of {d}: stopped {} process(es), {running} still running; drivers {}; folder removed={gone} key removed={}",
        pids.len(),
        drivers.map(|c| format!("removed {} left {} (admin={})", c.drivers_removed, c.drivers_left, c.admin)).unwrap_or_else(|| "unknown".into()),
        !dir.join(HWINFO_KEY_FILE).exists()
    );
    if !gone {
        // Typically HWiNFO still running elevated while we are not (it ends itself at -max_time).
        log::warn!("{d} could not be removed completely; trying again at the next start");
    }
    gone
}

/// Removes the recorded install if it is to be deleted. The record is dropped only when nothing is left; otherwise
/// the next start tries again. The caller holds the tools lock.
fn remove_recorded(app: &App) {
    let rec = app.store.lock().unwrap().data.hwinfo.clone();
    let Some(rec) = rec.filter(|r| r.cleanup) else { return };
    if remove_install(app, Path::new(&rec.dir)) {
        let mut st = app.store.lock().unwrap();
        st.data.hwinfo = None;
        st.save();
        drop(st);
        app.tools.set_hw(HwinfoStatus { cleanup: true, ..HwinfoStatus::none() });
    } else {
        let mut s = HwinfoStatus::from_record(&rec);
        s.state = "error";
        s.error = Some("HWiNFO 仍在執行，無法全部刪除；下次啟動本程式時會再刪除".into());
        app.tools.set_hw(s);
    }
}

/// A bundle with `stress-cleanup.ps1`: the current version, else any version left in `components\stress`.
fn stress_cleanup_dir(app: &App) -> Option<PathBuf> {
    if let Some((_, d)) = components::installed_stress(app) {
        return Some(d);
    }
    std::fs::read_dir(app.paths.components.join("stress"))
        .ok()?
        .flatten()
        .map(|e| e.path())
        .find(|p| p.join(ct::STRESS_CLEANUP).is_file() && !p.to_string_lossy().contains(".tmp"))
}

/// `stress-cleanup.ps1 -WorkRoot <agent TEMP>\AfterSaleStress -HwinfoDir <dir>` (the same WorkRoot AGENTS.md
/// passes to `stress-run.ps1`), hidden, killed after `limit`. (3.5.0) DSH's WorkRoot is cleaned by the agent itself
/// when DSH stops ([`stress_cleanup_dsh`]): it must run before DSH's TEMP is emptied.
async fn run_stress_cleanup(app: &Arc<App>, limit: Duration) {
    if run_stress_cleanup_for(app, stress_work_root(app), limit, true).await {
        app.tools.stress_dirty.store(false, Ordering::SeqCst);
    }
}

/// (3.5.0) `stress-cleanup.ps1 -WorkRoot <dsh\tmp>\AfterSaleStress` when that folder exists, at DSH stop and at
/// program start (`dshrun::stop_steps`): after the Job is closed (no test tool runs any more), before `tmp\` is
/// emptied (the script reads the run's record there: pids, bin folder, the TEMP HWiNFO used for its driver). Runs
/// also while a session is active: nothing else uses that WorkRoot while DSH is stopped. Serialised with HWiNFO
/// uploads/cleanups (waits ≤ 15 s for that lock).
pub async fn stress_cleanup_dsh(app: &Arc<App>) {
    let root = dsh_stress_work_root(app);
    if !root.exists() {
        return;
    }
    let _op = tokio::time::timeout(Duration::from_secs(15), app.tools.op.clone().lock_owned()).await.ok();
    if !run_stress_cleanup_for(app, root, DSH_STRESS_CLEANUP_TIMEOUT, false).await {
        log::warn!("DSH stress cleanup did not finish; DSH's TEMP is emptied anyway");
    }
}

/// One `stress-cleanup.ps1` run; `false` when it did not finish (stopped, timed out, could not start). `guard`:
/// skip it while a session is active and stop it when one opens (OpenCode's WorkRoot may be in use then).
async fn run_stress_cleanup_for(app: &Arc<App>, work_root: PathBuf, limit: Duration, guard: bool) -> bool {
    let Some(dir) = stress_cleanup_dir(app) else { return false };
    // (review) Never under a new session's feet: it may be running a stress test in the same WorkRoot. Skipped
    // leftovers are cleaned at that session's end or at the next start.
    if guard && app.session_active() {
        log::info!("stress cleanup skipped: a session is active");
        return false;
    }
    let script = dir.join(ct::STRESS_CLEANUP);
    let hw = {
        let rec = app.store.lock().unwrap().data.hwinfo.clone();
        rec.map(|r| r.dir).unwrap_or_else(|| expand(ct::DEFAULT_HWINFO_DIR).unwrap_or_default())
    };
    let started = Instant::now();
    let mut cmd = tokio::process::Command::new(win::system_dir().join(r"WindowsPowerShell\v1.0\powershell.exe"));
    cmd.args(["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"])
        .arg(&script)
        .arg("-WorkRoot")
        .arg(&work_root)
        .arg("-HwinfoDir")
        .arg(&hw)
        .current_dir(&dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .creation_flags(CREATE_NO_WINDOW)
        .kill_on_drop(true);
    let child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            log::warn!("stress-cleanup.ps1: {e}");
            return false;
        }
    };
    let wait = tokio::time::timeout(limit, child.wait_with_output());
    tokio::pin!(wait);
    let res = loop {
        tokio::select! {
            r = &mut wait => break r,
            _ = tokio::time::sleep(Duration::from_millis(500)) => {
                if guard && app.session_active() {
                    // dropping `wait` kills the script (kill_on_drop)
                    log::info!("stress cleanup stopped after {} ms: a new session started", started.elapsed().as_millis());
                    return false;
                }
            }
        }
    };
    match res {
        Ok(Ok(out)) => {
            let text: String = String::from_utf8_lossy(&out.stdout).lines().map(str::trim).filter(|l| !l.is_empty()).collect::<Vec<_>>().join(" | ");
            let text: String = text.chars().take(400).collect();
            log::info!("stress cleanup ({}): exit {:?} in {} ms: {text}", work_root.display(), out.status.code(), started.elapsed().as_millis());
        }
        Ok(Err(e)) => log::warn!("stress-cleanup.ps1: {e}"),
        Err(_) => {
            log::warn!("stress-cleanup.ps1 did not finish within {} s; stopped, runs again at the next start", limit.as_secs());
            return false;
        }
    }
    true
}

/// Every session end (staff 斷開, heartbeat timeout, customer 斷開; the agent is already stopped, so its Job has
/// ended the test tools): HWiNFO deleted when the staff chose so, then the stress cleanup. A reconnect of the same
/// controller (`Replaced`) keeps HWiNFO. Runs in the background (never delays the session end). What to remove is
/// decided only once the tools lock is held (an install finishing meanwhile is included), and nothing is removed
/// when a new session has started by then (its own end cleans up).
pub fn on_session_end(app: &Arc<App>, reason: CloseReason) {
    let app2 = app.clone();
    app.rt.spawn(async move {
        let op = app2.tools.op.clone().lock_owned().await;
        let op = if reason != CloseReason::Replaced && !app2.session_active() {
            let a = app2.clone();
            tokio::task::spawn_blocking(move || {
                // the key first (it stops HWiNFO from that folder too)
                remove_recorded(&a);
                op
            })
            .await
            .ok()
        } else {
            Some(op)
        };
        run_stress_cleanup(&app2, STRESS_CLEANUP_TIMEOUT).await;
        drop(op);
    });
}

/// A session opened: the stress tools may run, so clean up at exit too.
pub fn on_session_open(app: &App) {
    app.tools.stress_dirty.store(true, Ordering::SeqCst);
}

/// Program start: report what is installed, then remove what a crash or an earlier run left behind.
pub fn startup(app: &Arc<App>) {
    if let Some((v, d)) = components::installed_stress(app) {
        app.tools.set_stress("ready", None, None, Some((v, d)));
    }
    let rec = app.store.lock().unwrap().data.hwinfo.clone();
    if let Some(r) = rec.as_ref().filter(|r| !r.cleanup) {
        if r.exe.as_deref().is_some_and(|x| Path::new(x).is_file()) {
            app.tools.set_hw(HwinfoStatus::from_record(r));
        }
    }
    let app2 = app.clone();
    app.rt.spawn(async move {
        let op = app2.tools.op.clone().lock_owned().await;
        // partial uploads of a crashed run
        if let Ok(rd) = std::fs::read_dir(&app2.paths.downloads) {
            for e in rd.flatten() {
                let n = e.file_name().to_string_lossy().to_string();
                if n.starts_with("hwinfo-") && n.ends_with(".part") {
                    let _ = std::fs::remove_file(e.path());
                }
            }
        }
        run_stress_cleanup(&app2, STRESS_CLEANUP_TIMEOUT).await;
        let a = app2.clone();
        let _ = tokio::task::spawn_blocking(move || {
            let _op = op;
            let rec = a.store.lock().unwrap().data.hwinfo.clone();
            match rec {
                Some(r) if r.cleanup => {
                    log::info!("removing HWiNFO left from an earlier run: {}", r.dir);
                    remove_recorded(&a);
                }
                Some(r) => {
                    // Kept on purpose (留在客戶電腦); forget it once it is gone, drop staging leftovers.
                    for s in [sibling(Path::new(&r.dir), NEW_SUFFIX), sibling(Path::new(&r.dir), OLD_SUFFIX)] {
                        if s.join(HWINFO_MARKER).is_file() {
                            remove_dir_retry(&s);
                        }
                    }
                    if !r.exe.as_deref().is_some_and(|x| Path::new(x).is_file()) {
                        let mut st = a.store.lock().unwrap();
                        st.data.hwinfo = None;
                        st.save();
                    }
                }
                None => {}
            }
        })
        .await;
    });
}

/// Program exit (after the session was closed and the agent stopped).
pub async fn on_exit(app: &Arc<App>) {
    let op = match tokio::time::timeout(Duration::from_secs(10), app.tools.op.clone().lock_owned()).await {
        Ok(g) => Some(g),
        Err(_) => {
            log::warn!("tools still busy at exit; cleaning up anyway");
            None
        }
    };
    // The key first; the stress cleanup gets what is left of the exit budget (the next start runs it anyway).
    let a = app.clone();
    let op = tokio::task::spawn_blocking(move || {
        remove_recorded(&a);
        op
    })
    .await
    .ok()
    .flatten();
    if app.tools.stress_dirty.load(Ordering::SeqCst) {
        run_stress_cleanup(app, STRESS_CLEANUP_EXIT_TIMEOUT).await;
    }
    drop(op);
}

// ------------------------------------------------------------------ stress tools download

/// Downloads the stress-test bundle if it is missing (after `session/open`). Never blocks the agent; a failure is
/// only reported in `Status.tools.stress`.
pub async fn ensure_stress(app: &Arc<App>) {
    if app.manifest.stress_tools.is_none() {
        app.tools.set_stress("error", None, Some("這個版本沒有壓力測試工具".into()), None);
        return;
    }
    let _g = app.tools.stress_op.lock().await;
    if let Some(found) = components::installed_stress(app) {
        app.tools.set_stress("ready", None, None, Some(found));
        return;
    }
    let a = app.clone();
    let progress = move |state: &'static str, _detail: String, frac: Option<f64>| {
        if state == "downloading" {
            a.tools.set_stress("downloading", frac, None, None);
        }
    };
    let b = app.clone();
    let cancelled = move || !b.session_active();
    app.tools.set_stress("downloading", Some(0.0), None, None);
    match components::ensure_stress(app, &progress, &cancelled).await {
        Ok(dir) => {
            let v = app.manifest.stress_tools.as_ref().map(|s| s.version.clone()).unwrap_or_default();
            log::info!("stress tools {v} ready in {}", dir.display());
            app.tools.set_stress("ready", None, None, Some((v, dir)));
        }
        Err(e) if cancelled() => {
            log::info!("stress tools download stopped: {e}");
            app.tools.set_stress("none", None, None, None);
        }
        Err(e) => {
            log::warn!("stress tools: {e}");
            app.tools.set_stress("error", None, Some(e), None);
        }
    }
}
