'use strict';
// 傳送 HWiNFO end to end: Connection (Electron stubbed) → dev/mock-controlled.js (Status.tools, PUT /tools/hwinfo).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Module = require('module');
const { spawn } = require('child_process');
const { findFreePort, call } = require('../src/main/net');
const { makeZip } = require('./zip-helper');

const origLoad = Module._load;
Module._load = function (req, ...rest) {
  if (req !== 'electron') return origLoad.call(this, req, ...rest);
  return { WebContentsView: class {}, BrowserWindow: class {}, session: { fromPartition: () => ({}) }, shell: {} };
};
const { Connection } = require('../src/main/connection');

const until = async (fn, ms) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await new Promise(r => setTimeout(r, 50)); } return false; };
const sha = b => crypto.createHash('sha256').update(b).digest('hex');

async function startMock(t, from, args, env) {
  const port = await findFreePort(from, []);
  const mock = spawn(process.execPath, [path.join(__dirname, '..', 'dev', 'mock-controlled.js'), '--port', String(port), ...(args || [])], { stdio: 'ignore', env: { ...process.env, ...(env || {}) } });
  t.after(() => mock.kill());
  await until(async () => { try { return (await call(port, 'GET', '/info', { timeout: 500 })).status === 200; } catch (_) { return false; } }, 5000);
  return port;
}
function hwFiles(exes, size) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'as-hwc-'));
  const files = {};
  for (const e of exes) files[e] = crypto.randomBytes(size || 1024);
  const zip = makeZip(files);
  const key = Buffer.from('HWiNFO-KEY-TEST');
  fs.writeFileSync(path.join(d, 'hwinfo.zip'), zip); fs.writeFileSync(path.join(d, 'license.key'), key);
  return {
    ok: true, dest: '%LOCALAPPDATA%\\AfterSale\\tools\\HWiNFO', cleanup: true,
    zip: { name: 'hwi_860.zip', size: zip.length, sha256: sha(zip), file: path.join(d, 'hwinfo.zip') },
    key: { name: 'k.txt', size: key.length, sha256: sha(key), file: path.join(d, 'license.key') }
  };
}
function ctxFor(port, files) {
  return {
    store: { logConnectionStart: () => 'c1', logConnectionEnd: () => {} },
    rustdesk: null, direct: () => port, log: () => {}, controllerVersion: '3.4.0',
    win: { contentView: { addChildView: () => {}, removeChildView: () => {} } },
    staffName: () => '小陳', serverConfig: () => ({}), targetVersion: () => '2.4.3', embedMode: () => 'child', agentKind: () => 'opencode',
    agentConfig: () => null, hwinfoFiles: () => files,
    usedPorts: () => [], otherTunnels: () => [], hwndInUse: () => false, contextMenu: () => {}, relayout: () => {},
    onStatus: () => {}, onPending: () => {}, toPhysical: r => r, parentHwnd: () => 0
  };
}

test('send → progress → 核對 → ready from Status.tools; 斷開 with cleanup deletes it', async t => {
  const port = await startMock(t, 48600, [], { MOCK_HW_RATE: String(2 * 1024 * 1024) });
  const files = hwFiles(['HWiNFO64.exe', 'HWiNFO_ARM64.exe'], 1536 * 1024);
  const c = new Connection(ctxFor(port, files), { rid: '123456789', password: '12345678' });
  const seen = new Set();
  const progress = [];
  c.on('changed', s => { if (s.hw) { seen.add(s.hw.st); if (s.hw.progress) progress.push(s.hw.progress); } });
  assert.strictEqual(await c.connect(), true, c.error);
  assert.ok(await until(() => c.status && c.status.tools, 3000));
  assert.strictEqual(c.status.tools.hwinfo.state, 'none');
  const r = await c.sendHwinfo();
  assert.deepStrictEqual(r, { ok: true, version: '8.60-6120' });
  assert.ok(seen.has('sending') && seen.has('verifying') && seen.has('done'), [...seen].join());
  // the strip used the controlled side's received / total (polled every second while sending)
  const remote = progress.filter(g => g.source === 'controlled');
  assert.ok(remote.length > 0, 'no progress from Status.tools.hwinfo.received');
  assert.ok(remote.every(g => g.total === files.zip.size && g.sent <= g.total));
  assert.ok(remote.every(g => (g.phase === 'verifying') === (g.sent === g.total)));
  // B-2: one source only (this mock reports received / total), and the bar never goes backwards
  assert.ok(progress.every(g => g.source === 'controlled'), JSON.stringify(progress.filter(g => g.source !== 'controlled').slice(0, 2)));
  const pct = progress.map(g => (g.phase === 'verifying' ? 100 : Math.floor(g.sent / g.total * 100)));
  assert.ok(pct.every((v, i) => i === 0 || v >= pct[i - 1]), pct.join(','));
  assert.ok(await until(() => c.status.tools.hwinfo.state === 'ready', 3000));
  assert.strictEqual(c.hw, null, 'own marker gives way to Status.tools');
  assert.strictEqual(c.status.tools.hwinfo.exe, 'C:\\Users\\mock\\AppData\\Local\\AfterSale\\tools\\HWiNFO\\HWiNFO64.exe');
  assert.strictEqual(c.status.tools.hwinfo.cleanup, true);
  await c.disconnect();
  // reconnect: the mock deleted it at session end
  const c2 = new Connection(ctxFor(port, files), { rid: '123456789', password: '12345678' });
  assert.strictEqual(await c2.connect(), true);
  assert.ok(await until(() => c2.status && c2.status.tools, 3000));
  assert.strictEqual(c2.status.tools.hwinfo.state, 'none');
  await c2.disconnect();
});

test('cancel mid-way: request aborted, partial upload dropped on the controlled side', async t => {
  // Big enough that the kernel's socket buffers (several MB on Linux loopback) cannot hold the whole body:
  // otherwise the mock would still receive every byte after the cancel and finish normally.
  const port = await startMock(t, 48650, [], { MOCK_HW_RATE: String(4 * 1024 * 1024) });
  const files = hwFiles(['HWiNFO64.exe'], 56 * 1024 * 1024);
  const c = new Connection(ctxFor(port, files), { rid: '123456789', password: '12345678' });
  assert.strictEqual(await c.connect(), true, c.error);
  const p = c.sendHwinfo();
  assert.ok(await until(() => c.hw && c.hw.sent > 4 * 1024 * 1024, 8000));
  assert.ok(await until(() => c.status && c.status.tools && c.status.tools.hwinfo.state === 'receiving', 6000), 'mock should report receiving');
  assert.deepStrictEqual(c.cancelHwinfo(), { ok: true });
  assert.deepStrictEqual(await p, { ok: false, cancelled: true });
  assert.deepStrictEqual(c.hw, { st: 'cancelled' });
  // like the real program: state error (傳送中斷); our 'cancelled' marker lets the strip show 未傳送
  // The controlled side then reports state error (傳送中斷); our 'cancelled' marker must survive that report so the
  // strip shows 未傳送. (That a server sees the abort at all is checked against a plain server in hwinfo.test.js; the
  // throttled mock sometimes notices it late when the whole suite runs in parallel.)
  let st = null;
  const seen = await until(async () => {
    try { st = (await call(port, 'GET', '/status', { token: c.token, timeout: 3000 })).json; } catch (_) { return false; }
    return st && st.tools.hwinfo.state === 'error';
  }, 15000);
  if (seen) {
    assert.strictEqual(st.tools.hwinfo.error, '傳送中斷');
    await c.refreshStatus();
    assert.deepStrictEqual(c.snapshot().hw, { st: 'cancelled' });
  } else {
    // GitHub's Linux runners buffer tens of MB on loopback: the whole body can already be in the kernel when we
    // cancel, and the mock then simply finishes receiving it. Only the client side is checked there.
    t.diagnostic('mock did not report the abort: ' + JSON.stringify(st && st.tools.hwinfo));
  }
  await c.disconnect();
});

test('errors: zip without the exe for the arch; controlled program without tools (3.3.x)', async t => {
  const port = await startMock(t, 48700, ['--arch', 'arm64']);
  const c = new Connection(ctxFor(port, hwFiles(['HWiNFO64.exe'])), { rid: '123456789', password: '12345678' });
  assert.strictEqual(await c.connect(), true, c.error);
  const r = await c.sendHwinfo();
  assert.strictEqual(r.ok, false);
  assert.match(r.message, /HWiNFO_ARM64\.exe/);
  assert.strictEqual(c.hw.st, 'error');
  await c.disconnect();

  const old = await startMock(t, 48750, ['--old']);
  const o = new Connection(ctxFor(old, hwFiles(['HWiNFO64.exe'])), { rid: '123456789', password: '12345678' });
  assert.strictEqual(await o.connect(), true, o.error);
  assert.ok(await until(() => o.status, 3000));
  assert.strictEqual(o.status.tools, undefined);
  const r2 = await o.sendHwinfo();
  assert.deepStrictEqual(r2, { ok: false, message: '客戶的被控端程式版本太舊，不支援傳送 HWiNFO' });
  await o.disconnect();
});

test('bad_dest from the controlled side is answered before the body is sent', async t => {
  const port = await startMock(t, 48800, [], { MOCK_HW_FAIL: 'bad_dest' });
  const c = new Connection(ctxFor(port, hwFiles(['HWiNFO64.exe'], 4 * 1024 * 1024)), { rid: '123456789', password: '12345678' });
  assert.strictEqual(await c.connect(), true, c.error);
  const r = await c.sendHwinfo();
  assert.strictEqual(r.ok, false);
  assert.match(r.message, /不能是磁碟根目錄/);
  await c.disconnect();
});

test('progress: received / total only (from 0 %), our own count only for controlled programs without it; never backwards', () => {
  const c = new Connection(ctxFor(1, null), { rid: '123456789', password: '12345678' });
  const idle = { state: 'none', received: null, total: null };
  // a controlled program that reports received / total (keys present, null while idle)
  c.status = { tools: { hwinfo: { ...idle } } };
  c.hw = { st: 'verifying', sent: 1000, total: 1015, zipSize: 985 }; // everything already went into the local RustDesk port
  c.hwRemoteCapable = true; c.hwShown = null;
  assert.deepStrictEqual(c.hwProgress(), { sent: 0, total: 985, phase: 'sending', source: 'controlled' });
  c.status.tools.hwinfo = { state: 'receiving', received: 300, total: 985 };
  assert.deepStrictEqual(c.hwProgress(), { sent: 300, total: 985, phase: 'sending', source: 'controlled' });
  assert.deepStrictEqual(c.snapshot().hw.progress, { sent: 300, total: 985, phase: 'sending', source: 'controlled' });
  c.status.tools.hwinfo.received = 200; // an older status arriving late: not backwards
  assert.strictEqual(c.hwProgress().sent, 300);
  c.status.tools.hwinfo.received = 985;
  assert.strictEqual(c.hwProgress().phase, 'verifying');
  c.status.tools.hwinfo = { ...idle, state: 'ready' }; // installed, our request not answered yet: stays 核對
  assert.deepStrictEqual(c.hwProgress(), { sent: 985, total: 985, phase: 'verifying', source: 'controlled' });
  // an older controlled program (no received / total in its Status): our own count, 核對 when our body is sent
  c.status = { tools: { hwinfo: { state: 'receiving' } } };
  c.hw = { st: 'sending', sent: 400, total: 1015, zipSize: 985 }; c.hwRemoteCapable = false; c.hwShown = null;
  assert.deepStrictEqual(c.hwProgress(), { sent: 400, total: 1015, phase: 'sending', source: 'local' });
  c.hw.st = 'verifying';
  assert.strictEqual(c.hwProgress().phase, 'verifying');
  c.hw = { st: 'cancelled' };
  assert.strictEqual(c.hwProgress(), null);
  assert.deepStrictEqual(c.snapshot().hw, { st: 'cancelled' });
});

test('a failed re-send stays on the strip while the earlier install is still ready (O-3)', () => {
  const c = new Connection(ctxFor(1, null), { rid: '123456789', password: '12345678' });
  c.state = 'connected';
  c.hw = { st: 'error', error: '客戶電腦上舊的 HWiNFO 還在執行或被佔用，無法更換。請等它結束後再傳一次' };
  c.onStatus({ agent: {}, tools: { hwinfo: { state: 'ready', error: '舊的 HWiNFO 正在執行或被佔用', received: null, total: null } } });
  assert.strictEqual(c.hw.st, 'error');
  c.hw = { st: 'cancelled' };
  c.onStatus({ agent: {}, tools: { hwinfo: { state: 'ready', error: '傳送中斷', received: null, total: null } } });
  assert.strictEqual(c.hw, null);
});
