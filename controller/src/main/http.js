'use strict';
// Outbound HTTP(S) of the main process (取得模型清單, 測試連線) — a small fetch-shaped client on Node's http/https.
//
// Why not the global fetch (undici): on a dual-stack PC whose IPv6 does not route (VM 3.4.0 test, O-4: only a
// site-local fec0:: address) fetch to api.deepseek.com / api.moonshot.ai / api.minimax.io ran into its 10 s connect
// timeout while curl answered in 4 s and an IPv4-only hosts entry fixed it; dns.setDefaultResultOrder('ipv4first')
// did not help. undici's connector cannot be given a lookup without bundling undici, Node's http can:
//   - lookup: IPv4 (A records only) first; IPv6 only when the name has no IPv4 address — a broken AAAA path is
//     never waited for, and no slow AAAA lookup keeps a libuv thread busy;
//   - autoSelectFamily ("happy eyeballs", 250 ms per address) for names with several addresses.
// Only used for the model vendors; the RustDesk tunnel (127.0.0.1) keeps its own client in net.js.

const http = require('http');
const https = require('https');
const dns = require('dns');
const net = require('net');

const MAX_BODY = 8 * 1024 * 1024;
const MAX_REDIRECTS = 3;

// dns.lookup-compatible: IPv4 first, IPv6 as the fallback. Handles both call shapes ({ all: true } from
// autoSelectFamily → array; otherwise address + family).
function ipv4FirstLookup(lookupImpl) {
  const lk = lookupImpl || dns.lookup;
  return function lookup(hostname, options, callback) {
    if (typeof options === 'function') { callback = options; options = {}; }
    const o = typeof options === 'number' ? { family: options } : (options || {});
    if (net.isIP(hostname) || o.family === 4 || o.family === 6) return lk(hostname, o, callback);
    const reply = list => (o.all ? callback(null, list) : callback(null, list[0].address, list[0].family));
    lk(hostname, { ...o, family: 4, all: true }, (e4, a4) => {
      if (!e4 && Array.isArray(a4) && a4.length) return reply(a4);
      lk(hostname, { ...o, family: 6, all: true }, (e6, a6) => {
        if (!e6 && Array.isArray(a6) && a6.length) return reply(a6);
        callback(e4 || e6 || Object.assign(new Error('getaddrinfo ENOTFOUND ' + hostname), { code: 'ENOTFOUND', hostname }));
      });
    });
  };
}

// fetch(url, { method, headers, body, signal }) → { ok, status, headers, text(), json() }.
// opts: { lookup } for tests. Follows up to 3 redirects like fetch (303 / 301 / 302 on POST → GET).
function httpFetch(url, init, opts) {
  const i = init || {};
  const lookup = (opts && opts.lookup) || ipv4FirstLookup();
  return new Promise((resolve, reject) => {
    let redirects = 0;
    const go = (target, method, body) => {
      let u;
      try { u = new URL(target); } catch (e) { return reject(Object.assign(new TypeError('Invalid URL'), { code: 'ERR_INVALID_URL' })); }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return reject(Object.assign(new TypeError('Invalid URL'), { code: 'ERR_INVALID_URL' }));
      if (i.signal && i.signal.aborted) return reject(abortError(i.signal));
      const mod = u.protocol === 'https:' ? https : http;
      const headers = { ...(i.headers || {}) };
      const data = body == null ? null : Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
      if (data) headers['content-length'] = data.length; else delete headers['content-length'];
      const req = mod.request({
        protocol: u.protocol, hostname: u.hostname.replace(/^\[|\]$/g, ''), port: u.port || undefined,
        path: u.pathname + u.search, method, headers, agent: false,
        lookup, autoSelectFamily: true, autoSelectFamilyAttemptTimeout: 250, signal: i.signal
      }, res => {
        const st = res.statusCode;
        if ([301, 302, 303, 307, 308].includes(st) && res.headers.location && redirects < MAX_REDIRECTS) {
          res.resume();
          redirects++;
          const next = new URL(res.headers.location, u).toString();
          const toGet = st === 303 || ((st === 301 || st === 302) && method === 'POST');
          return go(next, toGet ? 'GET' : method, toGet ? null : body);
        }
        const chunks = [];
        let size = 0;
        res.on('data', c => { size += c.length; if (size > MAX_BODY) { req.destroy(Object.assign(new Error('response too large'), { code: 'ERR_BODY_TOO_LARGE' })); return; } chunks.push(c); });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ ok: st >= 200 && st < 300, status: st, headers: res.headers, text: async () => text, json: async () => JSON.parse(text) });
        });
        res.on('error', reject);
      });
      req.on('error', e => reject(i.signal && i.signal.aborted ? abortError(i.signal) : e));
      if (data) req.write(data);
      req.end();
    };
    go(url, String(i.method || 'GET').toUpperCase(), i.body);
  });
}

// Same shape as fetch: the signal's reason (TimeoutError for AbortSignal.timeout), else an AbortError.
function abortError(signal) {
  const r = signal && signal.reason;
  if (r instanceof Error) return r;
  return Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' });
}

module.exports = { httpFetch, ipv4FirstLookup };
