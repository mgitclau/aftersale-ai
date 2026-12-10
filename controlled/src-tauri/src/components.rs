//! Downloading, verifying (SHA256 from the compiled-in manifest) and installing OpenCode, the
//! Windows-MCP bundle and (3.4.0) the stress-test bundle into `%LOCALAPPDATA%\AfterSale\components` as the current user.

use std::io::Write;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use aftersale_core::manifest::Asset;
use aftersale_core::tools::{STRESS_CLEANUP, STRESS_RUN};
use sha2::{Digest, Sha256};

use crate::app::App;
use crate::paths::remove_dir_retry;

pub struct Components {
    lock: tokio::sync::Mutex<()>,
}

/// Progress callback: (`downloading`|`installing`, human text, fraction).
pub type Progress<'a> = &'a (dyn Fn(&'static str, String, Option<f64>) + Send + Sync);

impl Components {
    pub fn new() -> Self {
        Components { lock: tokio::sync::Mutex::new(()) }
    }
}

fn opencode_dir(app: &App, version: &str) -> PathBuf {
    app.paths.components.join("opencode").join(format!("{version}-{}", app.arch.as_str()))
}

fn wmcp_dir(app: &App) -> PathBuf {
    app.paths
        .components
        .join("windows-mcp")
        .join(format!("{}-{}", app.manifest.windows_mcp.version, app.arch.as_str()))
}

fn marker_ok(dir: &Path, asset: &Asset) -> bool {
    std::fs::read_to_string(dir.join(".installed"))
        .map(|s| s.trim().eq_ignore_ascii_case(&asset.sha256))
        .unwrap_or(false)
}

/// OpenCode version currently selected (`components\opencode\current.txt`) if it is installed.
pub fn installed_opencode(app: &App) -> Option<String> {
    let v = std::fs::read_to_string(app.paths.components.join("opencode").join("current.txt")).ok()?;
    let v = v.trim().to_string();
    let asset = app.manifest.opencode_asset(&v, app.arch)?;
    let dir = opencode_dir(app, &v);
    if marker_ok(&dir, asset) && dir.join("opencode.exe").is_file() {
        Some(v)
    } else {
        None
    }
}

/// Windows-MCP bundle dir (`…\windows-mcp`, containing `python\pythonw.exe`) if installed.
pub fn installed_wmcp(app: &App) -> Option<(String, PathBuf)> {
    let asset = app.manifest.windows_mcp.get(app.arch);
    let dir = wmcp_dir(app);
    let bundle = dir.join("windows-mcp");
    if marker_ok(&dir, asset) && bundle.join("python").join("pythonw.exe").is_file() {
        Some((app.manifest.windows_mcp.version.clone(), bundle))
    } else {
        None
    }
}

/// Ensures an OpenCode version is installed and selected; returns the exe path.
pub async fn ensure_opencode(app: &Arc<App>, version: &str, progress: Progress<'_>, cancelled: &(dyn Fn() -> bool + Send + Sync)) -> Result<PathBuf, String> {
    let _g = app.components.lock.lock().await;
    let asset = app
        .manifest
        .opencode_asset(version, app.arch)
        .ok_or_else(|| format!("OpenCode {version} 不在允許的版本清單中"))?
        .clone();
    let dir = opencode_dir(app, version);
    if !(marker_ok(&dir, &asset) && dir.join("opencode.exe").is_file()) {
        let label = format!("OpenCode {version}");
        install(app, &asset, &dir, &label, progress, cancelled).await?;
        if !dir.join("opencode.exe").is_file() {
            remove_dir_retry(&dir);
            return Err("OpenCode 壓縮檔內容不正確（找不到 opencode.exe）".into());
        }
    }
    std::fs::write(app.paths.components.join("opencode").join("current.txt"), version).map_err(|e| e.to_string())?;
    Ok(dir.join("opencode.exe"))
}

/// Ensures the Windows-MCP bundle is installed; returns the bundle dir.
pub async fn ensure_wmcp(app: &Arc<App>, progress: Progress<'_>, cancelled: &(dyn Fn() -> bool + Send + Sync)) -> Result<PathBuf, String> {
    let _g = app.components.lock.lock().await;
    if let Some((_, dir)) = installed_wmcp(app) {
        return Ok(dir);
    }
    let asset = app.manifest.windows_mcp.get(app.arch).clone();
    if !asset.is_pinned() {
        return Err("畫面操作組件尚未發佈（缺少校驗值）".into());
    }
    let dir = wmcp_dir(app);
    let label = format!("畫面操作組件 {}", app.manifest.windows_mcp.version);
    install(app, &asset, &dir, &label, progress, cancelled).await?;
    let bundle = dir.join("windows-mcp");
    if !bundle.join("python").join("pythonw.exe").is_file() {
        remove_dir_retry(&dir);
        return Err("畫面操作組件壓縮檔內容不正確".into());
    }
    // Warm-up: builds the comtypes cache once so the first MCP start is fast (research/windows-mcp.md).
    progress("installing", format!("準備{label}"), None);
    let py = bundle.join("python").join("python.exe");
    let cwd = bundle.clone();
    let warm = tokio::task::spawn_blocking(move || {
        let mut child = std::process::Command::new(py)
            .args(["-X", "utf8", "-c", "import windows_mcp.uia"])
            .current_dir(cwd)
            .env("ANONYMIZED_TELEMETRY", "false")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .creation_flags(0x0800_0000)
            .spawn()?;
        for _ in 0..360 {
            if let Some(st) = child.try_wait()? {
                return Ok::<bool, std::io::Error>(st.success());
            }
            std::thread::sleep(Duration::from_millis(500));
        }
        let _ = child.kill();
        Ok(false)
    })
    .await;
    log::info!("windows-mcp warm-up: {:?}", warm.map(|r| r.map_err(|e| e.to_string())));
    Ok(bundle)
}

/// (3.4.0) Folder of the stress-test bundle for this PC's own architecture (`components\stress\<version>-<arch>`),
/// installed or not; `None` when the manifest has no `stressTools`.
pub fn stress_dir(app: &App) -> Option<PathBuf> {
    let st = app.manifest.stress_tools.as_ref()?;
    Some(app.paths.components.join("stress").join(format!("{}-{}", st.version, crate::tools::native_arch().as_str())))
}

fn stress_complete(dir: &Path) -> bool {
    dir.join(STRESS_RUN).is_file() && dir.join(STRESS_CLEANUP).is_file()
}

/// Version and folder of the installed stress-test bundle.
pub fn installed_stress(app: &App) -> Option<(String, PathBuf)> {
    let st = app.manifest.stress_tools.as_ref()?;
    let dir = stress_dir(app)?;
    if marker_ok(&dir, st.get(crate::tools::native_arch())) && stress_complete(&dir) {
        Some((st.version.clone(), dir))
    } else {
        None
    }
}

/// Ensures the stress-test bundle is installed; returns its folder. The caller serialises calls (it does not take
/// the OpenCode/Windows-MCP lock, so it never delays the agent).
pub async fn ensure_stress(app: &Arc<App>, progress: Progress<'_>, cancelled: &(dyn Fn() -> bool + Send + Sync)) -> Result<PathBuf, String> {
    if let Some((_, dir)) = installed_stress(app) {
        return Ok(dir);
    }
    let st = app.manifest.stress_tools.as_ref().ok_or("這個版本沒有壓力測試工具")?;
    let asset = st.get(crate::tools::native_arch()).clone();
    if !asset.is_pinned() {
        return Err("壓力測試工具尚未發佈（缺少校驗值）".into());
    }
    let dir = stress_dir(app).ok_or("這個版本沒有壓力測試工具")?;
    let label = format!("壓力測試工具 {}", st.version);
    install(app, &asset, &dir, &label, progress, cancelled).await?;
    if !stress_complete(&dir) {
        remove_dir_retry(&dir);
        return Err("壓力測試工具壓縮檔內容不正確".into());
    }
    // Other versions / architectures of the bundle (their cleanup already ran at the end of their sessions).
    if let Ok(rd) = std::fs::read_dir(app.paths.components.join("stress")) {
        for e in rd.flatten() {
            let p = e.path();
            if p.is_dir() && !crate::paths::same_path(&p, &dir) && !p.to_string_lossy().contains(".tmp") {
                remove_dir_retry(&p);
            }
        }
    }
    Ok(dir)
}

async fn install(
    app: &Arc<App>,
    asset: &Asset,
    dir: &Path,
    label: &str,
    progress: Progress<'_>,
    cancelled: &(dyn Fn() -> bool + Send + Sync),
) -> Result<(), String> {
    if !asset.is_pinned() {
        return Err(format!("{label} 缺少校驗值，無法安裝"));
    }
    std::fs::create_dir_all(&app.paths.downloads).map_err(|e| e.to_string())?;
    let file = app.paths.downloads.join(asset.file_name());
    let mut last_err = String::new();
    let mut ok = false;
    for attempt in 1..=3 {
        if cancelled() {
            return Err("已取消".into());
        }
        match download(app, asset, &file, label, progress, cancelled).await {
            Ok(()) => {
                ok = true;
                break;
            }
            Err(e) => {
                log::warn!("download {} attempt {attempt}: {e}", asset.url);
                last_err = e;
                let _ = std::fs::remove_file(&file);
                if last_err.contains("校驗失敗") || last_err == "已取消" {
                    break;
                }
                tokio::time::sleep(Duration::from_secs(3)).await;
            }
        }
    }
    if !ok {
        return Err(format!("下載{label}失敗：{last_err}"));
    }
    progress("installing", format!("安裝{label}"), None);
    let tmp = PathBuf::from(format!("{}.tmp{}", dir.display(), std::process::id()));
    let (zip, tmp2, dir2) = (file.clone(), tmp.clone(), dir.to_path_buf());
    let sha = asset.sha256.to_lowercase();
    let res = tokio::task::spawn_blocking(move || -> Result<(), String> {
        remove_dir_retry(&tmp2);
        extract_zip(&zip, &tmp2)?;
        std::fs::write(tmp2.join(".installed"), &sha).map_err(|e| e.to_string())?;
        remove_dir_retry(&dir2);
        if let Some(p) = dir2.parent() {
            std::fs::create_dir_all(p).map_err(|e| e.to_string())?;
        }
        std::fs::rename(&tmp2, &dir2).map_err(|e| format!("安裝失敗：{e}"))?;
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?;
    let _ = std::fs::remove_file(&file);
    if res.is_err() {
        remove_dir_retry(&tmp);
    }
    res
}

async fn download(
    app: &Arc<App>,
    asset: &Asset,
    file: &Path,
    label: &str,
    progress: Progress<'_>,
    cancelled: &(dyn Fn() -> bool + Send + Sync),
) -> Result<(), String> {
    let mut resp = app
        .http
        .get(&asset.url)
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| format!("無法下載（{}）", short_err(&e)))?;
    let total = resp.content_length().filter(|n| *n > 0).unwrap_or(asset.size);
    let mut out = std::fs::File::create(file).map_err(|e| e.to_string())?;
    let mut hasher = Sha256::new();
    let mut done: u64 = 0;
    let mut last_pct = u64::MAX;
    progress("downloading", format!("下載{label}"), Some(0.0));
    loop {
        if cancelled() {
            return Err("已取消".into());
        }
        let chunk = match tokio::time::timeout(Duration::from_secs(60), resp.chunk()).await {
            Err(_) => return Err("下載逾時".into()),
            Ok(Err(e)) => return Err(format!("下載中斷（{}）", short_err(&e))),
            Ok(Ok(None)) => break,
            Ok(Ok(Some(c))) => c,
        };
        hasher.update(&chunk);
        out.write_all(&chunk).map_err(|e| format!("寫入失敗：{e}"))?;
        done += chunk.len() as u64;
        if total > 0 {
            let pct = (done * 100 / total).min(100);
            if pct != last_pct {
                last_pct = pct;
                progress("downloading", format!("下載{label}（{pct}%）"), Some(done as f64 / total as f64));
            }
        }
    }
    out.flush().map_err(|e| e.to_string())?;
    drop(out);
    let got: String = hasher.finalize().iter().map(|b| format!("{b:02x}")).collect();
    if !got.eq_ignore_ascii_case(&asset.sha256) {
        return Err(format!("校驗失敗（SHA256 {got}）"));
    }
    Ok(())
}

fn short_err(e: &reqwest::Error) -> String {
    let mut s = e.to_string();
    if s.len() > 160 {
        s.truncate(160);
    }
    s
}

fn extract_zip(zip_path: &Path, dest: &Path) -> Result<(), String> {
    let f = std::fs::File::open(zip_path).map_err(|e| e.to_string())?;
    let mut ar = zip::ZipArchive::new(std::io::BufReader::new(f)).map_err(|e| format!("壓縮檔損壞：{e}"))?;
    std::fs::create_dir_all(dest).map_err(|e| e.to_string())?;
    for i in 0..ar.len() {
        let mut entry = ar.by_index(i).map_err(|e| format!("壓縮檔損壞：{e}"))?;
        let rel: PathBuf = match entry.enclosed_name() {
            Some(p) => p.to_path_buf(),
            None => continue,
        };
        let out = dest.join(&rel);
        if entry.is_dir() {
            std::fs::create_dir_all(&out).map_err(|e| e.to_string())?;
            continue;
        }
        if let Some(p) = out.parent() {
            std::fs::create_dir_all(p).map_err(|e| e.to_string())?;
        }
        let mut w = std::fs::File::create(&out).map_err(|e| format!("{}: {e}", out.display()))?;
        std::io::copy(&mut entry, &mut w).map_err(|e| format!("{}: {e}", out.display()))?;
    }
    Ok(())
}
