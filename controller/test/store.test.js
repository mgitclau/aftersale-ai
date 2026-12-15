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
  assert.strictEqual(s.templates.length, 15);
  assert.strictEqual(s.templates[14].id, 't15');
  assert.deepStrictEqual([s.settings.model.provider, s.settings.model.region, s.settings.model.model], ['deepseek', 'global', 'deepseek-flash']);
  assert.deepStrictEqual(s.settings.hwinfo, { zip: null, key: null, dest: '%LOCALAPPDATA%\\AfterSale\\tools\\HWiNFO', cleanup: true });
  assert.deepStrictEqual(s.templates.map(t => t.title), DEFAULT_TEMPLATES.map(t => t.title));
  assert.strictEqual(s.settings.defaultAction, 'allow');
  assert.strictEqual(s.settings.danger.unknownAsk, true);
  assert.ok(s.settings.rules.includes('被控端 Agent 規則'));
  assert.strictEqual(s.modelConfigured(), false);
});

test('API keys: one per provider, stored encrypted, never in publicSettings', async () => {
  const dir = tmp();
  const s = new Store(dir, crypto);
  await s.init();
  assert.strictEqual(s.modelConfigured(), false);
  await s.setApiKey('sk-secret-123456'); // current provider (deepseek)
  await s.setApiKey('kimi-secret-abcdef', 'kimi');
  s.saveSettings();
  const raw = fs.readFileSync(path.join(dir, 'settings.json'), 'utf8');
  assert.ok(!raw.includes('sk-secret-123456') && !raw.includes('kimi-secret-abcdef'));
  const s2 = new Store(dir, crypto);
  await s2.init();
  assert.strictEqual(s2.getApiKey(), 'sk-secret-123456');
  assert.strictEqual(s2.getApiKey('kimi'), 'kimi-secret-abcdef');
  assert.strictEqual(s2.getApiKey('glm'), '');
  assert.ok(s2.modelConfigured());
  s2.settings.model.provider = 'glm';
  assert.strictEqual(s2.modelConfigured(), false, 'GLM has no key yet');
  s2.settings.model.provider = 'deepseek';
  const pub = s2.publicSettings();
  assert.strictEqual(pub.model.keysEnc, undefined);
  assert.strictEqual(pub.model.hasKey, true);
  assert.deepStrictEqual(Object.keys(pub.model.keys).sort(), ['deepseek', 'kimi']);
  assert.strictEqual(pub.model.keys.kimi.hint, 'kim…cdef');
  assert.ok(!JSON.stringify(pub).includes('sk-secret-123456') && !JSON.stringify(pub).includes('kimi-secret-abcdef'));
  await s2.setApiKey('', 'kimi');
  assert.strictEqual(s2.getApiKey('kimi'), '');
  assert.strictEqual(s2.settings.model.keysEnc.kimi, undefined);
});

test('3.3.1 settings are migrated once (backup kept, key moves to the provider)', async () => {
  const dir = tmp();
  const enc = Buffer.from(await crypto.encrypt('sk-old-key-999')).toString('base64');
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ staffName: '小陳', model: { format: 'openai', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-v4-pro', vision: false, apiKeyEnc: enc }, rules: 'R' }));
  const s = new Store(dir, crypto);
  await s.init();
  assert.deepStrictEqual([s.settings.model.provider, s.settings.model.region, s.settings.model.model], ['deepseek', 'global', 'deepseek-v4-pro']);
  assert.strictEqual(s.getApiKey(), 'sk-old-key-999');
  assert.strictEqual(s.settings.staffName, '小陳');
  assert.ok(fs.existsSync(path.join(dir, 'settings-3.3.1.json')));
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
  assert.strictEqual(onDisk.model.provider, 'deepseek');
  assert.strictEqual(onDisk.model.apiKeyEnc, undefined);
  assert.strictEqual(onDisk.model.keysEnc.deepseek, enc);
  // custom endpoint → 自訂
  const dir2 = tmp();
  fs.writeFileSync(path.join(dir2, 'settings.json'), JSON.stringify({ model: { format: 'anthropic', baseUrl: 'https://llm.example.com/v1', model: 'x-1', vision: true, apiKeyEnc: enc } }));
  const s2 = new Store(dir2, crypto);
  await s2.init();
  assert.strictEqual(s2.settings.model.provider, 'custom');
  assert.deepStrictEqual(s2.settings.model.custom, { format: 'anthropic', baseUrl: 'https://llm.example.com/v1', model: 'x-1', vision: true, context: null });
  assert.strictEqual(s2.getApiKey(), 'sk-old-key-999');
  assert.ok(s2.modelConfigured());
});

test('3.5.0: agentKind defaults to DSH (also for 3.4.0 settings); the old targetVersion becomes targetVersions.opencode', () => {
  const fresh = new Store(tmp(), crypto);
  assert.strictEqual(fresh.settings.agentKind, 'dsh');
  assert.deepStrictEqual(fresh.settings.targetVersions, { opencode: null, dsh: null });
  assert.strictEqual('targetVersion' in fresh.settings, false);
  // a 3.4.0 settings.json: no agentKind, one OpenCode targetVersion
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ staffName: '小陳', model: { provider: 'deepseek', region: 'global', model: 'deepseek-flash', keysEnc: {} }, targetVersion: '2.4.3', defaultAction: 'ask' }));
  const s = new Store(dir, crypto);
  assert.strictEqual(s.settings.agentKind, 'dsh');
  assert.deepStrictEqual(s.settings.targetVersions, { opencode: '2.4.3', dsh: null });
  assert.strictEqual('targetVersion' in s.settings, false);
  assert.strictEqual(s.settings.defaultAction, 'ask');
  s.saveSettings();
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
  assert.strictEqual(onDisk.agentKind, 'dsh');
  assert.strictEqual(onDisk.targetVersion, undefined);
  // a 3.5.0 file is read as stored; junk is repaired
  const dir2 = tmp();
  fs.writeFileSync(path.join(dir2, 'settings.json'), JSON.stringify({ agentKind: 'opencode', targetVersions: { opencode: '2.4.4', dsh: '0.3.0-rc.2' }, targetVersion: '2.4.3' }));
  const s2 = new Store(dir2, crypto);
  assert.strictEqual(s2.settings.agentKind, 'opencode');
  assert.deepStrictEqual(s2.settings.targetVersions, { opencode: '2.4.4', dsh: '0.3.0-rc.2' }, 'targetVersions wins over the old key');
  const dir3 = tmp();
  fs.writeFileSync(path.join(dir3, 'settings.json'), JSON.stringify({ agentKind: 'claude', targetVersions: { opencode: 5, dsh: ' ' } }));
  const s3 = new Store(dir3, crypto);
  assert.strictEqual(s3.settings.agentKind, 'dsh');
  assert.deepStrictEqual(s3.settings.targetVersions, { opencode: null, dsh: null });
  assert.strictEqual(s3.publicSettings().agentKind, 'dsh');
});

test('HWiNFO settings: files must still exist with the recorded size; dest is re-validated', () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'hwinfo'));
  fs.writeFileSync(path.join(dir, 'hwinfo', 'hwinfo.zip'), 'zipzip');
  const meta = { name: 'hwi_860.zip', size: 6, sha256: 'a'.repeat(64), at: 1, exes: ['x64'] };
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ hwinfo: { zip: meta, key: { name: 'k', size: 3, sha256: 'b'.repeat(64), at: 1 }, dest: 'C:\\Windows\\HWiNFO', cleanup: false } }));
  const s = new Store(dir, crypto);
  assert.deepStrictEqual(s.settings.hwinfo.zip, meta);
  assert.strictEqual(s.settings.hwinfo.key, null, 'key copy is missing');
  assert.strictEqual(s.settings.hwinfo.dest, '%LOCALAPPDATA%\\AfterSale\\tools\\HWiNFO');
  assert.strictEqual(s.settings.hwinfo.cleanup, false);
  assert.match(s.hwinfoFiles().message, /授權檔/);
  s.clearHwinfoFile('zip');
  assert.ok(!fs.existsSync(path.join(dir, 'hwinfo', 'hwinfo.zip')));
  assert.match(s.hwinfoFiles().message, /zip 和授權檔/);
});

test('templates: t15 appended once for existing users, t10/t11 fixed only when unedited', () => {
  const { DEFAULT_TEMPLATES, MAX_TPL } = require('../src/shared/templates');
  const OLD10 = '這件事需要在畫面上操作：【在此描述，例如在 NVIDIA 控制面板把電源管理模式改成「偏好最高效能」】。能用命令完成就用命令；必須點畫面時，每一步先截圖確認位置再點擊，完成後截圖給我看結果。';
  const OLD11 = '請截取目前的螢幕畫面，說明客戶現在開著哪些視窗、有沒有錯誤提示。不要點擊任何東西。';
  const v331 = DEFAULT_TEMPLATES.slice(0, 14).map(t => ({ ...t, text: t.id === 't10' ? OLD10 : t.id === 't11' ? OLD11 + '（我改過）' : t.text }));
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'templates.json'), JSON.stringify({ list: v331, usage: { t1: 3 } }));
  const s = new Store(dir, crypto);
  assert.strictEqual(s.templates.length, 15);
  assert.strictEqual(s.templates[14].title, '壓力測試');
  assert.strictEqual(s.templates[14].star, true);
  assert.strictEqual(s.templates[14].cat, '診斷');
  assert.match(s.templates.find(t => t.id === 't10').text, /先截圖或讀取介面文字確認位置再點擊/);
  assert.strictEqual(s.templates.find(t => t.id === 't11').text, OLD11 + '（我改過）');
  assert.strictEqual(s.usage.t1, 3);
  // the staff deletes t15: it does not come back
  s.saveTemplates(s.templates.filter(t => t.id !== 't15'));
  assert.strictEqual(new Store(dir, crypto).templates.some(t => t.id === 't15'), false);
  // full list (20) → not added, but remembered
  const dir2 = tmp();
  const full = v331.concat(Array.from({ length: MAX_TPL - 14 }, (_, i) => ({ id: 'u' + i, cat: '收尾', star: false, title: 'x' + i, text: 'y' })));
  fs.writeFileSync(path.join(dir2, 'templates.json'), JSON.stringify({ list: full, usage: {} }));
  const s2 = new Store(dir2, crypto);
  assert.strictEqual(s2.templates.length, MAX_TPL);
  assert.ok(!s2.templates.some(t => t.id === 't15'));
  s2.saveTemplates(s2.templates.slice(0, 19));
  assert.ok(!new Store(dir2, crypto).templates.some(t => t.id === 't15'));
  // a fresh install never runs the migrations later
  const dir3 = tmp();
  const s3 = new Store(dir3, crypto);
  s3.saveTemplates(s3.templates.filter(t => t.id !== 't15'));
  assert.ok(!new Store(dir3, crypto).templates.some(t => t.id === 't15'));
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
