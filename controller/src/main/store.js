'use strict';
// Local storage: JSON files under app.getPath('userData') (PRD 3.5 "資料存在控制端本機").
// The model API key is encrypted with Electron safeStorage (DPAPI on Windows); passwords are never stored.

const fs = require('fs');
const path = require('path');
const { DEFAULT_TEMPLATES, DEFAULT_RULES, cleanTemplates, MAX_TPL } = require('../shared/templates');
const { ACTIONS } = require('../shared/danger');

const DEFAULT_SETTINGS = () => ({
  staffName: '',
  model: { format: 'openai', baseUrl: '', model: '', vision: false, apiKeyEnc: null },
  rules: DEFAULT_RULES,
  danger: { overrides: {}, custom: [], unknownAsk: true },
  defaultAction: 'allow',
  targetVersion: null,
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
    this.customers = this._load('customers.json', {}) || {};
    if (typeof this.customers !== 'object' || Array.isArray(this.customers)) this.customers = {};
    const tpl = this._load('templates.json', null);
    this.templates = (tpl && cleanTemplates(tpl.list)) || DEFAULT_TEMPLATES.map(t => ({ ...t }));
    this.usage = (tpl && tpl.usage && typeof tpl.usage === 'object') ? tpl.usage : {};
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
    out.model = { ...d.model, ...(s.model || {}) };
    out.danger = { ...d.danger, ...(s.danger || {}) };
    if (!out.danger.overrides || typeof out.danger.overrides !== 'object') out.danger.overrides = {};
    if (!Array.isArray(out.danger.custom)) out.danger.custom = [];
    out.rustdesk = { ...d.rustdesk, ...(s.rustdesk || {}) };
    out.rustdesk.custom = { ...d.rustdesk.custom, ...((s.rustdesk && s.rustdesk.custom) || {}) };
    if (!['openai', 'anthropic'].includes(out.model.format)) out.model.format = 'openai';
    if (!['allow', 'ask'].includes(out.defaultAction)) out.defaultAction = 'allow';
    if (typeof out.rules !== 'string') out.rules = DEFAULT_RULES;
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

  // ---------- model API ----------
  // The key is decrypted once at start-up (async safeStorage) and kept in memory; only the encrypted form is on disk.
  async init() {
    this._key = '';
    const enc = this.settings.model.apiKeyEnc;
    if (!enc) return;
    try {
      if (enc.startsWith('plain:')) { this._key = Buffer.from(enc.slice(6), 'base64').toString('utf8'); return; }
      if (!this.crypto || !(await this.crypto.available())) return;
      const r = await this.crypto.decrypt(Buffer.from(enc, 'base64'));
      this._key = typeof r === 'string' ? r : (r && r.result) || '';
      if (r && r.shouldReEncrypt && this._key) { await this.setApiKey(this._key); this.saveSettings(); }
    } catch (_) {
      this._key = '';
    }
  }

  getApiKey() { return this._key || ''; }

  async setApiKey(key) {
    this._key = key || '';
    if (!key) { this.settings.model.apiKeyEnc = null; return { encrypted: true }; }
    if (this.crypto && (await this.crypto.available())) {
      this.settings.model.apiKeyEnc = Buffer.from(await this.crypto.encrypt(key)).toString('base64');
      return { encrypted: true };
    }
    // Only reachable on development machines without an OS keychain.
    this.settings.model.apiKeyEnc = 'plain:' + Buffer.from(key, 'utf8').toString('base64');
    return { encrypted: false };
  }

  modelConfigured() {
    const m = this.settings.model;
    return !!(m.baseUrl && m.model && this.getApiKey());
  }

  // Public view of settings for the renderer: never includes the key itself.
  publicSettings() {
    const s = JSON.parse(JSON.stringify(this.settings));
    const key = this.getApiKey();
    delete s.model.apiKeyEnc;
    s.model.hasKey = !!key;
    s.model.keyHint = key ? (key.length > 8 ? key.slice(0, 3) + '…' + key.slice(-4) : '已設定') : '';
    s.model.keyEncrypted = !(this.settings.model.apiKeyEnc || '').startsWith('plain:');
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

  _saveTemplates() { this._save('templates.json', { list: this.templates, usage: this.usage }); }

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
