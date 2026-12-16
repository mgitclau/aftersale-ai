//! Cheap system status, sampled every 5 s on a background thread (never blocks API calls).

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use windows_sys::Win32::Foundation::FILETIME;
use windows_sys::Win32::Storage::FileSystem::{GetDiskFreeSpaceExW, GetDriveTypeW, GetLogicalDrives};
use windows_sys::Win32::System::Performance::{
    PdhAddEnglishCounterW, PdhCollectQueryData, PdhGetFormattedCounterArrayW, PdhOpenQueryW, PDH_FMT_COUNTERVALUE_ITEM_W,
    PDH_FMT_DOUBLE, PDH_MORE_DATA,
};
use windows_sys::Win32::System::SystemInformation::{GetTickCount64, GlobalMemoryStatusEx, MEMORYSTATUSEX};
use windows_sys::Win32::System::Threading::GetSystemTimes;

use crate::win::{self, wide};

#[derive(Debug, Clone, Serialize)]
pub struct OsInfo {
    pub caption: String,
    pub version: String,
    pub build: String,
    pub arch: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CpuInfo {
    pub name: String,
    pub load_pct: f64,
    pub temp_c: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GpuInfo {
    pub name: String,
    pub load_pct: Option<f64>,
    pub temp_c: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemInfo {
    #[serde(rename = "totalMB")]
    pub total_mb: u64,
    #[serde(rename = "usedMB")]
    pub used_mb: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskInfo {
    pub mount: String,
    #[serde(rename = "totalGB")]
    pub total_gb: f64,
    #[serde(rename = "freeGB")]
    pub free_gb: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemSnapshot {
    pub os: OsInfo,
    pub machine_name: String,
    pub user: String,
    pub cpu: CpuInfo,
    pub gpus: Vec<GpuInfo>,
    pub memory: MemInfo,
    pub disks: Vec<DiskInfo>,
    pub uptime_sec: u64,
    /// (3.5.0) Windows Graphics Capture service, needed by DSH's Computer Use: `ok` | `disabled` | `unknown`.
    pub capture_service: &'static str,
}

pub fn spawn(target: Arc<Mutex<Option<SystemSnapshot>>>) {
    std::thread::Builder::new()
        .name("sysinfo".into())
        .spawn(move || {
            let mut s = Sampler::new();
            loop {
                let snap = s.sample();
                *target.lock().unwrap() = Some(snap);
                std::thread::sleep(Duration::from_secs(5));
            }
        })
        .expect("spawn sysinfo thread");
}

struct Pdh {
    query: isize,
    counters: Vec<(&'static str, isize)>,
}

impl Pdh {
    fn new(paths: &[&'static str]) -> Option<Pdh> {
        unsafe {
            let mut q: isize = 0;
            if PdhOpenQueryW(std::ptr::null(), 0, &mut q) != 0 {
                return None;
            }
            let mut counters = Vec::new();
            for p in paths {
                let w = wide(p);
                let mut c: isize = 0;
                if PdhAddEnglishCounterW(q, w.as_ptr(), 0, &mut c) == 0 {
                    counters.push((*p, c));
                }
            }
            PdhCollectQueryData(q);
            Some(Pdh { query: q, counters })
        }
    }

    fn collect(&self) {
        unsafe {
            PdhCollectQueryData(self.query);
        }
    }

    /// (instance name, value) pairs of a wildcard counter.
    fn values(&self, path: &str) -> Option<Vec<(String, f64)>> {
        let c = self.counters.iter().find(|(p, _)| *p == path)?.1;
        unsafe {
            let mut size = 0u32;
            let mut count = 0u32;
            let r = PdhGetFormattedCounterArrayW(c, PDH_FMT_DOUBLE, &mut size, &mut count, std::ptr::null_mut());
            if r != PDH_MORE_DATA || size == 0 {
                return if r == 0 { Some(Vec::new()) } else { None };
            }
            // u64-aligned buffer
            let mut buf = vec![0u64; (size as usize + 7) / 8 + 1];
            let items = buf.as_mut_ptr() as *mut PDH_FMT_COUNTERVALUE_ITEM_W;
            if PdhGetFormattedCounterArrayW(c, PDH_FMT_DOUBLE, &mut size, &mut count, items) != 0 {
                return None;
            }
            let mut out = Vec::with_capacity(count as usize);
            for i in 0..count as usize {
                let it = &*items.add(i);
                if it.FmtValue.CStatus > 1 {
                    continue; // PDH_CSTATUS_VALID_DATA / NEW_DATA only
                }
                let mut n = 0usize;
                if !it.szName.is_null() {
                    while *it.szName.add(n) != 0 {
                        n += 1;
                    }
                }
                let name = if n > 0 { String::from_utf16_lossy(std::slice::from_raw_parts(it.szName, n)) } else { String::new() };
                out.push((name, it.FmtValue.Anonymous.doubleValue));
            }
            Some(out)
        }
    }
}

const GPU_ENGINE: &str = r"\GPU Engine(*)\Utilization Percentage";
const THERMAL_HP: &str = r"\Thermal Zone Information(*)\High Precision Temperature";
const THERMAL: &str = r"\Thermal Zone Information(*)\Temperature";

struct Sampler {
    os: OsInfo,
    cpu_name: String,
    machine_name: String,
    user: String,
    last_times: Option<(u64, u64, u64)>,
    pdh: Option<Pdh>,
    adapters: Vec<Adapter>,
    adapters_age: u32,
    capture_service: &'static str,
}

#[derive(Clone)]
struct Adapter {
    name: String,
    luid: String,
}

impl Sampler {
    fn new() -> Sampler {
        Sampler {
            os: os_info(),
            cpu_name: win::reg_string(r"HARDWARE\DESCRIPTION\System\CentralProcessor\0", "ProcessorNameString")
                .unwrap_or_default(),
            machine_name: std::env::var("COMPUTERNAME").unwrap_or_default(),
            user: std::env::var("USERNAME").unwrap_or_default(),
            last_times: None,
            pdh: Pdh::new(&[GPU_ENGINE, THERMAL_HP, THERMAL]),
            adapters: gpu_adapters(),
            adapters_age: 0,
            capture_service: capture_service(),
        }
    }

    fn sample(&mut self) -> SystemSnapshot {
        if let Some(p) = &self.pdh {
            p.collect();
        }
        self.adapters_age += 1;
        if self.adapters_age >= 12 {
            self.adapters = gpu_adapters();
            self.capture_service = capture_service();
            self.adapters_age = 0;
        }
        SystemSnapshot {
            os: self.os.clone(),
            machine_name: self.machine_name.clone(),
            user: self.user.clone(),
            cpu: CpuInfo { name: self.cpu_name.clone(), load_pct: self.cpu_load(), temp_c: self.cpu_temp() },
            gpus: self.gpus(),
            memory: memory(),
            disks: disks(),
            uptime_sec: unsafe { GetTickCount64() } / 1000,
            capture_service: self.capture_service,
        }
    }

    fn cpu_load(&mut self) -> f64 {
        let (mut idle, mut kernel, mut user) = (zero_ft(), zero_ft(), zero_ft());
        if unsafe { GetSystemTimes(&mut idle, &mut kernel, &mut user) } == 0 {
            return 0.0;
        }
        let now = (win::filetime_u64(&idle), win::filetime_u64(&kernel), win::filetime_u64(&user));
        let load = match self.last_times {
            Some((i0, k0, u0)) => {
                let di = now.0.saturating_sub(i0) as f64;
                let total = (now.1.saturating_sub(k0) + now.2.saturating_sub(u0)) as f64; // kernel includes idle
                if total > 0.0 {
                    ((1.0 - di / total) * 100.0).clamp(0.0, 100.0)
                } else {
                    0.0
                }
            }
            None => 0.0,
        };
        self.last_times = Some(now);
        (load * 10.0).round() / 10.0
    }

    fn cpu_temp(&self) -> Option<f64> {
        let p = self.pdh.as_ref()?;
        let (vals, tenths) = match p.values(THERMAL_HP) {
            Some(v) if !v.is_empty() => (v, true),
            _ => (p.values(THERMAL)?, false),
        };
        let max_k = vals.iter().map(|(_, v)| *v).fold(f64::NAN, f64::max);
        if !max_k.is_finite() {
            return None;
        }
        let c = if tenths { max_k / 10.0 - 273.15 } else { max_k - 273.15 };
        if (1.0..=130.0).contains(&c) {
            Some((c * 10.0).round() / 10.0)
        } else {
            None
        }
    }

    fn gpus(&self) -> Vec<GpuInfo> {
        // Sum utilization per (adapter LUID, engine type); adapter load = busiest engine type (like Task Manager).
        let mut per: HashMap<(String, String), f64> = HashMap::new();
        let have_pdh = match self.pdh.as_ref().and_then(|p| p.values(GPU_ENGINE)) {
            Some(vals) => {
                for (inst, v) in vals {
                    let l = inst.to_ascii_lowercase();
                    let luid = l.find("luid_").map(|i| l[i..].split("_phys").next().unwrap_or("").to_string());
                    let eng = l.find("engtype_").map(|i| l[i + 8..].to_string());
                    if let (Some(luid), Some(eng)) = (luid, eng) {
                        *per.entry((luid, eng)).or_insert(0.0) += v;
                    }
                }
                true
            }
            None => false,
        };
        let mut load_by_luid: HashMap<String, f64> = HashMap::new();
        for ((luid, _), v) in per {
            let e = load_by_luid.entry(luid).or_insert(0.0);
            if v > *e {
                *e = v;
            }
        }
        self.adapters
            .iter()
            .map(|a| GpuInfo {
                name: a.name.clone(),
                load_pct: if have_pdh {
                    Some((load_by_luid.get(&a.luid).copied().unwrap_or(0.0).clamp(0.0, 100.0) * 10.0).round() / 10.0)
                } else {
                    None
                },
                temp_c: None,
            })
            .collect()
    }
}

/// (3.5.0) `Start` of `HKLM\SYSTEM\CurrentControlSet\Services\CaptureService` and of every per-user
/// `CaptureService_*` instance (spec 3.5.0 §1.4). Refreshed every minute with the GPU list.
pub(crate) fn capture_service() -> &'static str {
    const SERVICES: &str = r"SYSTEM\CurrentControlSet\Services";
    let template = win::reg_dword(&format!(r"{SERVICES}\CaptureService"), "Start");
    let instances: Option<Vec<Option<u32>>> = win::reg_subkeys(SERVICES).map(|keys| {
        keys.iter()
            .filter(|k| k.len() > 15 && k.get(..15).is_some_and(|p| p.eq_ignore_ascii_case("CaptureService_")))
            .map(|k| win::reg_dword(&format!(r"{SERVICES}\{k}"), "Start"))
            .collect()
    });
    aftersale_core::dshrun::capture_service_state(template, instances.as_deref())
}

fn zero_ft() -> FILETIME {
    FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 }
}

fn memory() -> MemInfo {
    unsafe {
        let mut m: MEMORYSTATUSEX = std::mem::zeroed();
        m.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
        if GlobalMemoryStatusEx(&mut m) == 0 {
            return MemInfo { total_mb: 0, used_mb: 0 };
        }
        let mb = 1024 * 1024;
        MemInfo { total_mb: m.ullTotalPhys / mb, used_mb: (m.ullTotalPhys - m.ullAvailPhys) / mb }
    }
}

fn disks() -> Vec<DiskInfo> {
    let mut out = Vec::new();
    let mask = unsafe { GetLogicalDrives() };
    for i in 0..26u32 {
        if mask & (1 << i) == 0 {
            continue;
        }
        let letter = (b'A' + i as u8) as char;
        let root = wide(&format!("{letter}:\\"));
        unsafe {
            if GetDriveTypeW(root.as_ptr()) != 3 {
                continue; // DRIVE_FIXED only
            }
            let (mut avail, mut total, mut free) = (0u64, 0u64, 0u64);
            if GetDiskFreeSpaceExW(root.as_ptr(), &mut avail, &mut total, &mut free) == 0 {
                continue;
            }
            let gb = 1024.0 * 1024.0 * 1024.0;
            out.push(DiskInfo {
                mount: format!("{letter}:"),
                total_gb: (total as f64 / gb * 10.0).round() / 10.0,
                free_gb: (free as f64 / gb * 10.0).round() / 10.0,
            });
        }
    }
    out
}

/// (3.5.1) Windows build number (0 = unreadable), for 就緒檢查 → DSH 權限.
pub(crate) fn os_build() -> u32 {
    let k = r"SOFTWARE\Microsoft\Windows NT\CurrentVersion";
    win::reg_string(k, "CurrentBuildNumber").or_else(|| win::reg_string(k, "CurrentBuild")).and_then(|b| b.trim().parse().ok()).unwrap_or(0)
}

fn os_info() -> OsInfo {
    let k = r"SOFTWARE\Microsoft\Windows NT\CurrentVersion";
    let build = win::reg_string(k, "CurrentBuildNumber").or_else(|| win::reg_string(k, "CurrentBuild")).unwrap_or_default();
    let ubr = win::reg_dword(k, "UBR");
    let mut caption = win::reg_string(k, "ProductName").unwrap_or_else(|| "Windows".into());
    if build.parse::<u32>().unwrap_or(0) >= 22000 {
        caption = caption.replace("Windows 10", "Windows 11");
    }
    let display = win::reg_string(k, "DisplayVersion").or_else(|| win::reg_string(k, "ReleaseId")).unwrap_or_default();
    OsInfo {
        caption,
        version: display,
        build: match ubr {
            Some(u) => format!("{build}.{u}"),
            None => build,
        },
        arch: win::native_arch().into(),
    }
}

fn gpu_adapters() -> Vec<Adapter> {
    use windows::Win32::Graphics::Dxgi::{CreateDXGIFactory1, IDXGIFactory1, DXGI_ADAPTER_FLAG_SOFTWARE};
    let mut out = Vec::new();
    unsafe {
        let factory: IDXGIFactory1 = match CreateDXGIFactory1() {
            Ok(f) => f,
            Err(_) => return out,
        };
        let mut i = 0u32;
        while let Ok(adapter) = factory.EnumAdapters1(i) {
            i += 1;
            let Ok(desc) = adapter.GetDesc1() else { continue };
            if desc.Flags & (DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32) != 0 {
                continue;
            }
            let name = win::from_wide(&desc.Description);
            let luid = format!("luid_0x{:08x}_0x{:08x}", desc.AdapterLuid.HighPart as u32, desc.AdapterLuid.LowPart);
            if !out.iter().any(|a: &Adapter| a.luid == luid) {
                out.push(Adapter { name, luid });
            }
            if i > 16 {
                break;
            }
        }
    }
    out
}
