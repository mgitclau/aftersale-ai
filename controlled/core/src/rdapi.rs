//! Control pipe of AfterSaleRD, the headless RustDesk engine (fork `mgitclau/rustdesk`, `src/aftersale.rs`).
//!
//! The engine runs as `AfterSaleRD.exe --server` with the token in [`TOKEN_ENV`] and answers one JSON line per
//! request line on [`PIPE_NAME`] (ACL: same Windows user + SYSTEM). This module builds the request lines and
//! parses the answers; the pipe I/O lives in the Windows program.

use serde::Deserialize;

/// `\\.\pipe\AfterSaleRD\query_aftersale`
pub const PIPE_NAME: &str = r"\\.\pipe\AfterSaleRD\query_aftersale";
/// Environment variable through which the engine receives the token.
pub const TOKEN_ENV: &str = "AFTERSALE_API_TOKEN";

/// One connection the engine has accepted (also the AI channel's port forward).
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct Client {
    pub conn_id: i32,
    #[serde(default)]
    pub peer_id: String,
    #[serde(default)]
    pub name: String,
    /// remote | file | port_forward | camera | terminal
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub authorized: bool,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq, Default)]
pub struct Status {
    #[serde(default)]
    pub id: String,
    /// Registered with a rendezvous server recently (RustDesk's online state > 0).
    #[serde(default)]
    pub online: bool,
    /// The server's key was confirmed since the engine started (we reset it before every start).
    #[serde(default)]
    pub key_confirmed: bool,
    /// The server's key was confirmed for the host sent in the request (`host:port`).
    #[serde(default)]
    pub host_key_confirmed: bool,
    #[serde(default)]
    pub elevated: bool,
    #[serde(default)]
    pub clients: Vec<Client>,
}

impl Status {
    /// Online at the server the customer selected: the ID can be reached.
    pub fn registered(&self) -> bool {
        self.online && self.key_confirmed && self.host_key_confirmed
    }

    /// Somebody is connected (any accepted connection, including file transfer and port forward).
    pub fn connected(&self) -> bool {
        self.clients.iter().any(|c| c.authorized)
    }

    /// The ID if it looks valid (RustDesk IDs are short alphanumeric strings).
    pub fn valid_id(&self) -> Option<String> {
        let id = self.id.trim();
        let ok = !id.is_empty() && id.len() <= 32 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
        ok.then(|| id.to_string())
    }
}

pub fn status_request(token: &str, host: &str) -> String {
    serde_json::json!({ "token": token, "cmd": "status", "host": host }).to_string()
}

pub fn set_password_request(token: &str, password: &str) -> String {
    serde_json::json!({ "token": token, "cmd": "set_password", "password": password }).to_string()
}

pub fn disconnect_all_request(token: &str) -> String {
    serde_json::json!({ "token": token, "cmd": "disconnect_all" }).to_string()
}

/// One answer line: `Ok(object)` when `"ok": true`, otherwise `Err(error text)`.
pub fn parse_response(line: &str) -> Result<serde_json::Value, String> {
    let v: serde_json::Value = serde_json::from_str(line.trim()).map_err(|e| format!("bad answer: {e}"))?;
    if v.get("ok").and_then(|x| x.as_bool()) == Some(true) {
        Ok(v)
    } else {
        Err(v.get("error").and_then(|x| x.as_str()).unwrap_or("unknown error").to_string())
    }
}

pub fn parse_status(line: &str) -> Result<Status, String> {
    let v = parse_response(line)?;
    serde_json::from_value(v).map_err(|e| format!("bad status: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requests_are_single_json_lines() {
        let r = status_request("tok", "1.2.3.4:21116");
        assert!(!r.contains('\n'));
        let v: serde_json::Value = serde_json::from_str(&r).unwrap();
        assert_eq!(v["cmd"], "status");
        assert_eq!(v["host"], "1.2.3.4:21116");
        let v: serde_json::Value = serde_json::from_str(&set_password_request("tok", "12\"34")).unwrap();
        assert_eq!(v["password"], "12\"34");
        let v: serde_json::Value = serde_json::from_str(&disconnect_all_request("tok")).unwrap();
        assert_eq!(v["cmd"], "disconnect_all");
        assert_eq!(v["token"], "tok");
    }

    #[test]
    fn parses_status() {
        let line = r#"{"ok":true,"id":"338938921","online":true,"online_state":57,"key_confirmed":true,
            "host_key_confirmed":true,"elevated":false,"cm_in_server":true,
            "clients":[{"conn_id":3,"peer_id":"297823200","name":"staff","kind":"port_forward","authorized":true}]}"#;
        let s = parse_status(&line.replace('\n', " ")).unwrap();
        assert_eq!(s.valid_id().as_deref(), Some("338938921"));
        assert!(s.registered());
        assert!(s.connected());
        assert_eq!(s.clients[0].kind, "port_forward");
    }

    #[test]
    fn not_registered_until_online_and_confirmed_at_this_host() {
        let ok = parse_status(r#"{"ok":true,"id":"1","online":true,"key_confirmed":true,"host_key_confirmed":true}"#).unwrap();
        assert!(ok.registered());
        for line in [
            r#"{"ok":true,"id":"1","online":true,"key_confirmed":true,"host_key_confirmed":false,"clients":[]}"#,
            r#"{"ok":true,"id":"1","online":false,"key_confirmed":true,"host_key_confirmed":true,"clients":[]}"#,
            // stale per-host entry from an earlier run, key not yet confirmed again
            r#"{"ok":true,"id":"1","online":true,"key_confirmed":false,"host_key_confirmed":true,"clients":[]}"#,
        ] {
            let s = parse_status(line).unwrap();
            assert!(!s.registered(), "{line}");
            assert!(!s.connected());
        }
    }

    #[test]
    fn unauthorized_client_does_not_count() {
        let s = parse_status(r#"{"ok":true,"id":"1","clients":[{"conn_id":1,"authorized":false}]}"#).unwrap();
        assert!(!s.connected());
    }

    #[test]
    fn errors_and_bad_ids() {
        assert_eq!(parse_response(r#"{"ok":false,"error":"unauthorized"}"#).unwrap_err(), "unauthorized");
        assert!(parse_response("garbage").is_err());
        let s = parse_status(r#"{"ok":true,"id":"12 34"}"#).unwrap();
        assert_eq!(s.valid_id(), None);
        let s = parse_status(r#"{"ok":true,"id":""}"#).unwrap();
        assert_eq!(s.valid_id(), None);
    }
}
