//! Where everything lives on the customer's PC (all per-user, no admin needed).

use std::path::{Path, PathBuf};

#[derive(Debug, Clone)]
pub struct Paths {
    /// `%LOCALAPPDATA%\AfterSale`
    pub root: PathBuf,
    pub logs: PathBuf,
    /// The embedded AfterSaleRD engine (our headless RustDesk build), one sub-folder per engine version:
    /// `rustdesk\<version>\AfterSaleRD.exe`.
    pub rustdesk: PathBuf,
    pub components: PathBuf,
    pub downloads: PathBuf,
    /// OpenCode runtime dirs (`data`, `cache`, `state`, `xdgcfg`, `tmp`, `work`, `conn-*`).
    pub oc: PathBuf,
    /// (3.5.0) DeepSeek Harness runtime dirs (`home`, `agents`, `docs`, `tmp`, `work`, `narb`, `conn-*`; spec 3.5.0 §3.2).
    pub dsh: PathBuf,
    pub webview: PathBuf,
    pub state_file: PathBuf,
    /// `%APPDATA%\AfterSaleRD\config` — our RustDesk's own config. A RustDesk the customer may have
    /// (`%APPDATA%\RustDesk`) is never touched.
    pub rd_config: PathBuf,
    /// `rustdesk\<engine version>\AfterSaleRD.exe`: the engine we run (`AfterSaleRD.exe --server`). It is also the
    /// process that opens the controller's tunnel connections to our local API.
    pub rd_engine: PathBuf,
    /// `%LOCALAPPDATA%\aftersalerd`: where 3.2.4's portable AfterSaleRD unpacked itself. Removed at start.
    pub rd_old_unpack: PathBuf,
}

fn env_dir(var: &str, fallback: &[&str]) -> PathBuf {
    if let Some(v) = std::env::var_os(var) {
        if !v.is_empty() {
            return PathBuf::from(v);
        }
    }
    let mut p = PathBuf::from(std::env::var_os("USERPROFILE").unwrap_or_else(|| "C:\\Users\\Default".into()));
    for f in fallback {
        p.push(f);
    }
    p
}

impl Paths {
    pub fn new() -> Paths {
        let local = env_dir("LOCALAPPDATA", &["AppData", "Local"]);
        let roaming = env_dir("APPDATA", &["AppData", "Roaming"]);
        let root = local.join("AfterSale");
        Paths {
            logs: root.join("logs"),
            rustdesk: root.join("rustdesk"),
            components: root.join("components"),
            downloads: root.join("downloads"),
            oc: root.join("oc"),
            dsh: root.join("dsh"),
            webview: root.join("webview"),
            state_file: root.join("state.dat"),
            rd_config: roaming.join("AfterSaleRD").join("config"),
            rd_engine: root.join("rustdesk").join(env!("AS_RUSTDESK_VERSION")).join("AfterSaleRD.exe"),
            rd_old_unpack: local.join("aftersalerd"),
            root,
        }
    }

    pub fn ensure_dirs(&self) {
        for d in [&self.root, &self.logs, &self.rustdesk, &self.components, &self.downloads, &self.oc, &self.webview] {
            let _ = std::fs::create_dir_all(d);
        }
    }
}

/// Case-insensitive path equality (Windows).
pub fn same_path(a: &Path, b: &Path) -> bool {
    let norm = |p: &Path| p.to_string_lossy().replace('/', "\\").trim_end_matches('\\').to_lowercase();
    norm(a) == norm(b)
}

/// Writes a file atomically (temp file + rename).
pub fn write_atomic(path: &Path, data: &[u8]) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension(format!("tmp{}", std::process::id()));
    std::fs::write(&tmp, data)?;
    match std::fs::rename(&tmp, path) {
        Ok(()) => Ok(()),
        Err(e) => {
            let _ = std::fs::remove_file(&tmp);
            Err(e)
        }
    }
}

/// Removes a directory tree, retrying briefly (files may still be locked by exiting processes).
pub fn remove_dir_retry(dir: &Path) {
    for i in 0..10 {
        match std::fs::remove_dir_all(dir) {
            Ok(()) => return,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return,
            Err(e) => {
                if i == 9 {
                    log::warn!("could not remove {}: {e}", dir.display());
                }
                std::thread::sleep(std::time::Duration::from_millis(300));
            }
        }
    }
}
