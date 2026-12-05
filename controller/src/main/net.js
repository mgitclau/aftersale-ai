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
  const f = fetchImpl || fetch;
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
    const msg = e.name === 'TimeoutError' || e.name === 'AbortError' ? '逾時（30 秒沒有回應）' : (e.cause && e.cause.code) || e.message;
    return { ok: false, message: '無法連線：' + msg };
  }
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

module.exports = { call, isPortFree, findFreePort, testModel, joinUrl };
