//! Built-in component manifest (`components/manifest.json`, compiled in).

use serde::Deserialize;
use std::collections::BTreeMap;

/// The manifest file shipped in the repo. Only versions listed here can ever be installed.
pub const MANIFEST_JSON: &str = include_str!("../../../components/manifest.json");

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Arch {
    X64,
    Arm64,
}

impl Arch {
    /// Architecture this binary was compiled for.
    pub fn current() -> Arch {
        if cfg!(target_arch = "aarch64") {
            Arch::Arm64
        } else {
            Arch::X64
        }
    }
    pub fn as_str(self) -> &'static str {
        match self {
            Arch::X64 => "x64",
            Arch::Arm64 => "arm64",
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct Asset {
    pub url: String,
    pub sha256: String,
    #[serde(default)]
    pub size: u64,
}

impl Asset {
    /// `false` while the manifest still carries a placeholder such as `TBD`.
    pub fn is_pinned(&self) -> bool {
        self.sha256.len() == 64 && self.sha256.bytes().all(|b| b.is_ascii_hexdigit())
    }
    /// File name part of the URL.
    pub fn file_name(&self) -> &str {
        self.url.rsplit('/').next().unwrap_or("download.bin")
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct PerArch {
    pub x64: Asset,
    pub arm64: Asset,
}

impl PerArch {
    pub fn get(&self, arch: Arch) -> &Asset {
        match arch {
            Arch::X64 => &self.x64,
            Arch::Arm64 => &self.arm64,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct VersionedComponent {
    pub version: String,
    pub x64: Asset,
    pub arm64: Asset,
}

impl VersionedComponent {
    pub fn get(&self, arch: Arch) -> &Asset {
        match arch {
            Arch::X64 => &self.x64,
            Arch::Arm64 => &self.arm64,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct OpenCode {
    pub default: String,
    pub versions: BTreeMap<String, PerArch>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RustdeskServer {
    pub host: String,
    pub relay: String,
    pub key: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Manifest {
    /// Official RustDesk — bundled by the controller only (`controller/scripts/prepare-resources.js`).
    pub rustdesk: VersionedComponent,
    /// AfterSaleRD = our renamed RustDesk 1.5.3 build (`mgitclau/rustdesk`), embedded in the controlled program
    /// (`src-tauri/build.rs`, `scripts/fetch-rustdesk.ps1`).
    pub aftersalerd: VersionedComponent,
    pub opencode: OpenCode,
    #[serde(rename = "windowsMcp")]
    pub windows_mcp: VersionedComponent,
    #[serde(rename = "rustdeskServer")]
    pub rustdesk_server: RustdeskServer,
}

impl Manifest {
    pub fn builtin() -> Manifest {
        serde_json::from_str(MANIFEST_JSON).expect("components/manifest.json is invalid")
    }

    /// Asset for an OpenCode version on this arch, if the version is in the manifest.
    pub fn opencode_asset(&self, version: &str, arch: Arch) -> Option<&Asset> {
        self.opencode.versions.get(version).map(|v| v.get(arch))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builtin_manifest_parses() {
        let m = Manifest::builtin();
        assert_eq!(m.rustdesk.version, "1.5.3");
        assert!(m.rustdesk.x64.is_pinned());
        assert!(m.rustdesk.arm64.is_pinned());
        assert!(m.rustdesk.x64.url.starts_with("https://github.com/rustdesk/rustdesk/"), "controller keeps the official build");
        assert_eq!(m.aftersalerd.version, "1.5.3-as1");
        let base = "https://github.com/mgitclau/rustdesk/releases/download/1.5.3-as1/";
        assert_eq!(m.aftersalerd.get(Arch::X64).url, format!("{base}AfterSaleRD-1.5.3-as1-x86_64.exe"));
        assert_eq!(m.aftersalerd.get(Arch::Arm64).url, format!("{base}AfterSaleRD-1.5.3-as1-aarch64.exe"));
        assert!(m.opencode.versions.contains_key(&m.opencode.default));
        let oc = m.opencode_asset(&m.opencode.default, Arch::X64).unwrap();
        assert!(oc.url.contains("x64-baseline"), "x64 must use the baseline build");
        assert!(m.opencode_asset("0.0.0", Arch::X64).is_none());
        assert_eq!(m.rustdesk_server.host, "129.225.174.172");
        assert_eq!(m.windows_mcp.get(Arch::Arm64).file_name(), "windows-mcp-0.9.1-py3.14.10-win-arm64.zip");
    }
}
