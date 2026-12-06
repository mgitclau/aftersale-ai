'use strict';
// N-1 (3.2.2): RustDesk windows left behind by a crashed controller are closed — with a fake Win32 layer.
const test = require('node:test');
const assert = require('node:assert');
const Module = require('module');

const C = {
  WS_CHILD: 0x40000000, WS_POPUP: 0x80000000, WS_CAPTION: 0x00C00000, WS_THICKFRAME: 0x00040000,
  WS_MINIMIZEBOX: 0x00020000, WS_MAXIMIZEBOX: 0x00010000, WS_SYSMENU: 0x00080000, WS_CLIPSIBLINGS: 0x04000000, WS_VISIBLE: 0x10000000,
  WS_EX_LAYERED: 0x00080000, WS_EX_TRANSPARENT: 0x20, WS_EX_TOOLWINDOW: 0x80, WS_EX_TOPMOST: 0x8, WS_EX_NOACTIVATE: 0x08000000, WS_EX_APPWINDOW: 0x40000,
  SWP_NOSIZE: 1, SWP_NOMOVE: 2, SWP_NOZORDER: 4, SWP_NOACTIVATE: 0x10, SWP_FRAMECHANGED: 0x20, SW_HIDE: 0
};
let wins = [];
const calls = [];
const byHwnd = h => wins.find(w => w.hwnd === h);
const fake = {
  C,
  available: () => true,
  listWindows: cls => wins.filter(w => w.alive && w.className === cls).map(w => ({ hwnd: w.hwnd, className: w.className, title: w.title, pid: 1, visible: w.visible })),
  isWindow: h => !!(byHwnd(h) && byHwnd(h).alive),
  isVisible: h => !!(byHwnd(h) && byHwnd(h).visible),
  hide: h => { calls.push(['hide', h]); byHwnd(h).visible = false; return true; },
  show: () => true,
  close: h => { calls.push(['close', h]); const w = byHwnd(h); w.closed = true; w.visible = !!w.reshow; return true; }, // RustDesk re-shows some
  getStyle: h => byHwnd(h).style, getExStyle: h => byHwnd(h).ex,
  setStyle: (h, v) => { byHwnd(h).style = v >>> 0; }, setExStyle: (h, v) => { byHwnd(h).ex = v >>> 0; },
  setOwner: (h, o) => { byHwnd(h).owner = o; }, setParent: () => 0, clipTop: (h, w, hh, top) => { byHwnd(h).clipped = !!top; },
  enable: () => true, setPos: () => true
};
const origLoad = Module._load;
Module._load = function (req, parent, ...rest) {
  if (req === './win32' && parent && /rustdesk[\\/]manager\.js$/.test(parent.filename)) return fake;
  return origLoad.call(this, req, parent, ...rest);
};
const { RustDeskManager } = require('../src/main/rustdesk/manager');

const POPUP_STYLE = (C.WS_POPUP | C.WS_VISIBLE | C.WS_CLIPSIBLINGS) >>> 0;        // what attach() leaves (VM: 0x94000000)
const POPUP_EX = (C.WS_EX_LAYERED | C.WS_EX_TOOLWINDOW | C.WS_EX_TRANSPARENT) >>> 0; // VM: 0x000800A0
function world() {
  calls.length = 0;
  wins = [
    { hwnd: 11, className: 'RustdeskMultiWindow', title: 'AS-297823200@aftersale-vm - Remote Desktop - RustDesk', alive: true, visible: true, style: POPUP_STYLE, ex: POPUP_EX, owner: 0 },
    { hwnd: 12, className: 'RustdeskMultiWindow', title: 'AS-297823200 - Port Forward - RustDesk', alive: true, visible: false, style: 0x04CF0000, ex: 0x100, reshow: true },
    { hwnd: 13, className: 'RustdeskMultiWindow', title: 'AS-555666777 - File Transfer - RustDesk', alive: true, visible: true, style: 0x14CF0000, ex: 0x100 },
    { hwnd: 14, className: 'RustdeskMultiWindow', title: '123123123 - Remote Desktop - RustDesk', alive: true, visible: true, style: 0x14CF0000, ex: 0x100 }, // staff's own RustDesk use
    { hwnd: 15, className: 'RustdeskMultiWindow', title: 'AS-888777666 - Remote Desktop - RustDesk', alive: true, visible: true, style: POPUP_STYLE, ex: POPUP_EX },
    // emptied by RustDesk earlier (hidden, normal styles) / hidden but still in our popup styles (crash while on another page)
    { hwnd: 16, className: 'RustdeskMultiWindow', title: 'AS-297823200 - File Transfer - RustDesk', alive: true, visible: false, style: 0x04CF0000, ex: 0x100 },
    { hwnd: 17, className: 'RustdeskMultiWindow', title: 'AS-297823200@pc - Remote Desktop - RustDesk', alive: true, visible: false, style: (C.WS_POPUP | C.WS_CLIPSIBLINGS) >>> 0, ex: POPUP_EX }
  ];
}
const rd = () => new RustDeskManager({ exePath: 'C:\\rustdesk.exe', log: () => {} });

test('start-up: every AS- window (remote, port forward, file transfer) is closed and hidden; other RustDesk windows are left alone', async () => {
  world();
  const m = rd();
  const n = await m.closeLeftovers({ id: null });
  m.stopJanitor();
  assert.strictEqual(n, 6);
  const closed = calls.filter(c => c[0] === 'close').map(c => c[1]).sort();
  assert.deepStrictEqual(closed, [11, 12, 13, 15, 16, 17]); // start-up: hidden ones too
  assert.ok(!byHwnd(14).closed, 'not our window');
  for (const h of [11, 12, 13, 15, 16, 17]) assert.strictEqual(byHwnd(h).visible, false, 'still visible: ' + h);
  // the floating remote window got normal styles back (RustDesk re-uses it for the next session)
  const w = byHwnd(11);
  assert.strictEqual(w.style & C.WS_POPUP, 0);
  assert.ok((w.style & C.WS_CAPTION) === C.WS_CAPTION);
  assert.strictEqual(w.ex & (C.WS_EX_LAYERED | C.WS_EX_TRANSPARENT | C.WS_EX_TOOLWINDOW), 0);
  assert.strictEqual(w.clipped, false);
});

test('per customer: only that ID\'s remote / file windows; windows of live tabs and the shared port-forward window stay', async () => {
  world();
  const m = rd();
  const n = await m.closeLeftovers({ id: '297823200', inUse: h => h === 15 });
  assert.strictEqual(n, 2);
  // 11 (visible) and 17 (hidden, our styles); 16 is an emptied window (hidden, normal styles) → skipped, no extra wait
  assert.deepStrictEqual(calls.filter(c => c[0] === 'close').map(c => c[1]).sort(), [11, 17]);
  // a window this process has attached (embeds) is never a leftover
  world();
  const m2 = rd();
  m2.embeds.set(11, {}); m2.embeds.set(17, {});
  assert.strictEqual(await m2.closeLeftovers({ id: '297823200' }), 0);
  assert.strictEqual(calls.length, 0);
});

test('nothing to do → returns at once', async () => {
  wins = [];
  calls.length = 0;
  const t0 = Date.now();
  assert.strictEqual(await rd().closeLeftovers({ id: null }), 0);
  assert.ok(Date.now() - t0 < 100);
});
