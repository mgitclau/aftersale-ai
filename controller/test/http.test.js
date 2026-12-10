'use strict';
// Outbound client of the main process (3.4.0 O-4): IPv4 first, IPv6 only as a fallback, happy eyeballs.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { httpFetch, ipv4FirstLookup } = require('../src/main/http');
const { fetchModelList } = require('../src/main/models');
const { testModel } = require('../src/main/net');

// Fake resolver: name → { 4: [...] | Error, 6: [...] | Error | 'hang' }; records which families were asked.
function fakeDns(table) {
  const asked = [];
  const lk = (host, o, cb) => {
    asked.push(o.family);
    const r = (table[host] || {})[o.family];
    if (r === 'hang') return; // an AAAA lookup that never answers
    setImmediate(() => {
      if (r instanceof Error || !r) return cb(r || Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }));
      cb(null, r.map(address => ({ address, family: o.family })));
    });
  };
  lk.asked = asked;
  return lk;
}
const call = (lookup, host, opts) => new Promise(res => lookup(host, opts, (e, a, f) => res({ e, a, f })));

test('lookup: IPv4 first and the AAAA path is never asked when there is an IPv4 address', async () => {
  const dns = fakeDns({ 'api.deepseek.com': { 4: ['3.173.21.63', '3.173.21.64'], 6: 'hang' } });
  const lookup = ipv4FirstLookup(dns);
  const t0 = Date.now();
  const r = await call(lookup, 'api.deepseek.com', { all: true });
  assert.ok(Date.now() - t0 < 200);
  assert.deepStrictEqual(r.a, [{ address: '3.173.21.63', family: 4 }, { address: '3.173.21.64', family: 4 }]);
  assert.deepStrictEqual(dns.asked, [4]);
  // single-address shape (autoSelectFamily off)
  const one = await call(lookup, 'api.deepseek.com', {});
  assert.deepStrictEqual([one.a, one.f], ['3.173.21.63', 4]);
});

test('lookup: IPv6-only names still work; nothing at all → ENOTFOUND; explicit family / IP literals pass through', async () => {
  const dns = fakeDns({ 'v6.example': { 6: ['2001:db8::1'] }, 'none.example': {} });
  const lookup = ipv4FirstLookup(dns);
  assert.deepStrictEqual((await call(lookup, 'v6.example', { all: true })).a, [{ address: '2001:db8::1', family: 6 }]);
  assert.strictEqual((await call(lookup, 'none.example', { all: true })).e.code, 'ENOTFOUND');
  dns.asked.length = 0;
  await call(lookup, 'v6.example', { family: 6, all: true });
  assert.deepStrictEqual(dns.asked, [6]);
  const passed = [];
  const lit = ipv4FirstLookup((h, o, cb) => { passed.push(h); cb(null, h, 4); });
  await call(lit, '127.0.0.1', {});
  assert.deepStrictEqual(passed, ['127.0.0.1']);
});

function server(t, handler) {
  return new Promise(res => {
    const s = http.createServer(handler);
    s.listen(0, '127.0.0.1', () => { t.after(() => s.close()); res(s.address().port); });
  });
}

test('httpFetch: fetch-shaped answer, headers + body sent, redirects like fetch', async t => {
  let seen = null;
  const port = await server(t, (req, res) => {
    if (req.url === '/old') { res.writeHead(302, { location: '/v1/models' }); return res.end(); }
    let b = ''; req.on('data', d => { b += d; });
    req.on('end', () => { seen = { method: req.method, url: req.url, auth: req.headers.authorization, host: req.headers.host, body: b }; res.writeHead(401, { 'content-type': 'application/json' }); res.end('{"error":{"message":"bad key"}}'); });
  });
  const lookup = ipv4FirstLookup(fakeDns({ 'api.vendor.test': { 4: ['127.0.0.1'], 6: 'hang' } }));
  const r = await httpFetch(`http://api.vendor.test:${port}/v1/chat/completions`, { method: 'POST', headers: { authorization: 'Bearer k' }, body: '{"x":1}' }, { lookup });
  assert.strictEqual(r.ok, false); assert.strictEqual(r.status, 401);
  assert.deepStrictEqual(await r.json(), { error: { message: 'bad key' } });
  assert.deepStrictEqual(seen, { method: 'POST', url: '/v1/chat/completions', auth: 'Bearer k', host: `api.vendor.test:${port}`, body: '{"x":1}' });
  const r2 = await httpFetch(`http://api.vendor.test:${port}/old`, {}, { lookup });
  assert.strictEqual(r2.status, 401);
  assert.strictEqual(seen.url, '/v1/models'); assert.strictEqual(seen.method, 'GET');
});

test('httpFetch: an IPv6 address that does not route falls back to IPv4 (happy eyeballs)', async t => {
  const port = await server(t, (req, res) => res.end('ok'));
  // What a resolver of a broken dual-stack network hands out: the unroutable IPv6 first.
  const both = (h, o, cb) => setImmediate(() => cb(null, o.all ? [{ address: '100::1', family: 6 }, { address: '127.0.0.1', family: 4 }] : '100::1', 6));
  const t0 = Date.now();
  const r = await httpFetch(`http://dual.vendor.test:${port}/`, {}, { lookup: both });
  assert.strictEqual(await r.text(), 'ok');
  assert.ok(Date.now() - t0 < 3000, 'took ' + (Date.now() - t0) + ' ms');
});

test('timeouts and errors keep the fetch semantics friendlyNetError knows', async t => {
  const port = await server(t, () => {}); // never answers
  const lookup = ipv4FirstLookup(fakeDns({ 'slow.vendor.test': { 4: ['127.0.0.1'] } }));
  await assert.rejects(httpFetch(`http://slow.vendor.test:${port}/`, { signal: AbortSignal.timeout(300) }, { lookup }), e => e.name === 'TimeoutError');
  await assert.rejects(httpFetch('ftp://x/'), e => e.code === 'ERR_INVALID_URL');
  // through the real callers (default client): DNS failure and the timeout text
  const ml = await fetchModelList('kimi', 'global', 'k', (u, o) => httpFetch(u.replace('https://api.moonshot.ai', `http://slow.vendor.test:${port}`), o, { lookup }), { timeoutMs: 400 });
  assert.match(ml.message, /^無法取得模型清單：逾時（0 秒沒有回應）|^無法取得模型清單：逾時/);
  const tm = await testModel({ format: 'openai', baseUrl: 'https://no-such-host.invalid/v1', apiKey: 'k', model: 'm', timeoutMs: 8000 });
  assert.strictEqual(tm.message, '找不到這個網址，請檢查 API 地址');
});
