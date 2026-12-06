'use strict';
// Drives the bundled official RustDesk 1.5.3 from the outside (docs/research/rustdesk.md §6, §7):
// command line (--port-forward / --connect / --file-transfer with --password), window discovery
// (class RustdeskMultiWindow, title "AS-<ID>[@host] - <Kind> - RustDesk"), hiding, closing (WM_CLOSE)
// and attaching the remote-desktop window to our window. We never kill rustdesk.exe (contract §6).

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const w32 = require('./win32');

const CLASS = 'RustdeskMultiWindow';
const KIND = { remote: 'Remote Desktop', forward: 'Port Forward', files: 'File Transfer' };
const TAB_STRIP_DIP = 28; // RustDesk's tab strip cannot be hidden (only in full screen)

function titleMatches(title, id, kind) {
  if (!title || !title.includes(` - ${KIND[kind]} - `)) return false;
  if (id == null) return title.startsWith('AS-');
  const p = 'AS-' + id;
  if (!title.startsWith(p)) return false;
  const next = title.charAt(p.length);
  return next === '@' || next === ' ';
}

function findExe(resourcesDir, devDir) {
  if (process.env.AS_RUSTDESK_EXE && fs.existsSync(process.env.AS_RUSTDESK_EXE)) return process.env.AS_RUSTDESK_EXE;
  const dirs = [resourcesDir && path.join(resourcesDir, 'rustdesk'), devDir].filter(Boolean);
  for (const d of dirs) {
    try {
      const f = fs.readdirSync(d).find(n => /^rustdesk.*\.exe$/i.test(n));
      if (f) return path.join(d, f);
    } catch (_) {}
  }
  return null;
}

class RustDeskManager {
  constructor({ exePath, log }) {
    this.exe = exePath;
    this.log = log || (() => {});
    this.janitor = null;
    this.embeds = new Map(); // hwnd -> saved state
  }

  available() { return !!this.exe && w32.available(); }

  run(args) {
    if (!this.exe) throw new Error('找不到內建的 RustDesk 程式');
    const safe = args.map((a, i) => (args[i - 1] === '--password' ? '********' : a)).join(' ');
    this.log(`rustdesk ${safe}`);
    const p = spawn(this.exe, args, { detached: true, windowsHide: true, stdio: 'ignore' });
    p.on('error', e => this.log('rustdesk spawn error: ' + e.message));
    p.unref();
  }

  portForward(id, pw) { this.run(['--port-forward', id, '--password', pw]); }
  connect(id, pw) { this.run(['--connect', id, '--password', pw]); }
  fileTransfer(id, pw) { this.run(['--file-transfer', id, '--password', pw]); }

  windows(kind, id) {
    return w32.listWindows(CLASS).filter(w => titleMatches(w.title, id, kind));
  }

  async waitWindow(kind, id, timeoutMs, isCancelled) {
    const end = Date.now() + (timeoutMs || 30000);
    while (Date.now() < end) {
      if (isCancelled && isCancelled()) return null;
      const w = this.windows(kind, id)[0];
      if (w) return w;
      await new Promise(r => setTimeout(r, 150));
    }
    return null;
  }

  // Hide every visible port-forward window we opened; RustDesk re-shows it when a tab is added.
  startJanitor() {
    if (this.janitor || !this.available()) return;
    this.janitor = setInterval(() => {
      try {
        for (const w of this.windows('forward', null)) if (w.visible) w32.hide(w.hwnd);
      } catch (e) { this.log('janitor: ' + e.message); }
    }, 250);
  }

  stopJanitor() {
    if (this.janitor) clearInterval(this.janitor);
    this.janitor = null;
  }

  // The port-forward window is shared by all peers (one tab each) and WM_CLOSE closes every tab.
  // So: close it, then re-open the tunnels of the customers that stay connected.
  async closeTunnels(keep) {
    const wins = this.windows('forward', null);
    for (const w of wins) w32.close(w.hwnd);
    if (!wins.length) return;
    await new Promise(r => setTimeout(r, 600));
    for (const w of this.windows('forward', null)) w32.hide(w.hwnd);
    for (const k of keep || []) {
      try { this.portForward(k.id, k.password); } catch (e) { this.log('re-arm tunnel: ' + e.message); }
      await new Promise(r => setTimeout(r, 300));
    }
  }

  // ---------- windows left behind by a controller that crashed / was killed (N-1, VM-verified 3.2.2) ----------
  // Nothing closes our RustDesk windows when the controller process dies (contract §6: we never kill rustdesk.exe):
  //  - the remote window still shows the customer — borderless, click-through, owner gone, at its old place;
  //  - the hidden port-forward tab keeps the old tunnel port, and `--port-forward <ID>` with a new port only
  //    re-focuses that tab, so the new port never opens ("RustDesk 沒有建立隧道").
  // WM_CLOSE ends such a session (the customer's `--cm` exits within ~1 s), but a remote window that still carries
  // our popup/layered/transparent styles stays on screen: give it back normal styles first, then close and hide it.
  // All our windows carry the alias AS-<ID>. `inUse(hwnd)` = a live tab of this process owns that window.
  // id = null: every AS- window (start-up: nothing belongs to us yet); otherwise only that customer's
  // remote / file-transfer windows (the shared port-forward window is handled by the caller).
  async closeLeftovers({ id = null, inUse = () => false, forward = id == null } = {}) {
    if (!this.available()) return 0;
    const kinds = forward ? ['remote', 'files', 'forward'] : ['remote', 'files'];
    const wins = [];
    for (const k of kinds) {
      for (const w of this.windows(k, id)) {
        if (this.embeds.has(w.hwnd) || inUse(w.hwnd)) continue;
        // Per customer: a hidden window with normal styles is one RustDesk already emptied (closed by us earlier and
        // kept for re-use) — closing it again only costs time. Start-up closes everything (a crashed controller may
        // have hidden a live window while the staff looked at another page).
        if (id != null && !w.visible && !this.hasOurStyles(w.hwnd)) continue;
        wins.push({ ...w, kind: k });
      }
    }
    if (!wins.length) return 0;
    if (wins.some(w => w.kind === 'forward')) this.startJanitor(); // the emptied port-forward window re-appears later
    for (const w of wins) {
      this.log(`closing leftover RustDesk window ${w.hwnd} (${w.kind}) "${w.title}"`);
      try { this.normalize(w.hwnd); } catch (e) { this.log('normalize: ' + e.message); }
      w32.close(w.hwnd);
    }
    // RustDesk keeps the emptied windows and sometimes shows them again (port forward always does).
    for (const ms of [600, 900]) {
      await new Promise(r => setTimeout(r, ms));
      for (const w of wins) if (w32.isWindow(w.hwnd) && w32.isVisible(w.hwnd)) w32.hide(w.hwnd);
    }
    return wins.length;
  }

  // Undo what attach() did to a window we no longer track: no owner, no clip region, a normal frame,
  // not layered / click-through / tool window. RustDesk re-uses the window for the next session of that customer.
  hasOurStyles(hwnd) {
    const C = w32.C;
    if (!w32.isWindow(hwnd)) return false;
    const style = w32.getStyle(hwnd);
    const ex = w32.getExStyle(hwnd);
    return !!((style & C.WS_POPUP) || (style & C.WS_CHILD) || (ex & (C.WS_EX_LAYERED | C.WS_EX_TRANSPARENT | C.WS_EX_TOOLWINDOW)));
  }

  normalize(hwnd) {
    const C = w32.C;
    if (!this.hasOurStyles(hwnd)) return;
    const style = w32.getStyle(hwnd);
    const ex = w32.getExStyle(hwnd);
    w32.hide(hwnd);
    w32.setOwner(hwnd, 0);
    if (style & C.WS_CHILD) w32.setParent(hwnd, 0);
    w32.clipTop(hwnd, 0, 0, 0);
    const frame = C.WS_CAPTION | C.WS_THICKFRAME | C.WS_MINIMIZEBOX | C.WS_MAXIMIZEBOX | C.WS_SYSMENU;
    w32.setStyle(hwnd, ((style | frame | C.WS_CLIPSIBLINGS) & ~(C.WS_POPUP | C.WS_CHILD | C.WS_VISIBLE)));
    w32.setExStyle(hwnd, ex & ~(C.WS_EX_LAYERED | C.WS_EX_TRANSPARENT | C.WS_EX_TOOLWINDOW | C.WS_EX_NOACTIVATE | C.WS_EX_TOPMOST));
    w32.enable(hwnd, true);
    w32.setPos(hwnd, 0, 0, 0, 0, C.SWP_NOMOVE | C.SWP_NOSIZE | C.SWP_NOZORDER | C.SWP_NOACTIVATE | C.SWP_FRAMECHANGED);
  }

  // WM_CLOSE closes the tabs, then RustDesk shows the empty window again: hide it (VM-verified).
  async closeFileTransfer(id) {
    const wins = this.windows('files', id);
    for (const w of wins) w32.close(w.hwnd);
    if (!wins.length) return;
    await new Promise(r => setTimeout(r, 700));
    for (const w of wins) if (w32.isWindow(w.hwnd) && w32.isVisible(w.hwnd)) w32.hide(w.hwnd);
  }

  // ---------- embedding the remote-desktop window ----------
  // mode 'owned' (default, verified in the VM): borderless top-level window owned by ours, kept over the
  //   遠端螢幕 area in screen coordinates (owned windows stay above their owner and hide with it when minimised).
  //   Preview = WS_EX_LAYERED|WS_EX_TRANSPARENT (opaque, but mouse clicks fall through to our page, so the
  //   double-click → 放大畫面 works); 放大畫面 removes WS_EX_TRANSPARENT so mouse and keyboard reach RustDesk.
  // mode 'child': WS_CHILD of our window. Placed correctly but NOT rendered on Windows 11 ARM64 (Chromium's
  //   DirectComposition output covers foreign child windows) — kept only for experiments (AS_EMBED_MODE=child).
  attach(hwnd, parentHwnd, mode) {
    if (this.embeds.has(hwnd)) return true;
    const C = w32.C;
    const m = mode === 'child' ? 'child' : 'owned';
    const style = w32.getStyle(hwnd);
    const ex = w32.getExStyle(hwnd);
    this.embeds.set(hwnd, { style, ex, parent: parentHwnd, enabled: null, mode: m });
    if (w32.isZoomed(hwnd) || w32.isIconic(hwnd)) w32.show(hwnd, C.SW_RESTORE);
    w32.hide(hwnd);
    const frame = C.WS_CAPTION | C.WS_THICKFRAME | C.WS_MINIMIZEBOX | C.WS_MAXIMIZEBOX | C.WS_SYSMENU;
    if (m === 'child') {
      w32.setStyle(hwnd, (style | C.WS_CHILD | C.WS_CLIPSIBLINGS) & ~(C.WS_POPUP | frame));
      w32.setExStyle(hwnd, ex & ~(C.WS_EX_APPWINDOW | C.WS_EX_TOPMOST));
      w32.setParent(hwnd, parentHwnd);
    } else {
      w32.setStyle(hwnd, (style | C.WS_POPUP) & ~(C.WS_CHILD | frame));
      w32.setExStyle(hwnd, (ex | C.WS_EX_TOOLWINDOW | C.WS_EX_LAYERED) & ~(C.WS_EX_APPWINDOW | C.WS_EX_TOPMOST));
      w32.setOpaqueLayered(hwnd);
      w32.setOwner(hwnd, parentHwnd);
    }
    w32.setPos(hwnd, 0, 0, 10, 10, C.SWP_NOACTIVATE | C.SWP_FRAMECHANGED | C.SWP_NOZORDER);
    return true;
  }

  isAttached(hwnd) {
    const e = this.embeds.get(hwnd);
    return !!(e && w32.isWindow(hwnd) && (e.mode === 'owned' || w32.getParent(hwnd) === e.parent));
  }

  // rect = physical pixels relative to the parent's client area; interactive=false → preview only
  // (disabled child windows pass mouse clicks to the parent, so our page sees the double-click).
  place(hwnd, rect, opts) {
    const C = w32.C;
    const e = this.embeds.get(hwnd);
    if (!e || !w32.isWindow(hwnd)) return false;
    if (e.mode === 'child' && w32.getParent(hwnd) !== e.parent) w32.setParent(hwnd, e.parent);
    if (!rect || rect.width < 20 || rect.height < 20) {
      if (w32.isVisible(hwnd)) w32.hide(hwnd);
      return true;
    }
    const strip = Math.round(TAB_STRIP_DIP * w32.dpiScale(hwnd));
    let x = rect.x, y = rect.y - strip;
    const w = rect.width, h = rect.height + strip;
    if (e.mode === 'owned') { const p = w32.clientToScreen(e.parent, x, y); x = p.x; y = p.y; }
    // Always re-assert position (RustDesk restores its own saved geometry after opening);
    // re-apply the clip region only when the size changed (it triggers a repaint).
    if (e.mode === 'child') w32.setPos(hwnd, x, y, w, h, C.SWP_NOACTIVATE | C.SWP_SHOWWINDOW, C.HWND_TOP);
    else w32.setPos(hwnd, x, y, w, h, C.SWP_NOACTIVATE | C.SWP_SHOWWINDOW | C.SWP_NOZORDER);
    const key = [w, h, strip].join(',');
    if (e.lastKey !== key) {
      w32.clipTop(hwnd, w, h, strip);
      e.lastKey = key;
    }
    const interactive = !!(opts && opts.interactive);
    if (e.enabled !== interactive) {
      if (e.mode === 'child') w32.enable(hwnd, interactive); // disabled child windows pass clicks to the parent
      else {
        const ex = w32.getExStyle(hwnd);
        w32.setExStyle(hwnd, interactive ? (ex & ~C.WS_EX_TRANSPARENT) : (ex | C.WS_EX_TRANSPARENT));
      }
      e.enabled = interactive;
    }
    return true;
  }

  hideEmbedded(hwnd) {
    if (w32.isWindow(hwnd) && w32.isVisible(hwnd)) w32.hide(hwnd);
  }

  // Back to a normal top-level window (before closing it or before our window goes away:
  // child windows are destroyed together with their parent).
  detach(hwnd) {
    const e = this.embeds.get(hwnd);
    this.embeds.delete(hwnd);
    if (!e || !w32.isWindow(hwnd)) return;
    const C = w32.C;
    try {
      w32.hide(hwnd);
      w32.enable(hwnd, true);
      w32.clipTop(hwnd, 0, 0, 0);
      if (e.mode === 'owned') w32.setOwner(hwnd, 0); else w32.setParent(hwnd, 0);
      w32.setStyle(hwnd, e.style & ~C.WS_VISIBLE);
      w32.setExStyle(hwnd, e.ex);
      w32.setPos(hwnd, 0, 0, 0, 0, C.SWP_NOMOVE | C.SWP_NOSIZE | C.SWP_NOZORDER | C.SWP_NOACTIVATE | C.SWP_FRAMECHANGED);
    } catch (err) { this.log('detach: ' + err.message); }
  }

  async closeRemote(hwnd) {
    if (!hwnd) return;
    this.detach(hwnd);
    if (!w32.isWindow(hwnd)) return;
    w32.close(hwnd);
    // A closed RustDesk window is hidden and reused, sometimes after flashing up again.
    await new Promise(r => setTimeout(r, 500));
    if (w32.isWindow(hwnd) && w32.isVisible(hwnd)) w32.hide(hwnd);
  }

  focus(hwnd) { w32.focus(hwnd); }

  // Still there? (RustDesk destroys the window when its process restarts, e.g. after the customer pressed 斷開.)
  windowAlive(hwnd) { return !!hwnd && w32.isWindow(hwnd); }

  detachAll() {
    for (const hwnd of Array.from(this.embeds.keys())) this.detach(hwnd);
  }
}

module.exports = { RustDeskManager, titleMatches, findExe, KIND, TAB_STRIP_DIP };
