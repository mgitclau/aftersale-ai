//! Built-in component manifest (`components/manifest.json`, compiled in).

use serde::{Deserialize, Deserializer};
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
    /// `"x64"` / `"arm64"` (e.g. the native OS architecture), anything else = x64.
    pub fn from_name(name: &str) -> Arch {
        if name.eq_ignore_ascii_case("arm64") || name.eq_ignore_ascii_case("aarch64") {
            Arch::Arm64
        } else {
            Arch::X64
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

/// (3.4.0) Stress-test bundle (`stress-run.ps1`, `stress-cleanup.ps1`, tools), GitHub release `stress-v<version>` of
/// this repo. Downloaded after `session/open`, unpacked to `components\stress\<version>-<arch>`.
#[derive(Debug, Clone, Deserialize)]
pub struct StressTools {
    pub version: String,
    pub x64: Asset,
    pub arm64: Asset,
}

impl StressTools {
    pub fn get(&self, arch: Arch) -> &Asset {
        match arch {
            Arch::X64 => &self.x64,
            Arch::Arm64 => &self.arm64,
        }
    }
}

/// A malformed or missing `stressTools` entry must never break the manifest (it only disables the stress tools).
fn lenient_stress<'de, D: Deserializer<'de>>(d: D) -> Result<Option<StressTools>, D::Error> {
    let v = serde_json::Value::deserialize(d)?;
    Ok(serde_json::from_value(v).ok())
}

/// (3.5.0) One pinned DeepSeek Harness bundle (`dsh.versions.<version>`): our own zip of Node + `npm ci` of
/// `@deepseek-ai/dsh` (release `dsh-v<version>-<bundle>` of this repo).
#[derive(Debug, Clone, Deserialize)]
pub struct DshVersion {
    /// Bundle build of that DSH version, e.g. `as1`.
    #[serde(default)]
    pub bundle: String,
    /// Node version inside the bundle, e.g. `24.24.0`.
    #[serde(default)]
    pub node: String,
    pub x64: Asset,
    pub arm64: Asset,
}

impl DshVersion {
    pub fn get(&self, arch: Arch) -> &Asset {
        match arch {
            Arch::X64 => &self.x64,
            Arch::Arm64 => &self.arm64,
        }
    }
}

/// (3.5.0) `dsh` entry: `{ "default": "0.3.0-rc.2", "versions": { "0.3.0-rc.2": DshVersion } }`.
#[derive(Debug, Clone, Deserialize)]
pub struct Dsh {
    pub default: String,
    pub versions: BTreeMap<String, DshVersion>,
}

/// A malformed or missing `dsh` entry must never break the manifest (it only makes DSH unavailable; OpenCode
/// keeps working). Versions that do not parse are dropped one by one; a default that is not listed → no entry.
fn lenient_dsh<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Dsh>, D::Error> {
    let v = serde_json::Value::deserialize(d)?;
    let default = match v.get("default").and_then(|x| x.as_str()) {
        Some(s) if !s.trim().is_empty() => s.trim().to_string(),
        _ => return Ok(None),
    };
    let mut versions = BTreeMap::new();
    if let Some(obj) = v.get("versions").and_then(|x| x.as_object()) {
        for (k, val) in obj {
            if let Ok(dv) = serde_json::from_value::<DshVersion>(val.clone()) {
                versions.insert(k.clone(), dv);
            }
        }
    }
    if !versions.contains_key(&default) {
        return Ok(None);
    }
    Ok(Some(Dsh { default, versions }))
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
    /// `None` when absent or not parseable. Placeholder values (sha256 `TBD`) parse; [`Asset::is_pinned`] then
    /// says the release is not available yet.
    #[serde(rename = "stressTools", default, deserialize_with = "lenient_stress")]
    pub stress_tools: Option<StressTools>,
    /// (3.5.0) DeepSeek Harness bundles; `None` when absent or not parseable (DSH unavailable, OpenCode unaffected).
    /// Placeholder values (sha256 `TBD`) parse; [`Asset::is_pinned`] then says the release is not available yet.
    #[serde(default, deserialize_with = "lenient_dsh")]
    pub dsh: Option<Dsh>,
}

impl Manifest {
    pub fn builtin() -> Manifest {
        serde_json::from_str(MANIFEST_JSON).expect("components/manifest.json is invalid")
    }

    /// Asset for an OpenCode version on this arch, if the version is in the manifest.
    pub fn opencode_asset(&self, version: &str, arch: Arch) -> Option<&Asset> {
        self.opencode.versions.get(version).map(|v| v.get(arch))
    }

    /// (3.5.0) Asset of a DSH version on this arch, if the version is in the manifest (pinned or not).
    pub fn dsh_asset(&self, version: &str, arch: Arch) -> Option<&Asset> {
        self.dsh.as_ref()?.versions.get(version).map(|v| v.get(arch))
    }

    /// (3.5.0) Default DSH version, if the manifest has a usable `dsh` entry.
    pub fn dsh_default(&self) -> Option<&str> {
        self.dsh.as_ref().map(|d| d.default.as_str())
    }

    /// (3.5.0) The version an `AgentConfig.targetVersion` stands for: itself when this manifest lists it for that
    /// agent, else that agent's manifest default (version skew: an older or newer controller may name a version this
    /// build does not have — the config is accepted, not refused). `None` = no release of that agent in this build.
    pub fn resolve_target(&self, kind: crate::agentcfg::AgentKind, target: &str, arch: Arch) -> Option<String> {
        let t = target.trim();
        if !t.is_empty() && self.agent_version_known(kind, t, arch) {
            return Some(t.to_string());
        }
        match kind {
            crate::agentcfg::AgentKind::Opencode => Some(self.opencode.default.clone()),
            crate::agentcfg::AgentKind::Dsh => self.dsh_default().map(str::to_string),
        }
    }

    /// (3.5.0) Is `version` an installable version of that agent (listed in the manifest)?
    pub fn agent_version_known(&self, kind: crate::agentcfg::AgentKind, version: &str, arch: Arch) -> bool {
        match kind {
            crate::agentcfg::AgentKind::Opencode => self.opencode_asset(version, arch).is_some(),
            crate::agentcfg::AgentKind::Dsh => self.dsh_asset(version, arch).is_some(),
        }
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
        assert_eq!(m.aftersalerd.version, "1.5.3-as2");
        let base = "https://github.com/mgitclau/rustdesk/releases/download/1.5.3-as2/";
        assert_eq!(m.aftersalerd.get(Arch::X64).url, format!("{base}AfterSaleRD-1.5.3-as2-x86_64.exe"));
        assert_eq!(m.aftersalerd.get(Arch::Arm64).url, format!("{base}AfterSaleRD-1.5.3-as2-aarch64.exe"));
        assert!(m.opencode.versions.contains_key(&m.opencode.default));
        let oc = m.opencode_asset(&m.opencode.default, Arch::X64).unwrap();
        assert!(oc.url.contains("x64-baseline"), "x64 must use the baseline build");
        assert!(m.opencode_asset("0.0.0", Arch::X64).is_none());
        assert_eq!(m.rustdesk_server.host, "129.225.174.172");
        assert_eq!(m.windows_mcp.get(Arch::Arm64).file_name(), "windows-mcp-0.9.1-py3.14.10-win-arm64.zip");
        let st = m.stress_tools.as_ref().expect("stressTools");
        assert!(!st.version.is_empty());
        let base = format!("https://github.com/mgitclau/aftersale-ai/releases/download/stress-v{}/", st.version);
        assert_eq!(st.get(Arch::X64).url, format!("{base}aftersale-stress-{}-x64.zip", st.version));
        assert_eq!(st.get(Arch::Arm64).url, format!("{base}aftersale-stress-{}-arm64.zip", st.version));
        assert!(st.x64.is_pinned() && st.arm64.is_pinned(), "release stress-v1 is published");
        assert!(st.x64.size > 0 && st.arm64.size > 0);
    }

    #[test]
    fn stress_tools_entry_is_optional_and_lenient() {
        let mut v: serde_json::Value = serde_json::from_str(MANIFEST_JSON).unwrap();
        v["stressTools"] = serde_json::json!({ "version": "1", "x64": { "url": "u", "sha256": "TBD", "size": "TBD" } });
        let m: Manifest = serde_json::from_value(v.clone()).unwrap();
        assert!(m.stress_tools.is_none(), "broken entry disables the stress tools only");
        v["stressTools"] = serde_json::json!({ "version": "1", "x64": { "url": "u", "sha256": "TBD" }, "arm64": { "url": "u", "sha256": "TBD", "size": 0 } });
        let m: Manifest = serde_json::from_value(v.clone()).unwrap();
        assert!(!m.stress_tools.unwrap().x64.is_pinned(), "placeholder parses but is not pinned");
        v.as_object_mut().unwrap().remove("stressTools");
        assert!(serde_json::from_value::<Manifest>(v).unwrap().stress_tools.is_none());
        assert_eq!(Arch::from_name("ARM64"), Arch::Arm64);
        assert_eq!(Arch::from_name("x64"), Arch::X64);
    }

    #[test]
    fn builtin_dsh_entry() {
        let m = Manifest::builtin();
        let d = m.dsh.as_ref().expect("dsh entry");
        assert_eq!(m.dsh_default(), Some(d.default.as_str()));
        let v = &d.versions[&d.default];
        assert!(!v.bundle.is_empty() && !v.node.is_empty());
        let base = format!("https://github.com/mgitclau/aftersale-ai/releases/download/dsh-v{}-{}/", d.default, v.bundle);
        assert_eq!(v.get(Arch::X64).url, format!("{base}aftersale-dsh-{}-{}-x64.zip", d.default, v.bundle));
        assert_eq!(v.get(Arch::Arm64).url, format!("{base}aftersale-dsh-{}-{}-arm64.zip", d.default, v.bundle));
        assert!(m.dsh_asset(&d.default, Arch::Arm64).is_some());
        assert!(m.dsh_asset("0.0.0", Arch::X64).is_none());
        use crate::agentcfg::AgentKind;
        assert!(m.agent_version_known(AgentKind::Dsh, &d.default, Arch::X64));
        assert!(!m.agent_version_known(AgentKind::Opencode, &d.default, Arch::X64), "versions are per agent");
        assert!(m.agent_version_known(AgentKind::Opencode, &m.opencode.default, Arch::X64));
        assert!(!m.agent_version_known(AgentKind::Dsh, &m.opencode.default, Arch::X64));
    }

    #[test]
    fn unknown_target_version_falls_back_to_the_default() {
        use crate::agentcfg::AgentKind;
        let m = Manifest::builtin();
        let dsh = m.dsh_default().unwrap().to_string();
        let oc = m.opencode.default.clone();
        // known → itself
        assert_eq!(m.resolve_target(AgentKind::Dsh, &format!(" {dsh} "), Arch::Arm64), Some(dsh.clone()));
        assert_eq!(m.resolve_target(AgentKind::Opencode, &oc, Arch::X64), Some(oc.clone()));
        // version skew (older/newer controller), empty, or another agent's version → that agent's default
        assert_eq!(m.resolve_target(AgentKind::Dsh, "0.4.0", Arch::X64), Some(dsh.clone()));
        assert_eq!(m.resolve_target(AgentKind::Dsh, &oc, Arch::X64), Some(dsh.clone()));
        assert_eq!(m.resolve_target(AgentKind::Dsh, "", Arch::X64), Some(dsh));
        assert_eq!(m.resolve_target(AgentKind::Opencode, "2.3.9", Arch::X64), Some(oc.clone()));
        assert_eq!(m.resolve_target(AgentKind::Opencode, "", Arch::Arm64), Some(oc));
        // no DSH release in this build → none
        let mut v: serde_json::Value = serde_json::from_str(MANIFEST_JSON).unwrap();
        v.as_object_mut().unwrap().remove("dsh");
        let m: Manifest = serde_json::from_value(v).unwrap();
        assert_eq!(m.resolve_target(AgentKind::Dsh, "0.3.0-rc.2", Arch::X64), None);
    }

    #[test]
    fn dsh_entry_is_optional_and_lenient() {
        let base: serde_json::Value = serde_json::from_str(MANIFEST_JSON).unwrap();
        let asset = serde_json::json!({ "url": "https://x/a.zip", "sha256": "TBD", "size": 0 });
        let pinned = serde_json::json!({ "url": "https://x/a.zip", "sha256": "ab".repeat(32), "size": 5 });
        let with = |dsh: serde_json::Value| {
            let mut v = base.clone();
            v["dsh"] = dsh;
            serde_json::from_value::<Manifest>(v).expect("a broken dsh entry never breaks the manifest")
        };
        // placeholder parses, but is not pinned (→ "DSH 尚未發佈")
        let m = with(serde_json::json!({ "default": "1.0", "versions": { "1.0": { "bundle": "as1", "node": "24", "x64": asset, "arm64": asset } } }));
        assert!(!m.dsh_asset("1.0", Arch::X64).unwrap().is_pinned());
        let m = with(serde_json::json!({ "default": "1.0", "versions": { "1.0": { "x64": pinned, "arm64": pinned } } }));
        assert!(m.dsh_asset("1.0", Arch::Arm64).unwrap().is_pinned(), "bundle/node are optional");
        // broken shapes → no DSH, OpenCode still there
        for bad in [
            serde_json::json!("x"),
            serde_json::json!({}),
            serde_json::json!({ "default": "1.0" }),
            serde_json::json!({ "default": "1.0", "versions": { "1.0": { "x64": asset } } }),
            serde_json::json!({ "default": "2.0", "versions": { "1.0": { "x64": asset, "arm64": asset } } }),
            serde_json::json!({ "default": 3, "versions": [] }),
        ] {
            let m = with(bad.clone());
            assert!(m.dsh.is_none(), "{bad}");
            assert!(m.opencode_asset(&m.opencode.default, Arch::X64).is_some());
        }
        // one bad version is dropped, the good default stays
        let m = with(serde_json::json!({ "default": "1.0", "versions": { "1.0": { "x64": pinned, "arm64": pinned }, "0.9": { "x64": 1 } } }));
        assert_eq!(m.dsh.as_ref().unwrap().versions.len(), 1);
        let mut v = base.clone();
        v.as_object_mut().unwrap().remove("dsh");
        assert!(serde_json::from_value::<Manifest>(v).unwrap().dsh.is_none());
    }
}
