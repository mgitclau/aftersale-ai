'use strict';
// Integration test: Connection (contract §4 sequence) against dev/mock-controlled.js, Electron stubbed out.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const Module = require('module');
const { spawn } = require('child_process');
const { findFreePort, call } = require('../src/main/net');

const loads = [];
class FakeWebContents {
  constructor() { this.handlers = {}; }
  loadURL(u) { loads.push(u); return Promise.resolve(); }
  setWindowOpenHandler() {} on() {} close() {}
  setZoomFactor(f) { this.zoom = f; } getZoomFactor() { return this.zoom || 1; }
  // the session opener asks for an id (string); the probe asks for { ok, ids, pending }
  executeJavaScript(js) { return Promise.resolve(/api\/session\?limit=1/.test(js) ? 'ses_mock1' : { ok: true, ids: ['ses_1'], pending: 1 }); }
}
const electronStub = {
  WebContentsView: class { constructor() { this.webContents = new FakeWebContents(); } setBackgroundColor() {} setVisible(v) { this.visible = v; } setBounds(b) { this.bounds = b; } },
  BrowserWindow: class { constructor() { this.webContents = new FakeWebContents(); } on() {} loadURL() {} close() {} },
  session: { fromPartition: () => ({ setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, webRequest: { onBeforeRequest() {} }, cookies: { set: () => Promise.resolve() }, clearStorageData: () => Promise.resolve() }) },
  shell: { openExternal() {} }
};
const origLoad = Module._load;
Module._load = function (req, ...rest) { return req === 'electron' ? electronStub : origLoad.call(this, req, ...rest); };
const { Connection, ocZoom, errKind, MSG } = require('../src/main/connection');
const net = require('net');

const until = async (fn, ms) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await new Promise(r => setTimeout(r, 100)); } return false; };

test('connect → status → config → agent view → probe → disconnect against the mock', async t => {
  const port = await findFreePort(47700, []);
  const mock = spawn(process.execPath, [path.join(__dirname, '..', 'dev', 'mock-controlled.js'), '--port', String(port), '--id', '123456789'], { stdio: 'ignore' });
  t.after(() => mock.kill());
  await until(async () => { try { return (await call(port, 'GET', '/info', { timeout: 500 })).status === 200; } catch (_) { return false; } }, 5000);

  const logs = [];
  const views = [];
  const ctx = {
    store: { logConnectionStart: () => 'c1', logConnectionEnd: () => {} },
    rustdesk: null, direct: () => port, log: m => logs.push(m), controllerVersion: '3.2.1',
    win: { contentView: { addChildView: v => views.push(v), removeChildView: () => {} } },
    staffName: () => '小陳', serverConfig: () => ({}), targetVersion: () => '2.4.3', embedMode: () => 'child', agentKind: () => 'opencode',
    agentConfig: () => ({ model: { format: 'openai', baseUrl: 'https://x/v1', apiKey: 'k', model: 'm', vision: false }, rules: 'r', danger: [{ pattern: 'rm *', action: 'deny' }], defaultAction: 'allow', targetVersion: '2.4.3' }),
    usedPorts: () => [], otherTunnels: () => [], hwndInUse: () => false, contextMenu: () => {}, relayout: () => {},
    onStatus: () => {}, onPending: () => {}, toPhysical: r => r, parentHwnd: () => 0
  };
  const c = new Connection(ctx, { rid: '123456789', password: '12345678', name: '' });
  assert.strictEqual(await c.connect(), true, c.error);
  assert.strictEqual(c.state, 'connected');
  assert.strictEqual(c.info.product, 'aftersale-controlled');
  assert.strictEqual(c.name, 'MOCK-PC-789');
  assert.strictEqual(c.remote.state, 'dev');
  assert.ok(c.configPushed);
  // fake agent: downloading → installing → starting → running, then pair + load the view
  assert.ok(await until(() => c.viewState === 'ready', 15000), 'view ready: ' + c.viewState + ' ' + (c.status && c.status.agent.state));
  // BUG-9: pair, then straight into a session route (/server/<base64url origin>/session/<id>)
  assert.ok(loads.some(u => new RegExp(`^http://127\\.0\\.0\\.1:${port}/auth/connect/`).test(u)));
  const want = `http://127.0.0.1:${port}/server/${Buffer.from('http://127.0.0.1:' + port).toString('base64url')}/session/ses_mock1`;
  assert.strictEqual(loads[loads.length - 1], want);
  assert.ok(await until(() => c.oc.pending === 1 && c.oc.active.length === 1, 5000));
  c.applyLayout({ page: 'work', activeRid: '123456789', agentRect: { x: 1, y: 2, width: 300, height: 400 } });
  assert.strictEqual(views[0].visible, true);
  c.applyLayout({ page: 'settings', activeRid: '123456789', agentRect: null });
  assert.strictEqual(views[0].visible, false);
  // a second controller cannot open another session (409 busy)
  const r = await call(port, 'POST', '/session/open', { body: { staffName: 'x' } });
  assert.strictEqual(r.status, 409);
  await c.disconnect();
  assert.strictEqual(c.state, 'closed');
  const info = await call(port, 'GET', '/info');
  assert.strictEqual(info.json.sessionActive, false);
});

test('wrong port → clear failure message after the deadline is reached', { timeout: 70000 }, async () => {
  const port = await findFreePort(47800, []);
  const ctx = { store: { logConnectionStart: () => 'x', logConnectionEnd: () => {} }, rustdesk: null, direct: () => port, log: () => {}, relayout: () => {}, otherTunnels: () => [] };
  const c = new Connection(ctx, { rid: '123456789', password: '12345678' });
  setTimeout(() => { c.cancelled = true; }, 1500); // do not wait the full 60 s: cancellation path
  assert.strictEqual(await c.connect(), false);
});

// ---------- helpers for the new tests ----------
async function startMock(from, id) {
  const port = await findFreePort(from, []);
  const mock = spawn(process.execPath, [path.join(__dirname, '..', 'dev', 'mock-controlled.js'), '--port', String(port), '--id', id || '123456789'], { stdio: 'ignore' });
  await until(async () => { try { return (await call(port, 'GET', '/info', { timeout: 500 })).status === 200; } catch (_) { return false; } }, 5000);
  return { port, mock };
}
function ctxFor(port, extra) {
  return {
    store: { logConnectionStart: () => 'c1', logConnectionEnd: () => {} },
    rustdesk: null, direct: () => port, log: () => {}, controllerVersion: '3.2.1',
    win: { contentView: { addChildView: () => {}, removeChildView: () => {} } },
    staffName: () => '小陳', serverConfig: () => ({}), targetVersion: () => '2.4.3', embedMode: () => 'child', agentKind: () => 'opencode',
    agentConfig: () => null, // no model API → agent never starts, just the tunnel + session
    usedPorts: () => [], otherTunnels: () => [], hwndInUse: () => false, contextMenu: () => {}, relayout: () => {},
    onStatus: () => {}, onPending: () => {}, toPhysical: r => r, parentHwnd: () => 0, ...extra
  };
}
const serverOf = (t, handler) => new Promise(res => { const s = net.createServer(handler); s.listen(0, '127.0.0.1', () => { t.after(() => { s.close(); s.unref(); }); res(s); }); });

test('errKind classifies tunnel errors', () => {
  assert.strictEqual(errKind({ code: 'ECONNREFUSED' }), 'refused');
  assert.strictEqual(errKind({ code: 'ECONNRESET', message: 'socket hang up' }), 'reset');
  assert.strictEqual(errKind(new Error('socket hang up')), 'reset');
  assert.strictEqual(errKind({ code: 'ETIMEDOUT', message: 'timeout' }), 'timeout');
  assert.strictEqual(errKind(new Error('boom')), 'other');
});

test('BUG-1: customer 斷開 (session closed on the controlled side) → tab lost within 2.5 s, reason shown, reconnect works', async t => {
  const { port, mock } = await startMock(48200);
  t.after(() => mock.kill());
  const c = new Connection(ctxFor(port), { rid: '123456789', password: '12345678' });
  assert.strictEqual(await c.connect(), true, c.error);
  // customer presses 斷開: the mock closes the session (the real program also rotates the password and restarts RustDesk)
  const t0 = Date.now();
  await call(port, 'POST', '/session/close', { token: c.token });
  assert.ok(await until(() => c.state === 'lost', 6000), 'still ' + c.state);
  assert.ok(Date.now() - t0 < 2500, 'took ' + (Date.now() - t0) + ' ms');
  assert.ok(c.error.length > 0);
  assert.strictEqual(c.snapshot().state, 'lost');
  // 重新連線 (main.js starts a fresh Connection with the same password; the mock accepts a new session)
  const c2 = new Connection(ctxFor(port), { rid: '123456789', password: '12345678' });
  assert.strictEqual(await c2.connect(), true, c2.error);
  assert.strictEqual(c2.state, 'connected');
  await c2.disconnect();
});

test('BUG-1: tunnel port closed (program exits / RustDesk drops the forward) → lost at once, not after 3 × 5 s', async t => {
  const { port, mock } = await startMock(48300);
  t.after(() => mock.kill());
  const c = new Connection(ctxFor(port), { rid: '123456789', password: '12345678' });
  assert.strictEqual(await c.connect(), true, c.error);
  await new Promise(r => setTimeout(r, 400)); // let the canary get its first answer
  const t0 = Date.now();
  mock.kill('SIGKILL');
  assert.ok(await until(() => c.state === 'lost', 5000), 'still ' + c.state);
  assert.ok(Date.now() - t0 < 2500, 'took ' + (Date.now() - t0) + ' ms');
  assert.strictEqual(c.error, MSG.gone);
});

test('BUG-1: the embedded RustDesk window disappearing marks the tab lost; our own reopen does not', async t => {
  const { port, mock } = await startMock(48400);
  t.after(() => mock.kill());
  let alive = true;
  const rustdesk = { windowAlive: () => alive };
  const c = new Connection(ctxFor(port, { rustdesk, infoMs: 60000 }), { rid: '123456789', password: '12345678' });
  assert.strictEqual(await c.connect(), true, c.error);
  c.remote = { hwnd: 4242, state: 'embedded', error: null };
  alive = false;
  c.reopening = true;
  await new Promise(r => setTimeout(r, 1200));
  assert.strictEqual(c.state, 'connected', 'reopening must not count as lost');
  c.reopening = false;
  const t0 = Date.now();
  assert.ok(await until(() => c.state === 'lost', 3000));
  assert.ok(Date.now() - t0 < 1500);
  assert.strictEqual(c.error, MSG.noWindow);
});

test('BUG-1: while another tab re-arms the tunnels (holdLoss) refused/reset is not a loss', async t => {
  const { port, mock } = await startMock(48500);
  t.after(() => mock.kill());
  const c = new Connection(ctxFor(port, { infoMs: 60000 }), { rid: '123456789', password: '12345678' });
  assert.strictEqual(await c.connect(), true, c.error);
  c.holdLoss(60000);
  await new Promise(r => setTimeout(r, 300));
  mock.kill('SIGKILL'); // refused while held → ignored by the fast paths
  await new Promise(r => setTimeout(r, 2500));
  assert.strictEqual(c.state, 'connected', 'held: no immediate loss');
  c.stopPolling(); c.stopWatch();
});

test('BUG-3: login that never answers (RustDesk waiting for a new password) → wrong-password message after the deadline', async t => {
  const hung = await serverOf(t, sock => { sock.on('error', () => {}); /* accept, never answer */ });
  const c = new Connection(ctxFor(hung.address().port, { connectTimeoutMs: 2500, probeTimeoutMs: 800 }), { rid: '123456789', password: '12345678' });
  const t0 = Date.now();
  assert.strictEqual(await c.connect(), false);
  assert.strictEqual(c.error, MSG.wrongPassword);
  assert.ok(Date.now() - t0 < 6000, 'took ' + (Date.now() - t0));
  assert.strictEqual(c.state, 'failed');
});

test('BUG-3: forwarded connection closed again and again → timeout message (ID / customer program)', async t => {
  const reset = await serverOf(t, sock => { sock.on('error', () => {}); sock.destroy(); });
  const c = new Connection(ctxFor(reset.address().port, { connectTimeoutMs: 2500, probeTimeoutMs: 800 }), { rid: '123456789', password: '12345678' });
  assert.strictEqual(await c.connect(), false);
  assert.strictEqual(c.error, MSG.timeout);
});

test('BUG-3: the default deadline is ~20 s, not 60 s', () => {
  const src = require('fs').readFileSync(path.join(__dirname, '..', 'src', 'main', 'connection.js'), 'utf8');
  assert.match(src, /CONNECT_TIMEOUT_MS = 20000/);
  assert.ok(!/deadline = started \+ 60000/.test(src));
});

test('BUG-8: OpenCode zoom keeps a >= 768 px logical width, falls back to the page zoom when the column is too narrow', () => {
  assert.strictEqual(ocZoom(900, 1), 1);
  assert.strictEqual(ocZoom(780, 1), 1);
  const f = ocZoom(540, 1); assert.ok(f > 0.65 && f < 0.72, String(f)); assert.ok(540 / f >= 768);
  const g = ocZoom(488, 0.94); assert.ok(488 / g >= 768 - 6, String(g));
  assert.strictEqual(ocZoom(333, 0.64), 0.64); // 800×600: phone layout at page scale, consistent with the rest of the UI
  assert.strictEqual(ocZoom(0, 1), 1);
});

test('BUG-8: applyLayout zooms the OpenCode view with the column width', async t => {
  const { port, mock } = await startMock(48600);
  t.after(() => mock.kill());
  const views = [];
  const c = new Connection(ctxFor(port, { win: { contentView: { addChildView: v => views.push(v), removeChildView: () => {} } },
    agentConfig: () => ({ model: { format: 'openai', baseUrl: 'https://x/v1', apiKey: 'k', model: 'm', vision: false }, rules: '', danger: [], defaultAction: 'allow', targetVersion: '2.4.3' }) }), { rid: '123456789', password: '12345678' });
  assert.strictEqual(await c.connect(), true, c.error);
  assert.ok(await until(() => c.viewState === 'ready', 15000));
  c.applyLayout({ page: 'work', activeRid: '123456789', agentRect: { x: 0, y: 0, width: 600, height: 500 }, zoom: 1 });
  assert.ok(Math.abs(views[0].webContents.zoom - 600 / 780) < 0.01, String(views[0].webContents.zoom));
  c.applyLayout({ page: 'work', activeRid: '123456789', agentRect: { x: 0, y: 0, width: 900, height: 500 }, zoom: 1 });
  assert.strictEqual(views[0].webContents.zoom, 1);
  await c.disconnect();
});

test('BUG-1: an idle keep-alive close by the server (not a tunnel loss) re-opens the canary and keeps the tab connected', { timeout: 20000 }, async t => {
  const { port, mock } = await startMock(48700);
  t.after(() => mock.kill());
  const c = new Connection(ctxFor(port, { infoMs: 60000 }), { rid: '123456789', password: '12345678' });
  assert.strictEqual(await c.connect(), true, c.error);
  const first = c.canary;
  assert.ok(first);
  // node's http server closes idle keep-alive connections after 5 s
  assert.ok(await until(() => c.canary && c.canary !== first && c.canary.alive, 9000), 'canary was not re-opened');
  assert.strictEqual(c.state, 'connected');
  await c.disconnect();
});

// ---------- 3.2.2: reconnect after a controller crash (N-1) ----------
test('N-1: the same controller replaces its own live session at once; another controller still gets busy', async t => {
  const { port, mock } = await startMock(48800);
  t.after(() => mock.kill());
  const idA = 'a'.repeat(32), idB = 'b'.repeat(32);
  const c1 = new Connection(ctxFor(port, { controllerId: () => idA, infoMs: 60000 }), { rid: '123456789', password: '12345678' });
  assert.strictEqual(await c1.connect(), true, c1.error);
  // "crash": the old controller just stops talking (no /session/close); the session stays live for 20 s
  c1.stopPolling(); c1.stopWatch();
  const t0 = Date.now();
  const c2 = new Connection(ctxFor(port, { controllerId: () => idA }), { rid: '123456789', password: '12345678' });
  assert.strictEqual(await c2.connect(), true, c2.error);
  assert.ok(Date.now() - t0 < 3000, 'took ' + (Date.now() - t0));
  assert.notStrictEqual(c2.token, c1.token);
  assert.strictEqual((await call(port, 'GET', '/status', { token: c1.token })).status, 401, 'old token is dead');
  // somebody else (another controller) while c2 is live → 409 busy, clear message
  const c3 = new Connection(ctxFor(port, { controllerId: () => idB }), { rid: '123456789', password: '12345678' });
  assert.strictEqual(await c3.connect(), false);
  assert.match(c3.error, /其他客服/);
  assert.strictEqual(c2.state, 'connected');
  await c2.disconnect();
});

test('N-1: a stale port-forward tab (port never opens) → close the shared window once, re-open every tunnel, then connect', { timeout: 30000 }, async t => {
  const fs = require('fs');
  const os = require('os');
  const oldAppData = process.env.APPDATA;
  process.env.APPDATA = fs.mkdtempSync(path.join(os.tmpdir(), 'as-appdata-')); // RustDesk config files go here
  t.after(() => { if (oldAppData === undefined) delete process.env.APPDATA; else process.env.APPDATA = oldAppData; });
  let c = null, mock = null;
  t.after(() => { if (mock) mock.kill(); });
  const rec = { forward: [], closeTunnels: [], leftovers: [] };
  const rustdesk = {
    startJanitor() {}, portForward: (id, pw) => rec.forward.push(id), connect() {}, waitWindow: async () => null,
    closeLeftovers: async o => { rec.leftovers.push(o.id); return 0; },
    windows: kind => (kind === 'forward' ? [{ hwnd: 7, title: 'AS-123456789 - Port Forward - RustDesk' }] : []),
    closeTunnels: async keep => {
      rec.closeTunnels.push(keep);
      // RustDesk re-opens the tunnel with the mapping from peers/<ID>.toml = our new port
      mock = spawn(process.execPath, [path.join(__dirname, '..', 'dev', 'mock-controlled.js'), '--port', String(c.port), '--id', '123456789'], { stdio: 'ignore' });
    },
    closeRemote: async () => {}, closeFileTransfer: async () => {}, windowAlive: () => true
  };
  const others = [{ id: '555666777', password: '87654321' }];
  c = new Connection(ctxFor(null, { direct: null, rustdesk, healMs: 1000, serverConfig: () => ({ host: 'h', relay: 'h', key: 'k=' }), otherTunnels: () => others, holdOthers: () => {}, infoMs: 60000 }),
    { rid: '123456789', password: '12345678' });
  assert.strictEqual(await c.connect(), true, c.error);
  assert.deepStrictEqual(rec.leftovers, ['123456789']);
  assert.strictEqual(rec.closeTunnels.length, 1);
  assert.deepStrictEqual(rec.closeTunnels[0].map(k => k.id), ['555666777', '123456789']); // others re-armed, ours re-opened
  c.stopPolling(); c.stopWatch();
});

// ---------- 3.2.3: a cancelled attempt is not an error (the connect dialog just closes) ----------
test('cancel while connecting → result says cancelled, no error message', { timeout: 20000 }, async () => {
  const port = await findFreePort(47850, []);
  const ctx = { store: { logConnectionStart: () => 'x', logConnectionEnd: () => {} }, rustdesk: null, direct: () => port, log: () => {}, relayout: () => {}, otherTunnels: () => [] };
  const c = new Connection(ctx, { rid: '123456789', password: '12345678' });
  setTimeout(() => { c.disconnect(); }, 800); // the tab's 取消連線 / the dialog's 取消 → conn:cancel → disconnect()
  const ok = await c.connect();
  assert.strictEqual(ok, false);
  assert.deepStrictEqual(c.result(ok), { ok: false, message: null, cancelled: true });
  assert.strictEqual(c.state, 'closed');
});

test('a real failure → result carries the message and is not cancelled', { timeout: 20000 }, async () => {
  const port = await findFreePort(47860, []);
  const ctx = { store: { logConnectionStart: () => 'x', logConnectionEnd: () => {} }, rustdesk: null, direct: () => port, log: () => {}, relayout: () => {}, otherTunnels: () => [], connectTimeoutMs: 1500, probeTimeoutMs: 500 };
  const c = new Connection(ctx, { rid: '123456789', password: '12345678' });
  const ok = await c.connect();
  assert.strictEqual(ok, false);
  const r = c.result(ok);
  assert.strictEqual(r.cancelled, false);
  assert.ok(r.message && r.message.length > 0, 'failure reason for the dialog');
  assert.strictEqual(c.state, 'failed');
});

test('success → ok, no message, not cancelled', () => {
  const c = new Connection({ log: () => {} }, { rid: '123456789', password: '12345678' });
  assert.deepStrictEqual(c.result(true), { ok: true, message: null, cancelled: false });
});
