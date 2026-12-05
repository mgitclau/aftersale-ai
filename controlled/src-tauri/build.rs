use std::path::PathBuf;

use sha2::{Digest, Sha256};

/// Embeds the official RustDesk portable exe for the target arch (downloaded by
/// `scripts/fetch-rustdesk.ps1` into `src-tauri/resources/`) after checking its SHA256 against
/// `components/manifest.json`.
fn embed_rustdesk() {
    let dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let manifest_path = dir.join("..").join("..").join("components").join("manifest.json");
    println!("cargo:rerun-if-changed={}", manifest_path.display());
    let text = std::fs::read_to_string(&manifest_path).expect("components/manifest.json");
    let m: serde_json::Value = serde_json::from_str(&text).expect("manifest.json is not valid JSON");
    let arch = match std::env::var("CARGO_CFG_TARGET_ARCH").as_deref() {
        Ok("aarch64") => "arm64",
        _ => "x64",
    };
    let version = m["rustdesk"]["version"].as_str().expect("rustdesk.version").to_string();
    let sha = m["rustdesk"][arch]["sha256"].as_str().expect("rustdesk sha256").to_lowercase();
    let file = dir.join("resources").join(format!("rustdesk-{version}-{arch}.exe"));
    println!("cargo:rerun-if-changed={}", file.display());
    let data = std::fs::read(&file).unwrap_or_else(|_| {
        panic!(
            "{} is missing. Run: pwsh scripts/fetch-rustdesk.ps1 -Arch {arch}",
            file.display()
        )
    });
    let got: String = Sha256::digest(&data).iter().map(|b| format!("{b:02x}")).collect();
    if got != sha {
        panic!("SHA256 mismatch for {}: {got} != {sha}", file.display());
    }
    println!("cargo:rustc-env=AS_RUSTDESK_EXE={}", file.display());
    println!("cargo:rustc-env=AS_RUSTDESK_SHA256={sha}");
    println!("cargo:rustc-env=AS_RUSTDESK_VERSION={version}");
}

fn main() {
    embed_rustdesk();
    tauri_build::build();
}
