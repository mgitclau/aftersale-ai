//! Downloading, verifying (SHA256 from the compiled-in manifest) and installing OpenCode, the
//! Windows-MCP bundle, (3.4.0) the stress-test bundle and (3.5.0) the DeepSeek Harness bundle into
//! `%LOCALAPPDATA%\AfterSale\components` as the current user.

use std::io::Write;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use aftersale_core::dshcfg::{DSH_BIN_REL, NODE_REL};
use aftersale_core::manifest::Asset;
use aftersale_core::tools::{STRESS_CLEANUP, STRESS_RUN};
use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::app::App;
use crate::embedded::{EmbeddedZip, Slice};
use crate::paths::remove_dir_retry;

pub struct Components {
    lock: tokio::sync::Mutex<()>,
    /// (3.5.1) Last DSH unpack/download, for 設定 → 就緒檢查 (whoever started it: start of the DSH edition, a
    /// session, or the customer's 重新解壓 / 重新下載).
    dsh_prep: Mutex<DshPrep>,
    /// (3.5.1) The DSH edition's unpack after start is scheduled or running.
    pub startup_pending: AtomicBool,
}

/// Progress callback: (`downloading`|`installing`, human text, fraction).
pub type Progress<'a> = &'a (dyn Fn(&'static str, String, Option<f64>) + Send + Sync);

/// (3.5.1) `UiState.dshPrep`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DshPrep {
    /// `idle` | `running` | `done` | `error`
    pub state: &'static str,
    pub detail: Option<String>,
    pub progress: Option<f64>,
    pub error: Option<String>,
}

impl Components {
    pub fn new() -> Self {
        Components {
            lock: tokio::sync::Mutex::new(()),
            dsh_prep: Mutex::new(DshPrep { state: "idle", detail: None, progress: None, error: None }),
            startup_pending: AtomicBool::new(false),
        }
    }

    pub fn dsh_prep(&self) -> DshPrep {
        self.dsh_prep.lock().unwrap().clone()
    }

    fn set_dsh_prep(&self, state: &'static str, detail: Option<String>, progress: Option<f64>, error: Option<String>) {
        *self.dsh_prep.lock().unwrap() = DshPrep { state, detail, progress, error };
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

// ------------------------------------------------------------------ (3.5.0) DeepSeek Harness bundle

/// Message when the manifest has no usable DSH release (missing entry or placeholder SHA256).
pub const DSH_NOT_RELEASED: &str = "DSH 尚未發佈（缺少校驗值）";
/// Staging folder for the DSH unpack: short, because the bundle's deepest path is 178 characters and the final
/// folder already sits at ~70 (MAX_PATH; Rust's std switches to `\\?\` paths by itself beyond it).
const DSH_STAGING: &str = "_new";

fn dsh_root(app: &App) -> PathBuf {
    app.paths.components.join("dsh")
}

/// `components\dsh\<version>-<arch>` (arch of this program, like OpenCode).
pub fn dsh_dir(app: &App, version: &str) -> PathBuf {
    dsh_root(app).join(format!("{version}-{}", app.arch.as_str()))
}

fn dsh_complete(dir: &Path) -> bool {
    dir.join(NODE_REL).is_file() && dir.join(DSH_BIN_REL).is_file()
}

/// Installed DSH version (one at a time; the manifest default is checked first) and its folder.
pub fn installed_dsh(app: &App) -> Option<(String, PathBuf)> {
    let d = app.manifest.dsh.as_ref()?;
    let mut versions: Vec<&String> = d.versions.keys().collect();
    versions.sort_by_key(|v| **v != d.default);
    versions.into_iter().find_map(|v| {
        let asset = d.versions[v].get(app.arch);
        let dir = dsh_dir(app, v);
        (marker_ok(&dir, asset) && dsh_complete(&dir)).then(|| (v.clone(), dir))
    })
}

/// Ensures a DSH version is installed; returns its folder (`node\node.exe`, `app\node_modules\…`).
/// Status texts: `下載 DSH 0.3.0-rc.2（45%）`, `解壓 DSH（30%）` (spec 3.5.0 §3.1). (3.5.1) The DSH edition unpacks
/// the zip inside its own exe instead of downloading (`核對 DSH`, then `解壓 DSH`); download only if that fails.
pub async fn ensure_dsh(app: &Arc<App>, version: &str, progress: Progress<'_>, cancelled: &(dyn Fn() -> bool + Send + Sync)) -> Result<PathBuf, String> {
    let _g = app.components.lock.lock().await;
    let d = app.manifest.dsh.as_ref().ok_or(DSH_NOT_RELEASED)?;
    let asset = d.versions.get(version).map(|v| v.get(app.arch).clone()).ok_or_else(|| format!("DSH {version} 不在允許的版本清單中"))?;
    if !asset.is_pinned() {
        return Err(DSH_NOT_RELEASED.into());
    }
    let dir = dsh_dir(app, version);
    if marker_ok(&dir, &asset) && dsh_complete(&dir) {
        return Ok(dir);
    }
    let track = |state: &'static str, detail: String, frac: Option<f64>| {
        app.components.set_dsh_prep("running", Some(detail.clone()), frac, None);
        progress(state, detail, frac);
    };
    app.components.set_dsh_prep("running", Some(format!("準備 DSH {version}")), None, None);
    let res = install_dsh(app, version, &asset, &dir, &track, cancelled).await;
    match &res {
        Ok(()) => app.components.set_dsh_prep("done", None, None, None),
        Err(e) if e == "已取消" => app.components.set_dsh_prep("idle", None, None, None),
        Err(e) => app.components.set_dsh_prep("error", None, None, Some(e.clone())),
    }
    res.map(|()| dir)
}

async fn install_dsh(app: &Arc<App>, version: &str, asset: &Asset, dir: &Path, progress: Progress<'_>, cancelled: &(dyn Fn() -> bool + Send + Sync)) -> Result<(), String> {
    let mut inside_err = None;
    if let Some(e) = crate::embedded::dsh().filter(|e| e.footer.sha256.eq_ignore_ascii_case(&asset.sha256)) {
        match unpack_dsh(app, ZipSrc::Embedded(e), dir, &asset.sha256, progress, cancelled).await {
            Ok(()) => return Ok(()),
            Err(err) if err == "已取消" => return Err(err),
            Err(err) => {
                log::warn!("unpacking the DSH inside the exe failed: {err}; downloading it instead");
                inside_err = Some(err);
            }
        }
    }
    std::fs::create_dir_all(&app.paths.downloads).map_err(|e| e.to_string())?;
    let file = app.paths.downloads.join(asset.file_name());
    let label = format!(" DSH {version}"); // → "下載 DSH 0.3.0-rc.2（45%）"
    let mut last_err = String::new();
    let mut ok = false;
    for attempt in 1..=3 {
        if cancelled() {
            return Err("已取消".into());
        }
        match download(app, asset, &file, &label, progress, cancelled).await {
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
        // (3.5.1) the DSH edition: the reason the inside one failed is the one that matters
        return Err(match inside_err {
            Some(e) => format!("{e}；改用下載也失敗：{last_err}"),
            None => format!("下載 DSH {version} 失敗：{last_err}"),
        });
    }
    let res = unpack_dsh(app, ZipSrc::File(file.clone()), dir, &asset.sha256, progress, cancelled).await;
    let _ = std::fs::remove_file(&file);
    match (res, inside_err) {
        (Err(e), Some(first)) if e != "已取消" => Err(format!("{first}；改用下載也失敗：{e}")),
        (res, _) => res,
    }
}

/// (3.5.1) Version of the DSH inside this exe: the manifest version whose asset for our arch has its SHA256.
pub fn embedded_dsh_version(app: &App) -> Option<String> {
    let e = crate::embedded::dsh()?;
    let d = app.manifest.dsh.as_ref()?;
    d.versions.iter().find(|(_, v)| v.get(app.arch).sha256.eq_ignore_ascii_case(&e.footer.sha256)).map(|(k, _)| k.clone())
}

/// (3.5.1) The DSH edition: unpack the DSH it carries right after start (in the background), so the agent is ready
/// by the time staff connect. Nothing to do when a DSH is already installed (also a newer, downloaded one).
pub fn prepare_embedded_dsh(app: &Arc<App>) {
    if crate::embedded::dsh().is_none() {
        return;
    }
    let Some(version) = embedded_dsh_version(app) else {
        log::warn!("the DSH inside this exe matches no DSH version of the manifest; not used");
        return;
    };
    if installed_dsh(app).is_some() {
        return;
    }
    app.components.startup_pending.store(true, Ordering::SeqCst);
    let app = app.clone();
    app.rt.clone().spawn(async move {
        // let the window and the engine come up first
        tokio::time::sleep(Duration::from_secs(3)).await;
        if installed_dsh(&app).is_none() {
            log::info!("unpacking the DSH {version} inside this exe");
            let started = Instant::now();
            let a = app.clone();
            let progress = move |state: &'static str, detail: String, frac: Option<f64>| crate::api::forward_dsh_progress(&a, state, detail, frac);
            let b = app.clone();
            // staff connected with OpenCode meanwhile: it needs the components lock now; DSH is unpacked when it is
            // asked for (or 就緒檢查 → 重新解壓)
            let cancelled = move || {
                b.exiting.load(Ordering::SeqCst) || (b.session_active() && b.agent.kind() == Some(aftersale_core::agentcfg::AgentKind::Opencode))
            };
            match ensure_dsh(&app, &version, &progress, &cancelled).await {
                Ok(_) => log::info!("DSH {version} ready in {} ms", started.elapsed().as_millis()),
                Err(e) => log::warn!("preparing the DSH inside this exe: {e}"),
            }
        }
        app.components.startup_pending.store(false, Ordering::SeqCst);
    });
}

/// (3.5.1) 就緒檢查 → 重新解壓 / 重新下載: install DSH again in the background (the inside one, else the manifest
/// default). Refused while a session is open or a preparation runs.
pub fn redo_dsh(app: Arc<App>) -> Result<(), String> {
    if app.session_active() {
        return Err("連線中不能重新準備 DSH，請先斷開連線。".into());
    }
    if app.components.dsh_prep().state == "running" {
        return Err("DSH 正在準備中。".into());
    }
    let version = embedded_dsh_version(&app).or_else(|| app.manifest.dsh_default().map(str::to_string)).ok_or(DSH_NOT_RELEASED)?;
    app.components.set_dsh_prep("running", Some(format!("準備 DSH {version}")), None, None);
    let rt = app.rt.clone();
    rt.spawn(async move {
        log::info!("customer asked to prepare DSH {version} again");
        // the marker makes ensure_dsh redo the folder even when the quick test (node.exe and bin.js there) passes
        let _ = std::fs::remove_file(dsh_dir(&app, &version).join(".installed"));
        let a = app.clone();
        let progress = move |state: &'static str, detail: String, frac: Option<f64>| crate::api::forward_dsh_progress(&a, state, detail, frac);
        let b = app.clone();
        let cancelled = move || b.exiting.load(Ordering::SeqCst);
        // ensure_dsh records its own outcome; also when it returns before doing anything (the "running" set above)
        match ensure_dsh(&app, &version, &progress, &cancelled).await {
            Ok(_) => app.components.set_dsh_prep("done", None, None, None),
            Err(e) if e == "已取消" => app.components.set_dsh_prep("idle", None, None, None),
            Err(e) => {
                log::warn!("preparing DSH again: {e}");
                app.components.set_dsh_prep("error", None, None, Some(e));
            }
        }
    });
    Ok(())
}

/// (3.5.1) A DSH folder exists (`<version>-<arch>`, not the `_new` / `_old…` work folders), installed or not.
pub fn dsh_folder_exists(app: &App) -> bool {
    std::fs::read_dir(dsh_root(app))
        .map(|rd| rd.flatten().any(|e| e.path().is_dir() && !e.file_name().to_string_lossy().starts_with('_')))
        .unwrap_or(false)
}

/// (3.5.1) Files the last unpack wrote into `dir` (`.files`; absent for 3.5.0 installs).
pub fn dsh_expected_files(dir: &Path) -> Option<usize> {
    std::fs::read_to_string(dir.join(DSH_FILES)).ok()?.trim().parse().ok()
}

/// (3.5.1) Number of files under `dir` (DSH: ~43k, a second or two).
pub fn count_files(dir: &Path) -> usize {
    let mut n = 0;
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&d) else { continue };
        for e in rd.flatten() {
            match e.file_type() {
                Ok(t) if t.is_dir() => stack.push(e.path()),
                Ok(_) => n += 1,
                Err(_) => {}
            }
        }
    }
    n
}

/// (3.5.1) CI check of the DSH edition: `AfterSaleAssistant-dsh.exe --selftest-dsh <empty folder>` finds the zip
/// inside the exe, checks it against the manifest, unpacks it there and runs its `node.exe --version`; details in
/// `<folder>\selftest.log`. Exit code 0 = fine, 2 = no DSH inside, 3 = not the manifest's, 4 = unpack failed,
/// 5 = incomplete, 6 = node.exe does not run. Touches nothing of the program's own state.
pub fn selftest_embedded(dest: &Path) -> i32 {
    let _ = std::fs::create_dir_all(dest);
    let log = |m: &str| {
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(dest.join("selftest.log")) {
            let _ = writeln!(f, "{m}");
        }
    };
    log(&format!("AfterSaleAssistant {} ({}) --selftest-dsh", env!("CARGO_PKG_VERSION"), std::env::consts::ARCH));
    let Some(e) = crate::embedded::dsh() else {
        log("no DSH inside this exe");
        return 2;
    };
    log(&format!("zip: {} bytes at {}, sha256 {}", e.footer.len, e.footer.offset, e.footer.sha256));
    let manifest = aftersale_core::manifest::Manifest::builtin();
    let arch = aftersale_core::manifest::Arch::current();
    let version = manifest.dsh.as_ref().and_then(|d| {
        d.versions.iter().find(|(_, v)| v.get(arch).sha256.eq_ignore_ascii_case(&e.footer.sha256)).map(|(k, _)| k.clone())
    });
    let Some(version) = version else {
        log("the zip is no DSH version of the manifest");
        return 3;
    };
    let src = ZipSrc::Embedded(e);
    let (done, total, stop) = (AtomicUsize::new(0), AtomicUsize::new(0), AtomicBool::new(false));
    let t = Instant::now();
    match sha256_of(&src, &done, &stop) {
        Ok(h) if h.eq_ignore_ascii_case(&e.footer.sha256) => log(&format!("DSH {version}: sha256 ok in {} ms", t.elapsed().as_millis())),
        other => {
            log(&format!("sha256 of the zip: {other:?}"));
            return 3;
        }
    }
    let out = dest.join("dsh");
    let t = Instant::now();
    done.store(0, Ordering::SeqCst);
    let files = match extract_zip_parallel(&src, &out, &done, &total, &stop) {
        Ok(n) => n,
        Err(err) => {
            log(&format!("unpack: {err}"));
            return 4;
        }
    };
    let counted = count_files(&out);
    log(&format!("unpacked {files} files in {} ms, counted {counted}", t.elapsed().as_millis()));
    if !dsh_complete(&out) || counted < files {
        log("node.exe or DSH missing");
        return 5;
    }
    match std::process::Command::new(out.join(NODE_REL)).arg("--version").creation_flags(0x0800_0000).output() {
        Ok(o) if o.status.success() && o.stdout.starts_with(b"v") => {
            log(&format!("node {}", String::from_utf8_lossy(&o.stdout).trim()));
            0
        }
        other => {
            log(&format!("node.exe --version: {other:?}"));
            6
        }
    }
}

/// Marker with the number of files of the bundle (written next to `.installed`).
const DSH_FILES: &str = ".files";

/// Where a zip comes from: a downloaded file or (3.5.1) the DSH inside our own exe.
#[derive(Clone)]
enum ZipSrc {
    File(PathBuf),
    Embedded(&'static EmbeddedZip),
}

impl ZipSrc {
    fn open(&self) -> std::io::Result<Slice> {
        match self {
            ZipSrc::File(p) => Slice::open(p, 0, None),
            ZipSrc::Embedded(e) => e.open(),
        }
    }
}

/// SHA256 of a zip source; `done` counts bytes, `stop` aborts.
fn sha256_of(src: &ZipSrc, done: &AtomicUsize, stop: &AtomicBool) -> Result<String, String> {
    use std::io::Read as _;
    let mut r = src.open().map_err(|e| e.to_string())?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 1 << 20];
    loop {
        if stop.load(Ordering::SeqCst) {
            return Err("已取消".into());
        }
        let n = r.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        done.fetch_add(n, Ordering::SeqCst);
    }
    Ok(hasher.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

/// Unpacks the verified zip into the short staging folder (with progress), writes the marker, renames it into
/// place and removes every other DSH version.
async fn unpack_dsh(app: &Arc<App>, src: ZipSrc, dir: &Path, sha: &str, progress: Progress<'_>, cancelled: &(dyn Fn() -> bool + Send + Sync)) -> Result<(), String> {
    // (3.5.1) the zip inside the exe was never checked: an exe damaged in download must not install a broken DSH
    if let ZipSrc::Embedded(e) = &src {
        progress("installing", "核對 DSH（0%）".into(), Some(0.0));
        let total = e.footer.len.max(1);
        let done = Arc::new(AtomicUsize::new(0));
        let stop = Arc::new(AtomicBool::new(false));
        let (src2, done2, stop2) = (src.clone(), done.clone(), stop.clone());
        let started = Instant::now();
        let task = tokio::task::spawn_blocking(move || sha256_of(&src2, &done2, &stop2));
        tokio::pin!(task);
        let mut last_pct = u64::MAX;
        let got = loop {
            tokio::select! {
                r = &mut task => break r.map_err(|e| e.to_string()).and_then(|r| r),
                _ = tokio::time::sleep(Duration::from_millis(250)) => {
                    if cancelled() {
                        stop.store(true, Ordering::SeqCst);
                    }
                    let pct = (done.load(Ordering::SeqCst) as u64 * 100 / total).min(99);
                    if pct != last_pct {
                        last_pct = pct;
                        progress("installing", format!("核對 DSH（{pct}%）"), Some(pct as f64 / 100.0));
                    }
                }
            }
        }?;
        log::info!("dsh inside the exe: sha256 checked in {} ms", started.elapsed().as_millis());
        if !got.eq_ignore_ascii_case(sha) {
            return Err(format!("程式裡的 DSH 校驗失敗（SHA256 {got}），程式檔案可能下載不完整，請重新下載程式"));
        }
    }
    progress("installing", "解壓 DSH（0%）".into(), Some(0.0));
    let root = dsh_root(app);
    let staging = root.join(DSH_STAGING);
    let done = Arc::new(AtomicUsize::new(0));
    let total = Arc::new(AtomicUsize::new(0));
    let stop = Arc::new(AtomicBool::new(false));
    let (src2, staging2, done2, total2, stop2) = (src.clone(), staging.clone(), done.clone(), total.clone(), stop.clone());
    let started = Instant::now();
    let task = tokio::task::spawn_blocking(move || {
        remove_dir_retry(&staging2);
        extract_zip_parallel(&src2, &staging2, &done2, &total2, &stop2)
    });
    tokio::pin!(task);
    let mut last_pct = u64::MAX;
    let res = loop {
        tokio::select! {
            r = &mut task => break r.map_err(|e| e.to_string()).and_then(|r| r),
            _ = tokio::time::sleep(Duration::from_millis(250)) => {
                if cancelled() {
                    stop.store(true, Ordering::SeqCst);
                }
                let (d, t) = (done.load(Ordering::SeqCst), total.load(Ordering::SeqCst));
                if t > 0 {
                    let pct = (d as u64 * 100 / t as u64).min(99);
                    if pct != last_pct {
                        last_pct = pct;
                        progress("installing", format!("解壓 DSH（{pct}%）"), Some(d as f64 / t as f64));
                    }
                }
            }
        }
    };
    let files = match res {
        Ok(n) => n,
        Err(e) => {
            // (3.5.1) renamed away at once (a waiting OpenCode start must not wait for ~40k deletions); deleted in the
            // background, leftovers go with the next install
            let gone = root.join(format!("_old{}", aftersale_core::util::random_hex(3)));
            if std::fs::rename(&staging, &gone).is_ok() {
                std::thread::spawn(move || remove_dir_retry(&gone));
            } else {
                let s = staging.clone();
                let _ = tokio::task::spawn_blocking(move || remove_dir_retry(&s)).await;
            }
            return Err(if stop.load(Ordering::SeqCst) { "已取消".into() } else { format!("解壓 DSH 失敗：{e}") });
        }
    };
    log::info!("dsh unpack: {files} files in {} ms", started.elapsed().as_millis());
    progress("installing", "解壓 DSH（100%）".into(), Some(1.0));
    let (staging2, dir2, root2, sha2) = (staging.clone(), dir.to_path_buf(), root.clone(), sha.to_lowercase());
    tokio::task::spawn_blocking(move || -> Result<(), String> {
        if !dsh_complete(&staging2) {
            remove_dir_retry(&staging2);
            return Err("DSH 壓縮檔內容不正確（找不到 node.exe 或 DSH）".into());
        }
        std::fs::write(staging2.join(DSH_FILES), files.to_string()).map_err(|e| e.to_string())?;
        std::fs::write(staging2.join(".installed"), &sha2).map_err(|e| e.to_string())?;
        remove_dir_retry(&dir2);
        std::fs::rename(&staging2, &dir2).map_err(|e| format!("安裝 DSH 失敗：{e}"))?;
        // Other versions / architectures and leftovers (one DSH at a time): renamed out of the way at once, deleted
        // in the background (42k files take ~20 s; the agent must not wait for that). Leftovers of an interrupted
        // deletion go with the next install.
        let mut old = Vec::new();
        if let Ok(rd) = std::fs::read_dir(&root2) {
            for e in rd.flatten() {
                let p = e.path();
                if p.is_dir() && !crate::paths::same_path(&p, &dir2) {
                    let gone = root2.join(format!("_old{}", aftersale_core::util::random_hex(3)));
                    old.push(if std::fs::rename(&p, &gone).is_ok() { gone } else { p });
                }
            }
        }
        if !old.is_empty() {
            std::thread::spawn(move || {
                for p in old {
                    let t = Instant::now();
                    remove_dir_retry(&p);
                    log::info!("removed old DSH folder {} in {} ms", p.display(), t.elapsed().as_millis());
                }
            });
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Extracts a zip with several threads (the DSH bundle has ~42k small files; creating files is the slow part).
/// `done` / `total` count files for the progress; `stop` aborts. Returns the number of files written.
fn extract_zip_parallel(src: &ZipSrc, dest: &Path, done: &AtomicUsize, total: &AtomicUsize, stop: &AtomicBool) -> Result<usize, String> {
    let open = || -> Result<zip::ZipArchive<std::io::BufReader<Slice>>, String> {
        let f = src.open().map_err(|e| e.to_string())?;
        zip::ZipArchive::new(std::io::BufReader::new(f)).map_err(|e| format!("壓縮檔損壞：{e}"))
    };
    let mut ar = open()?;
    let mut files: Vec<(usize, PathBuf)> = Vec::new();
    let mut dirs: std::collections::BTreeSet<PathBuf> = std::collections::BTreeSet::new();
    for i in 0..ar.len() {
        let e = ar.by_index_raw(i).map_err(|e| format!("壓縮檔損壞：{e}"))?;
        let Some(rel) = e.enclosed_name() else { continue };
        if e.is_dir() {
            dirs.insert(rel);
        } else {
            if let Some(p) = rel.parent() {
                dirs.insert(p.to_path_buf());
            }
            files.push((i, rel));
        }
    }
    drop(ar);
    // progress counts folders too: creating ~5k folders takes a while before the first file
    total.store(dirs.len() + files.len(), Ordering::SeqCst);
    std::fs::create_dir_all(dest).map_err(|e| e.to_string())?;
    for d in &dirs {
        if stop.load(Ordering::SeqCst) {
            return Err("已取消".into());
        }
        std::fs::create_dir_all(dest.join(d)).map_err(|e| format!("{}: {e}", d.display()))?;
        done.fetch_add(1, Ordering::SeqCst);
    }
    let threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(2).clamp(2, 6);
    let err: Mutex<Option<String>> = Mutex::new(None);
    std::thread::scope(|scope| {
        for t in 0..threads {
            let (files, err) = (&files, &err);
            scope.spawn(move || {
                let fail = |m: String| {
                    stop.store(true, Ordering::SeqCst);
                    err.lock().unwrap().get_or_insert(m);
                };
                let mut ar = match open() {
                    Ok(a) => a,
                    Err(e) => return fail(e),
                };
                for (i, rel) in files.iter().skip(t).step_by(threads) {
                    if stop.load(Ordering::SeqCst) {
                        return;
                    }
                    let out = dest.join(rel);
                    let r = (|| -> Result<(), String> {
                        let mut entry = ar.by_index(*i).map_err(|e| format!("壓縮檔損壞：{e}"))?;
                        let f = std::fs::File::create(&out).map_err(|e| format!("{}: {e}", rel.display()))?;
                        let mut w = std::io::BufWriter::with_capacity(64 * 1024, f);
                        std::io::copy(&mut entry, &mut w).map_err(|e| format!("{}: {e}", rel.display()))?;
                        w.flush().map_err(|e| format!("{}: {e}", rel.display()))?;
                        Ok(())
                    })();
                    if let Err(e) = r {
                        return fail(e);
                    }
                    done.fetch_add(1, Ordering::SeqCst);
                }
            });
        }
    });
    if let Some(e) = err.into_inner().unwrap() {
        return Err(e);
    }
    if stop.load(Ordering::SeqCst) {
        return Err("已取消".into());
    }
    Ok(files.len())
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
