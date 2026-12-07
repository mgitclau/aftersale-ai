//! Merging our keys into RustDesk's TOML config files without discarding anything else
//! (parse, merge, write back as UTF-8 without BOM). Since 3.2.4 the files are our own RustDesk's
//! (`%APPDATA%\AfterSaleRD\config\AfterSaleRD*.toml`, same formats as `RustDesk*.toml`; contract §6).

use toml_edit::{value, DocumentMut, Item, Table};

/// RustDesk server the customer selected (built-in or their own).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServerSettings {
    /// `host` or `host:port` of the ID/rendezvous server.
    pub host: String,
    /// Relay server; `None` lets RustDesk use the one announced by the ID server (or host:21117).
    pub relay: Option<String>,
    /// Server public key (Base64).
    pub key: String,
}

/// Options the controlled side owns in `AfterSaleRD2.toml` `[options]` (= RustDesk2.toml format, contract §5).
/// `None` = remove the key so RustDesk's default applies.
pub fn controlled_options(server: &ServerSettings) -> Vec<(&'static str, Option<String>)> {
    let y = |s: &str| Some(s.to_string());
    vec![
        ("custom-rendezvous-server", Some(server.host.trim().to_string())),
        ("relay-server", server.relay.as_ref().map(|r| r.trim().to_string()).filter(|r| !r.is_empty())),
        ("key", Some(server.key.trim().to_string())),
        // ID + 8-digit permanent password, no accept click; temporary password disabled.
        ("approve-mode", y("password")),
        ("verification-method", y("use-permanent-password")),
        // 'full' would force every permission on (clipboard!), 'view' would block the tunnel.
        ("access-mode", y("custom")),
        ("enable-keyboard", y("Y")),
        ("enable-clipboard", y("N")),
        ("enable-file-transfer", y("Y")),
        ("enable-tunnel", y("Y")),
        ("enable-record-session", y("N")),
        ("allow-auto-record-incoming", y("N")),
        ("enable-terminal", y("N")),
        ("enable-camera", y("N")),
        ("enable-remote-restart", y("N")),
        ("enable-lan-discovery", y("N")),
        // Keep RustDesk's connection window visible to the customer (PRD 4.3).
        ("allow-hide-cm", None),
        // Safety net: settings that keep staff out. Up to 3.2.3 our RustDesk shared the customer's config and
        // inherited e.g. their `stop-service = 'Y'` (never registers: "無法連線到 RustDesk 伺服器"). Our own config
        // dir should never contain them, but if it does they must go.
        ("stop-service", None),                // service stopped → no registration, nobody can connect
        ("whitelist", None),                   // IP whitelist → staff's IP rejected
        ("allow-only-conn-window-open", None), // only while the main window is open → we hide it
    ]
}

/// Local (UI-side) options we set in `AfterSaleRD_local.toml` (= RustDesk_local.toml format).
pub fn local_options() -> Vec<(&'static str, Option<String>)> {
    vec![("enable-check-update", Some("N".to_string()))]
}

fn parse(text: &str) -> (DocumentMut, bool) {
    let t = text.strip_prefix('\u{feff}').unwrap_or(text);
    match t.parse::<DocumentMut>() {
        Ok(d) => (d, true),
        Err(_) => (DocumentMut::new(), false),
    }
}

/// Result of a merge: new file text and whether the old text could be parsed.
pub struct Merged {
    pub text: String,
    pub parsed_ok: bool,
}

/// Sets/removes keys inside the `[options]` table, keeping every other key and table.
pub fn merge_options(existing: &str, set: &[(&str, Option<String>)]) -> Merged {
    let (mut doc, parsed_ok) = parse(existing);
    let ok_table = doc.get("options").map(|i| i.is_table_like()).unwrap_or(false);
    if !ok_table {
        doc.insert("options", Item::Table(Table::new()));
    }
    let opts = doc
        .get_mut("options")
        .and_then(|i| i.as_table_like_mut())
        .expect("options table present");
    for (k, v) in set {
        match v {
            Some(v) => {
                opts.insert(k, value(v.as_str()));
            }
            None => {
                opts.remove(k);
            }
        }
    }
    Merged { text: doc.to_string(), parsed_ok }
}

/// Top-level value for [`merge_root`].
#[derive(Debug, Clone)]
pub enum RootValue {
    Str(String),
    Bool(bool),
}

/// Sets top-level keys (e.g. `password`, `salt`, `key_confirmed` in `AfterSaleRD.toml` = RustDesk.toml format).
pub fn merge_root(existing: &str, set: &[(&str, RootValue)]) -> Merged {
    let (mut doc, parsed_ok) = parse(existing);
    for (k, v) in set {
        let item = match v {
            RootValue::Str(s) => value(s.as_str()),
            RootValue::Bool(b) => value(*b),
        };
        doc.insert(k, item);
    }
    Merged { text: doc.to_string(), parsed_ok }
}

/// Reads a top-level string value.
pub fn root_str(text: &str, key: &str) -> Option<String> {
    let (doc, _) = parse(text);
    doc.get(key).and_then(|i| i.as_str()).map(|s| s.to_string())
}

/// Reads an `[options]` string value.
pub fn option_str(text: &str, key: &str) -> Option<String> {
    let (doc, _) = parse(text);
    doc.get("options")
        .and_then(|i| i.as_table_like())
        .and_then(|t| t.get(key))
        .and_then(|i| i.as_str())
        .map(|s| s.to_string())
}

/// `true` once RustDesk has registered its key with the ID server
/// (`key_confirmed = true` and, if present, `[keys_confirmed] "<host:port>" = true`).
pub fn is_registered(rustdesk_toml: &str, rendezvous_host_port: &str) -> bool {
    let (doc, _) = parse(rustdesk_toml);
    let confirmed = doc.get("key_confirmed").and_then(|i| i.as_bool()).unwrap_or(false);
    if !confirmed {
        return false;
    }
    match doc.get("keys_confirmed").and_then(|i| i.as_table_like()) {
        Some(t) => t.get(rendezvous_host_port).and_then(|i| i.as_bool()).unwrap_or(false),
        None => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const RUSTDESK2: &str = r#"rendezvous_server = '129.225.174.172:21116'
nat_type = 1
serial = 0
unlock_pin = ''
trusted_devices = ''

[options]
custom-rendezvous-server = 'old.example.com'
av1-test = 'Y'
allow-hide-cm = 'Y'
relay-server = 'old-relay'
"#;

    fn server() -> ServerSettings {
        ServerSettings {
            host: "129.225.174.172".into(),
            relay: Some("129.225.174.172".into()),
            key: "jB+0HRv2NXRRANpuc9Pg9LEfAKSgsoxqlirUiuIknwU=".into(),
        }
    }

    #[test]
    fn merge_keeps_foreign_keys() {
        let m = merge_options(RUSTDESK2, &controlled_options(&server()));
        assert!(m.parsed_ok);
        let t = &m.text;
        assert_eq!(option_str(t, "custom-rendezvous-server").as_deref(), Some("129.225.174.172"));
        assert_eq!(option_str(t, "approve-mode").as_deref(), Some("password"));
        assert_eq!(option_str(t, "verification-method").as_deref(), Some("use-permanent-password"));
        assert_eq!(option_str(t, "enable-clipboard").as_deref(), Some("N"));
        assert_eq!(option_str(t, "av1-test").as_deref(), Some("Y"), "foreign option kept");
        assert_eq!(option_str(t, "allow-hide-cm"), None, "removed");
        assert_eq!(root_str(t, "rendezvous_server").as_deref(), Some("129.225.174.172:21116"));
        assert!(t.contains("nat_type = 1"));
        // Re-merging is idempotent.
        let again = merge_options(t, &controlled_options(&server()));
        assert_eq!(&again.text, t);
    }

    /// What a customer's own RustDesk may have left in RustDesk2.toml (3.2.3 field report: `stop-service = 'Y'`
    /// inherited through the shared config → our RustDesk never registered).
    const CUSTOMER_RUSTDESK2: &str = r#"rendezvous_server = 'rs-ny.rustdesk.com:21116'
nat_type = 2
serial = 3

[options]
stop-service = 'Y'
whitelist = '192.168.1.0/24'
allow-only-conn-window-open = 'Y'
theme = 'dark'
enable-udp-punch = 'N'
local-ip-addr = '192.168.1.23'
"#;

    #[test]
    fn blocking_options_are_removed_foreign_keys_kept() {
        let m = merge_options(CUSTOMER_RUSTDESK2, &controlled_options(&server()));
        assert!(m.parsed_ok);
        let t = &m.text;
        assert_eq!(option_str(t, "stop-service"), None, "stop-service removed");
        assert_eq!(option_str(t, "whitelist"), None, "whitelist removed");
        assert_eq!(option_str(t, "allow-only-conn-window-open"), None, "allow-only-conn-window-open removed");
        assert!(!t.contains("stop-service"));
        // ours are set
        assert_eq!(option_str(t, "custom-rendezvous-server").as_deref(), Some("129.225.174.172"));
        assert_eq!(option_str(t, "key").as_deref(), Some("jB+0HRv2NXRRANpuc9Pg9LEfAKSgsoxqlirUiuIknwU="));
        assert_eq!(option_str(t, "approve-mode").as_deref(), Some("password"));
        // everything else stays as it was
        assert_eq!(option_str(t, "theme").as_deref(), Some("dark"));
        assert_eq!(option_str(t, "enable-udp-punch").as_deref(), Some("N"));
        assert_eq!(option_str(t, "local-ip-addr").as_deref(), Some("192.168.1.23"));
        assert_eq!(root_str(t, "rendezvous_server").as_deref(), Some("rs-ny.rustdesk.com:21116"));
        assert!(t.contains("nat_type = 2") && t.contains("serial = 3"));
        // idempotent
        assert_eq!(merge_options(t, &controlled_options(&server())).text, *t);
    }

    #[test]
    fn removed_keys_absent_is_a_no_op() {
        // A fresh config (no blocking keys) gets only our keys; nothing to remove, nothing invented.
        let m = merge_options("", &controlled_options(&server()));
        assert!(m.parsed_ok);
        for k in ["stop-service", "whitelist", "allow-only-conn-window-open", "allow-hide-cm"] {
            assert_eq!(option_str(&m.text, k), None, "{k}");
        }
        assert_eq!(option_str(&m.text, "enable-tunnel").as_deref(), Some("Y"));
    }

    #[test]
    fn custom_server_without_relay_removes_relay() {
        let s = ServerSettings { host: "rd.example.com:30000".into(), relay: None, key: "k".into() };
        let m = merge_options(RUSTDESK2, &controlled_options(&s));
        assert_eq!(option_str(&m.text, "relay-server"), None);
        assert_eq!(option_str(&m.text, "custom-rendezvous-server").as_deref(), Some("rd.example.com:30000"));
    }

    #[test]
    fn merge_into_empty_and_bom_and_garbage() {
        let m = merge_options("", &local_options());
        assert!(m.parsed_ok);
        assert_eq!(option_str(&m.text, "enable-check-update").as_deref(), Some("N"));
        let m = merge_options("\u{feff}[options]\nfoo = 'x'\n", &local_options());
        assert!(m.parsed_ok);
        assert_eq!(option_str(&m.text, "foo").as_deref(), Some("x"));
        let m = merge_options("this is = = not toml", &local_options());
        assert!(!m.parsed_ok);
        assert_eq!(option_str(&m.text, "enable-check-update").as_deref(), Some("N"));
    }

    #[test]
    fn root_merge_for_password() {
        let existing = "enc_id = '00abc'\nkey_pair = [[1, 2], [3]]\nkey_confirmed = true\n\n[keys_confirmed]\n\"129.225.174.172:21116\" = true\n";
        assert!(is_registered(existing, "129.225.174.172:21116"));
        assert!(!is_registered(existing, "other:21116"));
        let m = merge_root(
            existing,
            &[
                ("password", RootValue::Str("01xyz".into())),
                ("salt", RootValue::Str("s".into())),
                ("key_confirmed", RootValue::Bool(false)),
            ],
        );
        assert!(m.parsed_ok);
        assert_eq!(root_str(&m.text, "password").as_deref(), Some("01xyz"));
        assert_eq!(root_str(&m.text, "enc_id").as_deref(), Some("00abc"));
        assert!(!is_registered(&m.text, "129.225.174.172:21116"));
        // keys_confirmed table must still be a table after the root keys.
        let reparsed: DocumentMut = m.text.parse().unwrap();
        assert!(reparsed.get("keys_confirmed").unwrap().is_table());
        let fresh = merge_root("", &[("password", RootValue::Str("01a".into()))]);
        assert_eq!(fresh.text.trim(), "password = \"01a\"");
    }
}
