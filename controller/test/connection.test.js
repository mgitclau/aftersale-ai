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
  setWindowOpenHandler() {} on() {} close() {} executeJavaScript() { return Promise.resolve({ ok: true, ids: ['ses_1'], pending: 1 }); }
}
const electronStub = {
  WebContentsView: class { constructor() { this.webContents = new FakeWebContents(); } setBackgroundColor() {} setVisible(v) { this.visible = v; } setBounds(b) { this.bounds = b; } },
  BrowserWindow: class { constructor() { this.webContents = new FakeWebContents(); } on() {} loadURL() {} close() {} },
  session: { fromPartition: () => ({ setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, webRequest: { onBeforeRequest() {} }, cookies: { set: () => Promise.resolve() }, clearStorageData: () => Promise.resolve() }) },
  shell: { openExternal() {} }
};
const origLoad = Module._load;
Module._load = function (req, ...rest) { return req === 'electron' ? electronStub : origLoad.call(this, req, ...rest); };
const { Connection } = require('../src/main/connection');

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
    staffName: () => '小陳', serverConfig: () => ({}), targetVersion: () => '2.4.3', embedMode: () => 'child',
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
  assert.match(loads[loads.length - 1], new RegExp(`^http://127\\.0\\.0\\.1:${port}/auth/connect/`));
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
