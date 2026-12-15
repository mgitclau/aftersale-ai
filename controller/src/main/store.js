'use strict';
// Local storage: JSON files under app.getPath('userData') (PRD 3.5 "資料存在控制端本機").
// Model API keys (one per provider, 3.4.0) are encrypted with Electron safeStorage (DPAPI on Windows);
// passwords are never stored. HWiNFO zip + key file copies live in <userData>/hwinfo/ (3.4.0).

const fs = require('fs');
const path = require('path');
const { DEFAULT_TEMPLATES, DEFAULT_RULES, cleanTemplates, migrateTemplates, TEMPLATE_MIGRATIONS, MAX_TPL } = require('../shared/templates');
const { ACTIONS } = require('../shared/danger');
const P = require('../shared/providers');
const A = require('../shared/agents');
const HW = require('./hwinfo');

const DEFAULT_HWINFO = () => ({ zip: null, key: null, dest: HW.DEST_DEFAULT, cleanup: true });

const DEFAULT_SETTINGS = () => ({
  staffName: '',
  model: P.defaultModelSettings(),
  hwinfo: DEFAULT_HWINFO(),
  rules: DEFAULT_RULES,
  danger: { overrides: {}, custom: [], unknownAsk: true },
  defaultAction: 'allow',
  // 3.5.0: default agent software for new connections (spec §5.1) and the target version per agent (null = manifest
  // default; checked against the manifest in main.js). 3.4.0 had one OpenCode `targetVersion`.
  agentKind: A.DEFAULT_KIND,
  targetVersions: { opencode: null, dsh: null },
  rustdesk: { mode: 'builtin', custom: { host: '', relay: '', key: '' }, fileTransfer: true },
  uiLanguage: 'zh-Hant',
  embedMode: 'owned'
});

class Store {
  // crypto: { available(): bool, encrypt(str): Buffer, decrypt(Buffer): str }
  constructor(dir, crypto) {
    this.dir = dir;
    this.crypto = crypto || null;
    fs.mkdirSync(dir, { recursive: true });
    this.settings = this._loadSettings();
    if (this._migratedModel) {
      // 3.3.1 → 3.4.0: keep the old file once, then write the new shape.
      try { if (!fs.existsSync(this._file('settings-3.3.1.json'))) fs.copyFileSync(this._file('settings.json'), this._file('settings-3.3.1.json')); } catch (_) {}
      this.saveSettings();
    }
    this.customers = this._load('customers.json', {}) || {};
    if (typeof this.customers !== 'object' || Array.isArray(this.customers)) this.customers = {};
    const tpl = this._load('templates.json', null);
    const list = tpl && cleanTemplates(tpl.list);
    this.templates = list || DEFAULT_TEMPLATES.map(t => ({ ...t }));
    this.usage = (tpl && tpl.usage && typeof tpl.usage === 'object') ? tpl.usage : {};
    // One-time template changes for existing users (3.4.0: append t15, fix t10/t11). A fresh list already has them.
    this.tplMigrations = list ? (Array.isArray(tpl.migrations) ? tpl.migrations.filter(x => typeof x === 'string') : []) : TEMPLATE_MIGRATIONS.slice();
    if (list) {
      const m = migrateTemplates(this.templates, this.tplMigrations);
      this.templates = m.list; this.tplMigrations = m.done;
      if (m.changed) this._saveTemplates();
    }
    const log = this._load('log.json', null);
    this.log = { connections: [], records: [] };
    if (log && Array.isArray(log.connections)) this.log.connections = log.connections;
    if (log && Array.isArray(log.records)) this.log.records = log.records;
  }

  _file(name) { return path.join(this.dir, name); }

  _load(name, fallback) {
    try {
      const txt = fs.readFileSync(this._file(name), 'utf8');
      return JSON.parse(txt);
    } catch (e) {
      if (e.code !== 'ENOENT') {
        // Keep the broken file for inspection instead of silently losing it.
        try { fs.renameSync(this._file(name), this._file(name + '.broken-' + Date.now())); } catch (_) {}
      }
      return fallback;
    }
  }

  _save(name, data) {
    const file = this._file(name);
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data, null, 1), 'utf8');
    fs.renameSync(tmp, file);
  }

  _loadSettings() {
    const d = DEFAULT_SETTINGS();
    const s = this._load('settings.json', null);
    if (!s || typeof s !== 'object') return d;
    const out = { ...d, ...s };
    this._migratedModel = P.isLegacy(s.model);
    out.model = P.normalizeSettings(this._migratedModel ? P.migrateLegacy(s.model) : s.model);
    out.hwinfo = this._loadHwinfo(s.hwinfo);
    out.danger = { ...d.danger, ...(s.danger || {}) };
    if (!out.danger.overrides || typeof out.danger.overrides !== 'object') out.danger.overrides = {};
    if (!Array.isArray(out.danger.custom)) out.danger.custom = [];
    out.rustdesk = { ...d.rustdesk, ...(s.rustdesk || {}) };
    out.rustdesk.custom = { ...d.rustdesk.custom, ...((s.rustdesk && s.rustdesk.custom) || {}) };
    if (!['allow', 'ask'].includes(out.defaultAction)) out.defaultAction = 'allow';
    if (typeof out.rules !== 'string') out.rules = DEFAULT_RULES;
    // 3.4.0 → 3.5.0: no agentKind stored = DSH (the new default, also for upgrading users); the old OpenCode
    // targetVersion becomes targetVersions.opencode.
    if (!A.isKind(out.agentKind)) out.agentKind = A.DEFAULT_KIND;
    const tv = s.targetVersions && typeof s.targetVersions === 'object' ? s.targetVersions : {};
    const ver = v => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 64) : null);
    out.targetVersions = { opencode: ver(tv.opencode) || ver(s.targetVersion), dsh: ver(tv.dsh) };
    delete out.targetVersion;
    return out;
  }

  saveSettings() { this._save('settings.json', this.settings); }

  // Random, non-secret identity of this controller installation (3.2.2). Sent with /session/open so the controlled
  // side can tell "the same controller reconnecting" (replace its own session) from another staff member (409 busy).
  controllerId() {
    if (typeof this.settings.controllerId !== 'string' || !/^[0-9a-f]{32}$/.test(this.settings.controllerId)) {
      this.settings.controllerId = require('crypto').randomBytes(16).toString('hex');
      this.saveSettings();
    }
    return this.settings.controllerId;
  }

  _loadHwinfo(h) {
    const d = DEFAULT_HWINFO();
    if (!h || typeof h !== 'object') return d;
    const dest = HW.validateDest(h.dest);
    const out = { ...d, dest: dest.ok ? dest.value : d.dest, cleanup: h.cleanup !== false };
    for (const kind of ['zip', 'key']) {
      const f = h[kind];
      // Only when our copy is still there and has the recorded size.
      if (f && typeof f === 'object' && typeof f.sha256 === 'string' && /^[0-9a-f]{64}$/.test(f.sha256)) {
        try { if (fs.statSync(HW.filePath(this.hwinfoDir(), kind)).size === f.size) out[kind] = f; } catch (_) {}
      }
    }
    return out;
  }

  hwinfoDir() { return path.join(this.dir, 'hwinfo'); }

  // kind = 'zip' | 'key'; meta from hwinfo.importFile (the copy is already in hwinfoDir()).
  setHwinfoFile(kind, meta) {
    this.settings.hwinfo[kind] = meta;
    this.saveSettings();
  }

  clearHwinfoFile(kind) {
    HW.removeFile(this.hwinfoDir(), kind);
    this.settings.hwinfo[kind] = null;
    this.saveSettings();
  }

  // Local paths + metadata for an upload, or a message when something is missing.
  hwinfoFiles() {
    const h = this.settings.hwinfo;
    if (!h.zip && !h.key) return { ok: false, message: '請先到「系統設定」選擇 HWiNFO 官方 zip 和授權檔' };
    if (!h.zip) return { ok: false, message: '請先到「系統設定」選擇 HWiNFO 官方 zip' };
    if (!h.key) return { ok: false, message: '請先到「系統設定」選擇 HWiNFO 授權檔' };
    const dir = this.hwinfoDir();
    return {
      ok: true, dest: h.dest, cleanup: h.cleanup !== false,
      zip: { ...h.zip, file: HW.filePath(dir, 'zip') }, key: { ...h.key, file: HW.filePath(dir, 'key') }
    };
  }

  // ---------- model API keys (one per provider) ----------
  // Keys are decrypted once at start-up (async safeStorage) and kept in memory; only the encrypted form is on disk.
  async init() {
    this._keys = {};
    const encs = this.settings.model.keysEnc || {};
    let resave = false;
    for (const [prov, enc] of Object.entries(encs)) {
      try {
        if (enc.startsWith('plain:')) { this._keys[prov] = Buffer.from(enc.slice(6), 'base64').toString('utf8'); continue; }
        if (!this.crypto || !(await this.crypto.available())) continue;
        const r = await this.crypto.decrypt(Buffer.from(enc, 'base64'));
        const key = typeof r === 'string' ? r : (r && r.result) || '';
        if (key) this._keys[prov] = key;
        if (r && r.shouldReEncrypt && key) { await this.setApiKey(key, prov); resave = true; }
      } catch (_) { /* unreadable on this machine: treated as not set */ }
    }
    if (resave) this.saveSettings();
  }

  getApiKey(provider) {
    const p = provider || this.settings.model.provider;
    return (this._keys && this._keys[p]) || '';
  }

  async setApiKey(key, provider) {
    const p = provider || this.settings.model.provider;
    if (!this._keys) this._keys = {};
    const k = key || '';
    if (!k) { delete this._keys[p]; delete this.settings.model.keysEnc[p]; return { encrypted: true }; }
    this._keys[p] = k;
    if (this.crypto && (await this.crypto.available())) {
      this.settings.model.keysEnc[p] = Buffer.from(await this.crypto.encrypt(k)).toString('base64');
      return { encrypted: true };
    }
    // Only reachable on development machines without an OS keychain.
    this.settings.model.keysEnc[p] = 'plain:' + Buffer.from(k, 'utf8').toString('base64');
    return { encrypted: false };
  }

  modelConfigured() {
    return !!P.resolveModel(this.settings.model, this.getApiKey());
  }

  // Public view of settings for the renderer: never includes a key itself.
  publicSettings() {
    const s = JSON.parse(JSON.stringify(this.settings));
    const hint = k => (k.length > 8 ? k.slice(0, 3) + '…' + k.slice(-4) : '已設定');
    s.model.keys = {};
    for (const p of P.PROVIDERS) {
      const key = this.getApiKey(p.id);
      if (key) s.model.keys[p.id] = { hasKey: true, hint: hint(key), encrypted: !(this.settings.model.keysEnc[p.id] || '').startsWith('plain:') };
    }
    delete s.model.keysEnc;
    s.model.hasKey = !!this.getApiKey();
    s.model.configured = this.modelConfigured();
    return s;
  }

  // ---------- customers ----------
  // Only remembered customers are persisted. Shape:
  // { rid, name, device, tags[], memo, records[{id,date,title,result,by,detail,at}], lastSeen, lastStatus, issue }
  saveCustomer(c) {
    if (!c || !c.rid) return;
    this.customers[c.rid] = c;
    this._save('customers.json', this.customers);
  }

  deleteCustomer(rid) {
    delete this.customers[rid];
    this._save('customers.json', this.customers);
  }

  // ---------- templates ----------
  saveTemplates(list) {
    const clean = cleanTemplates(list);
    if (!clean) throw new Error('bad templates');
    this.templates = clean.slice(0, MAX_TPL);
    // Drop usage counters of deleted templates.
    const ids = new Set(this.templates.map(t => t.id));
    for (const k of Object.keys(this.usage)) if (!ids.has(k)) delete this.usage[k];
    this._saveTemplates();
    return this.templates;
  }

  useTemplate(id) {
    if (!this.templates.some(t => t.id === id)) return 0;
    this.usage[id] = (this.usage[id] || 0) + 1;
    this._saveTemplates();
    return this.usage[id];
  }

  _saveTemplates() { this._save('templates.json', { list: this.templates, usage: this.usage, migrations: this.tplMigrations }); }

  // ---------- operations log (for 運營管理) ----------
  logConnectionStart(rid) {
    const entry = { id: 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), rid, start: Date.now(), end: null };
    this.log.connections.push(entry);
    this._trimLog();
    this._save('log.json', this.log);
    return entry.id;
  }

  logConnectionEnd(id) {
    const e = this.log.connections.find(x => x.id === id);
    if (!e || e.end) return;
    e.end = Date.now();
    this._save('log.json', this.log);
  }

  logRecord(rec) {
    // Upsert by record id so editing "today's" record does not double count.
    const i = this.log.records.findIndex(r => r.id === rec.id);
    const row = { id: rec.id, at: rec.at || Date.now(), result: rec.result };
    if (i >= 0) this.log.records[i] = row; else this.log.records.push(row);
    this._trimLog();
    this._save('log.json', this.log);
  }

  _trimLog() {
    const cutoff = Date.now() - 400 * 24 * 3600 * 1000;
    this.log.connections = this.log.connections.filter(c => c.start >= cutoff).slice(-5000);
    this.log.records = this.log.records.filter(r => r.at >= cutoff).slice(-5000);
  }
}

function validAction(a) { return ACTIONS.includes(a); }

module.exports = { Store, DEFAULT_SETTINGS, validAction };
