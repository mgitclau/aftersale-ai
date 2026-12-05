'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store } = require('../src/main/store');
const { DEFAULT_TEMPLATES } = require('../src/shared/templates');
const { computeOps, startOfWeek } = require('../src/shared/ops');

// Fake safeStorage: reversible but not plain text.
const crypto = { available: async () => true, encrypt: async s => Buffer.from(s.split('').reverse().join(''), 'utf8'), decrypt: async b => ({ result: b.toString('utf8').split('').reverse().join(''), shouldReEncrypt: false }) };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'as-store-'));

test('defaults on first start', () => {
  const s = new Store(tmp(), crypto);
  assert.strictEqual(s.templates.length, 14);
  assert.deepStrictEqual(s.templates.map(t => t.title), DEFAULT_TEMPLATES.map(t => t.title));
  assert.strictEqual(s.settings.defaultAction, 'allow');
  assert.strictEqual(s.settings.danger.unknownAsk, true);
  assert.ok(s.settings.rules.includes('被控端 Agent 規則'));
  assert.strictEqual(s.modelConfigured(), false);
});

test('API key is stored encrypted and never in publicSettings', async () => {
  const dir = tmp();
  const s = new Store(dir, crypto);
  await s.init();
  s.settings.model.baseUrl = 'https://api.example.com/v1';
  s.settings.model.model = 'm1';
  await s.setApiKey('sk-secret-123456');
  s.saveSettings();
  const raw = fs.readFileSync(path.join(dir, 'settings.json'), 'utf8');
  assert.ok(!raw.includes('sk-secret-123456'));
  const s2 = new Store(dir, crypto);
  await s2.init();
  assert.strictEqual(s2.getApiKey(), 'sk-secret-123456');
  assert.ok(s2.modelConfigured());
  const pub = s2.publicSettings();
  assert.strictEqual(pub.model.apiKeyEnc, undefined);
  assert.strictEqual(pub.model.hasKey, true);
  assert.ok(!JSON.stringify(pub).includes('sk-secret-123456'));
});

test('customers persist; passwords are not part of the record', () => {
  const dir = tmp();
  const s = new Store(dir, crypto);
  s.saveCustomer({ rid: '857392614', name: '王先生', remembered: true, tags: ['VIP'], memo: 'm', records: [] });
  const s2 = new Store(dir, crypto);
  assert.strictEqual(s2.customers['857392614'].name, '王先生');
  s2.deleteCustomer('857392614');
  assert.strictEqual(new Store(dir, crypto).customers['857392614'], undefined);
});

test('templates: max 20, usage counting, cleanup of deleted ids', () => {
  const dir = tmp();
  const s = new Store(dir, crypto);
  s.useTemplate('t1'); s.useTemplate('t1'); s.useTemplate('nope');
  assert.strictEqual(s.usage.t1, 2);
  const many = s.templates.concat(Array.from({ length: 10 }, (_, i) => ({ id: 'u' + i, cat: '診斷', star: false, title: 'x' + i, text: 'y' })));
  s.saveTemplates(many);
  assert.strictEqual(s.templates.length, 20);
  s.saveTemplates(s.templates.filter(t => t.id !== 't1'));
  assert.strictEqual(s.usage.t1, undefined);
  const s2 = new Store(dir, crypto);
  assert.strictEqual(s2.templates.length, 19);
  assert.throws(() => s2.saveTemplates('bad'));
});

test('corrupt JSON is set aside instead of crashing', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'customers.json'), '{broken');
  const s = new Store(dir, crypto);
  assert.deepStrictEqual(s.customers, {});
  assert.ok(fs.readdirSync(dir).some(f => f.startsWith('customers.json.broken-')));
});

test('ops numbers from the local log', () => {
  const now = new Date(2026, 11, 9, 15, 0, 0).getTime(); // Wednesday
  const h = 3600000;
  const log = {
    connections: [
      { rid: 'a', start: now - 2 * h, end: now - 2 * h + 20 * 60000 },
      { rid: 'b', start: now - 1 * h, end: now - 1 * h + 10 * 60000 },
      { rid: 'c', start: now - 30 * h, end: now - 30 * h + 30 * 60000 },
      { rid: 'd', start: now - 10 * 60000, end: null }
    ],
    records: [{ id: '1', at: now - h, result: '已解決' }, { id: '2', at: startOfWeek(now) - h, result: '已解決' }, { id: '3', at: now, result: '處理中' }]
  };
  const o = computeOps({ log, now, connected: 1, templates: [{ id: 't1', title: 'A' }, { id: 't2', title: 'B' }], usage: { t2: 5 } });
  assert.strictEqual(o.connected, 1);
  assert.strictEqual(o.today, 3);
  assert.strictEqual(o.solvedWeek, 1);
  assert.strictEqual(o.avgMin, 20);
  assert.strictEqual(o.rank[0].title, 'B');
});
