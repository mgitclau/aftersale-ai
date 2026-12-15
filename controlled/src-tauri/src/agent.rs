//! Agent lifecycle: components → config → process in a kill-on-close Job object → readiness → running.
//! - OpenCode (`serve --stdio`, unchanged from 3.4.0): stop = interrupt sessions → close stdin → ≤5 s → close Job.
//! - (3.5.0) DeepSeek Harness (`node bin.js web --patch <overlay>`): ready = the `dsh web: …?token=` line on
//!   stdout; we log in with that token ourselves (cookie for our own calls, and per `/agent/pair` a cookie for the
//!   controller's tunnel port, spec 3.5.0 §1.5); stop = `session/cancel` (≤3 s) → close Job → DSH cleanup (§3.6).
//!   The startup token is never logged.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use aftersale_core::agentcfg::{self, AgentConfig, AgentKind, ConfigPaths, PROVIDER_ID};
use aftersale_core::dshcfg::{self, DshPaths};
use aftersale_core::dshrun::{self, LoginCookie};
use aftersale_core::manifest::Arch;
use aftersale_core::util;
use serde::Serialize;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt};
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
    /// (3.5.0) `opencode` | `dsh`: agent of the stored config, else of the current prefetch, else null.
    pub kind: Option<&'static str>,
}

/// Connection data of a running agent server.
#[derive(Debug, Clone)]
pub struct RunInfo {
    pub port: u16,
    /// OpenCode's server password (empty for DSH).
    pub password: String,
    pub kind: AgentKind,
    /// (3.5.0) DSH: startup token and our own login cookie.
    dsh: Option<DshRun>,
    gen: u64,
}

/// Secrets of a running DSH: never printed (Debug redacts).
#[derive(Clone)]
struct DshRun {
    token: String,
    /// `dsh-auth-…=v1.…` for `127.0.0.1:<DSH port>` (our own RPC calls).
    cookie: String,
}

impl std::fmt::Debug for DshRun {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("DshRun(<redacted>)")
    }
}

struct Proc {
    stdin: Option<ChildStdin>,
    job: win::Job,
    exit_rx: watch::Receiver<bool>,
    conn_dir: PathBuf,
    kind: AgentKind,
}

pub struct Agent {
    status: Mutex<AgentStatus>,
    config: Mutex<Option<AgentConfig>>,
    gen: AtomicU64,
    op: tokio::sync::Mutex<()>,
    running: Mutex<Option<RunInfo>>,
    proc: tokio::sync::Mutex<Option<Proc>>,
    /// Version chosen by `/agent/update`, for that agent.
    pending_version: Mutex<Option<(AgentKind, String)>>,
    restarts: AtomicU32,
    /// (3.5.0) Agent the components were prefetched for after `session/open` (until a config arrives).
    prefetch_kind: Mutex<Option<AgentKind>>,
}

pub enum PairError {
    NotRunning(&'static str),
    Failed(String),
    /// (3.5.0) DSH: the `Host` of `/agent/pair` is not `127.0.0.1:<port>`.
    BadHost,
}

impl Agent {
    pub fn new() -> Agent {
        Agent {
            status: Mutex::new(AgentStatus { state: "waiting_config", detail: None, progress: None, version: None, error: None, kind: None }),
            config: Mutex::new(None),
            gen: AtomicU64::new(0),
            op: tokio::sync::Mutex::new(()),
            running: Mutex::new(None),
            proc: tokio::sync::Mutex::new(None),
            pending_version: Mutex::new(None),
            restarts: AtomicU32::new(0),
            prefetch_kind: Mutex::new(None),
        }
    }

    pub fn status(&self) -> AgentStatus {
        let mut s = self.status.lock().unwrap().clone();
        s.kind = self.kind().map(AgentKind::as_str);
        s
    }

    /// (3.5.0) Agent of the stored config, else of the current prefetch.
    pub fn kind(&self) -> Option<AgentKind> {
        let cfg = self.config.lock().unwrap().as_ref().map(|c| c.kind());
        cfg.or(*self.prefetch_kind.lock().unwrap())
    }

    /// (3.5.0) Agent of the stored config, if any.
    pub fn config_kind(&self) -> Option<AgentKind> {
        self.config.lock().unwrap().as_ref().map(|c| c.kind())
    }

    /// (3.5.0) `session/open` prefetches the components of this agent.
    pub fn set_prefetch_kind(&self, kind: Option<AgentKind>) {
        *self.prefetch_kind.lock().unwrap() = kind;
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
        *self.prefetch_kind.lock().unwrap() = None;
    }

    pub fn running_info(&self) -> Option<RunInfo> {
        self.running.lock().unwrap().clone()
    }

    /// Port of the running agent server (OpenCode or DSH) for the reverse proxy.
    pub fn proxy_port(&self) -> Option<u16> {
        self.running.lock().unwrap().as_ref().map(|r| r.port)
    }

    pub fn set_config(&self, app: &Arc<App>, cfg: AgentConfig) {
        *self.config.lock().unwrap() = Some(cfg);
        self.restarts.store(0, Ordering::SeqCst);
        self.restart(app);
    }

    pub fn set_pending_version(&self, kind: AgentKind, v: String) {
        *self.pending_version.lock().unwrap() = Some((kind, v));
    }

    /// The `/agent/update` version if it is for this agent (otherwise it stays for that agent's next start).
    fn take_pending(&self, kind: AgentKind) -> Option<String> {
        let mut g = self.pending_version.lock().unwrap();
        if g.as_ref().is_some_and(|(k, _)| *k == kind) {
            g.take().map(|(_, v)| v)
        } else {
            None
        }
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
        // the version of the agent that runs (Status falls back to the installed one of the config's agent)
        self.status.lock().unwrap().version = None;
        match cfg.kind() {
            AgentKind::Opencode => self.start_opencode(app, g, cfg).await,
            AgentKind::Dsh => self.start_dsh(app, g, cfg).await,
        }
    }

    async fn start_opencode(&self, app: &Arc<App>, g: u64, cfg: &AgentConfig) -> Result<(), String> {
        let cancelled = move || app.agent.gen.load(Ordering::SeqCst) != g;
        let progress = move |state: &'static str, detail: String, frac: Option<f64>| {
            if app.agent.gen.load(Ordering::SeqCst) == g {
                app.agent.set(state, Some(detail), frac, None);
            }
        };

        // 1. components
        let version = {
            let pending = self.take_pending(AgentKind::Opencode);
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
        *self.proc.lock().await = Some(Proc { stdin, job, exit_rx: exit_rx.clone(), conn_dir, kind: AgentKind::Opencode });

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
        *self.running.lock().unwrap() = Some(RunInfo { port, password, kind: AgentKind::Opencode, dsh: None, gen: g });
        self.set("running", note, None, None);
        log::info!("agent running");
        Ok(())
    }

    /// (3.5.0) DeepSeek Harness: bundle → `dsh\conn-<rand>\{aftersale.patch.yml, aftersale-guard.mjs}` → `node bin.js
    /// web` in our Job → readiness line → our own login → `models/catalog` default must be our route.
    async fn start_dsh(&self, app: &Arc<App>, g: u64, cfg: &AgentConfig) -> Result<(), String> {
        let cancelled = move || app.agent.gen.load(Ordering::SeqCst) != g;
        let progress = move |state: &'static str, detail: String, frac: Option<f64>| {
            if app.agent.gen.load(Ordering::SeqCst) == g {
                app.agent.set(state, Some(detail), frac, None);
            }
        };

        // 1. bundle
        let version = self
            .take_pending(AgentKind::Dsh)
            .or_else(|| components::installed_dsh(app).map(|x| x.0))
            .or_else(|| {
                let t = cfg.target_version.trim();
                app.manifest.dsh_asset(t, app.arch).map(|_| t.to_string())
            })
            .or_else(|| app.manifest.dsh_default().map(str::to_string))
            .ok_or(components::DSH_NOT_RELEASED)?;
        let comp = components::ensure_dsh(app, &version, &progress, &cancelled).await?;
        self.status.lock().unwrap().version = Some(version.clone());
        if cancelled() {
            return Err("已取消".into());
        }

        // 2. folders, home cleanup, per-connection overlay + guard plugin (deleted on stop)
        progress("starting", "啟動 DSH…".into(), None);
        let dirs = DshDirs::new(&app.paths.dsh);
        let conn_dir = dirs.root.join(format!("conn-{}", util::random_hex(4)));
        {
            let (d, c) = (dirs.clone(), conn_dir.clone());
            tokio::task::spawn_blocking(move || d.prepare(&c)).await.map_err(|e| e.to_string())??;
        }
        let rules_env = crate::tools::rules_env_dsh(app, cfg);
        let paths = DshPaths {
            powershell: win::system_dir().join(r"WindowsPowerShell\v1.0\powershell.exe").to_string_lossy().to_string(),
            docs_dir: dirs.docs.to_string_lossy().to_string(),
            workspace: dirs.workspace().to_string_lossy().to_string(),
            guard_plugin: conn_dir.join(dshcfg::GUARD_FILE).to_string_lossy().to_string(),
            hwinfo_dir: rules_env.hwinfo_dir.clone(),
            // npm ships only the x64 helper; ARM64-native Node must be told where it is (it runs emulated)
            cua_helper: (app.arch == Arch::Arm64).then(|| comp.join(dshcfg::CUA_HELPER_REL).to_string_lossy().to_string()),
        };
        if let Some(f) = cfg.model.thinking_format() {
            if dshcfg::thinking_format(cfg).is_none() {
                log::warn!("thinkingFormat {f:?} is not known to DSH {version}; left out");
            }
        }
        let overlay = conn_dir.join(dshcfg::OVERLAY_FILE);
        std::fs::write(conn_dir.join(dshcfg::GUARD_FILE), dshcfg::GUARD_PLUGIN).map_err(|e| e.to_string())?;
        std::fs::write(&overlay, dshcfg::overlay_yaml(cfg, &paths, &agentcfg::dsh_persona(cfg, &rules_env))).map_err(|e| e.to_string())?;

        // 3. process
        let port = free_port()?;
        let port_s = port.to_string();
        let mut cmd = Command::new(comp.join(dshcfg::NODE_REL));
        cmd.arg(comp.join(dshcfg::DSH_BIN_REL))
            .args(["web", "--patch"])
            .arg(&overlay)
            .args(["--no-open", "--host", "127.0.0.1", "--port", port_s.as_str()])
            .current_dir(&dirs.work)
            .env_clear();
        for (k, v) in std::env::vars_os() {
            if dshrun::keep_env(&k.to_string_lossy()) {
                cmd.env(k, v);
            }
        }
        cmd.env("DSH_HOME", &dirs.home)
            .env("DSH_AGENTS_HOME", &dirs.agents)
            .env("TEMP", &dirs.tmp)
            .env("TMP", &dirs.tmp)
            .env("NARB_NATIVE_CACHE_DIR", &dirs.narb)
            .env("DSH_TELEMETRY_DISABLED", "1")
            .env("DSH_TELEMETRY_MODE", "DISABLED")
            .env(dshcfg::API_KEY_ENV, cfg.model.api_key.trim());
        let log_path = app.paths.logs.join("dsh.log");
        if std::fs::metadata(&log_path).map(|m| m.len() > 5 * 1024 * 1024).unwrap_or(false) {
            let _ = std::fs::rename(&log_path, app.paths.logs.join("dsh.old.log"));
        }
        let mut log_file = std::fs::OpenOptions::new().create(true).append(true).open(&log_path).map_err(|e| e.to_string())?;
        {
            use std::io::Write as _;
            let _ = writeln!(log_file, "---- {} DSH {version} port {port} (stderr follows)", util::iso_utc(crate::store::now_ms()));
        }
        cmd.stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::from(log_file))
            .creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED)
            .kill_on_drop(false);
        let job = win::Job::new().map_err(|e| format!("無法建立 Job：{e}"))?;
        let started = Instant::now();
        let mut child = cmd.spawn().map_err(|e| format!("無法啟動 DSH：{e}"))?;
        let pid = child.id().unwrap_or(0);
        match child.raw_handle() {
            Some(h) => {
                if let Err(e) = job.assign(h) {
                    let _ = child.start_kill();
                    return Err(format!("無法把 DSH 放進 Job：{e}"));
                }
            }
            None => return Err("DSH 立即結束".into()),
        }
        win::resume_process(pid);
        log::info!("DSH {version} pid {pid} port {port}");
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
        *self.proc.lock().await = Some(Proc { stdin: None, job, exit_rx: exit_rx.clone(), conn_dir, kind: AgentKind::Dsh });

        // 4. `dsh web: http://127.0.0.1:A/?token=<t>` (x64 under emulation needs ~15 s, the first start longer)
        let mut lines = tokio::io::BufReader::new(stdout).lines();
        let deadline = Instant::now() + Duration::from_secs(120);
        let (ready_port, token) = loop {
            if cancelled() {
                return Err("已取消".into());
            }
            if Instant::now() >= deadline {
                return Err("DSH 啟動逾時".into());
            }
            // short slices so a newer config or a stop does not wait for the whole start (next_line is cancel-safe)
            match tokio::time::timeout(Duration::from_millis(500), lines.next_line()).await {
                Ok(Ok(Some(l))) => match dshrun::parse_ready_line(&l) {
                    Some(x) => break x,
                    None => log::info!("dsh: {}", dshrun::redact(&l)),
                },
                Ok(_) => return Err("DSH 啟動失敗（詳見 dsh.log）".into()),
                Err(_) => {}
            }
        };
        log::info!("dsh ready on port {ready_port} in {} ms", started.elapsed().as_millis());
        if ready_port != port {
            log::warn!("DSH listens on {ready_port}, asked for {port}");
        }
        let port = ready_port;
        app.rt.spawn(async move {
            while let Ok(Some(l)) = lines.next_line().await {
                log::info!("dsh: {}", dshrun::redact(&l));
            }
        });

        // 5. our own login (cookie for 127.0.0.1:A) + the default model must be our route
        let mut last = String::new();
        let mut ok = None;
        for _ in 0..20 {
            if cancelled() {
                return Err("已取消".into());
            }
            if *exit_rx.borrow() {
                return Err("DSH 啟動後立即結束（詳見 dsh.log）".into());
            }
            match dsh_login(port, &token, port).await {
                Ok(c) => match dsh_rpc(app, port, &c.header(), "models/catalog", json!({})).await {
                    Ok(v) => {
                        let provider = dshrun::catalog_default_provider(&v).unwrap_or("").to_string();
                        if provider == dshcfg::PROVIDER_ID {
                            ok = Some(c);
                            break;
                        }
                        last = format!("default provider {provider:?}");
                    }
                    Err(e) => last = e,
                },
                Err(e) => last = e,
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
        let Some(cookie) = ok else {
            log::warn!("DSH readiness check failed: {last}");
            return Err("Agent 啟動逾時（模型設定沒有生效）".into());
        };
        if cancelled() {
            return Err("已取消".into());
        }
        *self.running.lock().unwrap() =
            Some(RunInfo { port, password: String::new(), kind: AgentKind::Dsh, dsh: Some(DshRun { token, cookie: cookie.header() }), gen: g });
        self.set("running", None, None, None);
        log::info!("agent running (DSH {version}, ready after {} ms)", started.elapsed().as_millis());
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
        log::info!("agent exited code={code:?} (unexpected={})", was_running && self.is_current(g));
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
        if proc.kind == AgentKind::Dsh {
            // No console tricks: a hard Job close is safe (JSONL fsynced per append, CU helpers are in our Job).
            if let Some(info) = info {
                cancel_dsh_sessions(app, &info).await;
            }
            drop(proc.job); // node, shells, PTC runtime, CU helpers
            let mut rx = proc.exit_rx.clone();
            let _ = tokio::time::timeout(Duration::from_secs(3), async move {
                while !*rx.borrow() {
                    if rx.changed().await.is_err() {
                        break;
                    }
                }
            })
            .await;
            let a = app.clone();
            let _ = tokio::task::spawn_blocking(move || cleanup_dsh(&a)).await;
            log::info!("agent stopped (DSH)");
            return;
        }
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

    /// Login for the controller's web view (contract §3 `POST /agent/pair`). OpenCode: `POST /api/pair` →
    /// `{"path":"/auth/connect/<code>"}`. (3.5.0) DSH: we log in with the startup token for the authority the
    /// controller sees (`host` = the `Host` of this request, `127.0.0.1:<P>`) and hand over only the cookie:
    /// `{"path":"/","cookie":{"name","value","maxAge"}}` — the token never leaves this PC.
    pub async fn pair(&self, app: &Arc<App>, host: Option<&str>) -> Result<Value, PairError> {
        let info = match self.running_info() {
            Some(i) => i,
            None => return Err(PairError::NotRunning(self.status().state)),
        };
        if info.kind == AgentKind::Dsh {
            let p = host.and_then(dshrun::pair_host_port).ok_or(PairError::BadHost)?;
            let token = info.dsh.as_ref().map(|d| d.token.clone()).ok_or_else(|| PairError::Failed("no token".into()))?;
            let c = dsh_login(info.port, &token, p).await.map_err(PairError::Failed)?;
            log::info!("dsh pair: cookie {} for 127.0.0.1:{p}", c.name);
            return Ok(c.pair_json());
        }
        self.pair_opencode(app, &info).await.map(|path| json!({ "path": path }))
    }

    async fn pair_opencode(&self, app: &Arc<App>, info: &RunInfo) -> Result<String, PairError> {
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
        // (3.5.0) DSH unpacks ~42k files (tens of seconds): show its progress too
        "installing" => Some(match s.progress {
            Some(p) => format!("正在準備 AI 助手（{}%）", (p * 100.0).round() as i64),
            None => "正在準備 AI 助手…".into(),
        }),
        "starting" => Some("正在準備 AI 助手…".into()),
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

// ------------------------------------------------------------------ (3.5.0) DeepSeek Harness helpers

/// `%LOCALAPPDATA%\AfterSale\dsh\…` (spec 3.5.0 §3.2).
#[derive(Debug, Clone)]
struct DshDirs {
    root: PathBuf,
    /// `DSH_HOME`: kept between connections (session history); the items in `dshrun::HOME_CLEAN_*` are deleted at
    /// every start and stop.
    home: PathBuf,
    /// `DSH_AGENTS_HOME` (always empty).
    agents: PathBuf,
    /// `workspace-controller.documentsDirectory` (the session workspace lies below it, kept).
    docs: PathBuf,
    /// `TEMP` / `TMP` (emptied at stop; the stress WorkRoot is `tmp\AfterSaleStress`).
    tmp: PathBuf,
    /// Process cwd (empty).
    work: PathBuf,
    /// `NARB_NATIVE_CACHE_DIR`.
    narb: PathBuf,
}

impl DshDirs {
    fn new(root: &Path) -> DshDirs {
        DshDirs {
            root: root.to_path_buf(),
            home: root.join("home"),
            agents: root.join("agents"),
            docs: root.join("docs"),
            tmp: root.join("tmp"),
            work: root.join("work"),
            narb: root.join("narb"),
        }
    }

    fn workspace(&self) -> PathBuf {
        self.docs.join(dshcfg::WORKSPACE_REL)
    }

    /// Before a start: folders exist, leftovers of an earlier run are gone, the new connection folder exists.
    fn prepare(&self, conn: &Path) -> Result<(), String> {
        remove_conn_dirs(&self.root);
        clean_home(&self.home);
        empty_dir(&self.work);
        empty_dir(&self.agents);
        for d in [&self.home, &self.agents, &self.docs, &self.tmp, &self.work, &self.narb, &self.workspace(), &conn.to_path_buf()] {
            std::fs::create_dir_all(d).map_err(|e| format!("{}: {e}", d.display()))?;
        }
        Ok(())
    }
}

fn remove_conn_dirs(root: &Path) -> usize {
    let mut n = 0;
    if let Ok(rd) = std::fs::read_dir(root) {
        for e in rd.flatten() {
            if e.file_name().to_string_lossy().starts_with("conn-") {
                remove_dir_retry(&e.path());
                n += 1;
            }
        }
    }
    n
}

/// Deletes what may hold secrets or UI-made settings (spec 3.5.0 §3.2); session history stays.
fn clean_home(home: &Path) {
    for f in dshrun::HOME_CLEAN_FILES {
        let _ = std::fs::remove_file(home.join(f));
    }
    for d in dshrun::HOME_CLEAN_DIRS {
        remove_dir_retry(&home.join(d));
    }
    if let Ok(rd) = std::fs::read_dir(home.join("storages")) {
        for e in rd.flatten() {
            if dshrun::is_cua_permissions_file(&e.file_name().to_string_lossy()) {
                let _ = std::fs::remove_file(e.path());
            }
        }
    }
}

/// Removes everything inside `dir` (the folder itself stays).
fn empty_dir(dir: &Path) {
    if let Ok(rd) = std::fs::read_dir(dir) {
        for e in rd.flatten() {
            let p = e.path();
            if e.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                remove_dir_retry(&p);
            } else {
                let _ = std::fs::remove_file(&p);
            }
        }
    }
}

/// (3.5.0) DSH cleanup (spec §3.6) after the Job is closed, and at program start for leftovers of a crash:
/// `conn-*`, the secret/UI items of `home\`, `tmp\` and `work\` emptied, `.ptc-repl-*.js` in the workspace, and
/// Computer Use's `dsh-cua-windows.log` next to the helper exe(s) in our component folders.
pub fn cleanup_dsh(app: &App) {
    let dirs = DshDirs::new(&app.paths.dsh);
    let conns = remove_conn_dirs(&dirs.root);
    clean_home(&dirs.home);
    empty_dir(&dirs.tmp);
    empty_dir(&dirs.work);
    if let Ok(rd) = std::fs::read_dir(dirs.workspace()) {
        for e in rd.flatten() {
            if dshrun::is_ptc_repl_file(&e.file_name().to_string_lossy()) {
                let _ = std::fs::remove_file(e.path());
            }
        }
    }
    let mut logs = 0;
    if let Ok(rd) = std::fs::read_dir(app.paths.components.join("dsh")) {
        for e in rd.flatten() {
            for arch in ["win-x64", "win-arm64"] {
                let f = e.path().join(r"app\node_modules\@deepseek-ai\dsh-cua-windows\native\bin").join(arch).join("dsh-cua-windows.log");
                if f.is_file() && std::fs::remove_file(&f).is_ok() {
                    logs += 1;
                }
            }
        }
    }
    let left = [".credentials.yaml"].iter().filter(|f| dirs.home.join(f).exists()).count()
        + std::fs::read_dir(&dirs.tmp).map(|r| r.count()).unwrap_or(0);
    log::info!("dsh cleanup: {conns} conn dir(s), {logs} CU log(s) removed; leftovers {left}");
}

/// Logs in to DSH on `127.0.0.1:<dsh_port>` with the startup token as `127.0.0.1:<host_port>` (raw HTTP/1.1: the
/// `Host` header must be exactly that and the 303 must not be followed).
async fn dsh_login(dsh_port: u16, token: &str, host_port: u16) -> Result<LoginCookie, String> {
    let fut = async {
        let mut s = tokio::net::TcpStream::connect(("127.0.0.1", dsh_port)).await.map_err(|e| format!("DSH 無法連線：{e}"))?;
        s.write_all(dshrun::login_request(token, host_port).as_bytes()).await.map_err(|e| e.to_string())?;
        let mut buf = Vec::with_capacity(2048);
        let mut chunk = [0u8; 4096];
        loop {
            let n = s.read(&mut chunk).await.map_err(|e| e.to_string())?;
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&chunk[..n]);
            if buf.windows(4).any(|w| w == b"\r\n\r\n") || buf.len() > 64 * 1024 {
                break;
            }
        }
        dshrun::parse_login_response(&buf)
    };
    tokio::time::timeout(Duration::from_secs(5), fut).await.map_err(|_| "DSH 登入逾時".to_string())?
}

/// One unary RPC call to DSH as ourselves (`POST /api/<method>`, cookie for `127.0.0.1:<port>`); `result.value`.
async fn dsh_rpc(app: &App, port: u16, cookie: &str, method: &str, args: Value) -> Result<Value, String> {
    let resp = app
        .local_http
        .post(format!("http://127.0.0.1:{port}/api/{method}"))
        .header("cookie", cookie)
        .header("content-type", "application/json")
        .body(dshrun::rpc_body(method, args))
        .timeout(Duration::from_secs(5))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status = resp.status();
    let body = resp.bytes().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        return Err(format!("DSH {method}: HTTP {status}"));
    }
    let v: Value = serde_json::from_slice(&body).map_err(|e| e.to_string())?;
    dshrun::rpc_value(&v).cloned()
}

/// `session/cancel` for every running DSH session, at most 3 s in total (spec 3.5.0 §3.4).
async fn cancel_dsh_sessions(app: &App, info: &RunInfo) {
    let Some(d) = &info.dsh else { return };
    let port = info.port;
    let cookie = d.cookie.clone();
    let work = async {
        let list = dsh_rpc(app, port, &cookie, "session/list", json!({ "_request": {} })).await?;
        let ids = dshrun::running_session_ids(&list);
        for id in &ids {
            let r = dsh_rpc(app, port, &cookie, "session/cancel", json!({ "request": { "sessionId": id } })).await;
            log::info!("dsh cancel {id}: {}", if r.is_ok() { "ok".to_string() } else { format!("{:?}", r.err()) });
        }
        Ok::<usize, String>(ids.len())
    };
    match tokio::time::timeout(Duration::from_secs(3), work).await {
        Ok(Ok(n)) => log::info!("dsh: {n} running session(s) cancelled"),
        Ok(Err(e)) => log::warn!("dsh session cancel: {e}"),
        Err(_) => log::warn!("dsh session cancel: timed out after 3 s"),
    }
}
