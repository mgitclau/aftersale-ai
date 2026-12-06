'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { testModel, findFreePort, isPortFree, call, friendlyNetError } = require('../src/main/net');

function fakeFetch(handler) {
  const calls = [];
  const f = async (url, opts) => { calls.push({ url, opts }); const r = handler(url, opts, calls.length); return { ok: r.status < 300, status: r.status, text: async () => JSON.stringify(r.body) }; };
  f.calls = calls;
  return f;
}

test('OpenAI-compatible test call: POST /chat/completions with Bearer key', async () => {
  const f = fakeFetch(() => ({ status: 200, body: { model: 'deepseek-v4-pro' } }));
  const r = await testModel({ format: 'openai', baseUrl: 'https://api.deepseek.com/v1/', apiKey: 'sk-x', model: 'deepseek-v4-pro' }, f);
  assert.ok(r.ok);
  assert.strictEqual(f.calls[0].url, 'https://api.deepseek.com/v1/chat/completions');
  assert.strictEqual(f.calls[0].opts.headers.authorization, 'Bearer sk-x');
  assert.strictEqual(JSON.parse(f.calls[0].opts.body).max_tokens, 16);
});

test('retries with max_completion_tokens when max_tokens is rejected', async () => {
  const f = fakeFetch((u, o, n) => n === 1 ? { status: 400, body: { error: { message: 'Unsupported parameter: max_tokens' } } } : { status: 200, body: {} });
  const r = await testModel({ format: 'openai', baseUrl: 'https://x/v1', apiKey: 'k', model: 'm' }, f);
  assert.ok(r.ok);
  assert.strictEqual(JSON.parse(f.calls[1].opts.body).max_completion_tokens, 16);
});

test('Anthropic test call: POST /messages with x-api-key and version header', async () => {
  const f = fakeFetch(() => ({ status: 401, body: { error: { type: 'authentication_error', message: 'invalid x-api-key' } } }));
  const r = await testModel({ format: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', apiKey: 'k', model: 'm' }, f);
  assert.ok(!r.ok);
  assert.match(r.message, /金鑰無效/);
  assert.strictEqual(f.calls[0].url, 'https://api.anthropic.com/v1/messages');
  assert.strictEqual(f.calls[0].opts.headers['x-api-key'], 'k');
  assert.strictEqual(f.calls[0].opts.headers['anthropic-version'], '2023-06-01');
});

test('input validation before any request', async () => {
  const f = fakeFetch(() => ({ status: 200, body: {} }));
  assert.ok(!(await testModel({ baseUrl: 'ftp://x', apiKey: 'k', model: 'm' }, f)).ok);
  assert.ok(!(await testModel({ baseUrl: 'https://x', apiKey: '', model: 'm' }, f)).ok);
  assert.strictEqual(f.calls.length, 0);
});

test('free port search skips ports somebody listens on', async () => {
  const srv = http.createServer((q, s) => { s.setHeader('content-type', 'application/json'); s.end(JSON.stringify({ product: 'aftersale-controlled', path: q.url })); });
  try {
    // Use our real search range (ephemeral ports may be reserved by Hyper-V on CI runners).
    const first = await findFreePort(47400, []);
    await new Promise((r, j) => { srv.once('error', j); srv.listen(first, '127.0.0.1', r); });
    assert.strictEqual(await isPortFree(first), false);
    const p = await findFreePort(first, [], first);
    assert.notStrictEqual(p, first);
    const excluded = await findFreePort(first, [p]);
    assert.ok(excluded !== first && excluded !== p);
    const r = await call(first, 'GET', '/info', { token: 't' });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.path, '/__as/v1/info');
  } finally {
    srv.close();
  }
});

test('contract error codes become Traditional Chinese messages', () => {
  const { apiError } = require('../src/main/errors');
  assert.match(apiError({ status: 409, json: { error: 'busy' } }), /其他客服/);
  assert.match(apiError({ status: 409, json: { error: 'agent_not_running', state: 'downloading' } }), /下載中/);
  assert.match(apiError({ status: 400, json: { error: 'unknown_version' } }), /OpenCode 版本/);
  assert.match(apiError({ status: 502, json: { error: 'pair_failed', message: 'x' } }), /配對失敗.*（x）/);
  assert.match(apiError({ status: 500, json: null }, '送出設定'), /送出設定失敗（500）/);
  assert.match(apiError(null), /無回應/);
});

test('network errors become friendly Traditional Chinese (BUG-11)', async () => {
  const fail = code => async () => { throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('x'), { code }) }); };
  const cfg = { format: 'openai', baseUrl: 'https://nope.example/v1', apiKey: 'k', model: 'm' };
  assert.strictEqual((await testModel(cfg, fail('ENOTFOUND'))).message, '找不到這個網址，請檢查 API 地址');
  for (const [code, re] of [['ECONNREFUSED', /拒絕連線/], ['ETIMEDOUT', /連線逾時/], ['UND_ERR_CONNECT_TIMEOUT', /連線逾時/], ['ECONNRESET', /中斷/],
    ['CERT_HAS_EXPIRED', /憑證已過期/], ['DEPTH_ZERO_SELF_SIGNED_CERT', /自簽憑證/], ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', /無法驗證/],
    ['ERR_TLS_CERT_ALTNAME_INVALID', /憑證和網址不相符/], ['ERR_SSL_WRONG_VERSION_NUMBER', /不支援 HTTPS/], ['EAI_AGAIN', /DNS/]]) {
    const r = await testModel(cfg, fail(code));
    assert.strictEqual(r.ok, false);
    assert.match(r.message, re, code);
    assert.ok(!r.message.includes(code), 'raw code leaked: ' + r.message);
  }
  // AggregateError (IPv4 + IPv6 attempts) and unknown codes
  const agg = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new AggregateError([Object.assign(new Error('a'), { code: 'ECONNREFUSED' })]), {}) });
  assert.match(friendlyNetError(agg), /拒絕連線/);
  assert.match(friendlyNetError(Object.assign(new Error('boom'), { cause: { code: 'EWEIRD' } })), /^無法連線到 API 伺服器：.*（EWEIRD）$/);
  // N-4: no code at all (fetch's "bad port", or anything unknown) never shows the English "fetch failed"
  const bad = friendlyNetError(Object.assign(new TypeError('fetch failed'), { cause: new Error('bad port') }));
  assert.match(bad, /埠號/); assert.ok(!/fetch failed|bad port/i.test(bad), bad);
  const bare = friendlyNetError(new TypeError('fetch failed'));
  assert.match(bare, /^無法連線到 API 伺服器：請檢查 API 地址/); assert.ok(!/fetch failed/i.test(bare), bare);
  assert.match(friendlyNetError(Object.assign(new Error('t'), { name: 'TimeoutError' }), 30), /逾時（30 秒/);
});

test('a real refused connection and a real DNS failure give friendly text', async () => {
  const port = await findFreePort(48100, []);
  const r1 = await testModel({ format: 'openai', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'k', model: 'm', timeoutMs: 5000 });
  assert.match(r1.message, /拒絕連線/, r1.message);
  // N-4: what QA hit — a port that fetch blocks (here :9, "discard") fails before connecting, without an error code
  const r3 = await testModel({ format: 'openai', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k', model: 'm', timeoutMs: 5000 });
  assert.match(r3.message, /埠號/, r3.message);
  assert.ok(!/fetch failed/i.test(r3.message), r3.message);
  const r2 = await testModel({ format: 'openai', baseUrl: 'https://no-such-host.invalid/v1', apiKey: 'k', model: 'm', timeoutMs: 8000 });
  assert.ok(!/ENOTFOUND|EAI_AGAIN/.test(r2.message), r2.message);
});
