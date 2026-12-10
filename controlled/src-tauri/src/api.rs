//! `/__as/v1/*` — the controller ↔ controlled API (docs/contract.md §3).

use std::sync::Arc;
use std::time::{Duration, Instant};

use aftersale_core::agentcfg::AgentConfig;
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
        "/agent/pair" => match app.agent.pair(&app).await {
            Ok(path) => json_resp(StatusCode::OK, &json!({ "path": path })),
            Err(PairError::NotRunning(state)) => {
                json_resp(StatusCode::CONFLICT, &json!({ "error": "agent_not_running", "state": state }))
            }
            Err(PairError::Failed(m)) => {
                log::warn!("pair failed: {m}");
                err(StatusCode::BAD_GATEWAY, "pair_failed", Some(&m))
            }
        },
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
    prefetch_components(app);
    json_resp(
        StatusCode::OK,
        &json!({ "token": token, "heartbeatMs": HEARTBEAT_MS, "timeoutMs": SESSION_TIMEOUT_MS, "resumed": resumed }),
    )
}

/// Starts downloading missing components as soon as a session opens (before the model config arrives); (3.4.0) then
/// the stress-test bundle, which never blocks the agent.
fn prefetch_components(app: &Arc<App>) {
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
        let cancelled = move || !b.session_active();
        let version = components::installed_opencode(&app2).unwrap_or_else(|| app2.manifest.opencode.default.clone());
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
    log::info!(
        "agent config: format={:?} model={} vision={} context={:?} maxOutput={:?} reasoningField={:?} hwinfoDir={:?} danger={} default={:?}",
        cfg.model.format,
        cfg.model.model,
        cfg.model.vision,
        cfg.model.context,
        cfg.model.max_output,
        cfg.model.reasoning_field(),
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
}

async fn agent_update(app: &Arc<App>, req: Request<Incoming>) -> Response<Body> {
    let body: UpdateReq = match read_json(req, false).await {
        Ok(b) => b,
        Err(r) => return r,
    };
    let v = body.version.trim().to_string();
    if app.manifest.opencode_asset(&v, app.arch).is_none() {
        return err(StatusCode::BAD_REQUEST, "unknown_version", Some("這個版本不在允許的清單中"));
    }
    log::info!("agent update to {v}");
    app.agent.set_pending_version(v.clone());
    if app.agent.has_config() {
        app.agent.restart(app);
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
    if agent.version.is_none() {
        agent.version = oc.clone();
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
            "memory": { "totalMB": 0, "usedMB": 0 }, "disks": [], "uptimeSec": 0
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
        "components": { "opencode": oc, "windowsMcp": wm },
        "restorePoint": restore,
        "admin": app.admin,
        "system": system,
        "rustdesk": { "id": rd_id, "version": RUSTDESK_VERSION },
        "tools": app.tools.status(),
    })
}
