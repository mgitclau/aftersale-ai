//! Agent (OpenCode `serve --stdio`) lifecycle: components → config → process in a kill-on-close
//! Job object → readiness → running; stop = interrupt sessions → close stdin → ≤5 s → close Job.

use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use aftersale_core::agentcfg::{self, AgentConfig, ConfigPaths, PROVIDER_ID};
use aftersale_core::util;
use serde::Serialize;
use serde_json::Value;
use tokio::io::AsyncBufReadExt;
use tokio::process::{ChildStdin, Command};
use tokio::sync::watch;

use crate::app::App;
use crate::components;
use crate::paths::remove_dir_retry;
use crate::win;

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const CREATE_SUSPENDED: u32 = 0x0000_0004;

#[derive(Debug, Clone, Serialize)]
pub struct AgentStatus {
    pub state: &'static str,
    pub detail: Option<String>,
    pub progress: Option<f64>,
    pub version: Option<String>,
    pub error: Option<String>,
}

/// Connection data of a running OpenCode server.
#[derive(Debug, Clone)]
pub struct RunInfo {
    pub port: u16,
    pub password: String,
    gen: u64,
}

struct Proc {
    stdin: Option<ChildStdin>,
    job: win::Job,
    exit_rx: watch::Receiver<bool>,
    conn_dir: PathBuf,
}

pub struct Agent {
    status: Mutex<AgentStatus>,
    config: Mutex<Option<AgentConfig>>,
    gen: AtomicU64,
    op: tokio::sync::Mutex<()>,
    running: Mutex<Option<RunInfo>>,
    proc: tokio::sync::Mutex<Option<Proc>>,
    pending_version: Mutex<Option<String>>,
    restarts: AtomicU32,
}

pub enum PairError {
    NotRunning(&'static str),
    Failed(String),
}

impl Agent {
    pub fn new() -> Agent {
        Agent {
            status: Mutex::new(AgentStatus { state: "waiting_config", detail: None, progress: None, version: None, error: None }),
            config: Mutex::new(None),
            gen: AtomicU64::new(0),
            op: tokio::sync::Mutex::new(()),
            running: Mutex::new(None),
            proc: tokio::sync::Mutex::new(None),
            pending_version: Mutex::new(None),
            restarts: AtomicU32::new(0),
        }
    }

    pub fn status(&self) -> AgentStatus {
        self.status.lock().unwrap().clone()
    }

    fn set(&self, state: &'static str, detail: Option<String>, progress: Option<f64>, error: Option<String>) {
        let mut s = self.status.lock().unwrap();
        s.state = state;
        s.detail = detail;
        s.progress = progress;
        s.error = error;
    }

    /// Status updates from outside a start (component prefetch / update download).
    pub fn set_external(&self, state: &'static str, detail: Option<String>, progress: Option<f64>) {
        self.set(state, detail, progress, None);
    }

    /// Back to `waiting_config` after a prefetch, unless a start took over meanwhile.
    pub fn reset_idle(&self) {
        if self.has_config() {
            return;
        }
        let mut s = self.status.lock().unwrap();
        if matches!(s.state, "downloading" | "installing") {
            s.state = "waiting_config";
            s.detail = None;
            s.progress = None;
        }
    }

    pub fn has_config(&self) -> bool {
        self.config.lock().unwrap().is_some()
    }

    /// (3.4.0) `Some(tools.hwinfoDir)` (unexpanded; inner `None` = default) while a config is stored.
    pub fn config_hwinfo_dir(&self) -> Option<Option<String>> {
        self.config.lock().unwrap().as_ref().map(|c| c.hwinfo_dir().map(str::to_string))
    }

    /// Forgets the model API config (and with it the API key).
    pub fn clear_config(&self) {
        *self.config.lock().unwrap() = None;
    }

    pub fn running_info(&self) -> Option<RunInfo> {
        self.running.lock().unwrap().clone()
    }

    /// Port of the running OpenCode server for the reverse proxy.
    pub fn proxy_port(&self) -> Option<u16> {
        self.running.lock().unwrap().as_ref().map(|r| r.port)
    }

    pub fn set_config(&self, app: &Arc<App>, cfg: AgentConfig) {
        *self.config.lock().unwrap() = Some(cfg);
        self.restarts.store(0, Ordering::SeqCst);
        self.restart(app);
    }

    pub fn set_pending_version(&self, v: String) {
        *self.pending_version.lock().unwrap() = Some(v);
    }

    /// (Re)starts the agent in the background with the stored config.
    pub fn restart(&self, app: &Arc<App>) {
        let g = self.gen.fetch_add(1, Ordering::SeqCst) + 1;
        let app2 = app.clone();
        app.rt.spawn(async move {
            app2.agent.run_start(&app2, g).await;
        });
    }

    /// Stops the agent (keeps the config).
    pub async fn stop(&self, app: &Arc<App>) {
        self.gen.fetch_add(1, Ordering::SeqCst);
        let _op = self.op.lock().await;
        self.stop_proc(app).await;
        let st = if self.has_config() { "stopped" } else { "waiting_config" };
        self.set(st, None, None, None);
    }

    fn is_current(&self, g: u64) -> bool {
        self.gen.load(Ordering::SeqCst) == g
    }

    async fn run_start(&self, app: &Arc<App>, g: u64) {
        let _op = self.op.lock().await;
        if !self.is_current(g) {
            return;
        }
        self.stop_proc(app).await;
        if !self.is_current(g) {
            return;
        }
        let stored = self.config.lock().unwrap().clone();
        let cfg = match stored {
            Some(c) => c,
            None => {
                self.set("waiting_config", None, None, None);
                return;
            }
        };
        match self.do_start(app, g, &cfg).await {
            Ok(()) => {}
            Err(_) if !self.is_current(g) => {}
            Err(e) => {
                log::error!("agent start failed: {e}");
                self.set("error", Some(e.clone()), None, Some(e));
            }
        }
    }

    async fn do_start(&self, app: &Arc<App>, g: u64, cfg: &AgentConfig) -> Result<(), String> {
        let cancelled = move || app.agent.gen.load(Ordering::SeqCst) != g;
        let progress = move |state: &'static str, detail: String, frac: Option<f64>| {
            if app.agent.gen.load(Ordering::SeqCst) == g {
                app.agent.set(state, Some(detail), frac, None);
            }
        };

        // 1. components
        let version = {
            let pending = self.pending_version.lock().unwrap().take();
            pending
                .or_else(|| components::installed_opencode(app))
                .or_else(|| {
                    let t = cfg.target_version.trim();
                    app.manifest.opencode_asset(t, app.arch).map(|_| t.to_string())
                })
                .unwrap_or_else(|| app.manifest.opencode.default.clone())
        };
        let exe = components::ensure_opencode(app, &version, &progress, &cancelled).await?;
        self.status.lock().unwrap().version = Some(version.clone());
        let mut note: Option<String> = None;
        let wmcp = match components::ensure_wmcp(app, &progress, &cancelled).await {
            Ok(d) => Some(d),
            Err(e) => {
                if cancelled() {
                    return Err(e);
                }
                log::warn!("windows-mcp unavailable: {e}");
                note = Some(format!("畫面操作組件不可用：{e}"));
                None
            }
        };
        if cancelled() {
            return Err("已取消".into());
        }

        // 2. per-connection config dir (deleted on stop)
        progress("starting", format!("啟動 Agent（OpenCode {version}）"), None);
        let oc = app.paths.oc.clone();
        for d in ["data", "cache", "state", "xdgcfg", "tmp", "work"] {
            std::fs::create_dir_all(oc.join(d)).map_err(|e| e.to_string())?;
        }
        let conn_dir = oc.join(format!("conn-{}", util::random_hex(4)));
        let cfg_dir = conn_dir.join("config");
        std::fs::create_dir_all(&cfg_dir).map_err(|e| e.to_string())?;
        let rules_env = crate::tools::rules_env(app, cfg, wmcp.is_some());
        let paths = ConfigPaths {
            powershell: win::system_dir().join(r"WindowsPowerShell\v1.0\powershell.exe").to_string_lossy().to_string(),
            wmcp_dir: wmcp.as_ref().map(|d| d.to_string_lossy().to_string()),
            hwinfo_dir: Some(rules_env.hwinfo_dir.clone()),
        };
        let conf = agentcfg::opencode_config(cfg, &paths);
        // The config is far larger than an environment variable can hold (danger list) → file.
        let conf_text = serde_json::to_string_pretty(&conf).map_err(|e| e.to_string())?;
        std::fs::write(cfg_dir.join("opencode.json"), conf_text).map_err(|e| e.to_string())?;
        std::fs::write(cfg_dir.join("AGENTS.md"), agentcfg::agents_md(cfg, &rules_env)).map_err(|e| e.to_string())?;
        if std::path::Path::new(r"C:\ProgramData\opencode").exists() {
            log::warn!("%ProgramData%\\opencode exists and overrides our OpenCode settings");
        }

        // 3. process
        let port = free_port()?;
        let password = util::random_hex(24);
        let port_s = port.to_string();
        let mut cmd = Command::new(&exe);
        cmd.args(["serve", "--stdio", "--hostname", "127.0.0.1", "--port", port_s.as_str()])
            .current_dir(oc.join("work"))
            .env_clear();
        for (k, v) in std::env::vars_os() {
            if keep_env(&k.to_string_lossy()) {
                cmd.env(k, v);
            }
        }
        cmd.env("OPENCODE_PASSWORD", &password)
            .env("OPENCODE_CONFIG_DIR", &cfg_dir)
            .env("OPENCODE_DISABLE_PROJECT_CONFIG", "1")
            .env("OPENCODE_DISABLE_CLAUDE_CODE", "1")
            .env("OPENCODE_DISABLE_MODELS_FETCH", "1")
            .env("OPENCODE_DISABLE_FREE_MODELS", "1")
            .env("OPENCODE_DISABLE_AUTOUPDATE", "1")
            .env("XDG_DATA_HOME", oc.join("data"))
            .env("XDG_CACHE_HOME", oc.join("cache"))
            .env("XDG_STATE_HOME", oc.join("state"))
            .env("XDG_CONFIG_HOME", oc.join("xdgcfg"))
            .env("TEMP", oc.join("tmp"))
            .env("TMP", oc.join("tmp"))
            .env("OC_MODEL_API_KEY", cfg.model.api_key.trim());
        let log_file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(app.paths.logs.join("opencode.log"))
            .map_err(|e| e.to_string())?;
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::from(log_file))
            .creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED)
            .kill_on_drop(false);
        let job = win::Job::new().map_err(|e| format!("無法建立 Job：{e}"))?;
        let mut child = cmd.spawn().map_err(|e| format!("無法啟動 OpenCode：{e}"))?;
        let pid = child.id().unwrap_or(0);
        match child.raw_handle() {
            Some(h) => {
                if let Err(e) = job.assign(h) {
                    let _ = child.start_kill();
                    return Err(format!("無法把 OpenCode 放進 Job：{e}"));
                }
            }
            None => return Err("OpenCode 立即結束".into()),
        }
        win::resume_process(pid);
        log::info!("OpenCode {version} pid {pid} port {port}");
        let stdin = child.stdin.take();
        let stdout = child.stdout.take().ok_or("no stdout")?;
        let (exit_tx, exit_rx) = watch::channel(false);
        {
            let app2 = app.clone();
            app.rt.spawn(async move {
                let st = child.wait().await;
                let _ = exit_tx.send(true);
                let code = st.ok().and_then(|s| s.code());
                app2.agent.on_exit(&app2, g, code);
            });
        }
        *self.proc.lock().await = Some(Proc { stdin, job, exit_rx: exit_rx.clone(), conn_dir });

        // 4. `{"url":"http://127.0.0.1:P"}` on stdout
        let mut lines = tokio::io::BufReader::new(stdout).lines();
        let first = match tokio::time::timeout(Duration::from_secs(90), lines.next_line()).await {
            Ok(Ok(Some(l))) => l,
            Ok(_) => return Err("OpenCode 啟動失敗（詳見 opencode.log）".into()),
            Err(_) => return Err("OpenCode 啟動逾時".into()),
        };
        log::info!("OpenCode stdout: {first}");
        app.rt.spawn(async move {
            while let Ok(Some(l)) = lines.next_line().await {
                log::info!("opencode: {l}");
            }
        });

        // 5. readiness: our provider is the default model
        progress("starting", "等待 Agent 就緒".into(), None);
        let base = format!("http://127.0.0.1:{port}");
        let deadline = Instant::now() + Duration::from_secs(90);
        loop {
            if cancelled() {
                return Err("已取消".into());
            }
            if *exit_rx.borrow() {
                return Err("OpenCode 啟動後立即結束（詳見 opencode.log）".into());
            }
            if let Some(v) = get_json(app, &format!("{base}/api/model/default"), &password).await {
                let pid = v.pointer("/data/providerID").or_else(|| v.get("providerID")).and_then(|x| x.as_str());
                if pid == Some(PROVIDER_ID) {
                    break;
                }
            }
            if Instant::now() > deadline {
                return Err("Agent 啟動逾時（模型設定沒有生效）".into());
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
        clear_saved_approvals(app, &base, &password).await;
        if cancelled() {
            return Err("已取消".into());
        }
        *self.running.lock().unwrap() = Some(RunInfo { port, password, gen: g });
        self.set("running", note, None, None);
        log::info!("agent running");
        Ok(())
    }

    fn on_exit(&self, app: &Arc<App>, g: u64, code: Option<i32>) {
        let was_running = {
            let mut r = self.running.lock().unwrap();
            if r.as_ref().map(|x| x.gen) == Some(g) {
                *r = None;
                true
            } else {
                false
            }
        };
        log::info!("OpenCode exited code={code:?} (unexpected={})", was_running && self.is_current(g));
        if !was_running || !self.is_current(g) {
            return;
        }
        let n = self.restarts.fetch_add(1, Ordering::SeqCst) + 1;
        if n <= 3 && self.has_config() {
            self.set("starting", Some("Agent 意外結束，正在重新啟動".into()), None, None);
            self.restart(app);
        } else {
            let msg = format!("Agent 意外結束（代碼 {}）", code.map(|c| c.to_string()).unwrap_or_else(|| "?".into()));
            self.set("error", Some(msg.clone()), None, Some(msg));
        }
    }

    async fn stop_proc(&self, app: &Arc<App>) {
        let info = self.running.lock().unwrap().take();
        let Some(mut proc) = self.proc.lock().await.take() else { return };
        self.set("stopping", Some("正在停止 Agent".into()), None, None);
        if let Some(info) = info {
            interrupt_sessions(app, &info).await;
        }
        drop(proc.stdin.take()); // --stdio: closing stdin = graceful exit (~0.3 s)
        let mut rx = proc.exit_rx.clone();
        let _ = tokio::time::timeout(Duration::from_secs(5), async move {
            while !*rx.borrow() {
                if rx.changed().await.is_err() {
                    break;
                }
            }
        })
        .await;
        drop(proc.job); // kills whatever is left (pty daemon, MCP server, shells)
        let dir = proc.conn_dir.clone();
        let _ = tokio::task::spawn_blocking(move || remove_dir_retry(&dir)).await;
        log::info!("agent stopped");
    }

    /// `POST /api/pair` on OpenCode → one-time login path for the controller's web view.
    pub async fn pair(&self, app: &Arc<App>) -> Result<String, PairError> {
        let info = match self.running_info() {
            Some(i) => i,
            None => return Err(PairError::NotRunning(self.status().state)),
        };
        let url = format!("http://127.0.0.1:{}/api/pair", info.port);
        let resp = app
            .local_http
            .post(url)
            .basic_auth("opencode", Some(&info.password))
            .header("content-type", "application/json")
            .body("{}")
            .send()
            .await
            .map_err(|e| PairError::Failed(e.to_string()))?;
        let status = resp.status();
        let body = resp.bytes().await.map_err(|e| PairError::Failed(e.to_string()))?;
        if !status.is_success() {
            return Err(PairError::Failed(format!("OpenCode {status}: {}", String::from_utf8_lossy(&body))));
        }
        let v: Value = serde_json::from_slice(&body).map_err(|e| PairError::Failed(e.to_string()))?;
        let code = v
            .get("code")
            .or_else(|| v.pointer("/data/code"))
            .and_then(|c| c.as_str())
            .ok_or_else(|| PairError::Failed(format!("unexpected pair response: {v}")))?;
        Ok(format!("/auth/connect/{code}"))
    }
}

/// Short status line for the customer's window (PRD 4.1: keep it minimal).
pub fn ui_line(s: &AgentStatus) -> Option<String> {
    match s.state {
        "downloading" => Some(match s.progress {
            Some(p) => format!("正在準備 AI 助手（{}%）", (p * 100.0).round() as i64),
            None => "正在準備 AI 助手…".into(),
        }),
        "installing" | "starting" => Some("正在準備 AI 助手…".into()),
        "running" => Some("AI 助手已啟動".into()),
        "error" => Some("AI 助手暫時無法使用".into()),
        _ => None,
    }
}

/// Environment passed to OpenCode: the customer's environment minus anything that could switch
/// the shell to bash, export telemetry, or activate other providers.
fn keep_env(name: &str) -> bool {
    let n = name.to_ascii_uppercase();
    !(n == "SHELL"
        || n.starts_with("OTEL_")
        || n.starts_with("OPENCODE_")
        || n.ends_with("_API_KEY")
        || n.ends_with("_BASE_URL")
        || n == "OPENAI_API_BASE"
        || n.starts_with("AWS_")
        || n == "TEMP"
        || n == "TMP"
        || n.starts_with("XDG_"))
}

fn free_port() -> Result<u16, String> {
    let l = std::net::TcpListener::bind(("127.0.0.1", 0)).map_err(|e| e.to_string())?;
    Ok(l.local_addr().map_err(|e| e.to_string())?.port())
}

async fn get_json(app: &App, url: &str, password: &str) -> Option<Value> {
    let resp = app
        .local_http
        .get(url)
        .basic_auth("opencode", Some(password))
        .timeout(Duration::from_secs(5))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    serde_json::from_slice(&resp.bytes().await.ok()?).ok()
}

fn collect_strings(v: &Value, prefix: &str, out: &mut Vec<String>) {
    match v {
        Value::String(s) if s.starts_with(prefix) => {
            if !out.contains(s) {
                out.push(s.clone());
            }
        }
        Value::Array(a) => a.iter().for_each(|x| collect_strings(x, prefix, out)),
        Value::Object(o) => o.values().for_each(|x| collect_strings(x, prefix, out)),
        _ => {}
    }
}

/// Interrupts every active OpenCode session (otherwise OpenCode resumes them on its next start).
async fn interrupt_sessions(app: &App, info: &RunInfo) {
    let base = format!("http://127.0.0.1:{}", info.port);
    let Some(v) = get_json(app, &format!("{base}/api/session/active"), &info.password).await else { return };
    let mut ids = Vec::new();
    collect_strings(&v, "ses_", &mut ids);
    for id in ids {
        let r = app
            .local_http
            .post(format!("{base}/api/session/{id}/interrupt"))
            .basic_auth("opencode", Some(&info.password))
            .timeout(Duration::from_secs(3))
            .send()
            .await;
        log::info!("interrupt {id}: {:?}", r.map(|x| x.status()));
    }
}

/// Removes "allow always" approvals saved in a previous session (they survive restarts).
async fn clear_saved_approvals(app: &App, base: &str, password: &str) {
    let Some(v) = get_json(app, &format!("{base}/api/permission/saved"), password).await else { return };
    let items = v.get("data").cloned().unwrap_or(v);
    let Some(arr) = items.as_array() else { return };
    for it in arr {
        if let Some(id) = it.get("id").and_then(|x| x.as_str()) {
            let r = app
                .local_http
                .delete(format!("{base}/api/permission/saved/{id}"))
                .basic_auth("opencode", Some(password))
                .send()
                .await;
            log::info!("removed saved approval {id}: {:?}", r.map(|x| x.status()));
        }
    }
}
