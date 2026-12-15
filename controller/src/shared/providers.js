'use strict';
// Model provider presets (spec 3.4.0 §2.1): data in providers.json, pure logic here (main process + tests).
//
// Settings shape (settings.json → model):
//   { provider, region, model,                       // chosen preset / region / model id
//     custom: { format, baseUrl, model, vision, context },   // 自訂 (manual fields)
//     keysEnc: { <providerId>: <safeStorage blob> },  // one key per provider, never in plain text
//     lists: { '<providerId>:<regionId>': { models, at, note, parser } } }   // fetched model lists (cache)
// 3.3.1 had { format, baseUrl, model, vision, apiKeyEnc } — migrateLegacy() turns it into the shape above.

const DATA = require('./providers.json');

const PROVIDERS = DATA.providers;
const FORMATS = ['openai', 'anthropic'];
const DEFAULT_PROVIDER = 'deepseek';
const CUSTOM = 'custom';

function providerOf(id) { return PROVIDERS.find(p => p.id === id) || null; }
function isPreset(p) { return !!(p && p.id !== CUSTOM); }
function defaultRegion(p) { return (p && p.regions && (p.regions.find(r => r.default) || p.regions[0])) || null; }
function regionOf(p, id) { return (p && p.regions && p.regions.find(r => r.id === id)) || defaultRegion(p); }
function listKey(providerId, regionId) { return `${providerId}:${regionId}`; }

// Compare base URLs: case-insensitive, without trailing "/" and "/v1".
function normBase(u) {
  let s = String(u || '').trim().toLowerCase();
  for (let i = 0; i < 3; i++) s = s.replace(/\/+$/, '').replace(/\/v1$/, '');
  return s;
}

const num = v => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : null);
const posInt = v => { const n = typeof v === 'string' ? Number(v.trim().replace(/[,_\s]/g, '')) : v; return num(n); };

function defaultModelSettings() {
  return {
    provider: DEFAULT_PROVIDER, region: defaultRegion(providerOf(DEFAULT_PROVIDER)).id, model: providerOf(DEFAULT_PROVIDER).defaultModel,
    custom: { format: 'openai', baseUrl: '', model: '', vision: false, context: null },
    keysEnc: {}, lists: {}
  };
}

// 3.3.1 → 3.4.0 (spec §2.1 "Migration"): a base URL of a preset region → that provider/region (model kept when the
// preset knows it, else the preset default); anything else → 自訂 with the old values. The old key moves with it.
function migrateLegacy(old) {
  const o = old && typeof old === 'object' ? old : {};
  const out = defaultModelSettings();
  const base = String(o.baseUrl || '').trim();
  const model = String(o.model || '').trim();
  const keyEnc = typeof o.apiKeyEnc === 'string' && o.apiKeyEnc ? o.apiKeyEnc : null;
  if (!base && !model && !keyEnc) return out; // nothing was configured
  const want = normBase(base);
  let hit = null;
  if (want) {
    for (const p of PROVIDERS.filter(isPreset)) {
      for (const r of p.regions) {
        if (FORMATS.some(f => r.baseUrl[f] && normBase(r.baseUrl[f]) === want)) { hit = { p, r }; break; }
      }
      if (hit) break;
    }
  }
  if (hit) {
    out.provider = hit.p.id;
    out.region = hit.r.id;
    const known = hit.p.models.find(m => m.id === model) || hit.p.models.find(m => m.id.toLowerCase() === model.toLowerCase());
    out.model = known ? known.id : hit.p.defaultModel;
  } else {
    out.provider = CUSTOM;
    out.custom = { format: o.format === 'anthropic' ? 'anthropic' : 'openai', baseUrl: base, model, vision: !!o.vision, context: null };
  }
  if (keyEnc) out.keysEnc[out.provider] = keyEnc;
  out.migratedFrom = '3.3.1';
  return out;
}

function isLegacy(m) {
  return !!(m && typeof m === 'object' && !m.provider && ('baseUrl' in m || 'apiKeyEnc' in m || 'format' in m));
}

// Repair whatever is on disk into a valid shape (unknown provider/region → defaults, bad types dropped).
function normalizeSettings(m) {
  const d = defaultModelSettings();
  if (!m || typeof m !== 'object') return d;
  const out = { ...d };
  const p = providerOf(m.provider) || providerOf(DEFAULT_PROVIDER);
  out.provider = p.id;
  out.region = isPreset(p) ? regionOf(p, m.region).id : (typeof m.region === 'string' ? m.region : d.region);
  out.model = typeof m.model === 'string' && m.model.trim() ? m.model.trim().slice(0, 200) : (isPreset(p) ? p.defaultModel : d.model);
  const c = m.custom && typeof m.custom === 'object' ? m.custom : {};
  out.custom = {
    format: c.format === 'anthropic' ? 'anthropic' : 'openai',
    baseUrl: typeof c.baseUrl === 'string' ? c.baseUrl.trim().slice(0, 500) : '',
    model: typeof c.model === 'string' ? c.model.trim().slice(0, 200) : '',
    vision: !!c.vision,
    context: posInt(c.context)
  };
  out.keysEnc = {};
  if (m.keysEnc && typeof m.keysEnc === 'object') {
    for (const [k, v] of Object.entries(m.keysEnc)) if (providerOf(k) && typeof v === 'string' && v) out.keysEnc[k] = v;
  }
  out.lists = {};
  if (m.lists && typeof m.lists === 'object') {
    for (const [k, v] of Object.entries(m.lists)) if (v && Array.isArray(v.models)) out.lists[k] = v;
  }
  if (m.migratedFrom) out.migratedFrom = m.migratedFrom;
  return out;
}

// Model facts for a preset: built-in data wins for known ids (spec), then the fetched list, else unknown.
function modelInfo(settings, p, r, id) {
  const builtin = p.models.find(m => m.id === id) || p.models.find(m => m.id.toLowerCase() === String(id).toLowerCase());
  if (builtin) return { id, name: builtin.name, vision: !!builtin.vision, context: num(builtin.context), maxOutput: num(builtin.maxOutput), known: true };
  const l = settings && settings.lists && settings.lists[listKey(p.id, r.id)];
  const cached = l && Array.isArray(l.models) ? l.models.find(m => m && m.id === id) : null;
  if (cached) return { id, name: cached.name || id, vision: cached.vision === true, context: num(cached.context), maxOutput: num(cached.maxOutput), known: false };
  return { id, name: id, vision: false, context: null, maxOutput: null, known: false };
}

// Models to offer in the dropdown: the cached list of this provider+region, else the built-in list.
function modelsFor(settings, p, r) {
  const l = settings && settings.lists && settings.lists[listKey(p.id, r.id)];
  if (l && Array.isArray(l.models) && l.models.length) return l.models.map(m => modelInfo(settings, p, r, m.id));
  return p.models.map(m => modelInfo(settings, p, r, m.id));
}

// Settings + key → AgentConfig.model (contract §3, spec §2.2), or null while incomplete.
function resolveModel(settings, apiKey) {
  const s = settings || {};
  const p = providerOf(s.provider);
  if (!p || !apiKey) return null;
  if (!isPreset(p)) {
    const c = s.custom || {};
    const baseUrl = String(c.baseUrl || '').trim();
    const model = String(c.model || '').trim();
    if (!/^https?:\/\//i.test(baseUrl) || !model) return null;
    return { format: c.format === 'anthropic' ? 'anthropic' : 'openai', baseUrl, apiKey, model, vision: !!c.vision, context: posInt(c.context), maxOutput: null, reasoningField: null };
  }
  const r = regionOf(p, s.region);
  const id = String(s.model || '').trim() || p.defaultModel;
  const m = modelInfo(s, p, r, id);
  const compat = p.opencode && p.opencode.compatibility;
  return {
    format: p.format, baseUrl: r.baseUrl[p.format], apiKey, model: id, vision: m.vision,
    context: m.context, maxOutput: m.maxOutput, reasoningField: (compat && compat.reasoningField) || null
  };
}

// DSH (spec 3.5.0 §5.1): pi-ai compat.thinkingFormat of the chosen preset (DeepSeek "deepseek", GLM "zai"), else null.
// Only letters, digits, "-" and "_" are passed on (the controlled side refuses anything else with 400 invalid_config).
function thinkingFormatOf(settings) {
  const p = providerOf(settings && settings.provider);
  const f = isPreset(p) && typeof p.thinkingFormat === 'string' ? p.thinkingFormat.trim() : '';
  return /^[A-Za-z0-9_-]{1,64}$/.test(f) ? f : null;
}

// ---------- 取得模型清單: parsers and merge (spec §2.1) ----------
const PARSERS = {
  // DeepSeek: data[].id, context_window, max_output_tokens, input_modalities
  deepseek: x => ({ id: x.id, context: num(x.context_window), maxOutput: num(x.max_output_tokens), vision: Array.isArray(x.input_modalities) ? x.input_modalities.includes('image') : null }),
  // Kimi: data[].id, context_length, supports_image_in (no max output)
  kimi: x => ({ id: x.id, context: num(x.context_length), maxOutput: null, vision: typeof x.supports_image_in === 'boolean' ? x.supports_image_in : null }),
  // MiniMax: ids only
  ids: x => ({ id: x.id, context: null, maxOutput: null, vision: null })
};

function parseList(parser, json) {
  const fn = PARSERS[parser];
  if (!fn) throw new Error('unknown parser ' + parser);
  const data = json && Array.isArray(json.data) ? json.data : null;
  if (!data) throw Object.assign(new Error('no data[]'), { code: 'BAD_LIST' });
  return data.filter(x => x && typeof x.id === 'string' && x.id.trim()).map(x => fn({ ...x, id: x.id.trim() }));
}

// API items → dropdown models: modelFilter / hideIds applied, built-in values win for known ids, unknown ids take
// what the API reported (vision false and context/maxOutput null when it reported nothing). Built-in order first.
function mergeList(p, items) {
  const filter = p.modelFilter ? new RegExp(p.modelFilter, 'i') : null;
  const hide = new Set((p.hideIds || []).map(x => x.toLowerCase()));
  const seen = new Set();
  const known = [], unknown = [];
  for (const it of items || []) {
    const lid = it.id.toLowerCase();
    if (seen.has(lid) || hide.has(lid) || (filter && !filter.test(it.id))) continue;
    seen.add(lid);
    const b = p.models.find(m => m.id.toLowerCase() === lid);
    if (b) known.push({ id: b.id, name: b.name, vision: !!b.vision, context: num(b.context), maxOutput: num(b.maxOutput), known: true });
    else unknown.push({ id: it.id, name: it.id, vision: it.vision === true, context: num(it.context), maxOutput: num(it.maxOutput), known: false });
  }
  const order = id => p.models.findIndex(m => m.id === id);
  known.sort((a, b) => order(a.id) - order(b.id));
  unknown.sort((a, b) => a.id.localeCompare(b.id));
  return known.concat(unknown);
}

const KEY_REJECTED = '廠商拒絕了這個金鑰。請確認金鑰正確，並且和地區相符（國際站和中國大陸站的金鑰不通用）。';

function listNote(p, parser, models) {
  const n = models.length;
  const unknown = models.filter(m => !m.known).length;
  let t = parser === 'ids'
    ? `已從 ${p.name} 取得 ${n} 個模型（${p.name} 只回傳名稱，能不能看圖等資料用內建的）`
    : `已從 ${p.name} 取得 ${n} 個模型（含能不能看圖、上下文長度）`;
  if (unknown) t += `；其中 ${unknown} 個是內建資料沒有的新模型${parser === 'ids' ? '，當作只讀文字' : ''}`;
  return t;
}

function builtinNote(p) {
  return `${p.name} 沒有提供模型清單，使用內建的 ${p.models.length} 個模型`;
}

// The draft the renderer sends to model:save / model:test / model:list → clean values or a message.
function cleanDraft(d) {
  const x = d && typeof d === 'object' ? d : {};
  const p = providerOf(x.provider);
  if (!p) return { ok: false, message: '請選擇模型廠商' };
  const out = { provider: p.id, region: isPreset(p) ? regionOf(p, x.region).id : '', model: '', custom: null };
  if (isPreset(p)) {
    out.model = typeof x.model === 'string' && x.model.trim() ? x.model.trim().slice(0, 200) : p.defaultModel;
  } else {
    const c = x.custom && typeof x.custom === 'object' ? x.custom : {};
    const ctxRaw = c.context == null ? '' : String(c.context).trim();
    const context = posInt(ctxRaw);
    if (ctxRaw && !context) return { ok: false, message: '上下文長度要填正整數（token），或留空' };
    out.custom = {
      format: c.format === 'anthropic' ? 'anthropic' : 'openai',
      baseUrl: typeof c.baseUrl === 'string' ? c.baseUrl.trim().slice(0, 500) : '',
      model: typeof c.model === 'string' ? c.model.trim().slice(0, 200) : '',
      vision: !!c.vision, context
    };
  }
  return { ok: true, value: out };
}

// What the renderer needs (no secrets).
function publicProviders() {
  return PROVIDERS.map(p => ({
    id: p.id, name: p.name, fullName: p.fullName, format: p.format, keyConsoleUrl: p.keyConsoleUrl || null,
    defaultModel: p.defaultModel || null,
    regions: (p.regions || []).map(r => ({ id: r.id, name: r.name, default: !!r.default, baseUrl: r.baseUrl, keyConsoleUrl: r.keyConsoleUrl || p.keyConsoleUrl || null, list: r.listModels ? r.listModels.parser : null })),
    models: (p.models || []).map(m => ({ id: m.id, name: m.name, vision: !!m.vision, context: num(m.context), maxOutput: num(m.maxOutput), known: true }))
  }));
}

module.exports = {
  DATA, PROVIDERS, FORMATS, CUSTOM, DEFAULT_PROVIDER, KEY_REJECTED,
  providerOf, isPreset, defaultRegion, regionOf, listKey, normBase,
  defaultModelSettings, migrateLegacy, isLegacy, normalizeSettings,
  modelInfo, modelsFor, resolveModel, thinkingFormatOf, PARSERS, parseList, mergeList, listNote, builtinNote, cleanDraft, publicProviders
};
