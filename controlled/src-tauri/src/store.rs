//! Persistent per-user state (`state.dat`, DPAPI-encrypted JSON): the current RustDesk password,
//! its expiry, the customer's own RustDesk servers, and (3.4.0) where HWiNFO was installed.

use serde::{Deserialize, Serialize};
use std::path::PathBuf;

pub const PASSWORD_TTL_MS: i64 = 24 * 60 * 60 * 1000;
pub const BUILTIN_ID: &str = "builtin";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomServer {
    pub id: String,
    pub name: String,
    pub host: String,
    pub key: String,
}

/// (3.4.0) An HWiNFO folder we installed (it holds the staff's Pro key). Recorded before the key is written, so a
/// crash cannot leave the key behind unnoticed: the next start removes it when `cleanup` is set.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HwinfoRecord {
    /// Random id of this install (a cleanup only removes the install it was started for).
    pub id: String,
    pub dir: String,
    #[serde(default)]
    pub exe: Option<String>,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub at_ms: i64,
    /// Delete it when the session ends (the staff's 斷開時刪除 setting).
    pub cleanup: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Persisted {
    #[serde(default)]
    pub password: String,
    #[serde(default)]
    pub expires_at: i64,
    #[serde(default)]
    pub servers: Vec<CustomServer>,
    #[serde(default)]
    pub active: String,
    #[serde(default)]
    pub hwinfo: Option<HwinfoRecord>,
}

pub struct Store {
    path: PathBuf,
    pub data: Persisted,
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

impl Store {
    pub fn load(path: PathBuf) -> Store {
        let data = std::fs::read(&path)
            .ok()
            .and_then(|enc| crate::win::dpapi_unprotect(&enc))
            .and_then(|plain| serde_json::from_slice::<Persisted>(&plain).ok())
            .unwrap_or_default();
        let mut s = Store { path, data };
        if s.data.active.is_empty() || (s.data.active != BUILTIN_ID && !s.data.servers.iter().any(|x| x.id == s.data.active)) {
            s.data.active = BUILTIN_ID.into();
        }
        s
    }

    pub fn save(&self) {
        let plain = match serde_json::to_vec(&self.data) {
            Ok(p) => p,
            Err(_) => return,
        };
        match crate::win::dpapi_protect(&plain) {
            Some(enc) => {
                if let Err(e) = crate::paths::write_atomic(&self.path, &enc) {
                    log::error!("saving state failed: {e}");
                }
            }
            None => log::error!("DPAPI protect failed"),
        }
    }

    /// `true` if the stored password is missing or older than 24 h.
    pub fn password_due(&self) -> bool {
        !aftersale_core::util::is_digits(&self.data.password, 8) || now_ms() >= self.data.expires_at
    }

    /// Generates and stores a new 8-digit password valid for 24 h.
    pub fn new_password(&mut self) -> String {
        let pw = aftersale_core::util::random_digits(8);
        self.data.password = pw.clone();
        self.data.expires_at = now_ms() + PASSWORD_TTL_MS;
        self.save();
        pw
    }
}
