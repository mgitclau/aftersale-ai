'use strict';
// 售後 AI 控制中心 — Electron main process.

const path = require('path');
const fs = require('fs');
const { app, BrowserWindow, ipcMain, Menu, clipboard, dialog, safeStorage, screen, shell } = require('electron');

// ASCII user data folder (the product name is Chinese) — must be set before 'ready'.
app.setPath('userData', process.env.AS_USER_DATA || path.join(app.getPath('appData'), 'AfterSaleController'));
app.setAppUserModelId('com.aftersale.controller');
// Traditional Chinese everywhere (also makes the embedded OpenCode UI pick 繁體中文 instead of the OS language;
// DSH has no Traditional pack and shows Simplified Chinese — decided for 3.5.0).
app.commandLine.appendSwitch('lang', 'zh-TW');

const { Store } = require('./store');
const { Connection } = require('./connection');
const { blankCustomer, connectWithCustomer } = require('./customers');
const { RustDeskManager, findExe } = require('./rustdesk/manager');
const w32 = require('./rustdesk/win32');
const { testModel } = require('./net');
const { fetchModelList } = require('./models');
const HW = require('./hwinfo');
const { buildAgentConfig } = require('./agentconfig');
const P = require('../shared/providers');
const A = require('../shared/agents');
const danger = require('../shared/danger');
const ids = require('../shared/ids');
const { CATS, MAX_TPL } = require('../shared/templates');
const { computeOps } = require('../shared/ops');

const ROOT = path.join(__dirname, '..', '..');
let win = null;
let store = null;
let manifest = null;
let rustdesk = null;
let direct = null; // dev mode: rid → port of a mock controlled server
const conns = new Map(); // rid → Connection
const transient = new Map(); // customers that are not remembered (memory only)
let lastLayout = null;
let bigRestore = null;
let quitting = false;
let leftovers = Promise.resolve(); // start-up cleanup of RustDesk windows a crashed controller left behind (N-1)

// ---------- logging (no passwords / keys ever reach this) ----------
let logFile = null;
function log(msg) {
  const line = `${new Date().toISOString()} ${msg}\n`;
  if (!app.isPackaged) process.stdout.write(line);
  try {
    if (!logFile) { fs.mkdirSync(path.join(app.getPath('userData'), 'logs'), { recursive: true }); logFile = path.join(app.getPath('userData'), 'logs', 'main.log'); }
    try { if (fs.statSync(logFile).size > 2 * 1024 * 1024) fs.renameSync(logFile, logFile + '.1'); } catch (_) {}
    fs.appendFileSync(logFile, line);
  } catch (_) {}
}

function loadManifest() {
  const candidates = [path.join(process.resourcesPath || '', 'manifest.json'), path.join(ROOT, 'vendor', 'manifest.json'), path.join(ROOT, '..', 'components', 'manifest.json')];
  for (const f of candidates) {
    try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) {}
  }
  return { opencode: { default: '2.4.3', versions: { '2.4.3': {} } }, dsh: { default: '0.3.0-rc.2', versions: { '0.3.0-rc.2': {} } }, rustdesk: { version: '1.5.3' }, windowsMcp: { version: '0.9.1' }, rustdeskServer: { host: '', relay: '', key: '' } };
}

// Versions of one agent kind in the built-in manifest (opencode | dsh, spec 3.5.0 §2.2). The DSH entry is listed even
// while its bundle is a placeholder (sha256 TBD): the controlled side reports that, the controller only picks versions.
function manifestEntry(kind) { const m = manifest[kind === 'dsh' ? 'dsh' : 'opencode']; return m && typeof m === 'object' && m.versions && typeof m.versions === 'object' ? m : null; }
function versions(kind) {
  const m = manifestEntry(kind);
  return m ? Object.keys(m.versions).filter(v => !v.startsWith('_')).sort(A.cmpVer) : [];
}
// Target version of one agent kind: the staff's choice if the manifest has it, else the manifest default (§5.1).
function targetVersion(kind) {
  const k = kind === 'dsh' ? 'dsh' : 'opencode';
  const list = versions(k);
  const v = store.settings.targetVersions && store.settings.targetVersions[k];
  if (v && list.includes(v)) return v;
  const m = manifestEntry(k);
  return (m && list.includes(m.default) ? m.default : list.slice(-1)[0]) || null;
}
function targetVersions() { return { opencode: targetVersion('opencode'), dsh: targetVersion('dsh') }; }
function manifestDefault(kind) { const m = manifestEntry(kind); return (m && versions(kind).includes(m.default) && m.default) || versions(kind).slice(-1)[0] || null; }

function serverConfig() {
  const r = store.settings.rustdesk;
  if (r.mode === 'custom' && r.custom.host && r.custom.key) return { host: r.custom.host, relay: r.custom.relay || r.custom.host, key: r.custom.key };
  return manifest.rustdeskServer;
}

function staffName() { return (store.settings.staffName || '').trim() || '客服'; }

// AgentConfig for one tab: its own agent kind (fixed at connect) and that kind's target version (§5.2).
function agentConfig(kind) {
  const k = kind === 'dsh' ? 'dsh' : 'opencode';
  return buildAgentConfig({ settings: store.settings, apiKey: store.getApiKey(), agent: k, targetVersion: targetVersion(k) });
}

// ---------- customers ----------
function getCustomer(rid) {
  return store.customers[rid] || transient.get(rid) || null;
}
function putCustomer(c) {
  if (c.remembered) { transient.delete(c.rid); store.saveCustomer(c); }
  else { if (store.customers[c.rid]) store.deleteCustomer(c.rid); transient.set(c.rid, c); }
  send('customer', c);
  return c;
}
function allCustomers() {
  return Object.values(store.customers).concat(Array.from(transient.values()));
}

function send(ch, data) {
  if (win && !win.isDestroyed()) win.webContents.send(ch, data);
}
function toast(text) { send('toast', { text }); }

// ---------- geometry ----------
function parentHwnd() { return w32.hwndFromBuffer(win.getNativeWindowHandle()); }
function toPhysical(css) {
  const zoom = win.webContents.getZoomFactor() || 1;
  const scale = w32.available() ? w32.dpiScale(parentHwnd()) : 1;
  const k = zoom * scale;
  return { x: Math.round(css.x * k), y: Math.round(css.y * k), width: Math.round(css.width * k), height: Math.round(css.height * k) };
}
function cssToDip(r) {
  if (!r) return null;
  const zoom = win.webContents.getZoomFactor() || 1;
  return { x: Math.round(r.x * zoom), y: Math.round(r.y * zoom), width: Math.max(0, Math.round(r.width * zoom)), height: Math.max(0, Math.round(r.height * zoom)) };
}
function relayout() {
  if (!win || win.isDestroyed()) return;
  const l = lastLayout ? { ...lastLayout, agentRect: cssToDip(lastLayout.agentRect), zoom: win.webContents.getZoomFactor() || 1 } : null;
  if (l && (win.isMinimized() || !win.isVisible())) l.overlay = true;
  for (const c of conns.values()) {
    try { c.applyLayout(l); } catch (e) { log('layout: ' + e.message); }
  }
}

// ---------- connections ----------
function ctxFor() {
  return {
    app, store, rustdesk: direct ? null : rustdesk, direct, win, log,
    controllerVersion: app.getVersion(),
    controllerId: () => store.controllerId(),
    leftovers: () => leftovers,
    staffName, agentConfig, serverConfig, targetVersion,
    agentKind: () => store.settings.agentKind,
    hwinfoFiles: () => store.hwinfoFiles(),
    embedMode: () => process.env.AS_EMBED_MODE || (store.settings.embedMode === 'separate' ? 'separate' : 'owned'),
    parentHwnd, toPhysical, relayout,
    hwndInUse: (hwnd, self) => Array.from(conns.values()).some(c => c !== self && c.remote && c.remote.hwnd === hwnd),
    usedPorts: () => Array.from(conns.values()).map(c => c.port).filter(Boolean),
    holdOthers: (self, ms) => { for (const c of conns.values()) if (c !== self && c.state === 'connected') c.holdLoss(ms); },
    otherTunnels: self => Array.from(conns.values()).filter(c => c !== self && c.state === 'connected' && !direct).map(c => ({ id: c.rid, password: c.password })),
    contextMenu,
    onStatus: conn => updateCustomerFromStatus(conn),
    onPending: conn => {
      if (!lastLayout || lastLayout.activeRid !== conn.rid || lastLayout.page !== 'work') {
        const cu = getCustomer(conn.rid);
        // DSH also waits for questions (Computer Use consent cards are questions), not only for commands
        toast(`${(cu && cu.name) || conn.name || ids.fmtId(conn.rid)} 的 Agent 在等你確認${conn.kind === 'dsh' ? '' : '一個命令'}`);
      }
    }
  };
}

const statusSaveAt = new Map();
function updateCustomerFromStatus(conn) {
  const c = getCustomer(conn.rid);
  if (!c || !conn.status) return;
  const st = conn.status;
  const sys = st.system || {};
  c.lastSeen = Date.now();
  if (!c.device && sys.machineName) c.device = sys.machineName;
  c.lastStatus = {
    at: Date.now(), os: sys.os || null, machineName: sys.machineName || null,
    cpu: sys.cpu ? { name: sys.cpu.name } : null, gpus: (sys.gpus || []).map(g => ({ name: g.name })),
    memory: sys.memory ? { totalMB: sys.memory.totalMB } : null, disks: sys.disks || [],
    restorePoint: st.restorePoint || null, opencode: A.installedVersion(st, 'opencode'),
    // 3.5.0: the tab's agent and its installed version (電腦狀態 → AI 組件 while offline)
    agent: conn.kind ? { kind: conn.kind, version: A.installedVersion(st, conn.kind) } : null,
    // 3.4.0: what is left on the customer PC after 斷開 (電腦狀態 → HWiNFO strip while offline)
    hwinfo: st.tools && st.tools.hwinfo ? pickHw(st.tools.hwinfo) : null
  };
  const last = statusSaveAt.get(c.rid) || 0;
  if (Date.now() - last > 60000) { statusSaveAt.set(c.rid, Date.now()); putCustomer(c); }
}

function pickHw(h) {
  return { state: h.state || 'none', cleanup: h.cleanup !== false, dir: h.dir || null, exe: h.exe || null, version: h.version || null, at: h.at || null };
}

function hookConn(conn) {
  conn.on('changed', snap => {
    send('conn', snap);
    if ((snap.state === 'closed' || snap.state === 'lost' || snap.state === 'failed')) {
      // Only when we actually reached the customer's program: a cancelled attempt does not count as 最近連線.
      const c = getCustomer(conn.rid);
      if (c && snap.state !== 'failed' && conn.info) { c.lastSeen = Date.now(); putCustomer(c); }
    }
  });
}

async function startConnection({ rid, password, name, remember }) {
  rid = ids.normId(rid);
  password = ids.normPassword(password);
  if (!ids.isValidId(rid)) return { ok: false, message: ids.MSG.badId };
  if (!ids.isValidPassword(password)) return { ok: false, message: ids.MSG.badPassword };
  const existing = conns.get(rid);
  if (existing && (existing.state === 'connected' || existing.state === 'connecting')) return { ok: false, message: '這台電腦已經在連線中' };
  if (existing) conns.delete(rid);
  // The typed name and 記住這台電腦 are committed only after the connection succeeded (3.2.3, customers.js).
  let conn = null;
  const { ok } = await connectWithCustomer({ get: getCustomer, put: putCustomer }, rid, { name, remember }, async displayName => {
    conn = new Connection(ctxFor(), { rid, password, name: displayName });
    conns.set(rid, conn);
    hookConn(conn);
    send('conn', conn.snapshot());
    const ok = await conn.connect();
    return { ok, machineName: conn.info && conn.info.machineName };
  });
  if (ok) relayout();
  return conn.result(ok);
}

async function disconnectAll() {
  await Promise.all(Array.from(conns.values()).filter(c => c.state === 'connected' || c.state === 'connecting').map(c => c.disconnect().catch(() => {})));
}

// ---------- menus ----------
function contextMenu(wc, params) {
  const items = [];
  if (params.isEditable) items.push({ role: 'cut', label: '剪下' }, { role: 'copy', label: '複製' }, { role: 'paste', label: '貼上' }, { type: 'separator' }, { role: 'selectAll', label: '全選' });
  else if (params.selectionText) items.push({ role: 'copy', label: '複製' });
  if (items.length) Menu.buildFromTemplate(items).popup({ window: BrowserWindow.fromWebContents(wc) || win });
}

// ---------- window ----------
// The Demo v5 layout needs ~1200×700 CSS px. On smaller screens (e.g. the 800×600 test VM, 1366×768 laptops)
// scale the page instead of letting the window grow past the screen. Native views follow the zoom.
function fitZoom() {
  if (!win || win.isDestroyed()) return;
  const wa = screen.getDisplayMatching(win.getBounds()).workAreaSize;
  const z = Math.max(0.6, Math.min(1, (wa.width - 16) / 1220, (wa.height - 40) / 720));
  win.setMinimumSize(Math.round(1200 * z), Math.round(700 * z));
  if (Math.abs(win.webContents.getZoomFactor() - z) > 0.01) win.webContents.setZoomFactor(z);
}

function createWindow() {
  win = new BrowserWindow({
    width: 1440, height: 900, minWidth: 720, minHeight: 480, show: false,
    title: '售後 AI 控制中心', backgroundColor: '#0c111b',
    icon: path.join(ROOT, 'assets', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, '..', 'preload', 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false }
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.once('ready-to-show', () => { fitZoom(); win.maximize(); win.show(); });
  win.webContents.on('did-finish-load', () => fitZoom());
  screen.on('display-metrics-changed', () => { fitZoom(); relayout(); });
  win.on('moved', () => fitZoom());
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:\/\//i.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', e => e.preventDefault());
  win.webContents.on('context-menu', (e, p) => contextMenu(win.webContents, p));
  win.webContents.on('before-input-event', (e, input) => {
    // Keep page zoom at 100 %: native views are positioned from CSS pixels.
    if ((input.control || input.meta) && ['+', '-', '=', '0'].includes(input.key) && input.type === 'keyDown') e.preventDefault();
  });
  for (const ev of ['resize', 'move', 'moved', 'maximize', 'unmaximize', 'restore', 'enter-full-screen', 'leave-full-screen']) win.on(ev, () => relayout());
  win.on('minimize', () => relayout());
  win.on('close', async e => {
    if (quitting) return;
    const live = Array.from(conns.values()).filter(c => c.state === 'connected' || c.state === 'connecting');
    if (!live.length) { quitting = true; if (rustdesk) rustdesk.detachAll(); return; }
    e.preventDefault();
    const r = await dialog.showMessageBox(win, {
      type: 'warning', buttons: ['斷開並關閉', '取消'], defaultId: 1, cancelId: 1, title: '關閉控制中心',
      message: `還有 ${live.length} 台電腦在連線中`, detail: '關閉會斷開全部連線，客戶電腦上的 Agent 也會停止，模型 API 設定會被刪除。'
    });
    if (r.response !== 0) return;
    quitting = true;
    await Promise.race([disconnectAll(), new Promise(res => setTimeout(res, 6000))]);
    if (rustdesk) rustdesk.detachAll();
    win.close();
  });
  win.on('closed', () => { win = null; });
}

// ---------- IPC ----------
function publicState() {
  return {
    version: app.getVersion(), platform: process.platform, arch: process.arch,
    devDirect: !!direct, rustdeskOk: !!(rustdesk && rustdesk.available()),
    settings: store.publicSettings(),
    manifest: {
      agents: { opencode: { versions: versions('opencode'), default: manifestDefault('opencode') }, dsh: { versions: versions('dsh'), default: manifestDefault('dsh') } },
      server: manifest.rustdeskServer, rustdesk: manifest.rustdesk && manifest.rustdesk.version, windowsMcp: manifest.windowsMcp && manifest.windowsMcp.version
    },
    targetVersions: targetVersions(),
    customers: allCustomers(),
    templates: store.templates, usage: store.usage, cats: CATS, maxTemplates: MAX_TPL,
    danger: { entries: danger.ENTRIES, unknown: danger.UNKNOWN_ASK },
    providers: P.publicProviders(), stressTools: manifest.stressTools ? { version: manifest.stressTools.version || null } : null,
    conns: Array.from(conns.values()).map(c => c.snapshot())
  };
}

function connOf(rid) { return conns.get(ids.normId(rid)); }

function registerIpc() {
  ipcMain.handle('init', () => publicState());

  ipcMain.handle('settings:save', (e, patch) => {
    const s = store.settings;
    const p = patch || {};
    if (typeof p.staffName === 'string') s.staffName = p.staffName.trim().slice(0, 24);
    if (typeof p.rules === 'string') s.rules = p.rules.slice(0, 20000);
    if (p.danger) {
      if (p.danger.overrides && typeof p.danger.overrides === 'object') {
        const o = {};
        for (const [k, v] of Object.entries(p.danger.overrides)) if (danger.ACTIONS.includes(v)) o[k] = v;
        s.danger.overrides = o;
      }
      if (Array.isArray(p.danger.custom)) s.danger.custom = p.danger.custom.filter(x => x && typeof x.pattern === 'string' && x.pattern.trim())
        .slice(0, 200).map(x => ({ id: String(x.id || 'c' + Date.now()), pattern: x.pattern.trim().slice(0, 300), action: danger.ACTIONS.includes(x.action) ? x.action : 'ask', note: String(x.note || '').slice(0, 200) }));
      if (typeof p.danger.unknownAsk === 'boolean') s.danger.unknownAsk = p.danger.unknownAsk;
    }
    if (p.defaultAction === 'allow' || p.defaultAction === 'ask') s.defaultAction = p.defaultAction;
    // 3.5.0 (spec §5.1): default agent for new connections; target version per agent (must be in the manifest).
    // Connected tabs keep their agent until they reconnect.
    if (A.isKind(p.agentKind)) s.agentKind = p.agentKind;
    if (p.targetVersions && typeof p.targetVersions === 'object') {
      for (const k of A.KINDS) if (typeof p.targetVersions[k] === 'string' && versions(k).includes(p.targetVersions[k])) s.targetVersions[k] = p.targetVersions[k];
    }
    if (p.rustdesk) {
      if (p.rustdesk.mode === 'builtin' || p.rustdesk.mode === 'custom') s.rustdesk.mode = p.rustdesk.mode;
      if (p.rustdesk.custom) for (const k of ['host', 'relay', 'key']) if (typeof p.rustdesk.custom[k] === 'string') s.rustdesk.custom[k] = p.rustdesk.custom[k].trim().slice(0, 200);
      if (typeof p.rustdesk.fileTransfer === 'boolean') s.rustdesk.fileTransfer = p.rustdesk.fileTransfer;
    }
    if (typeof p.uiLanguage === 'string') s.uiLanguage = p.uiLanguage;
    if (['owned', 'separate'].includes(p.embedMode)) s.embedMode = p.embedMode;
    store.saveSettings();
    const pub = store.publicSettings();
    send('settings', { settings: pub, targetVersions: targetVersions() });
    return { ok: true, settings: pub, targetVersions: targetVersions() };
  });

  // 系統設定 → Agent 與模型 (spec 3.4.0 §2.1). d = { provider, region, model, custom, keys: { <provider>: typed key } }
  ipcMain.handle('model:save', async (e, d) => {
    const c = P.cleanDraft(d);
    if (!c.ok) return { ok: false, message: c.message };
    const v = c.value;
    const typed = {};
    if (d && d.keys && typeof d.keys === 'object') {
      for (const [prov, k] of Object.entries(d.keys)) if (P.providerOf(prov) && typeof k === 'string' && k.trim()) typed[prov] = k.trim().slice(0, 1000);
    }
    if (!typed[v.provider] && !store.getApiKey(v.provider)) return { ok: false, message: '請先貼上金鑰' };
    if (v.custom) {
      if (!/^https?:\/\//i.test(v.custom.baseUrl)) return { ok: false, message: 'API 地址要以 http:// 或 https:// 開頭' };
      if (!v.custom.model) return { ok: false, message: '請填模型名稱' };
    }
    const m = store.settings.model;
    m.provider = v.provider;
    if (v.custom) m.custom = v.custom;
    else { m.region = v.region; m.model = v.model; }
    let encrypted = true;
    for (const [prov, k] of Object.entries(typed)) { const r = await store.setApiKey(k, prov); if (!r.encrypted) encrypted = false; }
    store.saveSettings();
    const cfg = agentConfig();
    log(`model saved: ${v.provider}${v.region ? '/' + v.region : ''} ${cfg ? cfg.model.model : '(incomplete)'}`);
    let pushed = 0;
    if (store.modelConfigured()) {
      for (const cn of conns.values()) if (cn.state === 'connected') { await cn.pushConfig(); if (!cn.configError) pushed++; }
    }
    const pub = store.publicSettings();
    send('settings', { settings: pub, targetVersions: targetVersions() });
    return { ok: true, pushed, encrypted, configured: store.modelConfigured(), settings: pub };
  });

  // 測試連線 with the resolved config of the draft (the typed key, else the stored key of that provider).
  ipcMain.handle('model:test', async (e, d) => {
    const c = P.cleanDraft(d);
    if (!c.ok) return { ok: false, message: c.message };
    const v = c.value;
    const key = (d && typeof d.apiKey === 'string' && d.apiKey.trim()) || store.getApiKey(v.provider);
    if (!key) return { ok: false, message: '請先貼上金鑰' };
    const m = store.settings.model;
    const cfg = P.resolveModel({ ...m, provider: v.provider, region: v.region || m.region, model: v.model || m.model, custom: v.custom || m.custom }, key);
    if (!cfg) return { ok: false, message: v.custom ? '請先填 API 地址和模型名稱' : '設定不完整' };
    const r = await testModel(cfg);
    log(`model test ${v.provider} ${cfg.format} ${String(cfg.baseUrl).replace(/[?#].*$/, '')} ${cfg.model} → ${r.ok ? 'ok' : 'fail ' + (r.status || '')}`);
    return r;
  });

  // 取得模型清單 (main process: the key never goes to the renderer). Cached per provider + region.
  ipcMain.handle('model:list', async (e, d) => {
    const p = P.providerOf(d && d.provider);
    if (!P.isPreset(p)) return { ok: false, message: '自訂廠商沒有模型清單' };
    const r = P.regionOf(p, d.region);
    const key = (typeof d.apiKey === 'string' && d.apiKey.trim()) || store.getApiKey(p.id);
    const res = await fetchModelList(p.id, r.id, key);
    log(`model list ${p.id}/${r.id} → ${res.ok ? (res.builtin ? 'built-in' : res.models.length + ' models') : 'fail ' + (res.status || '')}`);
    if (res.ok && !res.builtin) {
      store.settings.model.lists[P.listKey(p.id, r.id)] = { models: res.models, at: Date.now(), note: res.note, parser: res.parser };
      store.saveSettings();
    }
    const pub = store.publicSettings();
    if (res.ok && !res.builtin) send('settings', { settings: pub, targetVersions: targetVersions() });
    return { ...res, settings: pub };
  });

  // ---------- 硬體檢測工具（HWiNFO） (spec 3.4.0 §3.1) ----------
  ipcMain.handle('hwinfo:pick', async (e, kind) => {
    if (kind !== 'zip' && kind !== 'key') return { ok: false };
    const r = await dialog.showOpenDialog(win, {
      title: kind === 'zip' ? '選擇 HWiNFO 官方免安裝 zip' : '選擇 HWiNFO 授權檔（Key）',
      properties: ['openFile'],
      filters: kind === 'zip' ? [{ name: 'HWiNFO 官方免安裝 zip', extensions: ['zip'] }] : [{ name: '所有檔案', extensions: ['*'] }]
    });
    if (r.canceled || !r.filePaths || !r.filePaths[0]) return { ok: false, cancelled: true };
    const imp = await HW.importFile(kind, r.filePaths[0], store.hwinfoDir());
    if (!imp.ok) return { ok: false, message: imp.message };
    store.setHwinfoFile(kind, imp.meta);
    log(kind === 'zip' ? `hwinfo zip: ${imp.meta.name} ${imp.meta.size} bytes, ${imp.meta.exes.join('+')}` : `hwinfo key file set (${imp.meta.size} bytes)`);
    const pub = store.publicSettings();
    send('settings', { settings: pub, targetVersions: targetVersions() });
    return { ok: true, meta: { name: imp.meta.name }, settings: pub };
  });

  ipcMain.handle('hwinfo:clear', (e, kind) => {
    if (kind !== 'zip' && kind !== 'key') return { ok: false };
    store.clearHwinfoFile(kind);
    const pub = store.publicSettings();
    send('settings', { settings: pub, targetVersions: targetVersions() });
    return { ok: true, settings: pub };
  });

  ipcMain.handle('hwinfo:save', (e, p) => {
    const h = store.settings.hwinfo;
    const x = p || {};
    if (typeof x.dest === 'string') {
      const v = HW.validateDest(x.dest);
      if (!v.ok) return { ok: false, message: v.message, settings: store.publicSettings() };
      h.dest = v.value;
    }
    if (typeof x.cleanup === 'boolean') h.cleanup = x.cleanup;
    store.saveSettings();
    const pub = store.publicSettings();
    send('settings', { settings: pub, targetVersions: targetVersions() });
    return { ok: true, settings: pub };
  });

  ipcMain.handle('customer:update', (e, { rid, patch, remember }) => {
    rid = ids.normId(rid);
    const c = getCustomer(rid) || blankCustomer(rid);
    const p = patch || {};
    if (typeof p.name === 'string') c.name = p.name.trim().slice(0, 40);
    if (typeof p.device === 'string') c.device = p.device.trim().slice(0, 60);
    if (Array.isArray(p.tags)) c.tags = p.tags.filter(t => typeof t === 'string' && t.trim()).map(t => t.trim().slice(0, 12)).slice(0, 30);
    if (typeof p.memo === 'string') c.memo = p.memo.slice(0, 5000);
    if (typeof p.issue === 'string') c.issue = p.issue.slice(0, 100);
    if (p.record && typeof p.record === 'object') {
      const r = p.record;
      const rec = {
        id: String(r.id || 'r' + Date.now().toString(36)), date: String(r.date || ''), at: Number(r.at) || Date.now(),
        title: String(r.title || '').slice(0, 100), result: ['處理中', '已解決', '待觀察', '轉人工'].includes(r.result) ? r.result : '處理中',
        by: String(r.by || staffName()).slice(0, 40), detail: String(r.detail || '').slice(0, 10000)
      };
      const i = c.records.findIndex(x => x.id === rec.id);
      if (i >= 0) c.records[i] = rec; else c.records.unshift(rec);
      c.issue = rec.title;
      store.logRecord(rec);
    }
    if (p.deleteRecord) c.records = c.records.filter(x => x.id !== p.deleteRecord);
    if (typeof remember === 'boolean') c.remembered = remember;
    return putCustomer(c);
  });

  ipcMain.handle('customer:delete', (e, rid) => {
    rid = ids.normId(rid);
    if (store.customers[rid]) store.deleteCustomer(rid);
    transient.delete(rid);
    return { ok: true };
  });

  ipcMain.handle('templates:save', (e, list) => {
    try { return { ok: true, templates: store.saveTemplates(list), usage: store.usage }; } catch (err) { return { ok: false, message: err.message }; }
  });

  ipcMain.handle('templates:use', (e, id) => {
    const t = store.templates.find(x => x.id === id);
    if (!t) return { ok: false };
    clipboard.writeText(t.text);
    const n = store.useTemplate(id);
    return { ok: true, count: n, usage: store.usage };
  });

  ipcMain.handle('clipboard:write', (e, text) => { clipboard.writeText(String(text || '')); return { ok: true }; });

  ipcMain.handle('conn:connect', (e, args) => startConnection(args || {}));
  ipcMain.handle('conn:cancel', async (e, rid) => { const c = connOf(rid); if (c) await c.disconnect(); return { ok: true }; });
  ipcMain.handle('conn:disconnect', async (e, rid) => {
    const c = connOf(rid);
    if (!c) return { ok: true };
    await c.disconnect();
    conns.delete(c.rid);
    send('conn', { ...c.snapshot(), removed: true });
    return { ok: true };
  });
  ipcMain.handle('conn:reconnect', async (e, rid) => {
    const c = connOf(rid);
    if (!c || !c.password) return { ok: false, needPassword: true };
    const cu = getCustomer(c.rid);
    return startConnection({ rid: c.rid, password: c.password, name: c.name, remember: !!(cu && cu.remembered) });
  });
  ipcMain.handle('conn:fileTransfer', (e, rid) => { const c = connOf(rid); return c ? c.fileTransfer() : { ok: false }; });
  ipcMain.handle('conn:remote', async (e, { rid, kind }) => {
    const c = connOf(rid);
    if (!c) return { ok: false };
    if (kind === 'reopen') { await c.reopenRemote(); return { ok: true }; }
    if (kind === 'focus') { c.focusRemote(); return { ok: true }; }
    if (kind === 'show' && c.remote.hwnd && rustdesk) { w32.show(c.remote.hwnd, w32.C.SW_RESTORE); c.focusRemote(); return { ok: true }; }
    return { ok: false };
  });
  ipcMain.handle('conn:agent', (e, { rid, kind }) => { const c = connOf(rid); return c ? c.agentAction(kind) : { ok: false }; });
  ipcMain.handle('conn:hwinfo', (e, { rid, kind }) => {
    const c = connOf(rid);
    if (!c) return { ok: false, message: '未連線' };
    return kind === 'cancel' ? c.cancelHwinfo() : c.sendHwinfo();
  });
  ipcMain.handle('conn:view', async (e, { rid, kind }) => {
    const c = connOf(rid);
    if (!c) return { ok: false };
    if (kind === 'reload') { c.reloadView(); return { ok: true }; }
    if (kind === 'popout') { c.popout(); return { ok: true }; }
    if (kind === 'interrupt') return c.interruptAgent();
    return { ok: false };
  });
  ipcMain.handle('conn:applyConfig', async () => {
    let n = 0;
    for (const c of conns.values()) if (c.state === 'connected') { await c.pushConfig(); if (!c.configError && !c.noApi) n++; }
    return { ok: true, pushed: n };
  });

  ipcMain.handle('win:big', (e, on) => {
    if (!win) return { ok: false };
    if (on) { if (!win.isMaximized() && !win.isFullScreen()) { bigRestore = true; win.maximize(); } }
    else if (bigRestore) { bigRestore = null; win.unmaximize(); }
    return { ok: true };
  });

  ipcMain.handle('ops', () => computeOps({ log: store.log, connected: Array.from(conns.values()).filter(c => c.state === 'connected').length, templates: store.templates, usage: store.usage }));

  ipcMain.handle('danger:test', (e, cmd) => {
    const d = store.settings.danger;
    const rules = danger.buildDangerRules({ overrides: d.overrides, custom: d.custom, unknownAsk: d.unknownAsk });
    let hit = null;
    for (const r of rules) if (danger.wildcardMatch(r.pattern, cmd)) hit = r;
    return { action: hit ? hit.action : store.settings.defaultAction, pattern: hit ? hit.pattern : null };
  });

  ipcMain.handle('app:quit', () => { if (win) win.close(); });

  ipcMain.on('layout', (e, state) => { lastLayout = state; relayout(); });
}

// ---------- startup ----------
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  app.whenReady().then(async () => {
    manifest = loadManifest();
    store = new Store(app.getPath('userData'), {
      available: () => safeStorage.isAsyncEncryptionAvailable(),
      encrypt: s => safeStorage.encryptStringAsync(s),
      decrypt: b => safeStorage.decryptStringAsync(b)
    });
    await store.init();
    const exe = findExe(process.resourcesPath, path.join(ROOT, 'vendor', 'rustdesk', process.arch));
    rustdesk = new RustDeskManager({ exePath: exe, log });
    if (process.env.AS_DEV_DIRECT || !rustdesk.available()) {
      const map = {};
      for (const part of String(process.env.AS_DEV_PEERS || '').split(',')) {
        const [k, v] = part.split('=');
        if (k && v) map[ids.normId(k)] = Number(v);
      }
      const def = Number(process.env.AS_DEV_PORT || 47321);
      direct = rid => map[rid] || def;
      log('dev direct mode (no RustDesk): default port ' + def);
    }
    log(`start v${app.getVersion()} ${process.platform}/${process.arch} rustdesk=${exe || 'missing'} agent=${store.settings.agentKind} opencode=${targetVersion('opencode')} dsh=${targetVersion('dsh')}`);
    // N-1: a controller that crashed or was killed leaves its RustDesk windows behind, still connected to the customer
    // (the remote window floats on the desktop, the hidden tunnel keeps its port). Nothing in this new process owns
    // them yet, so every "AS-" RustDesk window is a leftover: close it. The customer side then shows 等待連線 and the
    // staff reconnects with the same password; the first connect waits for this.
    if (!direct) {
      leftovers = rustdesk.closeLeftovers({ id: null })
        .then(n => { if (n) log(`closed ${n} leftover RustDesk window(s)`); })
        .catch(e => log('leftover cleanup: ' + e.message));
    }
    if (process.platform === 'darwin') {
      Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'viewMenu' }, { role: 'windowMenu' }]));
    } else {
      Menu.setApplicationMenu(null);
    }
    registerIpc();
    createWindow();
    setInterval(() => relayout(), 1500); // keeper: RustDesk sometimes moves/re-shows its window
  });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', () => { quitting = true; if (rustdesk) rustdesk.detachAll(); });
}
