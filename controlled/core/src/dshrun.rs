//! (3.5.0) Pure helpers for running DeepSeek Harness (`dsh web`) on the customer's PC: the readiness line, the
//! login token → cookie exchange (spec 3.5.0 §1.5), DSH's RPC envelope, the environment, cleanup lists and the
//! Windows Graphics Capture service state. Platform-independent so they are unit-tested; the Win32 side is in
//! `src-tauri/src/agent.rs`.
//!
//! The startup token is a secret (whoever has it can log in): nothing here ever puts it into a log line —
//! [`redact`] removes it from any text that is logged.

use std::path::{Path, PathBuf};

use serde_json::{json, Value};

/// Prefix of DSH's readiness line on stdout: `dsh web: http://127.0.0.1:<port>/?token=<43 chars base64url>`
/// (`packages/bundle/web-app/src/index.ts`).
pub const READY_PREFIX: &str = "dsh web: ";

/// Port and token of the readiness line, if `line` is one.
pub fn parse_ready_line(line: &str) -> Option<(u16, String)> {
    let rest = line.trim().strip_prefix(READY_PREFIX)?.trim();
    let rest = rest.strip_prefix("http://127.0.0.1:")?;
    let (port, rest) = rest.split_once('/')?;
    let port: u16 = port.parse().ok().filter(|p| *p > 0)?;
    let token = rest.strip_prefix("?token=")?;
    let ok = !token.is_empty() && token.len() <= 512 && token.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    ok.then(|| (port, token.to_string()))
}

/// A line safe to log: anything after `token=` is replaced.
pub fn redact(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut rest = line;
    while let Some(i) = rest.find("token=") {
        out.push_str(&rest[..i + 6]);
        out.push_str("<redacted>");
        let tail = &rest[i + 6..];
        let end = tail.find(|c: char| !(c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '%' || c == '.')).unwrap_or(tail.len());
        rest = &tail[end..];
    }
    out.push_str(rest);
    out
}

/// Port of the `Host` header of `POST /agent/pair` (spec §1.5): only `127.0.0.1:<port>` is accepted — the cookie is
/// bound to that authority and the controller loads `http://127.0.0.1:<port>`.
pub fn pair_host_port(host: &str) -> Option<u16> {
    let p = host.strip_prefix("127.0.0.1:")?;
    if p.is_empty() || p.len() > 5 || !p.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    p.parse::<u16>().ok().filter(|p| *p > 0)
}

/// `GET /?token=<t>` sent by the controlled program itself to DSH on `127.0.0.1:<dsh_port>`, with the `Host` of the
/// authority the cookie is for (`127.0.0.1:<port>` of the controller's tunnel, or DSH's own port for our calls).
pub fn login_request(token: &str, host_port: u16) -> String {
    format!("GET /?token={token} HTTP/1.1\r\nHost: 127.0.0.1:{host_port}\r\nAccept: */*\r\nConnection: close\r\n\r\n")
}

/// DSH's login cookie (`dsh-auth-<hash of the authority>=v1.<payload>.<hmac>`).
#[derive(Clone, PartialEq, Eq)]
pub struct LoginCookie {
    pub name: String,
    pub value: String,
    pub max_age: Option<u64>,
}

impl std::fmt::Debug for LoginCookie {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // the value logs in as the staff: never printed
        write!(f, "LoginCookie({}=<redacted>, max_age={:?})", self.name, self.max_age)
    }
}

impl LoginCookie {
    /// `name=value` for a `Cookie` request header.
    pub fn header(&self) -> String {
        format!("{}={}", self.name, self.value)
    }
    /// The body of `/agent/pair` for DSH (contract §3).
    pub fn pair_json(&self) -> Value {
        json!({ "path": "/", "cookie": { "name": self.name, "value": self.value, "maxAge": self.max_age.unwrap_or(2_592_000) } })
    }
}

/// Status code and the `dsh-auth-*` cookie of a raw HTTP/1.1 response head (the answer to [`login_request`]).
/// DSH answers `303 See Other` + `Set-Cookie` when the token is right, `401` otherwise.
pub fn parse_login_response(raw: &[u8]) -> Result<LoginCookie, String> {
    let text = String::from_utf8_lossy(raw);
    let head = text.split("\r\n\r\n").next().unwrap_or("");
    let mut lines = head.split("\r\n");
    let status_line = lines.next().unwrap_or("");
    let status: u16 = status_line.split_whitespace().nth(1).and_then(|s| s.parse().ok()).ok_or("DSH 沒有回應")?;
    if status != 303 && status != 302 && status != 200 {
        return Err(format!("DSH 拒絕登入（HTTP {status}）"));
    }
    for l in lines {
        let Some((k, v)) = l.split_once(':') else { continue };
        if !k.trim().eq_ignore_ascii_case("set-cookie") {
            continue;
        }
        if let Some(c) = parse_set_cookie(v.trim()) {
            if c.name.starts_with("dsh-auth-") {
                return Ok(c);
            }
        }
    }
    Err(format!("DSH 沒有發出登入 Cookie（HTTP {status}）"))
}

/// `name=value; Max-Age=…; Path=/; …`
pub fn parse_set_cookie(v: &str) -> Option<LoginCookie> {
    let mut parts = v.split(';');
    let (name, value) = parts.next()?.trim().split_once('=')?;
    let (name, value) = (name.trim(), value.trim());
    let token_ok = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_graphic() && !b"\";,\\".contains(&b));
    if !token_ok(name) || !token_ok(value) {
        return None;
    }
    let max_age = parts
        .filter_map(|p| p.trim().split_once('='))
        .find(|(k, _)| k.trim().eq_ignore_ascii_case("max-age"))
        .and_then(|(_, v)| v.trim().parse::<u64>().ok());
    Some(LoginCookie { name: name.to_string(), value: value.to_string(), max_age })
}

/// Body of a unary DSH RPC call: `POST /api/<ns>/<method>` (research Q1 "传输协议"). The `args` field names are
/// the method's parameter names (`session/list` → `{"_request":{}}`, `session/cancel` → `{"request":{sessionId}}`).
pub fn rpc_body(method: &str, args: Value) -> String {
    json!({ "type": "client-request", "rpcId": "aftersale", "method": method, "payload": { "args": args } }).to_string()
}

/// `result.value` of an RPC response, or the error message.
pub fn rpc_value(resp: &Value) -> Result<&Value, String> {
    let r = resp.get("result").ok_or("unexpected RPC response")?;
    if r.get("ok").and_then(Value::as_bool) == Some(true) {
        r.get("value").ok_or_else(|| "RPC response without value".to_string())
    } else {
        Err(r.pointer("/error/message").and_then(Value::as_str).unwrap_or("RPC error").chars().take(300).collect())
    }
}

/// `models/catalog` value → the default route's provider (must be ours).
pub fn catalog_default_provider(value: &Value) -> Option<&str> {
    value.pointer("/default/provider").and_then(Value::as_str)
}

/// `session/list` value → ids of the sessions that are running.
pub fn running_session_ids(value: &Value) -> Vec<String> {
    value
        .get("items")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|s| s.get("running").and_then(Value::as_bool) == Some(true))
        .filter_map(|s| s.get("sessionId").and_then(Value::as_str).map(str::to_string))
        .collect()
}

/// Environment passed to DSH (spec §3.2): the customer's environment minus anything that could switch the shell,
/// export telemetry, activate other providers or inject code into Node; proxy variables stay (as for OpenCode).
pub fn keep_env(name: &str) -> bool {
    let n = name.to_ascii_uppercase();
    !(n == "SHELL"
        || n.starts_with("OTEL_")
        || n.starts_with("DSH_")
        || n.ends_with("_API_KEY")
        || n.ends_with("_BASE_URL")
        || n.starts_with("NODE_")
        || n.starts_with("NPM_CONFIG_")
        || n.starts_with("XDG_")
        || n == "TEMP"
        || n == "TMP"
        || n == "NARB_NATIVE_CACHE_DIR"
        || n == "NARB_DISABLE_NATIVE_CACHE")
}

/// Files in `DSH_HOME` deleted at every agent start and stop (spec §3.2): the cookie signing key and keys typed in
/// the UI (`.credentials.yaml`), settings written from the UI (`cordis.patch.yml`, `profiles\`), `.env`, a stray
/// `AGENTS.md`, and Computer Use app grants (`storages\cua_permissions_*.json`). Session history stays.
pub const HOME_CLEAN_FILES: [&str; 4] = [".credentials.yaml", "cordis.patch.yml", ".env", "AGENTS.md"];
pub const HOME_CLEAN_DIRS: [&str; 1] = ["profiles"];

/// `storages\cua_permissions_<hash>.json`
pub fn is_cua_permissions_file(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    n.starts_with("cua_permissions_") && n.ends_with(".json")
}

/// PTC REPL scripts DSH leaves in the session workspace (`.ptc-repl-<n>.js`).
pub fn is_ptc_repl_file(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    n.starts_with(".ptc-repl-") && n.ends_with(".js")
}

/// Folder name of the stress-test WorkRoot inside DSH's TEMP (`dsh\tmp\AfterSaleStress`).
pub fn stress_work_root(dsh_root: &Path) -> PathBuf {
    dsh_root.join("tmp").join(crate::tools::STRESS_WORK_DIR)
}

/// One step of stopping DSH (and of the leftovers cleanup at program start, which skips the first two).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StopStep {
    /// `session/cancel` for every running session (≤ 3 s).
    CancelSessions,
    /// Close our Job: node, shells, test tools, Computer Use helpers end.
    CloseJob,
    /// `stress-cleanup.ps1 -WorkRoot dsh\tmp\AfterSaleStress`: it reads the run's record (`run.json`: pids, bin
    /// folder, the TEMP HWiNFO used) from the WorkRoot, so it must run while `tmp\` is still intact.
    StressCleanup,
    /// [`cleanup_dirs`]: `conn-*`, home secrets, `tmp\` + `work\` emptied, PTC scripts, Computer Use logs.
    CleanDirs,
}

/// Order of the stop (review 3.5.0 #3: the stress cleanup used to find `tmp\` already emptied).
pub fn stop_steps(work_root_exists: bool) -> Vec<StopStep> {
    let mut v = vec![StopStep::CancelSessions, StopStep::CloseJob];
    if work_root_exists {
        v.push(StopStep::StressCleanup);
    }
    v.push(StopStep::CleanDirs);
    v
}

/// What [`cleanup_dirs`] did.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct CleanupReport {
    pub conn_dirs: usize,
    pub cua_logs: usize,
    /// `.credentials.yaml` still there + entries left in `tmp\` (files still locked).
    pub left: usize,
}

/// Removes every `conn-*` folder in `root`.
pub fn remove_conn_dirs(root: &Path, remove_dir: &dyn Fn(&Path)) -> usize {
    let mut n = 0;
    if let Ok(rd) = std::fs::read_dir(root) {
        for e in rd.flatten() {
            if e.file_name().to_string_lossy().starts_with("conn-") {
                remove_dir(&e.path());
                n += 1;
            }
        }
    }
    n
}

/// Deletes what may hold secrets or UI-made settings in `DSH_HOME` (spec 3.5.0 §3.2); session history stays.
pub fn clean_home(home: &Path, remove_dir: &dyn Fn(&Path)) {
    for f in HOME_CLEAN_FILES {
        let _ = std::fs::remove_file(home.join(f));
    }
    for d in HOME_CLEAN_DIRS {
        remove_dir(&home.join(d));
    }
    if let Ok(rd) = std::fs::read_dir(home.join("storages")) {
        for e in rd.flatten() {
            if is_cua_permissions_file(&e.file_name().to_string_lossy()) {
                let _ = std::fs::remove_file(e.path());
            }
        }
    }
}

/// Removes everything inside `dir` (the folder itself stays).
pub fn empty_dir(dir: &Path, remove_dir: &dyn Fn(&Path)) {
    if let Ok(rd) = std::fs::read_dir(dir) {
        for e in rd.flatten() {
            let p = e.path();
            if e.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                remove_dir(&p);
            } else {
                let _ = std::fs::remove_file(&p);
            }
        }
    }
}

/// DSH cleanup (spec 3.5.0 §3.6) of `dsh_root` (`%LOCALAPPDATA%\AfterSale\dsh`) and the component folders
/// `components_dsh\*` after the Job is closed — and only after [`StopStep::StressCleanup`].
pub fn cleanup_dirs(dsh_root: &Path, components_dsh: &Path, remove_dir: &dyn Fn(&Path)) -> CleanupReport {
    let home = dsh_root.join("home");
    let tmp = dsh_root.join("tmp");
    let conn_dirs = remove_conn_dirs(dsh_root, remove_dir);
    clean_home(&home, remove_dir);
    empty_dir(&tmp, remove_dir);
    empty_dir(&dsh_root.join("work"), remove_dir);
    let workspace = dsh_root.join("docs").join("deepseek-harness").join("default-workspace");
    if let Ok(rd) = std::fs::read_dir(workspace) {
        for e in rd.flatten() {
            if is_ptc_repl_file(&e.file_name().to_string_lossy()) {
                let _ = std::fs::remove_file(e.path());
            }
        }
    }
    let mut cua_logs = 0;
    if let Ok(rd) = std::fs::read_dir(components_dsh) {
        for e in rd.flatten() {
            for arch in ["win-x64", "win-arm64"] {
                let f = CUA_HELPER_DIR.iter().fold(e.path(), |p, s| p.join(s)).join(arch).join("dsh-cua-windows.log");
                if f.is_file() && std::fs::remove_file(&f).is_ok() {
                    cua_logs += 1;
                }
            }
        }
    }
    let left = usize::from(home.join(".credentials.yaml").exists()) + std::fs::read_dir(&tmp).map(|r| r.count()).unwrap_or(0);
    CleanupReport { conn_dirs, cua_logs, left }
}

/// `app\node_modules\@deepseek-ai\dsh-cua-windows\native\bin` inside a bundle (helpers in `win-x64` / `win-arm64`).
const CUA_HELPER_DIR: [&str; 6] = ["app", "node_modules", "@deepseek-ai", "dsh-cua-windows", "native", "bin"];

/// Windows Graphics Capture service (needed by DSH's Computer Use), spec §1.4: the `Start` value of
/// `HKLM\SYSTEM\CurrentControlSet\Services\CaptureService` (`template`) and of every per-user `CaptureService_*`
/// instance (`instances`; `None` = could not enumerate). Any `4` (disabled) → `disabled`; template missing or
/// anything unreadable → `unknown`; else `ok`.
pub fn capture_service_state(template: Option<u32>, instances: Option<&[Option<u32>]>) -> &'static str {
    let inst = instances.unwrap_or(&[]);
    if template == Some(4) || inst.iter().any(|s| *s == Some(4)) {
        return "disabled";
    }
    if template.is_none() || instances.is_none() || inst.iter().any(|s| s.is_none()) {
        return "unknown";
    }
    "ok"
}

#[cfg(test)]
mod tests {
    use super::*;

    const T: &str = "Ab3_-xYz0123456789Ab3_-xYz0123456789Ab3_-xY";

    #[test]
    fn ready_line() {
        assert_eq!(parse_ready_line(&format!("dsh web: http://127.0.0.1:47911/?token={T}")), Some((47911, T.to_string())));
        assert_eq!(parse_ready_line(&format!("  dsh web: http://127.0.0.1:5/?token={T}\r")), Some((5, T.to_string())));
        for bad in [
            "dsh web: http://127.0.0.1:47911/".to_string(),
            format!("dsh web: http://localhost:47911/?token={T}"),
            format!("dsh web: http://127.0.0.1:0/?token={T}"),
            format!("dsh web: http://127.0.0.1:47911/?token={T}&x=1"),
            "dsh web: http://127.0.0.1:47911/?token=".to_string(),
            format!("info: http://127.0.0.1:47911/?token={T}"),
        ] {
            assert_eq!(parse_ready_line(&bad), None, "{bad}");
        }
    }

    #[test]
    fn redact_removes_tokens() {
        let l = format!("dsh web: http://127.0.0.1:47911/?token={T}");
        assert_eq!(redact(&l), "dsh web: http://127.0.0.1:47911/?token=<redacted>");
        assert_eq!(redact(&format!("a token={T} b token={T}&c")), "a token=<redacted> b token=<redacted>&c");
        assert_eq!(redact("nothing here"), "nothing here");
        assert!(!redact(&format!("x?token={T}")).contains(T));
    }

    #[test]
    fn pair_host() {
        assert_eq!(pair_host_port("127.0.0.1:47401"), Some(47401));
        for bad in ["localhost:47401", "127.0.0.1", "127.0.0.1:", "127.0.0.1:0", "127.0.0.1:70000", "127.0.0.1:47401 ", "evil:1",
            "127.0.0.1:+1", "127.0.0.1:47401@x", "[::1]:47401", "127.0.0.10:47401"] {
            assert_eq!(pair_host_port(bad), None, "{bad}");
        }
    }

    #[test]
    fn login_exchange() {
        let req = login_request(T, 47401);
        assert!(req.starts_with(&format!("GET /?token={T} HTTP/1.1\r\nHost: 127.0.0.1:47401\r\n")));
        assert!(req.ends_with("\r\n\r\n"));
        // the 303 DSH 0.3.0-rc.2 sends (headers as seen on the wire)
        let resp = b"HTTP/1.1 303 See Other\r\nlocation: ./\r\nset-cookie: dsh-auth-zhFQzqUpdFoMIHNtMJhoiGBFjVcc8Tzx6If0JAbvq38=v1.eyJh.c2ln; Max-Age=2592000; Path=/; Expires=Thu, 14 Jan 2027 04:43:24 GMT; HttpOnly; SameSite=Strict\r\ncontent-length: 0\r\nconnection: close\r\n\r\n";
        let c = parse_login_response(resp).unwrap();
        assert_eq!(c.name, "dsh-auth-zhFQzqUpdFoMIHNtMJhoiGBFjVcc8Tzx6If0JAbvq38");
        assert_eq!(c.value, "v1.eyJh.c2ln");
        assert_eq!(c.max_age, Some(2_592_000));
        assert_eq!(c.header(), "dsh-auth-zhFQzqUpdFoMIHNtMJhoiGBFjVcc8Tzx6If0JAbvq38=v1.eyJh.c2ln");
        assert_eq!(
            c.pair_json(),
            json!({ "path": "/", "cookie": { "name": "dsh-auth-zhFQzqUpdFoMIHNtMJhoiGBFjVcc8Tzx6If0JAbvq38", "value": "v1.eyJh.c2ln", "maxAge": 2592000 } })
        );
        assert!(!format!("{c:?}").contains("v1.eyJh"), "Debug never shows the value");
        assert!(parse_login_response(b"HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\n\r\n").unwrap_err().contains("401"));
        assert!(parse_login_response(b"HTTP/1.1 303 See Other\r\nlocation: ./\r\n\r\n").is_err());
        assert!(parse_login_response(b"HTTP/1.1 303 See Other\r\nSet-Cookie: other=1\r\n\r\n").is_err());
        assert!(parse_login_response(b"").is_err());
        assert_eq!(parse_set_cookie("a=b").unwrap().max_age, None);
        assert!(parse_set_cookie("a b=c").is_none());
        assert!(parse_set_cookie("=c").is_none());
    }

    #[test]
    fn rpc() {
        let b: Value = serde_json::from_str(&rpc_body("session/list", json!({ "_request": {} }))).unwrap();
        assert_eq!(b, json!({ "type": "client-request", "rpcId": "aftersale", "method": "session/list", "payload": { "args": { "_request": {} } } }));
        let ok = json!({ "type": "server-response", "rpcId": "1", "result": { "ok": true, "value": { "default": { "provider": "support", "model": "m" }, "routableProviders": ["support"] } } });
        assert_eq!(catalog_default_provider(rpc_value(&ok).unwrap()), Some("support"));
        let err = json!({ "result": { "ok": false, "error": { "code": "gateway/arguments-invalid", "message": "unexpected \"request\"" } } });
        assert_eq!(rpc_value(&err).unwrap_err(), "unexpected \"request\"");
        assert!(rpc_value(&json!({})).is_err());
        let list = json!({ "items": [
            { "sessionId": "session-a", "running": true, "blank": false },
            { "sessionId": "session-b", "running": false },
            { "sessionId": "session-c", "running": true }
        ] });
        assert_eq!(running_session_ids(&list), vec!["session-a", "session-c"]);
        assert!(running_session_ids(&json!({})).is_empty());
    }

    #[test]
    fn environment_filter() {
        for drop in ["SHELL", "OTEL_EXPORTER", "DSH_HOME", "dsh_profile", "OPENAI_API_KEY", "DEEPSEEK_BASE_URL", "NODE_OPTIONS", "npm_config_prefix",
            "XDG_CONFIG_HOME", "TEMP", "tmp", "NARB_NATIVE_CACHE_DIR"] {
            assert!(!keep_env(drop), "{drop}");
        }
        for keep in ["PATH", "SystemRoot", "USERPROFILE", "LOCALAPPDATA", "HTTPS_PROXY", "http_proxy", "NO_PROXY", "COMPUTERNAME", "PATHEXT"] {
            assert!(keep_env(keep), "{keep}");
        }
    }

    #[test]
    fn cleanup_names() {
        assert!(is_cua_permissions_file("cua_permissions_0123abcd.json"));
        assert!(!is_cua_permissions_file("workspace.json"));
        assert!(is_ptc_repl_file(".ptc-repl-12.js"));
        assert!(!is_ptc_repl_file("ptc-repl-12.js") && !is_ptc_repl_file(".ptc-repl-1.ts"));
        assert!(HOME_CLEAN_FILES.contains(&".credentials.yaml") && HOME_CLEAN_DIRS.contains(&"profiles"));
    }

    fn scratch(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("as-dshrun-{name}-{}", crate::util::random_hex(4)));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn touch(p: &Path) {
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, b"x").unwrap();
    }

    #[test]
    fn stop_order_stress_cleanup_before_tmp_is_emptied() {
        let s = stop_steps(true);
        assert_eq!(s, vec![StopStep::CancelSessions, StopStep::CloseJob, StopStep::StressCleanup, StopStep::CleanDirs]);
        let pos = |x| s.iter().position(|y| *y == x).unwrap();
        assert!(pos(StopStep::CloseJob) < pos(StopStep::StressCleanup), "tools must be dead before the cleanup script");
        assert!(pos(StopStep::StressCleanup) < pos(StopStep::CleanDirs), "the script needs the WorkRoot record");
        assert_eq!(stop_steps(false), vec![StopStep::CancelSessions, StopStep::CloseJob, StopStep::CleanDirs]);
        assert!(stress_work_root(Path::new("/x/dsh")).ends_with(Path::new("tmp").join("AfterSaleStress")));
    }

    #[test]
    fn cleanup_dirs_removes_secrets_and_temp_keeps_history() {
        let root = scratch("root");
        let comps = scratch("comps");
        let rm = |p: &Path| {
            let _ = std::fs::remove_dir_all(p);
        };
        // what a DSH run leaves
        touch(&root.join("conn-ab12").join("aftersale.patch.yml"));
        touch(&root.join("home").join(".credentials.yaml"));
        touch(&root.join("home").join("cordis.patch.yml"));
        touch(&root.join("home").join(".env"));
        touch(&root.join("home").join("AGENTS.md"));
        touch(&root.join("home").join("profiles").join("web").join("cordis.yml"));
        touch(&root.join("home").join("storages").join("cua_permissions_abcd.json"));
        touch(&root.join("home").join("storages").join("workspace.json"));
        touch(&root.join("home").join("sessions").join("w").join("s1").join("session.v4.jsonl.zstd"));
        touch(&stress_work_root(&root).join("run.json"));
        touch(&root.join("tmp").join("dsh-spill-1"));
        touch(&root.join("work").join("x.txt"));
        let ws = root.join("docs").join("deepseek-harness").join("default-workspace");
        touch(&ws.join(".ptc-repl-3.js"));
        touch(&ws.join("report.txt"));
        let helper = CUA_HELPER_DIR.iter().fold(comps.join("0.3.0-rc.2-arm64"), |p, s| p.join(s)).join("win-x64");
        touch(&helper.join("dsh-cua-windows.log"));
        touch(&helper.join("dsh-cua-windows.exe"));

        let r = cleanup_dirs(&root, &comps, &rm);
        assert_eq!(r, CleanupReport { conn_dirs: 1, cua_logs: 1, left: 0 });
        assert!(!root.join("conn-ab12").exists());
        for f in [".credentials.yaml", "cordis.patch.yml", ".env", "AGENTS.md", "profiles"] {
            assert!(!root.join("home").join(f).exists(), "{f}");
        }
        assert!(!root.join("home").join("storages").join("cua_permissions_abcd.json").exists());
        assert!(root.join("home").join("storages").join("workspace.json").exists());
        assert!(root.join("home").join("sessions").join("w").join("s1").join("session.v4.jsonl.zstd").exists(), "history stays");
        assert!(root.join("tmp").is_dir() && std::fs::read_dir(root.join("tmp")).unwrap().count() == 0);
        assert!(!stress_work_root(&root).exists(), "so the stress cleanup has to run before this");
        assert!(std::fs::read_dir(root.join("work")).unwrap().count() == 0);
        assert!(!ws.join(".ptc-repl-3.js").exists() && ws.join("report.txt").exists());
        assert!(!helper.join("dsh-cua-windows.log").exists() && helper.join("dsh-cua-windows.exe").exists());
        // idempotent, also on a missing tree
        assert_eq!(cleanup_dirs(&root, &comps, &rm), CleanupReport::default());
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&comps);
        assert_eq!(cleanup_dirs(&root, &comps, &rm), CleanupReport::default());
    }

    #[test]
    fn capture_service() {
        assert_eq!(capture_service_state(Some(3), Some(&[Some(3), Some(2)])), "ok");
        assert_eq!(capture_service_state(Some(3), Some(&[])), "ok");
        assert_eq!(capture_service_state(Some(4), Some(&[])), "disabled");
        assert_eq!(capture_service_state(Some(3), Some(&[Some(3), Some(4)])), "disabled");
        assert_eq!(capture_service_state(None, Some(&[Some(4)])), "disabled");
        assert_eq!(capture_service_state(None, Some(&[])), "unknown");
        assert_eq!(capture_service_state(Some(3), None), "unknown");
        assert_eq!(capture_service_state(Some(3), Some(&[None])), "unknown");
    }
}
