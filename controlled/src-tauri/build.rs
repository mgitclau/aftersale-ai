use std::path::PathBuf;

use sha2::{Digest, Sha256};

/// Embeds AfterSaleRD (our headless RustDesk 1.5.3 engine, manifest key `aftersalerd`) for the target arch,
/// downloaded by `scripts/fetch-rustdesk.ps1` into `src-tauri/resources/`, after checking its SHA256 (and size)
/// against `components/manifest.json`. The official `rustdesk` entry is the controller's, not used here.
/// The engine is stored brotli-compressed (~40 MB uncompressed); the program unpacks it once per version.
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
    let rd = &m["aftersalerd"];
    let version = rd["version"].as_str().expect("aftersalerd.version").to_string();
    let sha = rd[arch]["sha256"].as_str().expect("aftersalerd sha256").to_lowercase();
    if sha.len() != 64 || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
        panic!("components/manifest.json: aftersalerd.{arch}.sha256 is still a placeholder ({sha:?}); fill in the release's SHA256");
    }
    let size = rd[arch]["size"].as_u64().unwrap_or(0);
    let file = dir.join("resources").join(format!("AfterSaleRD-{version}-{arch}.exe"));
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
    if size != 0 && data.len() as u64 != size {
        panic!("size mismatch for {}: {} != {size}", file.display(), data.len());
    }
    let out = PathBuf::from(std::env::var("OUT_DIR").unwrap()).join(format!("AfterSaleRD-{version}-{arch}.exe.br"));
    let params = brotli::enc::BrotliEncoderParams { quality: 11, lgwin: 24, ..Default::default() };
    let mut input: &[u8] = &data;
    let mut f = std::fs::File::create(&out).expect("create compressed engine");
    brotli::BrotliCompress(&mut input, &mut f, &params).expect("brotli compression of AfterSaleRD");
    drop(f);
    let packed = std::fs::metadata(&out).map(|m| m.len()).unwrap_or(0);
    println!("cargo:warning=AfterSaleRD {version} {arch}: {} bytes, embedded brotli {packed} bytes", data.len());
    println!("cargo:rustc-env=AS_RUSTDESK_BR={}", out.display());
    println!("cargo:rustc-env=AS_RUSTDESK_SIZE={}", data.len());
    println!("cargo:rustc-env=AS_RUSTDESK_SHA256={sha}");
    println!("cargo:rustc-env=AS_RUSTDESK_VERSION={version}");
}

fn main() {
    embed_rustdesk();
    tauri_build::build();
}
