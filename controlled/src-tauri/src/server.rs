//! HTTP service on 127.0.0.1:47321: `/__as/v1/*` (our API) and a streaming reverse proxy of
//! every other path to OpenCode (Host header unchanged, SSE, WebSocket upgrade).

use std::convert::Infallible;
use std::net::SocketAddr;
use std::os::windows::io::AsRawSocket;
use std::sync::Arc;

use bytes::Bytes;
use http_body_util::{combinators::UnsyncBoxBody, BodyExt, Empty, Full};
use hyper::body::Incoming;
use hyper::header::{HeaderMap, HeaderName, HeaderValue, CACHE_CONTROL, CONNECTION, CONTENT_TYPE, UPGRADE};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Request, Response, StatusCode, Uri};
use hyper_util::rt::{TokioIo, TokioTimer};
use serde_json::{json, Value};
use tokio::net::{TcpSocket, TcpStream};

use crate::app::App;

pub const PORT: u16 = 47321;
/// hyper read/write buffer limit per connection (request head included).
const MAX_HEAD_BUF: usize = 512 * 1024;

pub type Body = UnsyncBoxBody<Bytes, hyper::Error>;

pub fn full(b: impl Into<Bytes>) -> Body {
    Full::new(b.into()).map_err(|never| match never {}).boxed_unsync()
}

pub fn empty() -> Body {
    Empty::<Bytes>::new().map_err(|never| match never {}).boxed_unsync()
}

pub fn json_resp(status: StatusCode, v: &Value) -> Response<Body> {
    let mut r = Response::new(full(v.to_string()));
    *r.status_mut() = status;
    r.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static("application/json; charset=utf-8"));
    r.headers_mut().insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    r
}

fn bind() -> std::io::Result<tokio::net::TcpListener> {
    let addr: SocketAddr = ([127, 0, 0, 1], PORT).into();
    let sock = TcpSocket::new_v4()?;
    // Nobody else may bind the same port (RustDesk and others use SO_REUSEADDR).
    unsafe {
        let one: i32 = 1;
        windows_sys::Win32::Networking::WinSock::setsockopt(
            sock.as_raw_socket() as usize,
            windows_sys::Win32::Networking::WinSock::SOL_SOCKET,
            windows_sys::Win32::Networking::WinSock::SO_EXCLUSIVEADDRUSE,
            &one as *const i32 as *const u8,
            4,
        );
    }
    sock.bind(addr)?;
    sock.listen(128)
}

pub async fn serve(app: Arc<App>) {
    // Port busy (another program holds 47321): tell the customer (the UI hides ID/password then) and keep
    // retrying — every few seconds and whenever the customer presses 重試 — until the port is free.
    let mut logged = false;
    let listener = loop {
        match bind() {
            Ok(l) => {
                *app.http_error.lock().unwrap() = None;
                break l;
            }
            Err(e) => {
                if !logged {
                    log::error!("cannot listen on 127.0.0.1:{PORT}: {e}");
                    logged = true;
                }
                *app.http_error.lock().unwrap() = Some(format!("連線服務啟動失敗（埠 {PORT} 被佔用）"));
                tokio::select! {
                    _ = app.server_retry.notified() => {}
                    _ = tokio::time::sleep(std::time::Duration::from_secs(5)) => {}
                }
            }
        }
    };
    log::info!("listening on 127.0.0.1:{PORT}");
    loop {
        let (stream, _) = match listener.accept().await {
            Ok(s) => s,
            Err(e) => {
                log::warn!("accept: {e}");
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                continue;
            }
        };
        let _ = stream.set_nodelay(true);
        let app = app.clone();
        tokio::spawn(async move {
            let trusted = match stream.peer_addr() {
                Ok(peer) => {
                    let app2 = app.clone();
                    tokio::task::spawn_blocking(move || from_our_rustdesk(&app2, peer.port())).await.unwrap_or(false)
                }
                Err(_) => false,
            };
            let svc = service_fn(move |req: Request<Incoming>| {
                let app = app.clone();
                async move { Ok::<_, Infallible>(handle(app, req, trusted).await) }
            });
            // The request head must fit into hyper's read buffer. (3.4.0) `PUT /tools/hwinfo` carries the HWiNFO key
            // base64-encoded in a header (≤ 87 KB for the 64 KB maximum; real keys are < 1 KB): 512 KB, explicitly
            // (hyper's default is ~400 KB and it has no separate header-size limit on the server side).
            let conn = http1::Builder::new()
                .max_buf_size(MAX_HEAD_BUF)
                .timer(TokioTimer::new())
                .serve_connection(TokioIo::new(stream), svc)
                .with_upgrades();
            if let Err(e) = conn.await {
                log::debug!("connection: {e}");
            }
        });
    }
}

/// Only connections made by our own RustDesk process (= the RustDesk tunnel from the controller) may use
/// the API and the agent. Otherwise any local program could drive the agent — which runs elevated
/// when we are elevated (local privilege escalation).
fn from_our_rustdesk(app: &App, peer_port: u16) -> bool {
    let Some(pid) = crate::win::tcp_owner_pid(peer_port, PORT) else {
        log::warn!("connection from 127.0.0.1:{peer_port}: owner not found");
        return false;
    };
    let path = crate::win::process_path(pid);
    let ok = path.as_deref().map(|p| crate::paths::same_path(p, &app.paths.rd_engine)).unwrap_or(false);
    if !ok {
        log::warn!("rejecting local connection from pid {pid} ({path:?})");
    }
    ok
}

async fn handle(app: Arc<App>, req: Request<Incoming>, trusted: bool) -> Response<Body> {
    if !trusted && !(*req.method() == hyper::Method::GET && req.uri().path() == "/__as/v1/info") {
        return json_resp(
            StatusCode::FORBIDDEN,
            &json!({ "error": "forbidden", "message": "only connections through the RustDesk tunnel are accepted" }),
        );
    }
    if req.uri().path().starts_with("/__as/") {
        crate::api::handle(app, req).await
    } else {
        proxy(app, req).await
    }
}

fn is_upgrade(h: &HeaderMap) -> bool {
    h.contains_key(UPGRADE)
        && h.get_all(CONNECTION)
            .iter()
            .any(|v| v.to_str().map(|s| s.split(',').any(|t| t.trim().eq_ignore_ascii_case("upgrade"))).unwrap_or(false))
}

/// Removes hop-by-hop headers (RFC 9110 §7.6.1). For upgrades `Connection: upgrade` + `Upgrade` stay.
fn strip_hop_by_hop(h: &mut HeaderMap, keep_upgrade: bool) {
    let listed: Vec<HeaderName> = h
        .get_all(CONNECTION)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|s| s.split(',').map(|t| t.trim().to_ascii_lowercase()).collect::<Vec<_>>())
        .filter(|t| !(keep_upgrade && t == "upgrade"))
        .filter_map(|t| HeaderName::from_bytes(t.as_bytes()).ok())
        .collect();
    for n in listed {
        h.remove(n);
    }
    for n in ["keep-alive", "proxy-connection", "te", "trailer", "transfer-encoding", "proxy-authenticate", "proxy-authorization"] {
        h.remove(n);
    }
    if keep_upgrade {
        h.insert(CONNECTION, HeaderValue::from_static("upgrade"));
    } else {
        h.remove(CONNECTION);
        h.remove(UPGRADE);
    }
}

async fn proxy(app: Arc<App>, mut req: Request<Incoming>) -> Response<Body> {
    let Some(port) = app.agent.proxy_port() else {
        return json_resp(
            StatusCode::SERVICE_UNAVAILABLE,
            &json!({ "error": "agent_not_running", "state": app.agent.status().state }),
        );
    };
    let upgrade = is_upgrade(req.headers());
    let client_upgrade = if upgrade { Some(hyper::upgrade::on(&mut req)) } else { None };
    let (mut parts, body) = req.into_parts();
    strip_hop_by_hop(&mut parts.headers, upgrade);
    let pq = parts.uri.path_and_query().map(|p| p.as_str().to_string()).unwrap_or_else(|| "/".into());
    parts.uri = pq.parse::<Uri>().unwrap_or_else(|_| Uri::from_static("/"));
    parts.version = hyper::Version::HTTP_11;
    // Host / Origin / Cookie are forwarded unchanged (OpenCode's cookie auth depends on them).
    let out = Request::from_parts(parts, body);

    let stream = match TcpStream::connect(("127.0.0.1", port)).await {
        Ok(s) => s,
        Err(e) => return json_resp(StatusCode::BAD_GATEWAY, &json!({ "error": "agent_unreachable", "message": e.to_string() })),
    };
    let _ = stream.set_nodelay(true);
    let (mut sender, conn) = match hyper::client::conn::http1::handshake::<_, Incoming>(TokioIo::new(stream)).await {
        Ok(x) => x,
        Err(e) => return json_resp(StatusCode::BAD_GATEWAY, &json!({ "error": "agent_unreachable", "message": e.to_string() })),
    };
    tokio::spawn(async move {
        if let Err(e) = conn.with_upgrades().await {
            log::debug!("proxy upstream: {e}");
        }
    });
    let mut resp = match sender.send_request(out).await {
        Ok(r) => r,
        Err(e) => return json_resp(StatusCode::BAD_GATEWAY, &json!({ "error": "agent_unreachable", "message": e.to_string() })),
    };

    if resp.status() == StatusCode::SWITCHING_PROTOCOLS {
        if let Some(client_upgrade) = client_upgrade {
            let upstream = hyper::upgrade::on(&mut resp);
            tokio::spawn(async move {
                match (client_upgrade.await, upstream.await) {
                    (Ok(c), Ok(u)) => {
                        let mut c = TokioIo::new(c);
                        let mut u = TokioIo::new(u);
                        let _ = tokio::io::copy_bidirectional(&mut c, &mut u).await;
                    }
                    (c, u) => log::debug!("upgrade failed: client={:?} upstream={:?}", c.err(), u.err()),
                }
            });
        }
        let (parts, _) = resp.into_parts();
        return Response::from_parts(parts, empty());
    }

    let (mut parts, body) = resp.into_parts();
    strip_hop_by_hop(&mut parts.headers, false);
    Response::from_parts(parts, body.boxed_unsync())
}
