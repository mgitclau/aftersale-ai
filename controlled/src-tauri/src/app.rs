//! Shared program state and the session lifecycle.

use std::sync::atomic::AtomicBool;
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use aftersale_core::conn::{self, ConnTracker};
use aftersale_core::manifest::{Arch, Manifest};
use aftersale_core::rdconfig::ServerSettings;
use aftersale_core::util;
use serde::Serialize;

use crate::agent::Agent;
use crate::components::Components;
use crate::paths::Paths;
use crate::restore::RestoreStatus;
use aftersale_core::restore_err::RestoreCause;
use crate::rustdesk::RdCmd;
use crate::store::{now_ms, Store, BUILTIN_ID};
use crate::sysinfo::SystemSnapshot;

pub const HEARTBEAT_MS: u64 = 5_000;
pub const SESSION_TIMEOUT_MS: u64 = 20_000;
pub const BUILTIN_SERVER_NAME: &str = "內建售後伺服器";
/// Customer pressed 斷開: the longest we keep the RustDesk connections up so the controller can read
/// `sessionActive=false` from `/info` (its 1.5 s check) through the tunnel. Each controller request is a new
/// tunnelled connection that has to log in with the password, so once the password has changed or the tunnel is
/// gone the controller only notices after its own 5 s timeouts. We cut as soon as `/info` has said so.
const CUSTOMER_CLOSE_NOTICE_MAX: Duration = Duration::from_millis(3_000);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RdPhase {
    Starting,
    Ready,
    Offline,
    Error,
}

#[derive(Debug, Clone)]
pub struct RdStatus {
    pub phase: RdPhase,
    pub id: Option<String>,
    pub message: Option<String>,
    /// The engine reports at least one accepted connection = somebody is connected (raw sample, ≤ 1 s old).
    pub connections: bool,
    /// Password the engine currently uses (set at start or applied live).
    pub applied_password: Option<String>,
}

#[derive(Debug, Clone)]
pub struct Session {
    pub token: String,
    pub staff_name: String,
    #[allow(dead_code)]
    pub controller_version: String,
    /// Random id of the controller installation that opened the session ("" = not sent). Lets the same controller
    /// replace its own session when it reconnects (aftersale_core::session).
    pub controller_id: String,
    pub since_ms: i64,
    pub last_seen: Instant,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseReason {
    /// `POST /session/close`
    Staff,
    /// Customer pressed 斷開 → also rotate the password and drop every RustDesk connection.
    Customer,
    /// No authenticated call for 20 s.
    Timeout,
    /// The same controller opened a new session (reconnect after a crash / lost tunnel).
    Replaced,
    /// Program exit.
    Exit,
}

pub struct App {
    pub paths: Paths,
    pub manifest: Manifest,
    pub arch: Arch,
    pub admin: bool,
    pub machine_name: String,
    pub user_name: String,
    pub rt: tokio::runtime::Handle,
    pub store: Mutex<Store>,
    pub rd: Mutex<RdStatus>,
    pub rd_tx: Mutex<Option<Sender<RdCmd>>>,
    pub session: Mutex<Option<Session>>,
    pub agent: Agent,
    pub components: Components,
    /// (3.4.0) HWiNFO sent by the staff and the stress-test bundle.
    pub tools: crate::tools::Tools,
    pub restore: Mutex<RestoreStatus>,
    pub sys: Arc<Mutex<Option<SystemSnapshot>>>,
    pub http_error: Mutex<Option<String>>,
    notice: Mutex<Option<(String, Instant)>>,
    /// Notices that stay until the customer dismisses them. Up to 3.2.3: "we stopped your RustDesk" (BUG-4);
    /// since 3.2.4 the customer's RustDesk is never touched, so nothing adds one at the moment.
    sticky: Mutex<Vec<String>>,
    /// What the customer sees as connected: RustDesk connection and/or API session (BUG-2).
    conn: Mutex<ConnTracker>,
    /// Set while a customer 斷開 waits for the controller to read `sessionActive=false` (see `close_session`).
    close_notice: Mutex<Option<Arc<tokio::sync::Notify>>>,
    /// Wakes the port-47321 listener retry loop (重試 button).
    pub server_retry: tokio::sync::Notify,
    /// HTTP client for downloads (system proxy honoured).
    pub http: reqwest::Client,
    /// HTTP client for 127.0.0.1 (never proxied).
    pub local_http: reqwest::Client,
    pub exiting: AtomicBool,
    closing: tokio::sync::Mutex<()>,
}

impl App {
    pub fn new(paths: Paths, admin: bool, rt: tokio::runtime::Handle) -> App {
        let manifest = Manifest::builtin();
        let store = Store::load(paths.state_file.clone());
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(20))
            .user_agent(concat!("AfterSaleAssistant/", env!("CARGO_PKG_VERSION")))
            .build()
            .expect("http client");
        let local_http = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(15))
            .build()
            .expect("local http client");
        let restore = if admin {
            RestoreStatus::pending()
        } else {
            RestoreStatus::skipped(RestoreCause::NoAdmin.message())
        };
        App {
            manifest,
            arch: Arch::current(),
            admin,
            machine_name: std::env::var("COMPUTERNAME").unwrap_or_default(),
            user_name: std::env::var("USERNAME").unwrap_or_default(),
            rt,
            store: Mutex::new(store),
            rd: Mutex::new(RdStatus { phase: RdPhase::Starting, id: None, message: None, connections: false, applied_password: None }),
            rd_tx: Mutex::new(None),
            session: Mutex::new(None),
            agent: Agent::new(),
            components: Components::new(),
            tools: crate::tools::Tools::new(),
            restore: Mutex::new(restore),
            sys: Arc::new(Mutex::new(None)),
            http_error: Mutex::new(None),
            notice: Mutex::new(None),
            sticky: Mutex::new(Vec::new()),
            conn: Mutex::new(ConnTracker::new()),
            close_notice: Mutex::new(None),
            server_retry: tokio::sync::Notify::new(),
            http,
            local_http,
            exiting: AtomicBool::new(false),
            closing: tokio::sync::Mutex::new(()),
            paths,
        }
    }

    pub fn rd_send(&self, cmd: RdCmd) {
        if let Some(tx) = self.rd_tx.lock().unwrap().as_ref() {
            let _ = tx.send(cmd);
        }
    }

    #[allow(dead_code)]
    pub fn set_notice(&self, msg: &str) {
        *self.notice.lock().unwrap() = Some((msg.to_string(), Instant::now()));
    }

    /// A notice that stays visible until the customer dismisses it. Identical text is shown once.
    #[allow(dead_code)]
    pub fn add_sticky_notice(&self, msg: &str) {
        let mut g = self.sticky.lock().unwrap();
        if !g.iter().any(|m| m == msg) {
            g.push(msg.to_string());
        }
    }

    pub fn dismiss_sticky_notices(&self) {
        self.sticky.lock().unwrap().clear();
    }

    fn current_notice(&self) -> Option<String> {
        let g = self.notice.lock().unwrap();
        g.as_ref().filter(|(_, t)| t.elapsed() < Duration::from_secs(15)).map(|(m, _)| m.clone())
    }

    /// Server the customer selected (built-in unless they chose their own).
    pub fn server_settings(&self) -> ServerSettings {
        let st = self.store.lock().unwrap();
        if st.data.active != BUILTIN_ID {
            if let Some(s) = st.data.servers.iter().find(|s| s.id == st.data.active) {
                return ServerSettings { host: s.host.trim().to_string(), relay: None, key: s.key.trim().to_string() };
            }
        }
        let b = &self.manifest.rustdesk_server;
        ServerSettings { host: b.host.clone(), relay: Some(b.relay.clone()), key: b.key.clone() }
    }

    pub fn session_active(&self) -> bool {
        self.session.lock().unwrap().is_some()
    }

    /// Validates a bearer token; refreshes the heartbeat on success.
    pub fn authorize(&self, token: Option<&str>) -> bool {
        let Some(token) = token else { return false };
        let mut g = self.session.lock().unwrap();
        match g.as_mut() {
            Some(s) if util::ct_eq(&s.token, token) && s.last_seen.elapsed() < Duration::from_millis(SESSION_TIMEOUT_MS) => {
                s.last_seen = Instant::now();
                true
            }
            _ => false,
        }
    }

    /// Generates a new password; the engine applies it live and drops every RustDesk connection (no restart).
    /// The engine reports the connections gone on its next sample; what the customer sees is handled by the caller.
    pub fn rotate_password(&self) {
        self.store.lock().unwrap().new_password();
        log::info!("password rotated");
        self.rd_send(RdCmd::Rotate);
    }

    /// `/info` answered `sessionActive=false`: a customer 斷開 waiting for the controller to learn it may go on.
    pub fn session_end_served(&self) {
        if let Some(n) = self.close_notice.lock().unwrap().as_ref() {
            n.notify_one();
        }
    }

    /// [`App::close_session`] on its own task, so it always runs to the end. (3.4.0, VM test B-1) An HTTP handler
    /// must not await `close_session` directly: the controller tears the tunnel down right after `/session/close`,
    /// hyper then drops the request future, and everything after its first await (agent stop, config-dir
    /// deletion, the HWiNFO/stress cleanup) was cancelled. Awaiting the returned handle is safe: dropping it
    /// leaves the task running.
    pub fn close_session_detached(self: &Arc<Self>, reason: CloseReason) -> tokio::task::JoinHandle<()> {
        let app = self.clone();
        self.rt.spawn(async move { app.close_session(reason).await })
    }

    /// Ends the session: stop the agent, forget the model API config, back to idle.
    /// Call it from a task that cannot be cancelled halfway (see [`App::close_session_detached`]).
    pub async fn close_session(self: &Arc<Self>, reason: CloseReason) {
        let pressed = Instant::now();
        let notice = (reason == CloseReason::Customer).then(|| {
            let n = Arc::new(tokio::sync::Notify::new());
            *self.close_notice.lock().unwrap() = Some(n.clone());
            n
        });
        let had = {
            let mut g = self.session.lock().unwrap();
            let had = g.take();
            // Staff pressed 斷開 (3.2.3), or the customer did (3.3.0): the customer sees 已就緒 at once, not the
            // RustDesk connection that is still closing. Done under the session lock so tick() cannot feed the old
            // session in between.
            if (reason == CloseReason::Staff && had.is_some()) || reason == CloseReason::Customer {
                self.conn.lock().unwrap().staff_closed(now_ms());
            }
            had
        };
        if let Some(s) = &had {
            log::info!("closing session of {:?} ({:?})", s.staff_name, reason);
        }
        // Forget the model API key first; a new session may store its own while we are stopping.
        self.agent.clear_config();
        let _guard = self.closing.lock().await;
        self.agent.stop(self).await;
        // (3.4.0) The agent's Job has ended the test tools; clean up after them and delete HWiNFO if asked to
        // (background; at program exit `tools::on_exit` does it instead).
        if had.is_some() && reason != CloseReason::Exit {
            crate::tools::on_session_end(self, reason);
        }
        if let Some(n) = notice {
            if had.is_some() {
                // Let the controller learn from /info that the customer ended it, then cut (see the constant).
                let left = CUSTOMER_CLOSE_NOTICE_MAX.saturating_sub(pressed.elapsed());
                let seen = tokio::time::timeout(left, n.notified()).await.is_ok();
                if seen {
                    tokio::time::sleep(Duration::from_millis(300)).await; // that answer still has to leave the tunnel
                }
                log::info!("customer close: controller informed={seen} after {} ms", pressed.elapsed().as_millis());
            }
            *self.close_notice.lock().unwrap() = None;
            self.rotate_password();
        }
    }

    /// Called every second.
    pub fn tick(self: &Arc<Self>) {
        // Real RustDesk connection state (BUG-2): independent of the API session.
        {
            let present = self.rd.lock().unwrap().connections;
            // Lock order session → conn (as in close_session): the sample and the session belong together.
            let g = self.session.lock().unwrap();
            let since = g.as_ref().map(|s| s.since_ms);
            self.conn.lock().unwrap().observe(present, since, now_ms());
        }
        let timed_out = {
            let g = self.session.lock().unwrap();
            matches!(g.as_ref(), Some(s) if s.last_seen.elapsed() >= Duration::from_millis(SESSION_TIMEOUT_MS))
        };
        if timed_out {
            // Agent stopped, key deleted, API session ended. RustDesk is left alone: if the staff's remote window
            // is still connected the customer sees that and can press 斷開 (new password, connections dropped).
            log::warn!("session heartbeat timeout (RustDesk connection stays; password not rotated)");
            let app = self.clone();
            self.rt.spawn(async move { app.close_session(CloseReason::Timeout).await });
        }
        // 24 h password rotation, never while someone is connected.
        let due = self.store.lock().unwrap().password_due();
        if due && !self.session_active() {
            let (phase, conns) = {
                let r = self.rd.lock().unwrap();
                (r.phase, r.connections)
            };
            if !conns && phase != RdPhase::Starting {
                self.rotate_password();
            }
        }
    }

    pub fn ui_state(&self) -> UiState {
        let rd = self.rd.lock().unwrap().clone();
        let (password, expires_at, servers, active) = {
            let st = self.store.lock().unwrap();
            (st.data.password.clone(), st.data.expires_at, st.data.servers.clone(), st.data.active.clone())
        };
        let session = self.session.lock().unwrap().clone();
        let agent = self.agent.status();
        let b = &self.manifest.rustdesk_server;
        let mut list = vec![UiServer {
            id: BUILTIN_ID.into(),
            name: BUILTIN_SERVER_NAME.into(),
            host: b.host.clone(),
            key: b.key.clone(),
            builtin: true,
        }];
        list.extend(servers.into_iter().map(|s| UiServer { id: s.id, name: s.name, host: s.host, key: s.key, builtin: false }));
        let active_name = list.iter().find(|s| s.id == active).map(|s| s.name.clone()).unwrap_or_default();
        let agent_line = if session.is_some() { crate::agent::ui_line(&agent) } else { None };
        let view = self.conn.lock().unwrap().view(session.as_ref().map(|s| s.since_ms));
        let http_error = self.http_error.lock().unwrap().clone();
        let rd_failed = rd.phase == RdPhase::Error;
        UiState {
            version: env!("CARGO_PKG_VERSION"),
            phase: match rd.phase {
                RdPhase::Starting => "starting",
                RdPhase::Ready => "ready",
                RdPhase::Offline => "offline",
                RdPhase::Error => "error",
            },
            message: rd.message,
            id: rd.id.clone(),
            id_display: rd.id.as_deref().map(util::format_id),
            password_display: util::format_password(&password),
            password,
            expires_at,
            rotate_pending: now_ms() >= expires_at,
            session_active: session.is_some(),
            remote_active: view.active,
            credentials_usable: conn::credentials_usable(rd_failed, http_error.is_some()),
            staff_name: session.as_ref().map(|s| s.staff_name.clone()),
            since_ms: view.since_ms,
            agent_line,
            servers: list,
            active,
            active_name,
            admin: self.admin,
            http_error,
            notice: self.current_notice(),
            sticky_notices: self.sticky.lock().unwrap().clone(),
            dsh_prep: self.components.dsh_prep(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiServer {
    pub id: String,
    pub name: String,
    pub host: String,
    pub key: String,
    pub builtin: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiState {
    pub version: &'static str,
    pub phase: &'static str,
    pub message: Option<String>,
    pub id: Option<String>,
    pub id_display: Option<String>,
    pub password: String,
    pub password_display: String,
    pub expires_at: i64,
    pub rotate_pending: bool,
    /// An API session (controller heartbeat) exists.
    pub session_active: bool,
    /// Somebody is connected through RustDesk and/or an API session exists: show 客服正在遠端協助你.
    pub remote_active: bool,
    /// ID + password may be shown (RustDesk usable and port 47321 listening).
    pub credentials_usable: bool,
    pub staff_name: Option<String>,
    pub since_ms: Option<i64>,
    pub agent_line: Option<String>,
    pub servers: Vec<UiServer>,
    pub active: String,
    pub active_name: String,
    pub admin: bool,
    pub http_error: Option<String>,
    pub notice: Option<String>,
    pub sticky_notices: Vec<String>,
    /// (3.5.1) DSH unpack / download, for 就緒檢查.
    pub dsh_prep: crate::components::DshPrep,
}
