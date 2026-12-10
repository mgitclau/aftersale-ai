'use strict';
// HTTP to the controlled program through the tunnel (contract §3), free-port search (contract §1),
// and the real minimal model API call behind 系統設定 → 測試連線.

const http = require('http');
const net = require('net');

// ---------- /__as/v1 client ----------
function call(port, method, apiPath, opts) {
  const o = opts || {};
  return new Promise((resolve, reject) => {
    const body = o.body === undefined ? null : Buffer.from(JSON.stringify(o.body), 'utf8');
    const headers = { Accept: 'application/json' };
    if (body) { headers['Content-Type'] = 'application/json; charset=utf-8'; headers['Content-Length'] = body.length; }
    if (o.token) headers.Authorization = 'Bearer ' + o.token;
    const req = http.request({ host: '127.0.0.1', port, method, path: '/__as/v1' + apiPath, headers, agent: false }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch (_) {}
        resolve({ status: res.statusCode, json, text });
      });
      res.on('error', reject);
    });
    req.setTimeout(o.timeout || 8000, () => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

// ---------- ports ----------
function canListen(port) {
  return new Promise(resolve => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', () => resolve(false));
    srv.listen({ host: '127.0.0.1', port, exclusive: true }, () => srv.close(() => resolve(true)));
  });
}

function someoneListening(port) {
  return new Promise(resolve => {
    const s = net.connect({ host: '127.0.0.1', port });
    const done = v => { s.destroy(); resolve(v); };
    s.setTimeout(400, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

// RustDesk binds with SO_REUSEADDR and will not report conflicts, so check both ways.
async function isPortFree(port) {
  if (!(await canListen(port))) return false;
  return !(await someoneListening(port));
}

async function findFreePort(from, exclude, prefer) {
  const ex = new Set(exclude || []);
  if (prefer && !ex.has(prefer) && await isPortFree(prefer)) return prefer;
  for (let p = from; p < from + 600; p++) {
    if (ex.has(p)) continue;
    if (await isPortFree(p)) return p;
  }
  throw new Error('找不到可用的本機連接埠');
}

// ---------- model API test (a real, minimal request) ----------
function joinUrl(base, p) {
  return String(base || '').replace(/\/+$/, '') + p;
}

async function testModel(cfg, fetchImpl) {
  const f = fetchImpl || require('./http').httpFetch; // IPv4 first (3.4.0 O-4), see http.js
  const started = Date.now();
  const base = String(cfg.baseUrl || '').trim();
  if (!/^https?:\/\//i.test(base)) return { ok: false, message: 'API 地址要以 http:// 或 https:// 開頭' };
  if (!cfg.apiKey) return { ok: false, message: '請先填 API 金鑰' };
  if (!cfg.model) return { ok: false, message: '請先填模型名稱' };
  const timeout = AbortSignal.timeout(cfg.timeoutMs || 30000);
  try {
    let res, url, body;
    if (cfg.format === 'anthropic') {
      url = joinUrl(base, '/messages');
      res = await f(url, {
        method: 'POST', signal: timeout,
        headers: { 'content-type': 'application/json', 'x-api-key': cfg.apiKey, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model: cfg.model, max_tokens: 16, messages: [{ role: 'user', content: 'ping' }] })
      });
    } else {
      url = joinUrl(base, '/chat/completions');
      body = { model: cfg.model, max_tokens: 16, messages: [{ role: 'user', content: 'ping' }] };
      res = await f(url, {
        method: 'POST', signal: timeout,
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + cfg.apiKey },
        body: JSON.stringify(body)
      });
      if (res.status === 400) {
        const t = await res.text();
        if (/max_tokens/i.test(t)) { // newer OpenAI models want max_completion_tokens
          delete body.max_tokens; body.max_completion_tokens = 16;
          res = await f(url, { method: 'POST', signal: timeout, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + cfg.apiKey }, body: JSON.stringify(body) });
        } else {
          return { ok: false, status: 400, message: '請求被拒絕（400）：' + shortErr(t) };
        }
      }
    }
    const ms = Date.now() - started;
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) {}
    if (res.ok) {
      const model = (json && json.model) || cfg.model;
      return { ok: true, status: res.status, ms, model, message: `連線成功（${ms} ms，模型 ${model}）` };
    }
    const hint = res.status === 401 || res.status === 403 ? '金鑰無效或沒有權限'
      : res.status === 404 ? (cfg.format === 'anthropic' && !/\/v1$/.test(base.replace(/\/+$/, '')) ? '找不到介面：Anthropic 格式的地址通常要以 /v1 結尾' : '找不到介面或模型：請檢查 API 地址和模型名稱')
      : res.status === 429 ? '請求太頻繁或額度不足' : `伺服器回應 ${res.status}`;
    return { ok: false, status: res.status, ms, message: hint + '：' + shortErr(text) };
  } catch (e) {
    return { ok: false, message: friendlyNetError(e, Math.round((cfg.timeoutMs || 30000) / 1000)) };
  }
}

// Node/undici network errors → Traditional Chinese the staff can act on (BUG-11).
const NET_ERR = {
  ENOTFOUND: '找不到這個網址，請檢查 API 地址',
  EAI_AGAIN: '無法解析這個網址（DNS 暫時沒有回應），請檢查網路後再試',
  ECONNREFUSED: '對方拒絕連線：請檢查 API 地址和埠號，或服務是否開著',
  ECONNRESET: '連線被對方中斷：請檢查 API 地址（http / https、埠號）是否正確',
  EPIPE: '連線被對方中斷：請檢查 API 地址是否正確',
  ECONNABORTED: '連線被中止，請稍後再試',
  ETIMEDOUT: '連線逾時：伺服器沒有回應，請檢查網路或 API 地址',
  UND_ERR_CONNECT_TIMEOUT: '連線逾時：伺服器沒有回應，請檢查網路或 API 地址',
  UND_ERR_HEADERS_TIMEOUT: '伺服器太久沒有回應，請稍後再試',
  UND_ERR_BODY_TIMEOUT: '伺服器太久沒有回應，請稍後再試',
  UND_ERR_SOCKET: '連線被對方中斷，請稍後再試',
  ENETUNREACH: '這台電腦目前連不上網路',
  EHOSTUNREACH: '連不到這個伺服器，請檢查網路和 API 地址',
  ENETDOWN: '這台電腦目前連不上網路',
  CERT_HAS_EXPIRED: '伺服器的 HTTPS 憑證已過期',
  CERT_NOT_YET_VALID: '伺服器的 HTTPS 憑證還沒生效，請檢查這台電腦的日期和時間',
  DEPTH_ZERO_SELF_SIGNED_CERT: '伺服器用的是自簽憑證，電腦不信任它',
  SELF_SIGNED_CERT_IN_CHAIN: '憑證鏈裡有不受信任的自簽憑證（公司網路的 HTTPS 檢查也會這樣）',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: '無法驗證伺服器的 HTTPS 憑證（缺少中繼憑證，或公司網路的 HTTPS 檢查）',
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: '無法驗證伺服器的 HTTPS 憑證（找不到簽發機構）',
  ERR_TLS_CERT_ALTNAME_INVALID: '伺服器的 HTTPS 憑證和網址不相符，請檢查 API 地址',
  ERR_SSL_WRONG_VERSION_NUMBER: '這個地址不支援 HTTPS：請改用 http://，或檢查埠號',
  EPROTO: '安全連線失敗：請檢查地址是 http 還是 https、埠號是否正確',
  ERR_INVALID_URL: 'API 地址格式不正確'
};

function friendlyNetError(e, timeoutSec) {
  if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) return `逾時（${timeoutSec || 30} 秒沒有回應）`;
  // walk the cause chain (fetch failed → cause → …) for the first code we know
  const codes = [];
  for (let x = e, i = 0; x && i < 5; x = x.cause, i++) {
    if (x.code) codes.push(String(x.code));
    if (x.errors && x.errors[0] && x.errors[0].code) codes.push(String(x.errors[0].code)); // AggregateError (IPv4 + IPv6 attempts)
  }
  for (const c of codes) {
    if (NET_ERR[c]) return NET_ERR[c];
    if (/^(ERR_SSL|ERR_TLS)/.test(c) || /CERT/.test(c)) return '安全連線（HTTPS）失敗：' + c;
  }
  const text = [e && e.message, e && e.cause && e.cause.message].filter(Boolean).join(' ');
  if (/invalid url/i.test(text)) return NET_ERR.ERR_INVALID_URL;
  // N-4: fetch refuses "bad ports" (1, 9, 25, 6000, …) before connecting — no error code, only "fetch failed" / "bad port".
  if (/bad port/i.test(text)) return '不能使用這個埠號（網路安全規則封鎖了它），請檢查 API 地址的埠號';
  // Anything else: never show the bare "fetch failed"; keep a known code for support.
  return '無法連線到 API 伺服器：請檢查 API 地址（http / https、埠號）和網路' + (codes[0] ? `（${codes[0]}）` : '');
}

function shortErr(text) {
  let t = String(text || '');
  try {
    const j = JSON.parse(t);
    t = (j.error && (j.error.message || j.error.type)) || j.message || t;
  } catch (_) {}
  t = String(t).replace(/\s+/g, ' ').trim();
  return t.length > 160 ? t.slice(0, 160) + '…' : (t || '（沒有說明）');
}

module.exports = { call, isPortFree, findFreePort, testModel, joinUrl, friendlyNetError };
