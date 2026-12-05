'use strict';
// Win32 helpers through koffi (Windows x64 / ARM64 only). HWNDs are handled as plain numbers (intptr_t).
// Everything here is synchronous and cheap; callers poll instead of installing hooks.

let koffi = null;
let api = null;

function load() {
  if (api) return api;
  if (process.platform !== 'win32') return null;
  koffi = require('koffi');
  const user32 = koffi.load('user32.dll');
  const gdi32 = koffi.load('gdi32.dll');
  const RECT = koffi.struct('AS_RECT', { left: 'int32_t', top: 'int32_t', right: 'int32_t', bottom: 'int32_t' });
  const POINT = koffi.struct('AS_POINT', { x: 'int32_t', y: 'int32_t' });
  const EnumProc = koffi.proto('bool __stdcall AS_EnumWindowsProc(intptr_t hwnd, intptr_t lParam)');
  api = {
    RECT,
    EnumWindows: user32.func('bool __stdcall EnumWindows(AS_EnumWindowsProc *cb, intptr_t lParam)'),
    GetClassNameW: user32.func('int __stdcall GetClassNameW(intptr_t hWnd, _Out_ uint16_t *buf, int max)'),
    GetWindowTextW: user32.func('int __stdcall GetWindowTextW(intptr_t hWnd, _Out_ uint16_t *buf, int max)'),
    GetWindowThreadProcessId: user32.func('uint32_t __stdcall GetWindowThreadProcessId(intptr_t hWnd, _Out_ uint32_t *pid)'),
    IsWindow: user32.func('bool __stdcall IsWindow(intptr_t hWnd)'),
    IsWindowVisible: user32.func('bool __stdcall IsWindowVisible(intptr_t hWnd)'),
    IsIconic: user32.func('bool __stdcall IsIconic(intptr_t hWnd)'),
    IsZoomed: user32.func('bool __stdcall IsZoomed(intptr_t hWnd)'),
    ShowWindow: user32.func('bool __stdcall ShowWindow(intptr_t hWnd, int cmd)'),
    PostMessageW: user32.func('bool __stdcall PostMessageW(intptr_t hWnd, uint32_t msg, uintptr_t wParam, intptr_t lParam)'),
    SetWindowPos: user32.func('bool __stdcall SetWindowPos(intptr_t hWnd, intptr_t after, int x, int y, int cx, int cy, uint32_t flags)'),
    SetParent: user32.func('intptr_t __stdcall SetParent(intptr_t child, intptr_t parent)'),
    GetParent: user32.func('intptr_t __stdcall GetParent(intptr_t hWnd)'),
    GetWindowLongPtrW: user32.func('intptr_t __stdcall GetWindowLongPtrW(intptr_t hWnd, int index)'),
    SetWindowLongPtrW: user32.func('intptr_t __stdcall SetWindowLongPtrW(intptr_t hWnd, int index, intptr_t value)'),
    GetWindowRect: user32.func('bool __stdcall GetWindowRect(intptr_t hWnd, _Out_ AS_RECT *rect)'),
    GetClientRect: user32.func('bool __stdcall GetClientRect(intptr_t hWnd, _Out_ AS_RECT *rect)'),
    ClientToScreen: user32.func('bool __stdcall ClientToScreen(intptr_t hWnd, _Inout_ AS_POINT *pt)'),
    GetDpiForWindow: user32.func('uint32_t __stdcall GetDpiForWindow(intptr_t hWnd)'),
    SetWindowRgn: user32.func('int __stdcall SetWindowRgn(intptr_t hWnd, intptr_t hRgn, bool redraw)'),
    SetForegroundWindow: user32.func('bool __stdcall SetForegroundWindow(intptr_t hWnd)'),
    BringWindowToTop: user32.func('bool __stdcall BringWindowToTop(intptr_t hWnd)'),
    SetFocus: user32.func('intptr_t __stdcall SetFocus(intptr_t hWnd)'),
    SetLayeredWindowAttributes: user32.func('bool __stdcall SetLayeredWindowAttributes(intptr_t hWnd, uint32_t key, uint8_t alpha, uint32_t flags)'),
    EnableWindow: user32.func('bool __stdcall EnableWindow(intptr_t hWnd, bool enable)'),
    IsWindowEnabled: user32.func('bool __stdcall IsWindowEnabled(intptr_t hWnd)'),
    CreateRectRgn: gdi32.func('intptr_t __stdcall CreateRectRgn(int x1, int y1, int x2, int y2)'),
    DeleteObject: gdi32.func('bool __stdcall DeleteObject(intptr_t obj)')
  };
  return api;
}

const C = {
  GWL_STYLE: -16, GWL_EXSTYLE: -20, GWLP_HWNDPARENT: -8,
  WS_CHILD: 0x40000000, WS_POPUP: 0x80000000, WS_CAPTION: 0x00C00000, WS_THICKFRAME: 0x00040000,
  WS_MINIMIZEBOX: 0x00020000, WS_MAXIMIZEBOX: 0x00010000, WS_SYSMENU: 0x00080000,
  WS_CLIPSIBLINGS: 0x04000000, WS_CLIPCHILDREN: 0x02000000, WS_VISIBLE: 0x10000000,
  WS_EX_APPWINDOW: 0x00040000, WS_EX_LAYERED: 0x00080000, WS_EX_TRANSPARENT: 0x00000020, LWA_ALPHA: 0x2, WS_EX_TOOLWINDOW: 0x00000080, WS_EX_TOPMOST: 0x00000008, WS_EX_NOACTIVATE: 0x08000000,
  SW_HIDE: 0, SW_SHOWNORMAL: 1, SW_SHOWNOACTIVATE: 4, SW_SHOW: 5, SW_MINIMIZE: 6, SW_SHOWNA: 8, SW_RESTORE: 9, SW_MAXIMIZE: 3,
  SWP_NOSIZE: 0x1, SWP_NOMOVE: 0x2, SWP_NOZORDER: 0x4, SWP_NOACTIVATE: 0x10, SWP_FRAMECHANGED: 0x20,
  SWP_SHOWWINDOW: 0x40, SWP_HIDEWINDOW: 0x80, SWP_NOOWNERZORDER: 0x200, SWP_ASYNCWINDOWPOS: 0x4000,
  HWND_TOP: 0, HWND_BOTTOM: 1, HWND_TOPMOST: -1, HWND_NOTOPMOST: -2,
  WM_CLOSE: 0x0010
};

function available() {
  try { return !!load(); } catch (_) { return false; }
}

function str16(buf, n) {
  return buf.toString('utf16le', 0, Math.max(0, n) * 2);
}

function info(hwnd) {
  const a = load();
  const cls = Buffer.alloc(512);
  const ttl = Buffer.alloc(1024);
  const pid = [0];
  const nc = a.GetClassNameW(hwnd, cls, 256);
  const nt = a.GetWindowTextW(hwnd, ttl, 512);
  a.GetWindowThreadProcessId(hwnd, pid);
  return { hwnd, className: str16(cls, nc), title: str16(ttl, nt), pid: pid[0], visible: a.IsWindowVisible(hwnd) };
}

// All top-level windows (optionally filtered by class name).
function listWindows(className) {
  const a = load();
  if (!a) return [];
  const out = [];
  a.EnumWindows((hwnd) => {
    try {
      const i = info(hwnd);
      if (!className || i.className === className) out.push(i);
    } catch (_) {}
    return true;
  }, 0);
  return out;
}

function isWindow(hwnd) { const a = load(); return !!(a && hwnd && a.IsWindow(hwnd)); }
function show(hwnd, cmd) { const a = load(); return !!(a && hwnd && a.ShowWindow(hwnd, cmd)); }
function hide(hwnd) { return show(hwnd, C.SW_HIDE); }
function isVisible(hwnd) { const a = load(); return !!(a && hwnd && a.IsWindowVisible(hwnd)); }
function close(hwnd) { const a = load(); return !!(a && hwnd && a.PostMessageW(hwnd, C.WM_CLOSE, 0, 0)); }

function rect(hwnd) {
  const a = load();
  const r = {};
  if (!a.GetWindowRect(hwnd, r)) return null;
  return { x: r.left, y: r.top, width: r.right - r.left, height: r.bottom - r.top };
}

function dpiScale(hwnd) {
  const a = load();
  try { const d = a.GetDpiForWindow(hwnd); return d ? d / 96 : 1; } catch (_) { return 1; }
}

function getStyle(hwnd) { return Number(load().GetWindowLongPtrW(hwnd, C.GWL_STYLE)); }
function getExStyle(hwnd) { return Number(load().GetWindowLongPtrW(hwnd, C.GWL_EXSTYLE)); }
function setStyle(hwnd, v) { return load().SetWindowLongPtrW(hwnd, C.GWL_STYLE, v | 0); }
function setExStyle(hwnd, v) { return load().SetWindowLongPtrW(hwnd, C.GWL_EXSTYLE, v | 0); }

function setPos(hwnd, x, y, w, h, flags, after) {
  return load().SetWindowPos(hwnd, after || 0, Math.round(x), Math.round(y), Math.max(1, Math.round(w)), Math.max(1, Math.round(h)), flags || 0);
}

// Clip away the top `top` pixels (RustDesk's 28 px tab strip). Pass top=0 to remove the region.
function clipTop(hwnd, w, h, top) {
  const a = load();
  if (!top) { a.SetWindowRgn(hwnd, 0, true); return; }
  const rgn = a.CreateRectRgn(0, Math.round(top), Math.round(w), Math.round(h));
  if (!a.SetWindowRgn(hwnd, rgn, true)) a.DeleteObject(rgn); // on success the system owns the region
}

function clientToScreen(hwnd, x, y) { const p = { x: Math.round(x), y: Math.round(y) }; load().ClientToScreen(hwnd, p); return p; }
function setParent(child, parent) { return load().SetParent(child, parent || 0); }
function getParent(hwnd) { return load().GetParent(hwnd); }
function setOwner(hwnd, owner) { return load().SetWindowLongPtrW(hwnd, C.GWLP_HWNDPARENT, owner || 0); }

function focus(hwnd) {
  const a = load();
  try { a.BringWindowToTop(hwnd); } catch (_) {}
  try { a.SetForegroundWindow(hwnd); } catch (_) {}
  try { a.SetFocus(hwnd); } catch (_) {}
}

function setOpaqueLayered(hwnd) { return load().SetLayeredWindowAttributes(hwnd, 0, 255, C.LWA_ALPHA); }
function enable(hwnd, on) { const a = load(); return a && hwnd ? a.EnableWindow(hwnd, !!on) : false; }
function isEnabled(hwnd) { const a = load(); return !!(a && hwnd && a.IsWindowEnabled(hwnd)); }
function isIconic(hwnd) { return !!load().IsIconic(hwnd); }
function isZoomed(hwnd) { return !!load().IsZoomed(hwnd); }

// Electron's getNativeWindowHandle() → number.
function hwndFromBuffer(buf) {
  if (!buf) return 0;
  return buf.length >= 8 ? Number(buf.readBigUInt64LE(0)) : buf.readUInt32LE(0);
}

module.exports = {
  C, available, listWindows, info, isWindow, show, hide, isVisible, close, rect, dpiScale,
  getStyle, getExStyle, setStyle, setExStyle, setPos, clipTop, setParent, getParent, setOwner,
  clientToScreen, setOpaqueLayered, focus, enable, isEnabled, isIconic, isZoomed, hwndFromBuffer
};
