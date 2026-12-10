'use strict';
// 系統設定 → 取得模型清單 (spec 3.4.0 §2.1), main process only: GET <listModels.url> with the provider key.
// The key never reaches the log or the renderer; errors become short Traditional Chinese text.

const P = require('../shared/providers');
const { friendlyNetError } = require('./net');
const { httpFetch } = require('./http');

const TIMEOUT_MS = 10000;

// → { ok:true, models, note, parser, builtin? } | { ok:false, message }
async function fetchModelList(providerId, regionId, apiKey, fetchImpl, opts) {
  const p = P.providerOf(providerId);
  if (!P.isPreset(p)) return { ok: false, message: '自訂廠商沒有模型清單，請直接填模型名稱' };
  const r = P.regionOf(p, regionId);
  if (!r.listModels) return { ok: true, builtin: true, models: P.modelsFor(null, p, r), note: P.builtinNote(p), parser: null };
  if (!apiKey) return { ok: false, message: '請先貼上金鑰' };
  const f = fetchImpl || httpFetch; // IPv4 first: a dual-stack PC with broken IPv6 must not time out (3.4.0 O-4)
  const timeoutMs = (opts && opts.timeoutMs) || TIMEOUT_MS;
  let res, text;
  try {
    res = await f(r.listModels.url, { method: 'GET', signal: AbortSignal.timeout(timeoutMs), headers: { authorization: 'Bearer ' + apiKey, accept: 'application/json' } });
    text = await res.text();
  } catch (e) {
    return { ok: false, message: '無法取得模型清單：' + friendlyNetError(e, Math.round(timeoutMs / 1000)) };
  }
  if (res.status === 401 || res.status === 403) return { ok: false, status: res.status, message: P.KEY_REJECTED };
  if (!res.ok) {
    const why = res.status === 404 ? '找不到模型清單介面' : res.status === 429 ? '請求太頻繁或額度不足' : res.status >= 500 ? '廠商的伺服器暫時有問題' : '請求被拒絕';
    return { ok: false, status: res.status, message: `無法取得模型清單：${why}（${res.status}），先用內建清單` };
  }
  let items;
  try { items = P.parseList(r.listModels.parser, JSON.parse(text)); } catch (_) {
    return { ok: false, status: res.status, message: `無法取得模型清單：${p.name} 回傳的資料看不懂，先用內建清單` };
  }
  const models = P.mergeList(p, items);
  if (!models.length) return { ok: false, status: res.status, message: `${p.name} 回傳的清單裡沒有可用的模型，先用內建清單` };
  return { ok: true, models, note: P.listNote(p, r.listModels.parser, models), parser: r.listModels.parser };
}

module.exports = { fetchModelList, TIMEOUT_MS };
