'use strict';
// Integration test (spec 3.5.0 §5.2): a DSH tab against dev/mock-controlled.js (fake DSH with DSH's cookie auth and RPC
// envelope). Electron is stubbed by a tiny "browser": loadURL follows DSH's 303 + Set-Cookie, executeJavaScript runs
// the in-page scripts in a vm with same-origin fetch (cookie jar of the partition + Origin) and a per-view localStorage.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const vm = require('vm');
const Module = require('module');
const { spawn } = require('child_process');
const { findFreePort, call } = require('../src/main/net');

const jars = new Map(); // partition → Map(name → value)
const cookieSets = [];
const hooks = { onBeforeRequest: 0 };
const jarOf = p => { if (!jars.has(p)) jars.set(p, new Map()); return jars.get(p); };
const cookieHeader = p => Array.from(jarOf(p)).map(([k, v]) => `${k}=${v}`).join('; ');

class FakeWebContents {
  constructor(partition) { this.partition = partition; this.loads = []; this.ls = new Map(); this.scripts = []; this.handlers = {}; }
  async loadURL(u) {
    this.loads.push(u);
    let url = u;
    for (let i = 0; i < 3; i++) {
      const r = await fetch(url, { redirect: 'manual', headers: { cookie: cookieHeader(this.partition) } });
      for (const sc of r.headers.getSetCookie()) { const [kv] = sc.split(';'); const j = kv.indexOf('='); jarOf(this.partition).set(kv.slice(0, j), kv.slice(j + 1)); }
      await r.arrayBuffer();
      if (r.status === 303 || r.status === 302) { url = new URL(r.headers.get('location'), url).href; continue; }
      this.url = url; this.status = r.status;
      for (const fn of this.handlers['did-navigate'] || []) fn({}, url, r.status);
      return;
    }
  }
  executeJavaScript(js) {
    this.scripts.push(js);
    const origin = new URL(this.url || this.loads[0]).origin;
    const pfetch = (u, init) => fetch(origin + u, { ...init, headers: { ...((init && init.headers) || {}), cookie: cookieHeader(this.partition), origin } });
    const ls = this.ls;
    const localStorage = { getItem: k => (ls.has(k) ? ls.get(k) : null), setItem: (k, v) => ls.set(k, String(v)) };
    const ctx = vm.createContext({ fetch: pfetch, localStorage, setTimeout, Date, Math, JSON, Promise });
    return Promise.resolve(vm.runInContext(js, ctx)).then(v => (v === undefined ? v : JSON.parse(JSON.stringify(v))));
  }
  setWindowOpenHandler() {} close() {}
  on(ev, fn) { (this.handlers[ev] = this.handlers[ev] || []).push(fn); }
  setZoomFactor(f) { this.zoom = f; } getZoomFactor() { return this.zoom || 1; }
}
const electronStub = {
  WebContentsView: class { constructor(o) { this.webContents = new FakeWebContents(o.webPreferences.partition); } setBackgroundColor() {} setVisible(v) { this.visible = v; } setBounds(b) { this.bounds = b; } },
  BrowserWindow: class { constructor() { this.webContents = new FakeWebContents('x'); } on() {} loadURL() {} close() {} },
  session: {
    fromPartition: p => ({
      setPermissionRequestHandler() {}, setPermissionCheckHandler() {},
      webRequest: { onBeforeRequest() { hooks.onBeforeRequest++; } },
      cookies: { set: d => { cookieSets.push({ partition: p, ...d }); jarOf(p).set(d.name, d.value); return Promise.resolve(); } },
      clearStorageData: () => { jars.delete(p); return Promise.resolve(); }
    })
  },
  shell: { openExternal() {} }
};
const origLoad = Module._load;
Module._load = function (req, ...rest) { return req === 'electron' ? electronStub : origLoad.call(this, req, ...rest); };
const { Connection } = require('../src/main/connection');
const { buildAgentConfig } = require('../src/main/agentconfig');
const { DEFAULT_SETTINGS } = require('../src/main/store');
const A = require('../src/shared/agents');

const until = async (fn, ms) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await new Promise(r => setTimeout(r, 100)); } return false; };
async function startMock(from, flags) {
  const port = await findFreePort(from, []);
  const mock = spawn(process.execPath, [path.join(__dirname, '..', 'dev', 'mock-controlled.js'), '--port', String(port), '--id', '123456789', ...(flags || [])], { stdio: 'ignore' });
  await until(async () => { try { return (await call(port, 'GET', '/info', { timeout: 500 })).status === 200; } catch (_) { return false; } }, 5000);
  return { port, mock };
}
const TARGET = { opencode: '2.4.3', dsh: '0.3.0-rc.2' };
function ctxFor(port, extra) {
  const settings = DEFAULT_SETTINGS();
  const views = [];
  return {
    views, pending: [],
    store: { logConnectionStart: () => 'c1', logConnectionEnd: () => {} },
    rustdesk: null, direct: () => port, log: () => {}, controllerVersion: '3.5.0',
    win: { contentView: { addChildView: v => views.push(v), removeChildView: () => {} } },
    staffName: () => '小陳', serverConfig: () => ({}), embedMode: () => 'child',
    agentKind: () => 'dsh', targetVersion: k => TARGET[k],
    agentConfig: k => buildAgentConfig({ settings, apiKey: 'sk-test', agent: k, targetVersion: TARGET[k] }),
    usedPorts: () => [], otherTunnels: () => [], hwndInUse: () => false, contextMenu: () => {}, relayout: () => {},
    onStatus: () => {}, onPending(c) { this.pending.push(c.rid); }, toPhysical: r => r, parentHwnd: () => 0,
    dshSettleMs: 200, probeMs: 300, infoMs: 60000,
    ...extra
  };
}
const mockState = async port => (await call(port, 'GET', '/_mock')).json;

test('DSH tab: kind at connect, session/open + AgentConfig fields, cookie pair, probe, interrupt, update, resume after reconnect', { timeout: 60000 }, async t => {
  const { port, mock } = await startMock(48900);
  t.after(() => mock.kill());
  const ctx = ctxFor(port);
  const c = new Connection(ctx, { rid: '123456789', password: '12345678' });
  assert.strictEqual(await c.connect(), true, c.error);
  assert.strictEqual(c.kind, 'dsh');
  const snap = c.snapshot();
  assert.strictEqual(snap.kind, 'dsh');
  assert.deepStrictEqual(snap.info.agents, ['opencode', 'dsh']);
  assert.strictEqual(snap.steps.length, 5);
  assert.strictEqual(snap.steps[4], '客戶電腦下載 DSH（約 180 MB）、解壓（約 40 秒）並啟動 Agent');
  const m = await mockState(port);
  assert.strictEqual(m.open.agent, 'dsh');
  assert.strictEqual(m.open.agentVersion, '0.3.0-rc.2');
  assert.strictEqual(m.config.agent, 'dsh');
  assert.strictEqual(m.config.targetVersion, '0.3.0-rc.2');
  assert.strictEqual(m.config.model.thinkingFormat, 'deepseek');

  // download → unpack → running, then pair (cookie) → view
  assert.ok(await until(() => c.viewState === 'ready', 20000), 'view: ' + c.viewState + ' ' + (c.status && c.status.agent.state) + ' ' + c.viewError);
  assert.strictEqual(c.status.agent.kind, 'dsh');
  assert.strictEqual(A.installedVersion(c.status, 'dsh'), '0.3.0-rc.2');
  assert.strictEqual(c.snapshot().steps[4], '啟動 Agent');
  const set = cookieSets.find(x => x.partition === c.partition);
  assert.ok(set, 'cookie set in the tab partition');
  assert.match(set.name, /^dsh-auth-[A-Za-z0-9_-]+$/);
  assert.deepStrictEqual([set.url, set.path, set.httpOnly, set.sameSite], [`http://127.0.0.1:${port}`, '/', true, 'strict']);
  assert.ok(set.expirationDate > Date.now() / 1000 + 29 * 86400);
  const wc = ctx.views[0].webContents;
  assert.deepStrictEqual(wc.loads, [`http://127.0.0.1:${port}/`], 'no token in the URL, nothing to resume yet');
  assert.strictEqual(wc.status, 200, 'the cookie opens the page');
  assert.strictEqual(hooks.onBeforeRequest, 0, 'no sw.js block for DSH');
  assert.ok(!cookieSets.some(x => x.name === 'oc_locale'), 'no oc_locale cookie for DSH');

  // the staff works in a session: DSH's front end would create it; here through the page's own RPC
  const sid = await wc.executeJavaScript(`(async () => { ${require('../src/main/dsh').RPC} const s = await rpc('session/create', { request: {} }); await rpc('session/prompt', { request: { requestId: 'r1', sessionId: s.sessionId, mode: 'queue', content: [{ type: 'text', text: 'hi' }] } }); localStorage.setItem('dsh.sessions.current', JSON.stringify({ sessionId: s.sessionId })); await rpc('mock/approval', { request: { sessionId: s.sessionId } }); return s.sessionId; })()`);
  assert.match(sid, /^session-/);
  assert.ok(await until(() => c.oc.pending === 1 && c.oc.active.length === 1, 5000), 'probe: ' + JSON.stringify(c.oc));
  assert.deepStrictEqual(c.snapshot().oc, { running: true, pending: 1 });
  assert.ok(ctx.pending.includes('123456789'), 'onPending → toast');

  // 停止 Agent → session/cancel
  const stop = await c.interruptAgent();
  assert.deepStrictEqual(stop, { ok: true, count: 1 });
  assert.ok(await until(() => c.oc.active.length === 0 && c.oc.pending === 0, 3000));

  // DSH keeps the page zoom only (no OpenCode phone-layout zoom)
  c.applyLayout({ page: 'work', activeRid: '123456789', agentRect: { x: 0, y: 0, width: 420, height: 500 }, zoom: 0.8 });
  assert.strictEqual(wc.zoom, 0.8);
  c.applyLayout({ page: 'work', activeRid: '123456789', agentRect: { x: 0, y: 0, width: 900, height: 500 }, zoom: 1 });
  assert.strictEqual(wc.zoom, 1);

  // version update for its own kind
  const up = await c.agentAction('update');
  assert.deepStrictEqual(up, { ok: true });
  assert.deepStrictEqual((await mockState(port)).update, { version: '0.3.0-rc.2', agent: 'dsh' });
  assert.ok(await until(() => c.viewState === 'ready' && !c.updating, 20000), 'after update: ' + c.viewState);

  // 斷開, then 重新連線 with a fresh partition (empty localStorage) → the session with content is reopened once
  await c.disconnect();
  const ctx2 = ctxFor(port);
  const c2 = new Connection(ctx2, { rid: '123456789', password: '12345678' });
  assert.strictEqual(await c2.connect(), true, c2.error);
  assert.ok(await until(() => c2.viewState === 'ready', 20000), 'view 2: ' + c2.viewState);
  const wc2 = ctx2.views[0].webContents;
  assert.notStrictEqual(c2.partition, c.partition);
  assert.deepStrictEqual(wc2.loads, [`http://127.0.0.1:${port}/`, `http://127.0.0.1:${port}/`], 'first load + one reload');
  assert.strictEqual(wc2.ls.get('dsh.sessions.current'), JSON.stringify({ sessionId: sid }));
  await c2.disconnect();
});

test('DSH pair fallback {path:"/?token=…"}: no cookie set by us, DSH\'s 303 sets it', { timeout: 40000 }, async t => {
  const { port, mock } = await startMock(48950, ['--pair-token']);
  t.after(() => mock.kill());
  const ctx = ctxFor(port);
  const c = new Connection(ctx, { rid: '123456789', password: '12345678' });
  assert.strictEqual(await c.connect(), true, c.error);
  assert.ok(await until(() => c.viewState === 'ready', 20000), 'view: ' + c.viewState + ' ' + c.viewError);
  const wc = ctx.views[0].webContents;
  assert.match(wc.loads[0], new RegExp(`^http://127\\.0\\.0\\.1:${port}/\\?token=[A-Za-z0-9_-]+$`));
  assert.ok(!cookieSets.some(x => x.partition === c.partition));
  assert.strictEqual(wc.status, 200);
  assert.ok(Array.from(jarOf(c.partition).keys()).some(k => k.startsWith('dsh-auth-')));
  assert.ok(await until(() => c.oc.probedAt > 0, 3000), 'probe works with the cookie from the 303');
  await c.disconnect();
});

test('older controlled program (no Info.agents) → OpenCode, even with DSH as the default', { timeout: 40000 }, async t => {
  const { port, mock } = await startMock(49000, ['--v340']);
  t.after(() => mock.kill());
  const ctx = ctxFor(port);
  const c = new Connection(ctx, { rid: '123456789', password: '12345678' });
  assert.strictEqual(await c.connect(), true, c.error);
  assert.strictEqual(c.kind, 'opencode');
  const snap = c.snapshot();
  assert.strictEqual(snap.kind, 'opencode');
  assert.strictEqual(snap.wanted, 'dsh');
  assert.strictEqual(snap.info.agents, undefined);
  assert.strictEqual(A.fallbackReason(snap.wanted, snap.info.agents), 'old');
  assert.strictEqual(snap.steps[4], '客戶電腦下載 OpenCode（約 130 MB）並啟動 Agent');
  const m = await mockState(port);
  assert.strictEqual(m.open.agent, 'opencode');
  assert.strictEqual(m.open.agentVersion, '2.4.3');
  assert.strictEqual(m.config.agent, 'opencode');
  assert.strictEqual(m.config.targetVersion, '2.4.3');
  assert.strictEqual('thinkingFormat' in m.config.model, false);
  // OpenCode view as 3.4.0: pair code path, then the session route
  assert.ok(await until(() => c.viewState === 'ready', 20000), 'view: ' + c.viewState);
  const wc = ctx.views[0].webContents;
  assert.match(wc.loads[0], /\/auth\/connect\/fake-/);
  assert.ok(cookieSets.some(x => x.partition === c.partition && x.name === 'oc_locale'));
  assert.ok(hooks.onBeforeRequest > 0, 'sw.js block for OpenCode');
  await c.disconnect();
});

test('DSH pair cookie that DSH does not accept → view failed with a reason (no endless 401 page)', { timeout: 40000 }, async t => {
  const { port, mock } = await startMock(49050, ['--pair-bad-cookie']);
  t.after(() => mock.kill());
  const ctx = ctxFor(port);
  const c = new Connection(ctx, { rid: '123456789', password: '12345678' });
  assert.strictEqual(await c.connect(), true, c.error);
  assert.ok(await until(() => c.viewState === 'failed', 20000), 'view: ' + c.viewState);
  assert.match(c.viewError, /配對失敗.*401/);
  assert.strictEqual(c.view, null);
  await c.disconnect();
});
