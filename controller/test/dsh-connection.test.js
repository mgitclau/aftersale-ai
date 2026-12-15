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
const hooks = { onBeforeRequest: 0, stallResume: 0 }; // stallResume: the next n resume scripts never answer
const jarOf = p => { if (!jars.has(p)) jars.set(p, new Map()); return jars.get(p); };
const cookieHeader = p => Array.from(jarOf(p)).map(([k, v]) => `${k}=${v}`).join('; ');

// timeline: ['load', path] | ['js', 'resume' | 'set' | 'probe' | 'cancel' | 'other', path of the page] | ['clear', path]
const pathOf = u => { try { const x = new URL(u); return x.pathname + x.search; } catch (_) { return ''; } };
const scriptKind = js => (js.includes('__asProbe') ? 'probe' : js.includes("'session/cancel'") ? 'cancel' : js.includes('current: cur()') ? 'resume' : /^\(\(\) => \{ try \{ localStorage\.setItem/.test(js) ? 'set' : 'other');
class FakeWebContents {
  constructor(partition) {
    this.partition = partition; this.loads = []; this.ls = new Map(); this.scripts = []; this.handlers = {}; this.timeline = [];
    this.navigationHistory = { clear: () => this.timeline.push(['clear', pathOf(this.url)]) };
  }
  getURL() { return this.url || ''; }
  async loadURL(u) {
    this.loads.push(u);
    this.timeline.push(['load', pathOf(u)]);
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
    this.timeline.push(['js', scriptKind(js), pathOf(this.url)]);
    if (hooks.stallResume > 0 && scriptKind(js) === 'resume') { hooks.stallResume--; return new Promise(() => {}); }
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
async function startMock(from, flags, env) {
  const port = await findFreePort(from, []);
  const mock = spawn(process.execPath, [path.join(__dirname, '..', 'dev', 'mock-controlled.js'), '--port', String(port), '--id', '123456789', ...(flags || [])], { stdio: 'ignore', env: { ...process.env, ...(env || {}) } });
  await until(async () => { try { return (await call(port, 'GET', '/info', { timeout: 500 })).status === 200; } catch (_) { return false; } }, 5000);
  return { port, mock };
}
const TARGET = { opencode: '2.4.3', dsh: '0.3.0-rc.2' };
function ctxFor(port, extra) {
  const settings = DEFAULT_SETTINGS();
  const views = [];
  const logs = [];
  return {
    views, pending: [], logs,
    store: { logConnectionStart: () => 'c1', logConnectionEnd: () => {} },
    rustdesk: null, direct: () => port, log: m => logs.push(m), controllerVersion: '3.5.0',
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
const STUB = '/__as/v1/info';
const dshLogs = ctx => ctx.logs.filter(m => / dsh resume: /.test(m)).map(m => m.replace(/^\[\d+\] /, ''));
// The staff works in a session: DSH's front end would create it; here through the page's own RPC.
const workInSession = wc => wc.executeJavaScript(`(async () => { ${require('../src/main/dsh').RPC} const s = await rpc('session/create', { request: {} }); await rpc('session/prompt', { request: { requestId: 'r1', sessionId: s.sessionId, mode: 'queue', content: [{ type: 'text', text: 'hi' }] } }); localStorage.setItem('dsh.sessions.current', JSON.stringify({ sessionId: s.sessionId })); return s.sessionId; })()`);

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
  assert.strictEqual(snap.steps[4], '客戶電腦啟動 Agent（第一次要先下載 DSH 約 180 MB、解壓約 1 分鐘）');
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
  assert.deepStrictEqual(wc.loads, [`http://127.0.0.1:${port}${STUB}`, `http://127.0.0.1:${port}/`], 'stub page, then DSH once; no token in the URL');
  assert.deepStrictEqual(dshLogs(ctx), ['dsh resume: none'], 'nothing to resume yet');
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
  // VM 3.5.0 O-2 / B-1: chosen on our stub page (list + key) before DSH's page loads — and DSH's page loads only once
  assert.deepStrictEqual(wc2.loads, [`http://127.0.0.1:${port}${STUB}`, `http://127.0.0.1:${port}/`], 'stub, then DSH once (no reload)');
  const tl = wc2.timeline;
  const firstDsh = tl.findIndex(e => e[0] === 'load' && e[1] === '/');
  assert.deepStrictEqual(tl.slice(0, firstDsh + 2), [['load', STUB], ['js', 'resume', STUB], ['js', 'set', STUB], ['load', '/'], ['clear', '/']],
    'stub → list → key → DSH → history cleared: ' + JSON.stringify(tl.slice(0, 8)));
  assert.ok(tl.filter(e => e[0] === 'js' && (e[1] === 'probe' || e[1] === 'cancel')).every(e => e[2] === '/'), 'no probe / cancel on the stub page');
  assert.strictEqual(wc2.ls.get('dsh.sessions.current'), JSON.stringify({ sessionId: sid }));
  assert.deepStrictEqual(dshLogs(ctx2), ['dsh resume: reopened ' + sid]);
  // never a token or a cookie value in the log
  const values = cookieSets.map(x => x.value);
  assert.ok(ctx.logs.concat(ctx2.logs).every(m => !/token=/.test(m) && !values.some(v => m.includes(v))), 'no secrets in the log');
  await c2.disconnect();
});

test('DSH resume: list timed out twice → logged failure, plain load; a retry after one timeout reopens', { timeout: 60000 }, async t => {
  // VM 3.5.0 B-1: DSH's session list stalled 5–13 s. The first two session/list calls (= both resume attempts of
  // the first connect) answer only after 1.5 s; the controller waits 400 ms per attempt here.
  const { port, mock } = await startMock(49100, [], { MOCK_INSTALLED_DSH: TARGET.dsh, MOCK_DSH_LIST_STALL: '1500,2' });
  t.after(() => mock.kill());
  const extra = { dshResumeMs: 400, dshRetryMs: 50 };
  const ctx = ctxFor(port, extra);
  const c = new Connection(ctx, { rid: '123456789', password: '12345678' });
  assert.strictEqual(await c.connect(), true, c.error);
  assert.ok(await until(() => c.viewState === 'ready', 20000), 'view: ' + c.viewState + ' ' + c.viewError);
  const wc = ctx.views[0].webContents;
  assert.deepStrictEqual(dshLogs(ctx), ['dsh resume: try 1 failed (no answer in 400 ms), retrying', 'dsh resume: failed (no answer in 400 ms)']);
  assert.deepStrictEqual(wc.loads, [`http://127.0.0.1:${port}${STUB}`, `http://127.0.0.1:${port}/`], 'plain load of DSH after the failure');
  assert.deepStrictEqual(wc.timeline.slice(0, 4), [['load', STUB], ['js', 'resume', STUB], ['js', 'resume', STUB], ['load', '/']]);
  assert.strictEqual(wc.ls.get('dsh.sessions.current'), undefined, 'DSH opens its own new session');
  assert.ok(await until(() => c.oc.probedAt > 0, 3000), 'probe runs on DSH\'s page');
  const sid = await workInSession(wc);
  await c.disconnect();

  // reconnect: the first attempt never answers, the retry does → reopened
  hooks.stallResume = 1;
  const ctx2 = ctxFor(port, extra);
  const c2 = new Connection(ctx2, { rid: '123456789', password: '12345678' });
  assert.strictEqual(await c2.connect(), true, c2.error);
  assert.ok(await until(() => c2.viewState === 'ready', 20000), 'view 2: ' + c2.viewState + ' ' + c2.viewError);
  const wc2 = ctx2.views[0].webContents;
  assert.deepStrictEqual(dshLogs(ctx2), ['dsh resume: try 1 failed (no answer in 400 ms), retrying', 'dsh resume: reopened ' + sid]);
  assert.deepStrictEqual(wc2.loads, [`http://127.0.0.1:${port}${STUB}`, `http://127.0.0.1:${port}/`]);
  assert.strictEqual(wc2.ls.get('dsh.sessions.current'), JSON.stringify({ sessionId: sid }));
  assert.strictEqual(hooks.stallResume, 0);
  await c2.disconnect();
});

test('DSH resume: pair answer resumeSince — a session older than it is not reopened', { timeout: 60000 }, async t => {
  // --resume-since config: resumeSince = time of the last PUT /agent/config, i.e. the reconnect's own config is newer
  // than every earlier session (as when the rules changed between the two connections)
  const { port, mock } = await startMock(49150, ['--resume-since', 'config'], { MOCK_INSTALLED_DSH: TARGET.dsh });
  t.after(() => mock.kill());
  const ctx = ctxFor(port);
  const c = new Connection(ctx, { rid: '123456789', password: '12345678' });
  assert.strictEqual(await c.connect(), true, c.error);
  assert.ok(await until(() => c.viewState === 'ready', 20000), 'view: ' + c.viewState + ' ' + c.viewError);
  const sid = await workInSession(ctx.views[0].webContents);
  assert.match(sid, /^session-/);
  await c.disconnect();

  const ctx2 = ctxFor(port);
  const c2 = new Connection(ctx2, { rid: '123456789', password: '12345678' });
  assert.strictEqual(await c2.connect(), true, c2.error);
  assert.ok(await until(() => c2.viewState === 'ready', 20000), 'view 2: ' + c2.viewState);
  const wc2 = ctx2.views[0].webContents;
  assert.deepStrictEqual(wc2.loads, [`http://127.0.0.1:${port}${STUB}`, `http://127.0.0.1:${port}/`]);
  assert.strictEqual(wc2.ls.get('dsh.sessions.current'), undefined, 'not reopened: DSH starts a new session with the new rules');
  const logs = dshLogs(ctx2);
  assert.strictEqual(logs.length, 1);
  assert.match(logs[0], /^dsh resume: none \(resumeSince \d{13}\)$/);
  assert.ok(!wc2.timeline.some(e => e[1] === 'set'));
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
  assert.ok(!wc.loads.some(u => u.includes('/__as/')), 'no stub page without a cookie of our own');
  const sid = await workInSession(wc);
  await c.disconnect();

  // reconnect: the cookie only exists after DSH's page loaded → as before: load, list there, key, reload once
  const ctx2 = ctxFor(port);
  const c2 = new Connection(ctx2, { rid: '123456789', password: '12345678' });
  assert.strictEqual(await c2.connect(), true, c2.error);
  assert.ok(await until(() => c2.viewState === 'ready', 20000), 'view 2: ' + c2.viewState + ' ' + c2.viewError);
  const wc2 = ctx2.views[0].webContents;
  assert.strictEqual(wc2.loads.length, 2);
  assert.match(wc2.loads[0], /\/\?token=/);
  assert.strictEqual(wc2.loads[1], `http://127.0.0.1:${port}/`);
  assert.strictEqual(wc2.ls.get('dsh.sessions.current'), JSON.stringify({ sessionId: sid }));
  assert.deepStrictEqual(dshLogs(ctx2), ['dsh resume: reopened ' + sid]);
  assert.ok(ctx.logs.concat(ctx2.logs).every(m => !/token=[^…]/.test(m)), 'the token never reaches the log');
  await c2.disconnect();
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
  assert.strictEqual(snap.steps[4], '客戶電腦啟動 Agent（第一次要先下載 OpenCode 約 130 MB）');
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
  assert.deepStrictEqual(dshLogs(ctx), ['dsh resume: failed (HTTP 401)'], 'no retry when DSH refuses the cookie');
  await c.disconnect();
});
