'use strict';
// Model provider presets (spec 3.4.0 §2.1): data integrity, list parsers + merge, 3.3.1 migration, resolved config.
const test = require('node:test');
const assert = require('node:assert');
const P = require('../src/shared/providers');
const DATA = require('../src/shared/providers.json');
const { fetchModelList } = require('../src/main/models');

const SIMPLIFIED = /[国际湾这个时预设开关传会报错费码钥试择绝发并们为读图长输网选择]/;
function strings(x, out) {
  if (typeof x === 'string') out.push(x);
  else if (Array.isArray(x)) x.forEach(v => strings(v, out));
  else if (x && typeof x === 'object') Object.entries(x).forEach(([k, v]) => { if (k !== '_comment') strings(v, out); });
  return out;
}

test('providers.json: complete, zh-Hant, no prices, no Taiwan wording', () => {
  assert.deepStrictEqual(DATA.providers.map(p => p.id), ['deepseek', 'kimi', 'minimax', 'glm', 'custom']);
  assert.deepStrictEqual(DATA.providers.map(p => p.name), ['DeepSeek', 'Kimi', 'MiniMax', 'GLM', '自訂']);
  const all = strings(DATA, []);
  for (const s of all) {
    assert.ok(!SIMPLIFIED.test(s), 'simplified Chinese in: ' + s);
    assert.ok(!/台湾|台灣|台湾用这个/.test(s), 'Taiwan wording in: ' + s);
  }
  assert.ok(!JSON.stringify(DATA).includes('"price"'), 'price must be dropped');
  for (const p of DATA.providers.filter(P.isPreset)) {
    assert.ok(P.FORMATS.includes(p.format), p.id);
    assert.ok(/^https:\/\//.test(p.keyConsoleUrl), p.id);
    assert.strictEqual(p.regions.filter(r => r.default).length, 1, p.id + ': exactly one default region');
    assert.strictEqual(P.defaultRegion(p).id, 'global', p.id + ': international is the default');
    for (const r of p.regions) {
      assert.ok(p.id === 'deepseek' ? r.name === '全球' : ['國際站', '中國大陸站'].includes(r.name), r.name);
      for (const f of P.FORMATS) assert.ok(/^https:\/\/[^\s]+[^/]$/.test(r.baseUrl[f]), `${p.id}/${r.id} ${f}`);
      assert.ok(/\/v1$/.test(r.baseUrl.anthropic), `${p.id}/${r.id}: anthropic base ends in /v1`);
      if (r.listModels) {
        assert.ok(P.PARSERS[r.listModels.parser], r.listModels.parser);
        assert.strictEqual(r.listModels.auth, 'bearer');
        assert.ok(/^https:\/\/.+\/models$/.test(r.listModels.url));
      }
    }
    assert.ok(new RegExp(p.modelFilter).test(p.defaultModel));
    assert.ok(p.models.some(m => m.id === p.defaultModel), p.id + ': default model is built in');
    assert.strictEqual(new Set(p.models.map(m => m.id)).size, p.models.length);
    for (const m of p.models) {
      assert.ok(Number.isInteger(m.context) && m.context >= 200000, m.id);
      assert.ok(Number.isInteger(m.maxOutput) && m.maxOutput > 0, m.id);
      assert.strictEqual(typeof m.vision, 'boolean');
      assert.ok(new RegExp(p.modelFilter).test(m.id), m.id + ' passes its own filter');
    }
  }
  // research §8.2 facts that matter for the AgentConfig
  assert.strictEqual(P.providerOf('minimax').format, 'anthropic');
  assert.strictEqual(P.providerOf('glm').regions.every(r => r.listModels === null), true);
  assert.strictEqual(P.providerOf('minimax').opencode.compatibility, null);
  // 3.5.0: DSH / pi-ai thinkingFormat (spec §5.1)
  assert.strictEqual(P.thinkingFormatOf({ provider: 'deepseek' }), 'deepseek');
  assert.strictEqual(P.thinkingFormatOf({ provider: 'glm' }), 'zai');
  for (const id of ['kimi', 'minimax', 'custom', 'nope']) assert.strictEqual(P.thinkingFormatOf({ provider: id }), null, id);
  assert.strictEqual(P.thinkingFormatOf(null), null);
  for (const p of DATA.providers) if ('thinkingFormat' in p) assert.match(p.thinkingFormat, /^[A-Za-z0-9_-]+$/, p.id);
  for (const id of ['deepseek', 'kimi', 'glm']) assert.strictEqual(P.providerOf(id).opencode.compatibility.reasoningField, 'reasoning_content');
  assert.deepStrictEqual(P.providerOf('custom').regions, []);
});

test('parsers read the three list formats', () => {
  const ds = P.parseList('deepseek', { data: [{ id: 'deepseek-flash', context_window: 1048576, max_output_tokens: 393216, input_modalities: ['text', 'image'] }, { id: 'deepseek-x', input_modalities: ['text'] }, { nope: 1 }] });
  assert.deepStrictEqual(ds, [
    { id: 'deepseek-flash', context: 1048576, maxOutput: 393216, vision: true },
    { id: 'deepseek-x', context: null, maxOutput: null, vision: false }
  ]);
  const k = P.parseList('kimi', { object: 'list', data: [{ id: 'kimi-k3.2', context_length: 2097152, supports_image_in: false }, { id: 'kimi-k3' }] });
  assert.deepStrictEqual(k, [{ id: 'kimi-k3.2', context: 2097152, maxOutput: null, vision: false }, { id: 'kimi-k3', context: null, maxOutput: null, vision: null }]);
  assert.deepStrictEqual(P.parseList('ids', { data: [{ id: ' MiniMax-M4 ', context_window: 5 }] }), [{ id: 'MiniMax-M4', context: null, maxOutput: null, vision: null }]);
  assert.throws(() => P.parseList('ids', { models: [] }));
  assert.throws(() => P.parseList('nope', { data: [] }));
});

test('merge: filter + hideIds, built-in values win for known ids, unknown ids keep what the API said', () => {
  const ds = P.providerOf('deepseek');
  const merged = P.mergeList(ds, [
    { id: 'deepseek-v5-preview', context: 2097152, maxOutput: null, vision: true },
    { id: 'deepseek-v4-pro', context: 1, maxOutput: 1, vision: true }, // built-in wins
    { id: 'deepseek-flash', context: null, maxOutput: null, vision: null },
    { id: 'deepseek-v4-flash', context: 9, maxOutput: 9, vision: true }, // hidden
    { id: 'other-model', context: 9, maxOutput: 9, vision: true }, // filtered
    { id: 'deepseek-flash', context: 9, maxOutput: 9, vision: true } // duplicate
  ]);
  assert.deepStrictEqual(merged.map(m => m.id), ['deepseek-flash', 'deepseek-v4-pro', 'deepseek-v5-preview']);
  assert.deepStrictEqual(merged[1], { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', vision: false, context: 1048576, maxOutput: 393216, known: true });
  assert.deepStrictEqual(merged[2], { id: 'deepseek-v5-preview', name: 'deepseek-v5-preview', vision: true, context: 2097152, maxOutput: null, known: false });
  // ids-only parser: unknown → text only, no limits
  const mm = P.mergeList(P.providerOf('minimax'), P.parseList('ids', { data: [{ id: 'MiniMax-M5' }, { id: 'MiniMax-M4' }, { id: 'abab6.5' }] }));
  assert.deepStrictEqual(mm.map(m => [m.id, m.vision, m.context, m.known]), [['MiniMax-M4', true, 1000000, true], ['MiniMax-M5', false, null, false]]);
  assert.match(P.listNote(P.providerOf('minimax'), 'ids', mm), /取得 2 個模型（MiniMax 只回傳名稱.*1 個是內建資料沒有的新模型，當作只讀文字/);
});

test('migration from 3.3.1 settings', () => {
  const m1 = P.migrateLegacy({ format: 'openai', baseUrl: 'https://api.deepseek.com/v1/', model: 'deepseek-v4-pro', vision: false, apiKeyEnc: 'ENC1' });
  assert.strictEqual(m1.provider, 'deepseek'); assert.strictEqual(m1.region, 'global'); assert.strictEqual(m1.model, 'deepseek-v4-pro');
  assert.deepStrictEqual(m1.keysEnc, { deepseek: 'ENC1' });
  const m2 = P.migrateLegacy({ format: 'openai', baseUrl: 'https://API.moonshot.cn/v1', model: 'moonshot-v1-8k', apiKeyEnc: 'ENC2' });
  assert.deepStrictEqual([m2.provider, m2.region, m2.model, m2.keysEnc.kimi], ['kimi', 'cn', 'kimi-k3.1-pro', 'ENC2']);
  const m3 = P.migrateLegacy({ format: 'anthropic', baseUrl: 'https://api.minimax.io/anthropic', model: 'minimax-m3', apiKeyEnc: 'E' });
  assert.deepStrictEqual([m3.provider, m3.region, m3.model], ['minimax', 'global', 'MiniMax-M3']);
  const m4 = P.migrateLegacy({ format: 'openai', baseUrl: 'https://open.bigmodel.cn/api/paas/v4/', model: 'glm-5.3', apiKeyEnc: 'E' });
  assert.deepStrictEqual([m4.provider, m4.region, m4.model], ['glm', 'cn', 'glm-5.3']);
  const m5 = P.migrateLegacy({ format: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', model: 'claude-x', vision: true, apiKeyEnc: 'E5' });
  assert.strictEqual(m5.provider, 'custom');
  assert.deepStrictEqual(m5.custom, { format: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', model: 'claude-x', vision: true, context: null });
  assert.deepStrictEqual(m5.keysEnc, { custom: 'E5' });
  const m6 = P.migrateLegacy({ format: 'openai', baseUrl: '', model: '', vision: false, apiKeyEnc: null });
  assert.deepStrictEqual(m6, P.defaultModelSettings());
  assert.ok(P.isLegacy({ format: 'openai', baseUrl: '', model: '', vision: false, apiKeyEnc: null }));
  assert.ok(!P.isLegacy(m1));
  assert.ok(!P.isLegacy(undefined));
  // normalize repairs junk
  const n = P.normalizeSettings({ provider: 'nope', region: 'mars', keysEnc: { kimi: 'x', bad: 'y', glm: 3 }, lists: { a: { models: [] }, b: 5 }, custom: { context: '12,000', format: 'x' } });
  assert.deepStrictEqual([n.provider, n.region, n.model], ['deepseek', 'global', 'deepseek-flash']);
  assert.deepStrictEqual(n.keysEnc, { kimi: 'x' });
  assert.deepStrictEqual(Object.keys(n.lists), ['a']);
  assert.deepStrictEqual(n.custom, { format: 'openai', baseUrl: '', model: '', vision: false, context: 12000 });
});

test('resolved config: real context / max output, reasoningField, anthropic base with /v1', () => {
  const s = { ...P.defaultModelSettings() };
  assert.strictEqual(P.resolveModel(s, ''), null);
  assert.deepStrictEqual(P.resolveModel(s, 'sk'), { format: 'openai', baseUrl: 'https://api.deepseek.com', apiKey: 'sk', model: 'deepseek-flash', vision: true, context: 1048576, maxOutput: 393216, reasoningField: 'reasoning_content' });
  const mm = P.resolveModel({ ...s, provider: 'minimax', region: 'cn', model: 'MiniMax-M3.1-Flash' }, 'k');
  assert.deepStrictEqual([mm.format, mm.baseUrl, mm.reasoningField, mm.maxOutput], ['anthropic', 'https://api.minimax.cn/anthropic/v1', null, 524288]);
  // a model only the fetched list knows
  const lists = { 'kimi:global': { models: [{ id: 'kimi-k4', name: 'kimi-k4', vision: true, context: 2097152, maxOutput: null }] } };
  const k = P.resolveModel({ ...s, provider: 'kimi', region: 'global', model: 'kimi-k4', lists }, 'k');
  assert.deepStrictEqual([k.model, k.vision, k.context, k.maxOutput, k.baseUrl], ['kimi-k4', true, 2097152, null, 'https://api.moonshot.ai/v1']);
  // unknown everywhere → text only, no limits
  const u = P.resolveModel({ ...s, provider: 'glm', region: 'global', model: 'glm-9' }, 'k');
  assert.deepStrictEqual([u.vision, u.context, u.maxOutput], [false, null, null]);
  // built-in beats a stale cache entry
  const b = P.resolveModel({ ...s, lists: { 'deepseek:global': { models: [{ id: 'deepseek-flash', vision: false, context: 5 }] } } }, 'k');
  assert.deepStrictEqual([b.vision, b.context], [true, 1048576]);
  const c = P.resolveModel({ ...s, provider: 'custom', custom: { format: 'anthropic', baseUrl: 'https://x/v1', model: 'm', vision: true, context: '262144' } }, 'k');
  assert.deepStrictEqual(c, { format: 'anthropic', baseUrl: 'https://x/v1', apiKey: 'k', model: 'm', vision: true, context: 262144, maxOutput: null, reasoningField: null });
  assert.strictEqual(P.resolveModel({ ...s, provider: 'custom', custom: { baseUrl: 'ftp://x', model: 'm' } }, 'k'), null);
  // cleanDraft
  assert.strictEqual(P.cleanDraft({ provider: 'custom', custom: { context: 'abc' } }).ok, false);
  assert.deepStrictEqual(P.cleanDraft({ provider: 'kimi', region: 'zz', model: '' }).value, { provider: 'kimi', region: 'global', model: 'kimi-k3.1-pro', custom: null });
});

function fakeFetch(status, body, rec) {
  return async (url, opts) => { rec.push({ url, opts }); if (status instanceof Error) throw status; return { ok: status < 300, status, text: async () => typeof body === 'string' ? body : JSON.stringify(body) }; };
}

test('取得模型清單: request, success, 401/403 text, other errors keep the built-in list', async () => {
  const rec = [];
  const ok = await fetchModelList('kimi', 'cn', 'sk-abc', fakeFetch(200, { data: [{ id: 'kimi-k3', context_length: 1, supports_image_in: true }, { id: 'kimi-k3.5', context_length: 2097152, supports_image_in: true }, { id: 'moonshot-v1-8k' }] }, rec));
  assert.strictEqual(rec[0].url, 'https://api.moonshot.cn/v1/models');
  assert.strictEqual(rec[0].opts.headers.authorization, 'Bearer sk-abc');
  assert.ok(rec[0].opts.signal);
  assert.ok(ok.ok);
  assert.deepStrictEqual(ok.models.map(m => [m.id, m.context]), [['kimi-k3', 1048576], ['kimi-k3.5', 2097152]]);
  assert.match(ok.note, /已從 Kimi 取得 2 個模型（含能不能看圖、上下文長度）；其中 1 個/);
  for (const st of [401, 403]) {
    const r = await fetchModelList('deepseek', 'global', 'k', fakeFetch(st, { error: 'x' }, []));
    assert.strictEqual(r.ok, false); assert.strictEqual(r.message, P.KEY_REJECTED);
  }
  assert.match((await fetchModelList('deepseek', 'global', 'k', fakeFetch(500, 'oops', []))).message, /伺服器暫時有問題（500），先用內建清單/);
  assert.match((await fetchModelList('deepseek', 'global', 'k', fakeFetch(200, '<html>', []))).message, /看不懂/);
  assert.match((await fetchModelList('deepseek', 'global', 'k', fakeFetch(200, { data: [{ id: 'x' }] }, []))).message, /沒有可用的模型/);
  const net = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('x'), { code: 'ENOTFOUND' }) });
  const ne = await fetchModelList('minimax', 'global', 'k', fakeFetch(net, null, []));
  assert.match(ne.message, /^無法取得模型清單：找不到這個網址/);
  assert.ok(!/fetch failed/.test(ne.message));
  const to = await fetchModelList('minimax', 'global', 'k', fakeFetch(Object.assign(new Error('t'), { name: 'TimeoutError' }), null, []));
  assert.match(to.message, /逾時（10 秒/);
  // GLM has no list endpoint: built-in list, no request
  const none = [];
  const g = await fetchModelList('glm', 'cn', 'k', fakeFetch(200, {}, none));
  assert.ok(g.ok && g.builtin); assert.strictEqual(none.length, 0);
  assert.strictEqual(g.note, 'GLM 沒有提供模型清單，使用內建的 4 個模型');
  assert.strictEqual((await fetchModelList('kimi', 'global', '', fakeFetch(200, {}, none))).message, '請先貼上金鑰');
});
