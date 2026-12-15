#!/usr/bin/env node
'use strict';
// Mock of the controlled program's service B (docs/contract.md §2–§3) for developing the controller
// without RustDesk. Agent modes:
//   - fake (default): simulates download → install → start, and serves a tiny fake OpenCode page
//     (with /api/session/active, /permission, /form, /interrupt so the tab states can be exercised);
//   - fake DSH (3.5.0, when the controller sends agent "dsh"): a tiny fake DSH page with DSH's auth (startup token →
//     dsh-auth-<sha256(Host)> cookie) and RPC envelope (POST /api/session/list | state | cancel | create | prompt);
//   - real: MOCK_OPENCODE_BIN=/path/to/opencode runs a real `opencode serve` with the received config
//     and reverse-proxies to it (Host unchanged, streaming, WebSocket upgrade) exactly like contract §2.
//
// Usage: node dev/mock-controlled.js [--port 47321] [--id 123456789] [--slow] [--old] [--v340] [--no-admin] [--arch arm64]
//   --old       behave like a 3.3.x controlled program: no Status.tools, no PUT /tools/hwinfo (404), no Info.agents
//   --v340      behave like a 3.4.0 controlled program: no Info.agents (OpenCode only), no DSH
//   --pair-token  DSH pair answers the fallback {"path":"/?token=…"} instead of {"path":"/","cookie":{…}}
//   --pair-bad-cookie  DSH pair answers a cookie the fake DSH does not accept (the view must fail, not stay on a 401)
//   --resume-since <ms|config>  DSH pair answer carries "resumeSince": that ms epoch, or "config" = the time of the last
//               PUT /agent/config (as if the rules changed with every config: a reconnect then reopens no older session)
//   --capture-disabled  Status.system.captureService = "disabled";  --win10  Windows 10 build (19045)
//   --no-admin  admin=false (HWiNFO strip → 需管理員權限)
//   MOCK_HW_RATE=<bytes/s> throttles the HWiNFO upload (default 3 MB/s); MOCK_HW_FAIL=<error code> answers that error
//   (MOCK_HW_FAIL_FROM=2: only from the second upload on, e.g. in_use after a first good one).
//   MOCK_DSH_LIST_STALL=<ms>[,<n>]: the first n (default 1) DSH session/list calls answer only after ms (VM 3.5.0 B-1).
// Then start the controller with AS_DEV_DIRECT=1 (automatic on macOS / Linux).

const http = require('http');
const net = require('net');
const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i > 0 ? process.argv[i + 1] : d; };
const PORT = Number(arg('port', process.env.MOCK_PORT || 47321));
const RID = arg('id', process.env.MOCK_ID || '123456789');
const SLOW = process.argv.includes('--slow');
const OLD = process.argv.includes('--old');
const V340 = OLD || process.argv.includes('--v340');
const PAIR_TOKEN = process.argv.includes('--pair-token');
const PAIR_BAD = process.argv.includes('--pair-bad-cookie'); // DSH pair answers a cookie DSH never issued (→ 401)
const RESUME_SINCE = arg('resume-since', null); // spec 3.5.0 §5.2: optional pair field "resumeSince"
let configAt = 0; // time of the last PUT /agent/config (--resume-since config)
const listStall = (() => { const [ms, n] = String(process.env.MOCK_DSH_LIST_STALL || '').split(','); return { ms: Number(ms) || 0, n: Number(ms) ? Number(n) || 1 : 0 }; })();
const CAPTURE_OFF = process.argv.includes('--capture-disabled');
const WIN10 = process.argv.includes('--win10');
const ADMIN = !process.argv.includes('--no-admin');
const ARCH = arg('arch', 'x64');
const HW_RATE = Number(process.env.MOCK_HW_RATE || 3 * 1024 * 1024);
const HW_FAIL = process.env.MOCK_HW_FAIL || '';
const HW_IDLE_MS = Number(process.env.MOCK_HW_IDLE_MS || 5000);
const HW_FAIL_FROM = Number(process.env.MOCK_HW_FAIL_FROM || 1); // MOCK_HW_FAIL applies from the n-th upload on
let hwUploads = 0;
const { zipEntryNames } = require('../src/main/hwinfo');
const OC_BIN = process.env.MOCK_OPENCODE_BIN || '';
const MANIFEST = (() => { try { return JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'components', 'manifest.json'), 'utf8')); } catch (_) { return { opencode: { default: '2.4.3', versions: { '2.4.3': {} } }, dsh: { default: '0.3.0-rc.2', versions: { '0.3.0-rc.2': {} } } }; } })();
const KIND_NAME = { opencode: 'OpenCode', dsh: 'DSH' };

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// ---------- state ----------
let session = null; // { token, staffName, controllerId, since, last }
let config = null; // AgentConfig (memory only)
const inst = { opencode: process.env.MOCK_INSTALLED || null, dsh: process.env.MOCK_INSTALLED_DSH || null }; // "installed" versions
let kind = 'opencode'; // agent of the stored config, else of the session/open prefetch (contract 3.5.0 §1.4)
const agent = { state: 'waiting_config', detail: null, progress: null, version: inst.opencode, error: null };
const last = { open: null, config: null, update: null, pair: 0 }; // GET /__as/v1/_mock (tests)
let oc = null; // real OpenCode: { proc, port, password }
let timers = [];
const fake = { active: {}, pending: {}, sessions: [] }; // fake OpenCode state
const startedAt = Date.now();
// spec 3.4.0 §3.3 Status.tools
const hwinfo = { state: 'none', version: null, dir: null, exe: null, at: null, error: null, cleanup: true, received: null, total: null };
const stress = { state: 'none', version: null, dir: null, progress: null, error: null };

function setAgent(p) { Object.assign(agent, p); log('agent', agent.state, agent.detail || ''); }
function clearTimers() { timers.forEach(clearTimeout); timers = []; }
function later(ms, fn) { timers.push(setTimeout(fn, SLOW ? ms * 3 : ms)); }

function startAgent(version) {
  clearTimers();
  stopRealOc();
  const k = kind;
  const name = KIND_NAME[k];
  const v = version || (config && config.targetVersion) || (MANIFEST[k] && MANIFEST[k].default) || '2.4.3';
  const run = () => {
    setAgent({ state: 'starting', detail: k === 'dsh' ? '啟動 DSH…' : '啟動 Agent', progress: null, error: null, version: inst[k] });
    if (OC_BIN && k === 'opencode') startRealOc().then(() => setAgent({ state: 'running', detail: null, version: inst[k] })).catch(e => setAgent({ state: 'error', error: '啟動失敗：' + e.message, detail: null }));
    else later(1200, () => setAgent({ state: 'running', detail: null, version: inst[k] }));
  };
  if (inst[k] === v) return run();
  let p = 0;
  setAgent({ state: 'downloading', detail: `下載 ${name} ${v}（0%）`, progress: 0, error: null });
  const step = () => {
    p = Math.min(1, p + 0.17);
    setAgent({ detail: `下載 ${name} ${v}（${Math.round(p * 100)}%）`, progress: p });
    if (p < 1) return later(400, step);
    if (k === 'dsh') {
      // ~43k files: the real program shows unpack progress (spec 3.5.0 §3.1)
      let u = 0;
      setAgent({ state: 'installing', detail: '解壓 DSH（0%）', progress: 0 });
      const unpack = () => { u = Math.min(1, u + 0.25); setAgent({ detail: `解壓 DSH（${Math.round(u * 100)}%）`, progress: u }); if (u < 1) return later(300, unpack); inst.dsh = v; run(); };
      return later(300, unpack);
    }
    setAgent({ state: 'installing', detail: `核對與安裝 OpenCode ${v}`, progress: null });
    later(900, () => { inst.opencode = v; run(); });
  };
  later(400, step);
}

function stopAgent(reason) {
  clearTimers();
  stopRealOc();
  fake.active = {}; fake.pending = {};
  for (const x of dshFake.sessions) { x.running = false; x.pending = []; }
  setAgent({ state: reason === 'close' ? 'waiting_config' : 'stopped', detail: null, progress: null });
}

function closeSession(why) {
  log('session closed:', why);
  session = null;
  config = null; // contract: delete model API config
  stopAgent('close');
  if (hwUp) { hwUp.destroy(); hwUp = null; }
  if (hwinfo.state !== 'none' && hwinfo.cleanup) { Object.assign(hwinfo, { state: 'none', version: null, dir: null, exe: null, at: null, error: null, received: null, total: null }); log('hwinfo: deleted (cleanup on)'); }
  Object.assign(stress, { state: 'none', progress: null });
}

// ---------- real OpenCode ----------
function ocConfig() {
  const m = config.model;
  const deny = config.danger.filter(d => d.action === 'deny');
  return {
    model: 'support/main', update: 'disable', snapshots: false, automations: false, websearch: false,
    providers: { support: {
      name: 'Support Model', package: m.format === 'anthropic' ? '@opencode/ai/providers/anthropic-compatible' : '@opencode/ai/providers/openai-compatible',
      env: ['OC_MODEL_API_KEY'], settings: { baseURL: m.baseUrl },
      models: { main: { modelID: m.model, name: m.model, capabilities: { input: m.vision ? ['text', 'image'] : ['text'] } } }
    } },
    policies: [
      { action: 'provider.use', resource: '*', effect: 'deny' }, { action: 'provider.use', resource: 'support', effect: 'allow' },
      ...deny.map(d => ({ action: 'tool.use', resource: 'shell:' + d.pattern, effect: 'deny' }))
    ],
    permissions: [
      { action: 'shell', resource: '*', effect: config.defaultAction },
      ...config.danger.map(d => ({ action: 'shell', resource: d.pattern, effect: d.action }))
    ]
  };
}

function freePort() {
  return new Promise((res, rej) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); s.on('error', rej); });
}

async function startRealOc() {
  const port = await freePort();
  const password = crypto.randomBytes(24).toString('base64url');
  const root = path.join(os.tmpdir(), 'as-mock-oc');
  const cfgDir = path.join(root, 'config');
  for (const d of ['config', 'data', 'cache', 'state', 'xdgcfg', 'tmp', 'work']) fs.mkdirSync(path.join(root, d), { recursive: true });
  fs.writeFileSync(path.join(cfgDir, 'opencode.json'), JSON.stringify(ocConfig()));
  fs.writeFileSync(path.join(cfgDir, 'AGENTS.md'), '# 規則（由控制端下發）\n' + (config.rules || ''));
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME, OPENCODE_PASSWORD: password, OPENCODE_CONFIG_DIR: cfgDir,
    XDG_DATA_HOME: path.join(root, 'data'), XDG_CACHE_HOME: path.join(root, 'cache'), XDG_STATE_HOME: path.join(root, 'state'), XDG_CONFIG_HOME: path.join(root, 'xdgcfg'), TMPDIR: path.join(root, 'tmp'),
    OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_DISABLE_CLAUDE_CODE: '1', OPENCODE_DISABLE_MODELS_FETCH: '1', OPENCODE_DISABLE_FREE_MODELS: '1', OPENCODE_DISABLE_AUTOUPDATE: '1',
    OC_MODEL_API_KEY: config.model.apiKey
  };
  const proc = spawn(OC_BIN, ['serve', '--stdio', '--hostname', '127.0.0.1', '--port', String(port)], { cwd: path.join(root, 'work'), env, stdio: ['pipe', 'pipe', 'pipe'] });
  proc.stderr.on('data', d => process.stderr.write('[oc] ' + d));
  oc = { proc, port, password };
  await new Promise((res, rej) => {
    let buf = '';
    const to = setTimeout(() => rej(new Error('OpenCode 沒有回應')), 30000);
    proc.stdout.on('data', d => { buf += d; if (buf.includes('\n')) { clearTimeout(to); res(); } });
    proc.on('exit', c => { clearTimeout(to); rej(new Error('OpenCode 結束 ' + c)); });
  });
  // wait until our model is the default (research: provider list is unstable for 1–3 s)
  for (let i = 0; i < 40; i++) {
    const r = await ocFetch('GET', '/api/model/default').catch(() => null);
    if (r && r.json && r.json.data) break;
    await new Promise(r2 => setTimeout(r2, 250));
  }
  log('real OpenCode on', port);
}

function stopRealOc() {
  if (!oc) return;
  try { oc.proc.stdin.end(); } catch (_) {}
  const p = oc.proc;
  setTimeout(() => { try { p.kill(); } catch (_) {} }, 5000);
  oc = null;
}

function ocFetch(method, p) {
  return new Promise((res, rej) => {
    const req = http.request({ host: '127.0.0.1', port: oc.port, method, path: p, headers: { Authorization: 'Basic ' + Buffer.from('opencode:' + oc.password).toString('base64'), Accept: 'application/json' } }, r => {
      let b = ''; r.on('data', d => { b += d; }); r.on('end', () => { let j = null; try { j = JSON.parse(b); } catch (_) {} res({ status: r.statusCode, json: j }); });
    });
    req.on('error', rej); req.end();
  });
}

// ---------- status ----------
let lastCpu = os.cpus().map(c => c.times);
function cpuLoad() {
  const now = os.cpus().map(c => c.times);
  let idle = 0, total = 0;
  now.forEach((t, i) => { const p = lastCpu[i] || t; const d = k => t[k] - p[k]; const tot = d('user') + d('nice') + d('sys') + d('idle') + d('irq'); idle += d('idle'); total += tot; });
  lastCpu = now;
  return total ? Math.round((1 - idle / total) * 100) : 0;
}
function statusJson() {
  const total = Math.round(os.totalmem() / 1048576), free = Math.round(os.freemem() / 1048576);
  return {
    session: { active: !!session, staffName: session ? session.staffName : null, since: session ? new Date(session.since).toISOString() : null },
    agent: V340 ? { ...agent } : { ...agent, kind: config || session ? kind : null },
    components: V340 ? { opencode: inst.opencode, windowsMcp: inst.opencode ? '0.9.1' : null } : { opencode: inst.opencode, windowsMcp: inst.opencode ? '0.9.1' : null, dsh: inst.dsh },
    restorePoint: session ? { state: Date.now() - session.since > 3000 ? 'created' : 'creating', at: new Date(session.since + 3000).toISOString(), message: null } : { state: 'pending', at: null, message: null },
    admin: ADMIN,
    ...(OLD ? {} : { tools: { hwinfo: { ...hwinfo }, stress: { ...stress } } }),
    system: {
      os: WIN10 ? { caption: 'Microsoft Windows 10 家用版（模擬）', version: '22H2', build: '19045.6456', arch: ARCH } : { caption: 'Microsoft Windows 11 家用版（模擬）', version: '24H2', build: '26100.4061', arch: ARCH },
      ...(V340 ? {} : { captureService: CAPTURE_OFF ? 'disabled' : 'ok' }),
      machineName: 'MOCK-PC-' + RID.slice(-3), user: 'mock',
      cpu: { name: (os.cpus()[0] || {}).model || 'CPU', loadPct: cpuLoad(), tempC: 50 + Math.round(Math.random() * 20) },
      gpus: [{ name: 'Mock GPU', loadPct: Math.round(Math.random() * 30), tempC: null }],
      memory: { totalMB: total, usedMB: total - free },
      disks: [{ mount: 'C:\\', totalGB: 512, freeGB: 184 }, { mount: 'D:\\', totalGB: 1024, freeGB: 282 }],
      uptimeSec: Math.round(os.uptime())
    },
    rustdesk: { id: RID, version: '1.5.3' }
  };
}

// ---------- HTTP ----------
function sendJson(res, code, obj) { const b = Buffer.from(JSON.stringify(obj)); res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': b.length }); res.end(b); }
function readBody(req) { return new Promise(r => { let b = ''; req.on('data', d => { b += d; }); req.on('end', () => { try { r(b ? JSON.parse(b) : {}); } catch (_) { r(null); } }); }); }

function authed(req) {
  const t = (req.headers.authorization || '').replace(/^Bearer /, '');
  if (!session || t !== session.token) return false;
  session.last = Date.now();
  return true;
}

async function api(req, res, p) {
  if (req.method === 'GET' && p === '/info') return sendJson(res, 200, { product: 'aftersale-controlled', version: OLD ? '3.3.1-mock' : V340 ? '3.4.0-mock' : '3.5.0-mock', arch: ARCH, rustdeskId: RID, admin: ADMIN, machineName: 'MOCK-PC-' + RID.slice(-3), sessionActive: !!session, ...(V340 ? {} : { agents: ['opencode', 'dsh'] }) });
  if (req.method === 'GET' && p === '/_mock') return sendJson(res, 200, last); // mock only: what the controller sent
  if (req.method === 'POST' && p === '/session/open') {
    const b = await readBody(req) || {};
    const cid = typeof b.controllerId === 'string' && /^[0-9A-Za-z_-]{8,64}$/.test(b.controllerId) ? b.controllerId : '';
    // contract §3 (3.2.2): the same controller (controllerId) replaces its own live session; anybody else gets 409
    const resumed = !!(session && Date.now() - session.last < 20000 && cid && session.controllerId === cid);
    if (session && Date.now() - session.last < 20000 && !resumed) return sendJson(res, 409, { error: 'busy' });
    if (session) closeSession(resumed ? 'replaced by the same controller' : 'replaced after timeout');
    session = { token: crypto.randomBytes(24).toString('hex'), staffName: b.staffName || '客服', controllerId: cid, since: Date.now(), last: Date.now() };
    last.open = { ...b };
    if (!V340) kind = b.agent === 'dsh' ? 'dsh' : 'opencode'; // contract 3.5.0 §1.2 (absent/unknown → opencode)
    if (!OLD) setTimeout(() => { if (session) Object.assign(stress, { state: 'ready', version: '1', dir: `C:\\Users\\mock\\AppData\\Local\\AfterSale\\components\\stress\\1-${ARCH}` }); }, 3000);
    log('session open by', session.staffName, 'controller', b.controllerVersion, resumed ? '(resumed)' : '');
    return sendJson(res, 200, { token: session.token, heartbeatMs: 5000, timeoutMs: 20000, resumed });
  }
  if (!authed(req)) return sendJson(res, 401, { error: 'unauthorized' }); // contract §3 notes
  if (req.method === 'GET' && p === '/status') return sendJson(res, 200, statusJson());
  if (req.method === 'PUT' && p === '/agent/config') {
    const b = await readBody(req);
    if (!b || !b.model || !Array.isArray(b.danger)) return sendJson(res, 400, { error: 'bad config' });
    const k = !V340 && b.agent === 'dsh' ? 'dsh' : 'opencode';
    if (b.targetVersion && !(MANIFEST[k] && MANIFEST[k].versions && MANIFEST[k].versions[b.targetVersion])) return sendJson(res, 400, { error: 'unknown_version' });
    if (b.model.thinkingFormat != null && !/^[A-Za-z0-9_-]+$/.test(String(b.model.thinkingFormat))) return sendJson(res, 400, { error: 'invalid_config' });
    config = b; kind = k; configAt = Date.now();
    last.config = { agent: b.agent, targetVersion: b.targetVersion, model: { ...b.model, apiKey: b.model.apiKey ? '(set)' : '' }, defaultAction: b.defaultAction, danger: b.danger.length };
    log(`config: agent=${kind} ${b.model.format} ${b.model.baseUrl} ${b.model.model} vision=${b.model.vision} context=${b.model.context} maxOutput=${b.model.maxOutput} reasoningField=${b.model.reasoningField} thinkingFormat=${b.model.thinkingFormat} hwinfoDir=${b.tools && b.tools.hwinfoDir} danger=${b.danger.length} default=${b.defaultAction} target=${b.targetVersion} key=${b.model.apiKey ? '(set)' : '(none)'}`);
    startAgent();
    return sendJson(res, 200, { ok: true });
  }
  if (req.method === 'POST' && p === '/agent/pair') {
    if (agent.state !== 'running') return sendJson(res, 409, { error: 'agent_not_running', state: agent.state });
    last.pair++;
    if (kind === 'dsh') {
      // contract 3.5.0 §1.5: B exchanges the startup token itself with Host = this request's Host (127.0.0.1:P)
      const host = String(req.headers.host || '');
      if (!/^127\.0\.0\.1:\d+$/.test(host)) return sendJson(res, 400, { error: 'bad_request' });
      const since = RESUME_SINCE == null ? {} : { resumeSince: RESUME_SINCE === 'config' ? configAt : Number(RESUME_SINCE) };
      if (PAIR_TOKEN) return sendJson(res, 200, { path: '/?token=' + DSH_TOKEN, ...since });
      return sendJson(res, 200, { path: '/', cookie: { name: dshCookieName(host), value: PAIR_BAD ? 'v1.not-issued.sig' : dshIssue(), maxAge: 2592000 }, ...since });
    }
    if (oc) {
      const r = await ocFetch('POST', '/api/pair');
      if (r.status !== 200 || !r.json || !r.json.code) return sendJson(res, 502, { error: 'pair_failed' });
      return sendJson(res, 200, { path: '/auth/connect/' + r.json.code });
    }
    return sendJson(res, 200, { path: '/auth/connect/fake-' + crypto.randomBytes(6).toString('hex') });
  }
  if (req.method === 'POST' && p === '/agent/stop') { stopAgent(); return sendJson(res, 200, { ok: true }); }
  if (req.method === 'POST' && p === '/agent/start') { if (!config) return sendJson(res, 409, { error: 'no_config' }); startAgent(); return sendJson(res, 200, { ok: true }); }
  if (req.method === 'POST' && p === '/agent/update') {
    const b = await readBody(req) || {};
    const k = !V340 && (b.agent === 'dsh' || b.agent === 'opencode') ? b.agent : config && config.agent === 'dsh' && !V340 ? 'dsh' : 'opencode';
    if (!(MANIFEST[k] && MANIFEST[k].versions && MANIFEST[k].versions[b.version])) return sendJson(res, 400, { error: 'unknown_version' });
    last.update = { version: b.version, agent: b.agent };
    kind = k; inst[k] = null; startAgent(b.version);
    return sendJson(res, 200, { ok: true });
  }
  if (req.method === 'POST' && p === '/session/close') { closeSession('staff disconnect'); return sendJson(res, 200, { ok: true }); }
  if (req.method === 'PUT' && p === '/tools/hwinfo' && !OLD) return hwinfoUpload(req, res);
  return sendJson(res, 404, { error: 'not_found' });
}

// ---------- PUT /tools/hwinfo (spec 3.4.0 §3.2) ----------
// Streams the body to a temp file (throttled to look like a tunnel), checks both SHA256 and the zip's central
// directory for the exe of our arch, then reports ready. Nothing is extracted; the key is never logged or kept.
let hwUp = null;
const DEST_OK = /^(%[A-Za-z_][A-Za-z0-9_]*%|[A-Za-z]:)\\[^\\]/;
function hwinfoUpload(req, res) {
  const fail = (code, error) => { if (!res.headersSent) sendJson(res, code, { error }); req.resume(); };
  let dest;
  try { dest = decodeURIComponent(String(req.headers['x-as-dest'] || '')); } catch (_) { return fail(400, 'bad_dest'); }
  if (!DEST_OK.test(dest) || /\\\.\.(\\|$)/.test(dest) || /^%(windir|systemroot|programfiles)%/i.test(dest)) return fail(400, 'bad_dest');
  const key = Buffer.from(String(req.headers['x-as-key'] || ''), 'base64');
  if (!key.length) return fail(400, 'bad_key');
  if (crypto.createHash('sha256').update(key).digest('hex') !== String(req.headers['x-as-key-sha256'] || '').toLowerCase()) return fail(422, 'hash_mismatch');
  const len = Number(req.headers['content-length'] || 0);
  if (len > 64 * 1024 * 1024) return fail(413, 'body_too_large');
  const FAIL_STATUS = { bad_dest: 400, bad_key: 400, bad_request: 400, upload_aborted: 400, no_session: 409, busy: 409, in_use: 409, install_failed: 500 };
  hwUploads++;
  if (HW_FAIL && HW_FAIL !== 'late' && hwUploads >= HW_FAIL_FROM) {
    // like tools.rs: a failed re-send keeps the earlier install (ready) with error set
    if (hwinfo.state === 'ready') hwinfo.error = HW_FAIL === 'in_use' ? '舊的 HWiNFO 正在執行或被佔用，無法取代；請等它結束後再傳' : HW_FAIL;
    return fail(FAIL_STATUS[HW_FAIL] || 422, HW_FAIL);
  }
  const cleanup = req.headers['x-as-cleanup'] !== '0';
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'as-mock-hw-'));
  const tmp = path.join(tmpDir, 'upload.zip');
  const out = fs.createWriteStream(tmp);
  const h = crypto.createHash('sha256');
  let got = 0, done = false, lastData = Date.now();
  const drop = () => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {} };
  Object.assign(hwinfo, { state: 'receiving', error: null, received: 0, total: len || null });
  log(`hwinfo: receiving ${len} bytes → ${dest} (cleanup ${cleanup ? 'on' : 'off'}, key ${key.length} bytes)`);
  hwUp = req;
  // throttle: pause after each chunk for chunk/HW_RATE seconds
  req.on('data', d => {
    got += d.length; h.update(d); out.write(d); hwinfo.received = got; lastData = Date.now();
    req.pause(); setTimeout(() => req.resume(), Math.round(d.length / HW_RATE * 1000));
  });
  const prev = { ...hwinfo };
  // like the real program (tools.rs Receiving::finish): an abort leaves the previous install, or state error
  const aborted = () => { if (done) return; done = true; out.destroy(); drop(); hwUp = null; Object.assign(hwinfo, prev, { state: prev.state === 'ready' ? 'ready' : 'error', error: '傳送中斷', received: null, total: null }); log(`hwinfo: client aborted after ${got} bytes, partial files deleted`); };
  // like the real program's 60 s rule (upload_aborted), shorter: a paused Node request does not always notice that the
  // client went away, and a cancel must not leave the mock in "receiving" forever.
  let idle = setInterval(() => { if (done) return clearInterval(idle); if (Date.now() - lastData > HW_IDLE_MS) { clearInterval(idle); aborted(); } }, 500);
  req.on('aborted', aborted);
  req.on('close', () => { if (!req.complete) aborted(); });
  req.socket.on('close', () => { if (!req.complete) aborted(); });
  req.on('end', () => {
    if (done) return; done = true; hwUp = null;
    out.end(() => {
      setTimeout(() => {
        let names = [];
        try { names = zipEntryNames(tmp); } catch (_) { names = null; }
        drop();
        const want = ARCH === 'arm64' ? 'hwinfo_arm64.exe' : 'hwinfo64.exe';
        const err = HW_FAIL === 'late' ? 'hash_mismatch'
          : h.digest('hex') !== String(req.headers['x-as-zip-sha256'] || '').toLowerCase() ? 'hash_mismatch'
          : !names ? 'bad_zip' : !names.some(n => n.split(/[\\/]/).pop().toLowerCase() === want) ? 'no_exe_for_arch' : null;
        if (err) { Object.assign(hwinfo, { state: 'error', error: err, received: null, total: null }); log('hwinfo: ' + err); return sendJson(res, 422, { error: err }); }
        const dir = dest.replace(/^%LOCALAPPDATA%/i, 'C:\\Users\\mock\\AppData\\Local').replace(/^%[A-Za-z_]+%/, 'C:\\Users\\mock');
        const exe = dir + (ARCH === 'arm64' ? '\\HWiNFO_ARM64.exe' : '\\HWiNFO64.exe');
        Object.assign(hwinfo, { state: 'ready', version: '8.60-6120', dir, exe, at: new Date().toISOString(), error: null, cleanup, received: null, total: null });
        log('hwinfo: ready at ' + dir);
        sendJson(res, 200, { ok: true, version: '8.60-6120', exe, dir });
      }, SLOW ? 2500 : 800); // SHA256 check + extraction on the real side
    });
  });
}

// ---------- fake OpenCode ----------
const FAKE_PAGE = `<!doctype html><html lang="zh-Hant"><meta charset="utf-8"><title>OpenCode (mock)</title>
<style>body{margin:0;font:14px system-ui;background:#0d1219;color:#dbe5f0;display:flex;flex-direction:column;height:100vh}header{padding:10px 14px;border-bottom:1px solid #243041;display:flex;gap:8px;align-items:center}main{flex:1;padding:14px;overflow:auto}footer{border-top:1px solid #243041;padding:10px;display:flex;gap:8px}textarea{flex:1;height:54px;background:#0f1620;color:#e6eef7;border:1px solid #2a3a50;border-radius:8px;padding:8px}button{background:#26364c;color:#fff;border:1px solid #3a4d65;border-radius:7px;padding:6px 10px;cursor:pointer}.m{margin:0 0 10px}.u{background:#16202d;border:1px solid #233246;border-radius:8px;padding:8px}a{color:#7fb6ff}</style>
<header><b>模擬 OpenCode 介面</b><span style="color:#7f92aa">（開發用，非真實 Agent）</span><span style="margin-left:auto"></span><button id="run">模擬執行中</button><button id="perm">模擬待確認</button><button id="stop">停止</button><a href="https://opencode.ai/docs" target="_blank">外部連結測試</a></header>
<main id="log"><div class="m">這是 mock-controlled.js 提供的假頁面，用來測試嵌入、配對 cookie 和分頁狀態。</div></main>
<footer><textarea id="t" placeholder="貼上模板試試（Ctrl+V）"></textarea><button id="send">傳送</button></footer>
<script>
const L=document.getElementById('log');const add=(t,c)=>{const d=document.createElement('div');d.className='m '+(c||'');d.textContent=t;L.appendChild(d);L.scrollTop=L.scrollHeight};
document.getElementById('send').onclick=()=>{const v=document.getElementById('t').value.trim();if(!v)return;add(v,'u');document.getElementById('t').value='';fetch('/api/mock/run',{method:'POST'}).then(()=>setTimeout(()=>add('（模擬）收到，開始處理…'),300))};
document.getElementById('run').onclick=()=>fetch('/api/mock/run',{method:'POST'});
document.getElementById('perm').onclick=()=>fetch('/api/mock/perm',{method:'POST'}).then(()=>add('需要你的確認：Remove-Item C:\\\\temp -Recurse（模擬）'));
document.getElementById('stop').onclick=()=>fetch('/api/mock/stop',{method:'POST'}).then(()=>add('已停止。'));
</script></html>`;

function cookieName(req) { return 'opencode_session_' + String(req.headers.host || '').split(':')[1]; }
function fakeOc(req, res, p) {
  if (p.startsWith('/auth/connect/')) {
    res.writeHead(302, { Location: '/', 'Set-Cookie': `${cookieName(req)}=mock; Path=/; HttpOnly; SameSite=Lax` });
    return res.end();
  }
  const hasCookie = (req.headers.cookie || '').includes(cookieName(req) + '=mock');
  const origin = req.headers.origin;
  if (p.startsWith('/api/')) {
    if (!hasCookie || (origin && new URL(origin).host !== req.headers.host)) return sendJson(res, 401, { _tag: 'UnauthorizedError', message: 'Authentication required' });
    if (p === '/api/session/active') return sendJson(res, 200, { data: fake.active });
    if (p === '/api/session' && req.method === 'GET') return sendJson(res, 200, { data: fake.sessions.slice().reverse().slice(0, 1), cursor: {} });
    if (p === '/api/session' && req.method === 'POST') { const s = { id: 'ses_mock' + (fake.sessions.length + 1), title: 'New session' }; fake.sessions.push(s); return sendJson(res, 200, { data: s }); }
    let m = /^\/api\/session\/([^/]+)\/(permission|form)$/.exec(p);
    if (m) return sendJson(res, 200, { data: m[2] === 'permission' && fake.pending[m[1]] ? [{ id: 'per_1' }] : [] });
    m = /^\/api\/session\/([^/]+)\/interrupt$/.exec(p);
    if (m && req.method === 'POST') { delete fake.active[m[1]]; delete fake.pending[m[1]]; return sendJson(res, 200, { ok: true }); }
    if (p === '/api/permission/request') return sendJson(res, 200, { location: {}, data: [] });
    if (p === '/api/mock/run' && req.method === 'POST') { fake.active.ses_mock = { type: 'running' }; setTimeout(() => { if (!fake.pending.ses_mock) delete fake.active.ses_mock; }, 15000); return sendJson(res, 200, { ok: true }); }
    if (p === '/api/mock/perm' && req.method === 'POST') { fake.active.ses_mock = { type: 'running' }; fake.pending.ses_mock = true; return sendJson(res, 200, { ok: true }); }
    if (p === '/api/mock/stop' && req.method === 'POST') { fake.active = {}; fake.pending = {}; return sendJson(res, 200, { ok: true }); }
    return sendJson(res, 404, { error: 'not_found' });
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(FAKE_PAGE);
}

// ---------- fake DSH (research dsh.md Q1 / Q8; contract 3.5.0 §1.5) ----------
const DSH_TOKEN = crypto.randomBytes(32).toString('base64url'); // the real one is printed by `dsh web` on stdout
const dshCookies = new Set();
const dshFake = { sessions: [] }; // { sessionId, updatedAt, running, blank, pending: [] }
function dshCookieName(host) { return 'dsh-auth-' + crypto.createHash('sha256').update(host).digest('base64url'); }
function dshIssue() { const v = 'v1.mock' + crypto.randomBytes(12).toString('base64url') + '.sig'; dshCookies.add(v); return v; }
function dshAuthed(req) {
  const want = dshCookieName(String(req.headers.host || '')) + '=';
  return String(req.headers.cookie || '').split(/;\s*/).some(c => c.startsWith(want) && dshCookies.has(c.slice(want.length)));
}
function dshSession(id) { return dshFake.sessions.find(x => x.sessionId === id) || null; }
function dshNew() { const x = { sessionId: 'session-' + crypto.randomUUID(), updatedAt: Date.now(), running: false, blank: true, pending: [] }; dshFake.sessions.push(x); return x; }
const DSH_RPC = {
  'session/list': () => ({ items: dshFake.sessions.slice().sort((a, b) => b.updatedAt - a.updatedAt).map(x => ({ sessionId: x.sessionId, updatedAt: x.updatedAt, agentAvailable: true, running: x.running, blank: x.blank, projections: { kind: 'sequenced', values: { userQuestions: { active: [], settled: [] }, title: x.blank ? null : 'MOCK' } } })) }),
  'session/state': a => { const x = dshSession(a.request && a.request.sessionId); if (!x) throw new Error('session/not-found'); return { cursor: 1, active: true, running: x.running, queue: [], pendingInput: x.pending.slice() }; },
  'session/cancel': a => { const x = dshSession(a.request && a.request.sessionId); if (!x) throw new Error('session/not-found'); x.running = false; x.pending = []; return { accepted: true }; },
  'session/create': () => ({ sessionId: dshNew().sessionId, agentPreset: 'aftersale' }),
  'session/prompt': a => { const x = dshSession(a.request && a.request.sessionId); if (!x) throw new Error('session/not-found'); x.blank = false; x.running = true; x.updatedAt = Date.now(); setTimeout(() => { if (!x.pending.length) x.running = false; }, 4000); return { accepted: true }; },
  // mock controls for the fake page
  'mock/approval': a => { const x = dshSession(a.request && a.request.sessionId); x.blank = false; x.running = true; x.pending = ['approval']; x.updatedAt = Date.now(); return { ok: true }; },
  'mock/question': a => { const x = dshSession(a.request && a.request.sessionId); x.blank = false; x.running = true; x.pending = ['question']; x.updatedAt = Date.now(); return { ok: true }; }
};
const DSH_PAGE = `<!doctype html><html lang="zh-Hans"><meta charset="utf-8"><title>DSH (mock)</title>
<style>body{margin:0;font:14px system-ui;background:#fff;color:#1d2433;display:flex;flex-direction:column;height:100vh}header{padding:10px 14px;border-bottom:1px solid #e3e7ee;display:flex;gap:8px;align-items:center;flex-wrap:wrap}main{flex:1;padding:14px;overflow:auto}footer{border-top:1px solid #e3e7ee;padding:10px;display:flex;gap:8px}textarea{flex:1;height:54px;border:1px solid #cfd6e2;border-radius:8px;padding:8px}button{background:#eef2f8;border:1px solid #cfd6e2;border-radius:7px;padding:6px 10px;cursor:pointer}small{color:#7a8699}</style>
<header><b>模拟 DSH 界面</b><small>（开发用，非真实 Agent）</small><span style="margin-left:auto"></span><button id="ap">模拟等待审批</button><button id="qu">模拟提问</button><button id="nw">新会话</button><a href="https://docs.deepseek.com" target="_blank">外部链接测试</a></header>
<main id="log"></main>
<footer><textarea id="t" placeholder="发消息（Ctrl+V 贴上模板）"></textarea><button id="send">发送</button></footer>
<script>
const K='dsh.sessions.current';const L=document.getElementById('log');
const rpc=async(m,args)=>{const r=await fetch('/api/'+m,{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify({type:'client-request',rpcId:'p'+Date.now(),method:m,payload:{args}})});const j=await r.json();return j.result&&j.result.ok?j.result.value:null};
const cur=()=>{try{return JSON.parse(localStorage.getItem(K)||'null').sessionId}catch(e){return null}};
async function boot(){if(!cur()){const l=await rpc('session/list',{_request:{}});const b=l.items.find(x=>x.blank);const id=b?b.sessionId:(await rpc('session/create',{request:{}})).sessionId;localStorage.setItem(K,JSON.stringify({sessionId:id}))}paint()}
async function paint(){const l=await rpc('session/list',{_request:{}});L.innerHTML='<p>目前会话：<b>'+cur()+'</b></p>'+l.items.map(x=>'<div><small>'+x.sessionId+(x.blank?'（空白）':'')+(x.running?' · 运行中':'')+'</small></div>').join('')}
document.getElementById('send').onclick=async()=>{const v=document.getElementById('t').value.trim();if(!v)return;await rpc('session/prompt',{request:{requestId:'r'+Date.now(),sessionId:cur(),mode:'queue',content:[{type:'text',text:v}]}});document.getElementById('t').value='';paint()};
document.getElementById('ap').onclick=async()=>{await rpc('mock/approval',{request:{sessionId:cur()}});paint()};
document.getElementById('qu').onclick=async()=>{await rpc('mock/question',{request:{sessionId:cur()}});paint()};
document.getElementById('nw').onclick=async()=>{const c=await rpc('session/create',{request:{}});localStorage.setItem(K,JSON.stringify({sessionId:c.sessionId}));paint()};
boot();setInterval(paint,3000);
</script></html>`;
async function fakeDsh(req, res, p) {
  const host = String(req.headers.host || '');
  const origin = req.headers.origin;
  if (!/^127\.0\.0\.1:\d+$/.test(host) || (origin && origin !== 'http://' + host)) return sendJson(res, 403, { error: 'forbidden' });
  if (p === '/' && req.method === 'GET') {
    const t = new URL(req.url, 'http://x').searchParams.get('token');
    if (t != null) {
      if (t !== DSH_TOKEN) return sendJson(res, 401, { error: 'unauthorized' });
      res.writeHead(303, { Location: './', 'Set-Cookie': `${dshCookieName(host)}=${dshIssue()}; Max-Age=2592000; Path=/; HttpOnly; SameSite=Strict` });
      return res.end();
    }
    if (!dshAuthed(req)) return sendJson(res, 401, { error: 'unauthorized' });
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(DSH_PAGE);
  }
  if (!p.startsWith('/api/')) return sendJson(res, 404, { error: 'not_found' });
  if (!dshAuthed(req)) return sendJson(res, 401, { error: 'unauthorized' });
  const b = await readBody(req);
  const method = p.slice('/api/'.length);
  const fn = DSH_RPC[method];
  if (req.method !== 'POST' || !b || b.type !== 'client-request' || b.method !== method || !b.payload || typeof b.payload.args !== 'object') return sendJson(res, 400, { type: 'server-response', rpcId: b && b.rpcId, result: { ok: false, error: { code: 'gateway/request-invalid' } } });
  if (!fn) return sendJson(res, 404, { type: 'server-response', rpcId: b.rpcId, result: { ok: false, error: { code: 'gateway/method-not-found' } } });
  const want = { 'session/list': ['_request'], 'session/state': ['request'], 'session/cancel': ['request'], 'session/create': ['request'], 'session/prompt': ['request'] }[method];
  if (want && JSON.stringify(Object.keys(b.payload.args).sort()) !== JSON.stringify(want)) return sendJson(res, 200, { type: 'server-response', rpcId: b.rpcId, result: { ok: false, error: { code: 'gateway/arguments-invalid' } } });
  if (method === 'session/list' && listStall.n > 0) { listStall.n--; log('dsh: session/list stalls', listStall.ms, 'ms'); await new Promise(r => setTimeout(r, listStall.ms)); }
  try { return sendJson(res, 200, { type: 'server-response', rpcId: b.rpcId, result: { ok: true, value: fn(b.payload.args) } }); } catch (e) { return sendJson(res, 200, { type: 'server-response', rpcId: b.rpcId, result: { ok: false, error: { code: e.message } } }); }
}

// ---------- reverse proxy to the real OpenCode (contract §2) ----------
function proxy(req, res) {
  const up = http.request({ host: '127.0.0.1', port: oc.port, method: req.method, path: req.url, headers: req.headers }, r => {
    res.writeHead(r.statusCode, r.headers);
    r.pipe(res);
  });
  up.on('error', () => { if (!res.headersSent) sendJson(res, 502, { error: 'bad_gateway' }); else res.destroy(); });
  req.pipe(up);
}

const server = http.createServer(async (req, res) => {
  const p = new URL(req.url, 'http://x').pathname;
  try {
    if (p.startsWith('/__as/v1/')) return await api(req, res, p.slice('/__as/v1'.length));
    if (p.startsWith('/__as/')) return sendJson(res, 404, { error: 'not_found' });
    if (agent.state !== 'running') return sendJson(res, 503, { error: 'agent_not_running', state: agent.state });
    if (kind === 'dsh') return await fakeDsh(req, res, p);
    if (oc) return proxy(req, res);
    return fakeOc(req, res, p);
  } catch (e) {
    log('error', e.message);
    if (!res.headersSent) sendJson(res, 500, { error: 'internal' });
  }
});
server.on('upgrade', (req, sock, head) => {
  if (!oc || agent.state !== 'running') return sock.destroy();
  const up = net.connect(oc.port, '127.0.0.1', () => {
    up.write(`${req.method} ${req.url} HTTP/1.1\r\n` + Object.entries(req.headers).map(([k, v]) => `${k}: ${v}`).join('\r\n') + '\r\n\r\n');
    if (head && head.length) up.write(head);
    sock.pipe(up).pipe(sock);
  });
  up.on('error', () => sock.destroy());
  sock.on('error', () => up.destroy());
});

setInterval(() => { if (session && Date.now() - session.last > 20000) closeSession('heartbeat timeout'); }, 1000);
server.listen(PORT, '127.0.0.1', () => log(`mock controlled program on http://127.0.0.1:${PORT} (RustDesk ID ${RID}, agent ${OC_BIN ? 'REAL ' + OC_BIN : 'fake'}${OLD ? ', 3.3.x behaviour (no tools, no DSH)' : V340 ? ', 3.4.0 behaviour (no DSH)' : ', OpenCode + DSH'}${PAIR_TOKEN ? ', DSH pair = token path' : ''}${RESUME_SINCE != null ? ', resumeSince ' + RESUME_SINCE : ''}${ADMIN ? '' : ', not admin'}, ${ARCH}${WIN10 ? ', Windows 10' : ''}${CAPTURE_OFF ? ', CaptureService disabled' : ''})`));
process.on('SIGINT', () => { stopRealOc(); process.exit(0); });
process.on('SIGTERM', () => { stopRealOc(); process.exit(0); });
void startedAt;
