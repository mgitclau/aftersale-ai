//! `/__as/v1/*` — the controller ↔ controlled API (docs/contract.md §3).

use std::sync::Arc;
use std::time::{Duration, Instant};

use aftersale_core::agentcfg::{AgentConfig, AgentKind};
use aftersale_core::session::{self as sess, OpenDecision};
use aftersale_core::util;
use http_body_util::{BodyExt, Limited};
use hyper::body::Incoming;
use hyper::header::AUTHORIZATION;
use hyper::{Method, Request, Response, StatusCode};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::agent::PairError;
use crate::app::{App, CloseReason, Session, HEARTBEAT_MS, SESSION_TIMEOUT_MS};
use crate::components;
use crate::rustdesk::RUSTDESK_VERSION;
use crate::server::{json_resp, Body};
use crate::store::now_ms;

const MAX_BODY: usize = 8 * 1024 * 1024;

fn err(status: StatusCode, code: &str, message: Option<&str>) -> Response<Body> {
    let mut v = json!({ "error": code });
    if let Some(m) = message {
        v["message"] = json!(m);
    }
    json_resp(status, &v)
}

fn ok() -> Response<Body> {
    json_resp(StatusCode::OK, &json!({ "ok": true }))
}

async fn read_body(req: Request<Incoming>) -> Result<bytes::Bytes, Response<Body>> {
    match Limited::new(req.into_body(), MAX_BODY).collect().await {
        Ok(c) => Ok(c.to_bytes()),
        Err(_) => Err(err(StatusCode::PAYLOAD_TOO_LARGE, "body_too_large", None)),
    }
}

async fn read_json<T: for<'de> Deserialize<'de>>(req: Request<Incoming>, allow_empty: bool) -> Result<T, Response<Body>> {
    let b = read_body(req).await?;
    let text: &[u8] = if allow_empty && b.iter().all(|c| c.is_ascii_whitespace()) { b"{}" } else { &b };
    serde_json::from_slice(text).map_err(|e| err(StatusCode::BAD_REQUEST, "invalid_json", Some(&e.to_string())))
}

fn bearer(req: &Request<Incoming>) -> Option<String> {
    let v = req.headers().get(AUTHORIZATION)?.to_str().ok()?.trim();
    let (scheme, token) = v.split_once(' ')?;
    if scheme.eq_ignore_ascii_case("bearer") {
        Some(token.trim().to_string())
    } else {
        None
    }
}

pub async fn handle(app: Arc<App>, req: Request<Incoming>) -> Response<Body> {
    let method = req.method().clone();
    let path = req.uri().path().trim_end_matches('/').to_string();
    let Some(route) = path.strip_prefix("/__as/v1") else {
        return err(StatusCode::NOT_FOUND, "not_found", None);
    };
    match (&method, route) {
        (&Method::GET, "/info") => return info(&app),
        (&Method::POST, "/session/open") => return session_open(&app, req).await,
        _ => {}
    }
    let allowed: Method = match route {
        "/status" | "/info" => Method::GET,
        "/agent/config" | "/tools/hwinfo" => Method::PUT,
        "/agent/pair" | "/agent/stop" | "/agent/start" | "/agent/update" | "/session/close" | "/session/open" => Method::POST,
        _ => return err(StatusCode::NOT_FOUND, "not_found", None),
    };
    if !app.authorize(bearer(&req).as_deref()) {
        return err(StatusCode::UNAUTHORIZED, "unauthorized", None);
    }
    if method != allowed {
        return err(StatusCode::METHOD_NOT_ALLOWED, "method_not_allowed", None);
    }
    match route {
        "/status" => json_resp(StatusCode::OK, &status(&app)),
        "/agent/config" => agent_config(&app, req).await,
        "/agent/pair" => {
            // (3.5.0) DSH binds its login cookie to the authority the controller sees: the Host of this request.
            let host = req.headers().get(hyper::header::HOST).and_then(|h| h.to_str().ok()).map(str::to_string);
            match app.agent.pair(&app, host.as_deref()).await {
            Ok(body) => json_resp(StatusCode::OK, &body),
            Err(PairError::NotRunning(state)) => {
                json_resp(StatusCode::CONFLICT, &json!({ "error": "agent_not_running", "state": state }))
            }
            Err(PairError::BadHost) => err(StatusCode::BAD_REQUEST, "bad_host", Some("Host 必須是 127.0.0.1:<port>")),
            Err(PairError::Failed(m)) => {
                log::warn!("pair failed: {m}");
                err(StatusCode::BAD_GATEWAY, "pair_failed", Some(&m))
            }
            }
        }
        "/agent/stop" => {
            // On its own task: a dropped connection must not leave the agent half stopped (see close_session_detached).
            let a = app.clone();
            let _ = app.rt.spawn(async move { a.agent.stop(&a).await }).await;
            ok()
        }
        "/agent/start" => {
            if !app.agent.has_config() {
                return err(StatusCode::CONFLICT, "no_config", Some("尚未收到模型 API 設定"));
            }
            app.agent.restart(&app);
            ok()
        }
        "/agent/update" => agent_update(&app, req).await,
        // (3.4.0) streamed, up to 64 MB (the 8 MB JSON limit is for the other routes)
        "/tools/hwinfo" => crate::tools::upload_hwinfo(&app, req).await,
        "/session/close" => {
            // (3.4.0, B-1) The controller closes the tunnel ~100 ms after this call; the close must not die with
            // the request. The answer still comes after it (UI already idle), as before.
            let _ = app.close_session_detached(CloseReason::Staff).await;
            ok()
        }
        _ => err(StatusCode::NOT_FOUND, "not_found", None),
    }
}

fn info(app: &App) -> Response<Body> {
    let id = app.rd.lock().unwrap().id.clone().unwrap_or_default();
    let session_active = app.session_active();
    if !session_active {
        app.session_end_served();
    }
    json_resp(
        StatusCode::OK,
        &json!({
            "product": "aftersale-controlled",
            "version": env!("CARGO_PKG_VERSION"),
            "arch": app.arch.as_str(),
            "rustdeskId": id,
            "admin": app.admin,
            "machineName": app.machine_name,
            "sessionActive": session_active,
            // (3.5.0) agents this program can run (absent in older versions = OpenCode only)
            "agents": ["opencode", "dsh"],
        }),
    )
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct OpenReq {
    staff_name: String,
    controller_version: String,
    /// 3.2.2 controllers: random id of the installation (contract §3).
    controller_id: String,
    /// (3.5.0) agent whose components to prefetch, and its version (absent/unknown → OpenCode + manifest default).
    agent: String,
    agent_version: String,
}

async fn session_open(app: &Arc<App>, req: Request<Incoming>) -> Response<Body> {
    let body: OpenReq = match read_json(req, true).await {
        Ok(b) => b,
        Err(r) => return r,
    };
    let cid = sess::clean_controller_id(&body.controller_id);
    let decision = {
        let g = app.session.lock().unwrap();
        let existing = g
            .as_ref()
            .map(|s| (s.controller_id.as_str(), s.last_seen.elapsed() < Duration::from_millis(SESSION_TIMEOUT_MS)));
        sess::open_decision(existing, &cid)
    };
    match decision {
        OpenDecision::Busy => return err(StatusCode::CONFLICT, "busy", Some("已有客服在連線中")),
        OpenDecision::ReplaceStale => {
            let _ = app.close_session_detached(CloseReason::Timeout).await;
        }
        OpenDecision::Resume => {
            // Same controller reconnecting (crash / lost tunnel): end its old session (agent stops, key deleted)
            // at once instead of answering busy until the 20 s heartbeat timeout. The controller sends the
            // config again; OpenCode keeps the conversation (PRD 2.3).
            log::info!("session replaced by the same controller (reconnect)");
            let _ = app.close_session_detached(CloseReason::Replaced).await;
        }
        OpenDecision::Fresh => {}
    }
    let resumed = decision == OpenDecision::Resume;
    let mut staff: String = body.staff_name.trim().chars().filter(|c| !c.is_control()).take(40).collect();
    if staff.is_empty() {
        staff = "客服".into();
    }
    let token = util::random_hex(32);
    {
        let mut g = app.session.lock().unwrap();
        if g.is_some() {
            return err(StatusCode::CONFLICT, "busy", Some("已有客服在連線中"));
        }
        *g = Some(Session {
            token: token.clone(),
            staff_name: staff.clone(),
            controller_version: body.controller_version.chars().take(40).collect(),
            controller_id: cid,
            since_ms: now_ms(),
            last_seen: Instant::now(),
        });
    }
    log::info!("session opened by {staff:?} (controller {:?})", body.controller_version);
    crate::restore::start(app);
    crate::tools::on_session_open(app);
    let kind = AgentKind::parse(&body.agent).unwrap_or(AgentKind::Opencode);
    app.agent.set_prefetch_kind(Some(kind));
    prefetch_components(app, kind, body.agent_version.trim());
    json_resp(
        StatusCode::OK,
        &json!({ "token": token, "heartbeatMs": HEARTBEAT_MS, "timeoutMs": SESSION_TIMEOUT_MS, "resumed": resumed }),
    )
}

/// DSH download / unpack progress that is not the agent's own start (session prefetch; 3.5.1: the DSH edition's
/// unpack after start, 重新解壓 / 重新下載) → the agent status the controller shows, while a DSH session waits for it.
pub fn forward_dsh_progress(a: &App, state: &'static str, detail: String, frac: Option<f64>) {
    let st = a.agent.status();
    if !a.session_active() || st.kind != Some("dsh") {
        return;
    }
    // A DSH config that arrived meanwhile waits for this (components lock): keep showing it.
    let waiting = a.agent.config_kind() == Some(AgentKind::Dsh) && matches!(st.state, "downloading" | "installing" | "waiting_config" | "stopped");
    if !a.agent.has_config() || waiting {
        a.agent.set_external(state, Some(detail), frac);
    }
}

/// Starts downloading missing components as soon as a session opens (before the model config arrives); (3.4.0) then
/// the stress-test bundle, which never blocks the agent. (3.5.0) Only the components of the agent the controller
/// asked for: DSH → the DSH bundle; OpenCode → OpenCode + Windows-MCP as before.
fn prefetch_components(app: &Arc<App>, kind: AgentKind, version: &str) {
    if kind == AgentKind::Dsh {
        let app2 = app.clone();
        // installed one first, like the agent start; else the requested version if the manifest has it
        let wanted = components::installed_dsh(app)
            .map(|x| x.0)
            .or_else(|| app.manifest.dsh_asset(version, app.arch).map(|_| version.to_string()))
            .or_else(|| app.manifest.dsh_default().map(str::to_string));
        app.rt.spawn(async move {
            if let Some(v) = wanted.filter(|_| components::installed_dsh(&app2).is_none()) {
                let a = app2.clone();
                let progress = move |state: &'static str, detail: String, frac: Option<f64>| forward_dsh_progress(&a, state, detail, frac);
                let b = app2.clone();
                // also stop when the controller configured OpenCode after all (it needs the components lock)
                let cancelled = move || !b.session_active() || b.agent.config_kind() == Some(AgentKind::Opencode);
                if let Err(e) = components::ensure_dsh(&app2, &v, &progress, &cancelled).await {
                    log::warn!("prefetch dsh: {e}");
                }
                app2.agent.reset_idle();
            }
            if app2.session_active() {
                crate::tools::ensure_stress(&app2).await;
            }
        });
        return;
    }
    let requested = (!version.is_empty() && app.manifest.opencode_asset(version, app.arch).is_some()).then(|| version.to_string());
    if components::installed_opencode(app).is_some() && components::installed_wmcp(app).is_some() {
        let app2 = app.clone();
        app.rt.spawn(async move { crate::tools::ensure_stress(&app2).await });
        return;
    }
    let app2 = app.clone();
    app.rt.spawn(async move {
        let a = app2.clone();
        let progress = move |state: &'static str, detail: String, frac: Option<f64>| {
            if !a.agent.has_config() && a.session_active() {
                a.agent.set_external(state, Some(detail), frac);
            }
        };
        let b = app2.clone();
        let cancelled = move || !b.session_active() || b.agent.config_kind() == Some(AgentKind::Dsh);
        let version = components::installed_opencode(&app2).or(requested).unwrap_or_else(|| app2.manifest.opencode.default.clone());
        if let Err(e) = components::ensure_opencode(&app2, &version, &progress, &cancelled).await {
            log::warn!("prefetch opencode: {e}");
        }
        if let Err(e) = components::ensure_wmcp(&app2, &progress, &cancelled).await {
            log::warn!("prefetch windows-mcp: {e}");
        }
        app2.agent.reset_idle();
        if app2.session_active() {
            crate::tools::ensure_stress(&app2).await;
        }
    });
}

async fn agent_config(app: &Arc<App>, req: Request<Incoming>) -> Response<Body> {
    let cfg: AgentConfig = match read_json(req, false).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    if let Err(m) = cfg.validate() {
        return err(StatusCode::BAD_REQUEST, "invalid_config", Some(&m));
    }
    // (3.5.0) targetVersion is a version of the config's agent (empty = default). One this build's manifest does not
    // list (version skew with an older/newer controller) is not refused: the start uses that agent's default.
    let t = cfg.target_version.trim();
    let kind = cfg.kind();
    if !t.is_empty() && !app.manifest.agent_version_known(kind, t, app.arch) {
        log::info!(
            "agent config: targetVersion {t:?} is not in this build's manifest for {}; using {:?}",
            kind.as_str(),
            app.manifest.resolve_target(kind, t, app.arch)
        );
    }
    log::info!(
        "agent config: agent={} target={t:?} format={:?} model={} vision={} context={:?} maxOutput={:?} reasoningField={:?} thinkingFormat={:?} hwinfoDir={:?} danger={} default={:?}",
        kind.as_str(),
        cfg.model.format,
        cfg.model.model,
        cfg.model.vision,
        cfg.model.context,
        cfg.model.max_output,
        cfg.model.reasoning_field(),
        cfg.model.thinking_format(),
        cfg.hwinfo_dir(),
        cfg.danger.len(),
        cfg.default_action
    );
    app.agent.set_config(app, cfg);
    ok()
}

#[derive(Deserialize)]
struct UpdateReq {
    version: String,
    /// (3.5.0) defaults to the stored config's agent, else OpenCode.
    #[serde(default)]
    agent: Option<AgentKind>,
}

async fn agent_update(app: &Arc<App>, req: Request<Incoming>) -> Response<Body> {
    let body: UpdateReq = match read_json(req, false).await {
        Ok(b) => b,
        Err(r) => return r,
    };
    let v = body.version.trim().to_string();
    let kind = body.agent.or_else(|| app.agent.config_kind()).unwrap_or(AgentKind::Opencode);
    if !app.manifest.agent_version_known(kind, &v, app.arch) {
        return err(StatusCode::BAD_REQUEST, "unknown_version", Some("這個版本不在允許的清單中"));
    }
    log::info!("agent update to {} {v}", kind.as_str());
    app.agent.set_pending_version(kind, v.clone());
    if app.agent.has_config() {
        // only a running agent of that kind changes; otherwise the version waits for that agent's next start
        if app.agent.config_kind() == Some(kind) {
            app.agent.restart(app);
        }
    } else if kind == AgentKind::Dsh {
        let app2 = app.clone();
        app.rt.spawn(async move {
            let a = app2.clone();
            let progress = move |state: &'static str, detail: String, frac: Option<f64>| {
                if !a.agent.has_config() {
                    a.agent.set_external(state, Some(detail), frac);
                }
            };
            let cancelled = || false;
            if let Err(e) = components::ensure_dsh(&app2, &v, &progress, &cancelled).await {
                log::warn!("update download: {e}");
            }
            app2.agent.reset_idle();
        });
    } else {
        // Download now; the next start uses it.
        let app2 = app.clone();
        app.rt.spawn(async move {
            let a = app2.clone();
            let progress = move |state: &'static str, detail: String, frac: Option<f64>| {
                if !a.agent.has_config() {
                    a.agent.set_external(state, Some(detail), frac);
                }
            };
            let cancelled = || false;
            if let Err(e) = components::ensure_opencode(&app2, &v, &progress, &cancelled).await {
                log::warn!("update download: {e}");
            }
            app2.agent.reset_idle();
        });
    }
    ok()
}

pub fn status(app: &App) -> Value {
    let session = app.session.lock().unwrap().clone();
    let mut agent = app.agent.status();
    let oc = components::installed_opencode(app);
    let dsh = components::installed_dsh(app).map(|x| x.0);
    if agent.version.is_none() {
        // the installed version of the agent this tab is about (3.5.0: DSH when the config/prefetch says so)
        agent.version = if agent.kind == Some("dsh") { dsh.clone() } else { oc.clone() };
    }
    let wm = components::installed_wmcp(app).map(|x| x.0);
    let restore = app.restore.lock().unwrap().clone();
    let sys = app.sys.lock().unwrap().clone();
    let system = match sys {
        Some(s) => serde_json::to_value(s).unwrap_or(Value::Null),
        None => json!({
            "os": { "caption": "Windows", "version": "", "build": "", "arch": crate::win::native_arch() },
            "machineName": app.machine_name, "user": app.user_name,
            "cpu": { "name": "", "loadPct": 0, "tempC": null }, "gpus": [],
            "memory": { "totalMB": 0, "usedMB": 0 }, "disks": [], "uptimeSec": 0, "captureService": "unknown"
        }),
    };
    let rd_id = app.rd.lock().unwrap().id.clone().unwrap_or_default();
    json!({
        "session": {
            "active": session.is_some(),
            "staffName": session.as_ref().map(|s| s.staff_name.clone()),
            "since": session.as_ref().map(|s| util::iso_utc(s.since_ms)),
        },
        "agent": agent,
        "components": { "opencode": oc, "windowsMcp": wm, "dsh": dsh },
        "restorePoint": restore,
        "admin": app.admin,
        "system": system,
        "rustdesk": { "id": rd_id, "version": RUSTDESK_VERSION },
        "tools": app.tools.status(),
    })
}
