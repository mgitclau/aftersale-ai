//! Thin safe wrappers over the Win32 calls the program needs.

#![allow(clippy::upper_case_acronyms)]

use std::ffi::c_void;
use std::path::PathBuf;
use std::ptr::{null, null_mut};

use windows_sys::Win32::Foundation::{
    CloseHandle, GetLastError, LocalFree, BOOL, ERROR_ACCESS_DENIED, ERROR_ALREADY_EXISTS, FILETIME, HANDLE, HWND,
    INVALID_HANDLE_VALUE, LPARAM, WAIT_OBJECT_0, WAIT_TIMEOUT,
};
use windows_sys::Win32::Security::Authorization::ConvertSidToStringSidW;
use windows_sys::Win32::Security::Cryptography::{
    CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
};
use windows_sys::Win32::Security::{GetTokenInformation, TokenElevation, TokenUser, TOKEN_ELEVATION, TOKEN_QUERY, TOKEN_USER};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, Thread32First, Thread32Next, PROCESSENTRY32W,
    TH32CS_SNAPPROCESS, TH32CS_SNAPTHREAD, THREADENTRY32,
};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::Registry::{RegGetValueW, HKEY_LOCAL_MACHINE, RRF_RT_REG_DWORD, RRF_RT_REG_SZ, RRF_SUBKEY_WOW6464KEY};
use windows_sys::Win32::System::Services::{
    CloseServiceHandle, ControlService, OpenSCManagerW, OpenServiceW, QueryServiceStatus, StartServiceW,
    SC_MANAGER_CONNECT, SERVICE_CONTROL_STOP, SERVICE_QUERY_STATUS, SERVICE_RUNNING, SERVICE_START, SERVICE_STATUS,
    SERVICE_STOP, SERVICE_STOPPED,
};
use windows_sys::Win32::System::SystemInformation::{
    GetSystemDirectoryW, IMAGE_FILE_MACHINE, IMAGE_FILE_MACHINE_AMD64, IMAGE_FILE_MACHINE_ARM64,
};
use windows_sys::Win32::System::Threading::{
    CreateEventW, CreateMutexW, GetCurrentProcess, GetCurrentProcessId, GetExitCodeProcess, IsWow64Process2,
    OpenEventW, OpenProcess, OpenProcessToken, OpenThread, QueryFullProcessImageNameW, ResumeThread, SetEvent,
    TerminateProcess, WaitForMultipleObjects, WaitForSingleObject, EVENT_MODIFY_STATE, PROCESS_NAME_WIN32,
    PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE, THREAD_SUSPEND_RESUME,
};
use windows_sys::Win32::UI::Shell::{ShellExecuteExW, SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    EnumWindows, FindWindowW, GetClassNameW, GetWindowTextW, GetWindowThreadProcessId, IsWindowVisible, MessageBoxW,
    SetForegroundWindow, ShowWindow, MB_ICONERROR, MB_ICONWARNING, MB_OK, SW_HIDE, SW_RESTORE, SW_SHOWNORMAL,
};

/// Null-terminated UTF-16.
pub fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// UTF-16 buffer up to the first NUL.
pub fn from_wide(buf: &[u16]) -> String {
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..end])
}

/// Owned kernel handle, closed on drop.
pub struct OwnedHandle(HANDLE);
unsafe impl Send for OwnedHandle {}
unsafe impl Sync for OwnedHandle {}

impl OwnedHandle {
    pub fn raw(&self) -> HANDLE {
        self.0
    }
    fn from_raw(h: HANDLE) -> Option<OwnedHandle> {
        if h.is_null() || h == INVALID_HANDLE_VALUE {
            None
        } else {
            Some(OwnedHandle(h))
        }
    }
}

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        unsafe {
            CloseHandle(self.0);
        }
    }
}

// ---------------------------------------------------------------- identity / elevation

pub fn is_elevated() -> bool {
    unsafe {
        let mut token: HANDLE = null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
            return false;
        }
        let token = OwnedHandle(token);
        let mut elev = TOKEN_ELEVATION { TokenIsElevated: 0 };
        let mut len = 0u32;
        let ok = GetTokenInformation(
            token.raw(),
            TokenElevation,
            &mut elev as *mut _ as *mut c_void,
            std::mem::size_of::<TOKEN_ELEVATION>() as u32,
            &mut len,
        );
        ok != 0 && elev.TokenIsElevated != 0
    }
}

/// String SID (`S-1-5-21-…`) of the user running this process.
pub fn current_user_sid() -> Option<String> {
    unsafe {
        let mut token: HANDLE = null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
            return None;
        }
        let token = OwnedHandle(token);
        let mut len = 0u32;
        GetTokenInformation(token.raw(), TokenUser, null_mut(), 0, &mut len);
        if len == 0 {
            return None;
        }
        let mut buf = vec![0u8; len as usize];
        if GetTokenInformation(token.raw(), TokenUser, buf.as_mut_ptr() as *mut c_void, len, &mut len) == 0 {
            return None;
        }
        let tu = &*(buf.as_ptr() as *const TOKEN_USER);
        let mut s: *mut u16 = null_mut();
        if ConvertSidToStringSidW(tu.User.Sid, &mut s) == 0 || s.is_null() {
            return None;
        }
        let mut n = 0usize;
        while *s.add(n) != 0 {
            n += 1;
        }
        let out = String::from_utf16_lossy(std::slice::from_raw_parts(s, n));
        LocalFree(s as *mut c_void);
        Some(out)
    }
}

pub fn current_pid() -> u32 {
    unsafe { GetCurrentProcessId() }
}

// ---------------------------------------------------------------- sync objects

/// Creates (or opens) a named mutex owned by this process. Returns `(handle, already_existed)`.
pub fn create_mutex(name: &str) -> (Option<OwnedHandle>, bool) {
    let n = wide(name);
    unsafe {
        let h = CreateMutexW(null(), 1, n.as_ptr());
        let err = GetLastError();
        let exists = err == ERROR_ALREADY_EXISTS || (h.is_null() && err == ERROR_ACCESS_DENIED);
        (OwnedHandle::from_raw(h), exists)
    }
}

pub fn create_event(name: &str) -> Option<OwnedHandle> {
    let n = wide(name);
    unsafe { OwnedHandle::from_raw(CreateEventW(null(), 1, 0, n.as_ptr())) }
}

/// Opens an existing named event and signals it.
pub fn signal_event(name: &str) -> bool {
    let n = wide(name);
    unsafe {
        match OwnedHandle::from_raw(OpenEventW(EVENT_MODIFY_STATE, 0, n.as_ptr())) {
            Some(h) => SetEvent(h.raw()) != 0,
            None => false,
        }
    }
}

/// Waits for any of the handles; returns the index that fired, or `None` on timeout/failure.
pub fn wait_any(handles: &[HANDLE], timeout_ms: u32) -> Option<usize> {
    unsafe {
        let r = WaitForMultipleObjects(handles.len() as u32, handles.as_ptr(), 0, timeout_ms);
        if r == WAIT_TIMEOUT {
            return None;
        }
        let idx = r.wrapping_sub(WAIT_OBJECT_0) as usize;
        if idx < handles.len() {
            Some(idx)
        } else {
            None
        }
    }
}

// ---------------------------------------------------------------- UI helpers

pub fn message_box(text: &str, caption: &str, error: bool) {
    let t = wide(text);
    let c = wide(caption);
    unsafe {
        MessageBoxW(null_mut(), t.as_ptr(), c.as_ptr(), MB_OK | if error { MB_ICONERROR } else { MB_ICONWARNING });
    }
}

/// Brings an existing top-level window with exactly this title to the front.
pub fn focus_window_by_title(title: &str) -> bool {
    let t = wide(title);
    unsafe {
        let h = FindWindowW(null(), t.as_ptr());
        if h.is_null() {
            return false;
        }
        ShowWindow(h, SW_RESTORE);
        SetForegroundWindow(h);
        true
    }
}

/// Starts `exe params` elevated through UAC. `Ok(process handle)`; `Err(win32 error)` (1223 = declined).
pub fn shell_execute_runas(exe: &str, params: &str) -> Result<OwnedHandle, u32> {
    let verb = wide("runas");
    let file = wide(exe);
    let par = wide(params);
    unsafe {
        let mut info: SHELLEXECUTEINFOW = std::mem::zeroed();
        info.cbSize = std::mem::size_of::<SHELLEXECUTEINFOW>() as u32;
        info.fMask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC;
        info.lpVerb = verb.as_ptr();
        info.lpFile = file.as_ptr();
        info.lpParameters = par.as_ptr();
        info.nShow = SW_SHOWNORMAL;
        if ShellExecuteExW(&mut info) == 0 {
            return Err(GetLastError());
        }
        OwnedHandle::from_raw(info.hProcess).ok_or(0)
    }
}

// ---------------------------------------------------------------- windows enumeration

#[derive(Debug, Clone)]
pub struct WinInfo {
    pub hwnd: isize,
    pub pid: u32,
    pub class: String,
    pub title: String,
    pub visible: bool,
}

unsafe extern "system" fn enum_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let out = &mut *(lparam as *mut Vec<WinInfo>);
    let mut title = [0u16; 512];
    let mut class = [0u16; 256];
    GetWindowTextW(hwnd, title.as_mut_ptr(), title.len() as i32);
    GetClassNameW(hwnd, class.as_mut_ptr(), class.len() as i32);
    let mut pid = 0u32;
    GetWindowThreadProcessId(hwnd, &mut pid);
    out.push(WinInfo {
        hwnd: hwnd as isize,
        pid,
        class: from_wide(&class),
        title: from_wide(&title),
        visible: IsWindowVisible(hwnd) != 0,
    });
    1
}

/// All top-level windows.
pub fn top_level_windows() -> Vec<WinInfo> {
    let mut v: Vec<WinInfo> = Vec::new();
    unsafe {
        EnumWindows(Some(enum_cb), &mut v as *mut Vec<WinInfo> as LPARAM);
    }
    v
}

pub fn hide_window(hwnd: isize) {
    unsafe {
        ShowWindow(hwnd as HWND, SW_HIDE);
    }
}

// ---------------------------------------------------------------- processes

#[derive(Debug, Clone)]
pub struct ProcInfo {
    pub pid: u32,
    pub parent: u32,
    pub name: String,
}

pub fn list_processes() -> Vec<ProcInfo> {
    let mut out = Vec::new();
    unsafe {
        let snap = match OwnedHandle::from_raw(CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)) {
            Some(s) => s,
            None => return out,
        };
        let mut e: PROCESSENTRY32W = std::mem::zeroed();
        e.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        if Process32FirstW(snap.raw(), &mut e) == 0 {
            return out;
        }
        loop {
            out.push(ProcInfo { pid: e.th32ProcessID, parent: e.th32ParentProcessID, name: from_wide(&e.szExeFile) });
            if Process32NextW(snap.raw(), &mut e) == 0 {
                break;
            }
        }
    }
    out
}

/// Full image path of a process (`None` if it cannot be opened, e.g. elevated while we are not).
pub fn process_path(pid: u32) -> Option<PathBuf> {
    unsafe {
        let h = OwnedHandle::from_raw(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid))?;
        let mut buf = vec![0u16; 1024];
        let mut size = buf.len() as u32;
        if QueryFullProcessImageNameW(h.raw(), PROCESS_NAME_WIN32, buf.as_mut_ptr(), &mut size) == 0 {
            return None;
        }
        Some(PathBuf::from(String::from_utf16_lossy(&buf[..size as usize])))
    }
}

pub fn kill_process(pid: u32) -> bool {
    unsafe {
        match OwnedHandle::from_raw(OpenProcess(PROCESS_TERMINATE | PROCESS_SYNCHRONIZE, 0, pid)) {
            Some(h) => {
                let ok = TerminateProcess(h.raw(), 1) != 0;
                WaitForSingleObject(h.raw(), 3000);
                ok
            }
            None => false,
        }
    }
}

/// Handle usable for waiting on / querying a process.
pub fn open_process_wait(pid: u32) -> Option<OwnedHandle> {
    unsafe { OwnedHandle::from_raw(OpenProcess(PROCESS_SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)) }
}

pub fn handle_signaled(h: &OwnedHandle, timeout_ms: u32) -> bool {
    unsafe { WaitForSingleObject(h.raw(), timeout_ms) == WAIT_OBJECT_0 }
}

pub fn process_alive(h: &OwnedHandle) -> bool {
    unsafe {
        let mut code = 0u32;
        GetExitCodeProcess(h.raw(), &mut code) != 0 && code == 259 /* STILL_ACTIVE */
    }
}

/// Resumes every thread of a process created with `CREATE_SUSPENDED`.
pub fn resume_process(pid: u32) -> usize {
    let mut n = 0;
    unsafe {
        let snap = match OwnedHandle::from_raw(CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0)) {
            Some(s) => s,
            None => return 0,
        };
        let mut e: THREADENTRY32 = std::mem::zeroed();
        e.dwSize = std::mem::size_of::<THREADENTRY32>() as u32;
        if Thread32First(snap.raw(), &mut e) == 0 {
            return 0;
        }
        loop {
            if e.th32OwnerProcessID == pid {
                if let Some(t) = OwnedHandle::from_raw(OpenThread(THREAD_SUSPEND_RESUME, 0, e.th32ThreadID)) {
                    ResumeThread(t.raw());
                    n += 1;
                }
            }
            if Thread32Next(snap.raw(), &mut e) == 0 {
                break;
            }
        }
    }
    n
}

/// Job object that kills every process in it when the handle is closed (and does not allow breakaway).
pub struct Job(OwnedHandle);

impl Job {
    pub fn new() -> std::io::Result<Job> {
        unsafe {
            let h = OwnedHandle::from_raw(CreateJobObjectW(null(), null())).ok_or_else(std::io::Error::last_os_error)?;
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if SetInformationJobObject(
                h.raw(),
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const c_void,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            ) == 0
            {
                return Err(std::io::Error::last_os_error());
            }
            Ok(Job(h))
        }
    }

    /// `process` is a raw process handle (e.g. from `Child::raw_handle()`).
    pub fn assign(&self, process: *mut c_void) -> std::io::Result<()> {
        unsafe {
            if AssignProcessToJobObject(self.0.raw(), process as HANDLE) == 0 {
                Err(std::io::Error::last_os_error())
            } else {
                Ok(())
            }
        }
    }
}

// ---------------------------------------------------------------- TCP owner

/// PID of the process owning the IPv4 TCP connection whose local port is `local_port` and whose
/// remote port is `remote_port` (both on loopback for our use).
pub fn tcp_owner_pid(local_port: u16, remote_port: u16) -> Option<u32> {
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        GetExtendedTcpTable, MIB_TCPROW_OWNER_PID, TCP_TABLE_OWNER_PID_CONNECTIONS,
    };
    for _ in 0..4 {
        let mut size = 0u32;
        unsafe {
            GetExtendedTcpTable(null_mut(), &mut size, 0, 2, TCP_TABLE_OWNER_PID_CONNECTIONS, 0);
        }
        let mut buf = vec![0u32; size as usize / 4 + 256];
        let mut size2 = (buf.len() * 4) as u32;
        let r = unsafe {
            GetExtendedTcpTable(buf.as_mut_ptr() as *mut c_void, &mut size2, 0, 2, TCP_TABLE_OWNER_PID_CONNECTIONS, 0)
        };
        if r == 122 {
            continue; // ERROR_INSUFFICIENT_BUFFER: the table grew, retry
        }
        if r != 0 {
            return None;
        }
        let n = (buf[0] as usize).min((buf.len() - 1) / 6);
        let rows = unsafe { std::slice::from_raw_parts(buf.as_ptr().add(1) as *const MIB_TCPROW_OWNER_PID, n) };
        for row in rows {
            let lp = u16::from_be((row.dwLocalPort & 0xffff) as u16);
            let rp = u16::from_be((row.dwRemotePort & 0xffff) as u16);
            if lp == local_port && rp == remote_port {
                return Some(row.dwOwningPid);
            }
        }
        return None;
    }
    None
}

// ---------------------------------------------------------------- registry / system

fn reg_get(subkey: &str, value: &str, flags: u32, buf: &mut [u8]) -> Option<usize> {
    let sk = wide(subkey);
    let v = wide(value);
    let mut size = buf.len() as u32;
    let r = unsafe {
        RegGetValueW(
            HKEY_LOCAL_MACHINE,
            sk.as_ptr(),
            v.as_ptr(),
            flags | RRF_SUBKEY_WOW6464KEY,
            null_mut(),
            buf.as_mut_ptr() as *mut c_void,
            &mut size,
        )
    };
    if r == 0 {
        Some(size as usize)
    } else {
        None
    }
}

/// `HKLM\<subkey>\<value>` as string (64-bit view).
pub fn reg_string(subkey: &str, value: &str) -> Option<String> {
    let mut buf = vec![0u8; 4096];
    let n = reg_get(subkey, value, RRF_RT_REG_SZ, &mut buf)?;
    let words: Vec<u16> = buf[..n].chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
    Some(from_wide(&words).trim().to_string())
}

pub fn reg_dword(subkey: &str, value: &str) -> Option<u32> {
    let mut buf = [0u8; 4];
    reg_get(subkey, value, RRF_RT_REG_DWORD, &mut buf)?;
    Some(u32::from_le_bytes(buf))
}

/// `HKLM\SOFTWARE\Microsoft\Cryptography\MachineGuid` — the key RustDesk derives its config encryption key from.
pub fn machine_guid() -> Option<String> {
    reg_string(r"SOFTWARE\Microsoft\Cryptography", "MachineGuid")
}

/// `C:\Windows\System32`
pub fn system_dir() -> PathBuf {
    let mut buf = [0u16; 520];
    let n = unsafe { GetSystemDirectoryW(buf.as_mut_ptr(), buf.len() as u32) } as usize;
    if n == 0 || n >= buf.len() {
        return PathBuf::from(r"C:\Windows\System32");
    }
    PathBuf::from(String::from_utf16_lossy(&buf[..n]))
}

/// Native OS architecture ("x64" / "arm64"), even when this binary runs under emulation.
pub fn native_arch() -> &'static str {
    unsafe {
        let mut process: IMAGE_FILE_MACHINE = 0;
        let mut native: IMAGE_FILE_MACHINE = 0;
        if IsWow64Process2(GetCurrentProcess(), &mut process, &mut native) != 0 {
            if native == IMAGE_FILE_MACHINE_ARM64 {
                return "arm64";
            }
            if native == IMAGE_FILE_MACHINE_AMD64 {
                return "x64";
            }
        }
    }
    if cfg!(target_arch = "aarch64") {
        "arm64"
    } else {
        "x64"
    }
}

pub fn filetime_u64(ft: &FILETIME) -> u64 {
    ((ft.dwHighDateTime as u64) << 32) | ft.dwLowDateTime as u64
}

// ---------------------------------------------------------------- DPAPI

fn blob_vec(b: &CRYPT_INTEGER_BLOB) -> Vec<u8> {
    unsafe {
        let v = std::slice::from_raw_parts(b.pbData, b.cbData as usize).to_vec();
        LocalFree(b.pbData as *mut c_void);
        v
    }
}

/// Encrypts for the current Windows user (DPAPI).
pub fn dpapi_protect(data: &[u8]) -> Option<Vec<u8>> {
    unsafe {
        let input = CRYPT_INTEGER_BLOB { cbData: data.len() as u32, pbData: data.as_ptr() as *mut u8 };
        let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: null_mut() };
        if CryptProtectData(&input, null(), null(), null(), null(), CRYPTPROTECT_UI_FORBIDDEN, &mut out) == 0 {
            return None;
        }
        Some(blob_vec(&out))
    }
}

pub fn dpapi_unprotect(data: &[u8]) -> Option<Vec<u8>> {
    unsafe {
        let input = CRYPT_INTEGER_BLOB { cbData: data.len() as u32, pbData: data.as_ptr() as *mut u8 };
        let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: null_mut() };
        if CryptUnprotectData(&input, null_mut(), null(), null(), null(), CRYPTPROTECT_UI_FORBIDDEN, &mut out) == 0 {
            return None;
        }
        Some(blob_vec(&out))
    }
}

// ---------------------------------------------------------------- services

pub struct Service(*mut c_void, *mut c_void);

impl Drop for Service {
    fn drop(&mut self) {
        unsafe {
            CloseServiceHandle(self.0);
            CloseServiceHandle(self.1);
        }
    }
}

impl Service {
    /// Opens a service with query (+ stop/start if `control`) rights.
    pub fn open(name: &str, control: bool) -> Option<Service> {
        let n = wide(name);
        unsafe {
            let scm = OpenSCManagerW(null(), null(), SC_MANAGER_CONNECT);
            if scm.is_null() {
                return None;
            }
            let access = SERVICE_QUERY_STATUS | if control { SERVICE_STOP | SERVICE_START } else { 0 };
            let svc = OpenServiceW(scm, n.as_ptr(), access);
            if svc.is_null() {
                CloseServiceHandle(scm);
                return None;
            }
            Some(Service(svc, scm))
        }
    }

    pub fn state(&self) -> Option<u32> {
        unsafe {
            let mut st: SERVICE_STATUS = std::mem::zeroed();
            if QueryServiceStatus(self.0, &mut st) == 0 {
                return None;
            }
            Some(st.dwCurrentState)
        }
    }

    pub fn is_running(&self) -> bool {
        matches!(self.state(), Some(s) if s != SERVICE_STOPPED)
    }

    /// Requests stop and waits up to `timeout`.
    pub fn stop(&self, timeout: std::time::Duration) -> bool {
        unsafe {
            let mut st: SERVICE_STATUS = std::mem::zeroed();
            ControlService(self.0, SERVICE_CONTROL_STOP, &mut st);
        }
        let deadline = std::time::Instant::now() + timeout;
        while std::time::Instant::now() < deadline {
            if self.state() == Some(SERVICE_STOPPED) {
                return true;
            }
            std::thread::sleep(std::time::Duration::from_millis(300));
        }
        false
    }

    pub fn start(&self) -> bool {
        unsafe { StartServiceW(self.0, 0, null()) != 0 || self.state() == Some(SERVICE_RUNNING) }
    }
}
