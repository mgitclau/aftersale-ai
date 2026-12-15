'use strict';
// DSH view helpers (spec 3.5.0 §5.2): pair answer, cookie details, resume pick, probe parsing, and the in-page scripts
// run against a fake page (fetch + localStorage) that checks DSH's RPC envelope the way DSH 0.3.0-rc.2 does
// (args must match the parameter names exactly: session/list {_request}, session/state|cancel {request}).
const test = require('node:test');
const assert = require('node:assert');
const vm = require('vm');
const D = require('../src/main/dsh');

// ---------- a fake DSH page ----------
function fakePage(sessions, opts) {
  const o = opts || {};
  const calls = [];
  const store = new Map(Object.entries(o.localStorage || {}));
  const ARGS = { 'session/list': ['_request'], 'session/state': ['request'], 'session/cancel': ['request'] };
  async function fetch(url, init) {
    const method = String(url).replace(/^\/api\//, '');
    const body = JSON.parse(init.body);
    calls.push({ url, method, body, init });
    assert.strictEqual(init.method, 'POST');
    assert.strictEqual(init.credentials, 'same-origin');
    assert.strictEqual(init.headers['content-type'], 'application/json');
    assert.strictEqual(body.type, 'client-request');
    assert.strictEqual(body.method, method);
    assert.ok(typeof body.rpcId === 'string' && body.rpcId);
    if (o.status) return { ok: false, status: o.status, json: async () => ({}) };
    const want = ARGS[method];
    const ok = value => ({ ok: true, status: 200, json: async () => ({ type: 'server-response', rpcId: body.rpcId, result: { ok: true, value } }) });
    const bad = code => ({ ok: true, status: 200, json: async () => ({ type: 'server-response', rpcId: body.rpcId, result: { ok: false, error: { code } } }) });
    if (!want || JSON.stringify(Object.keys(body.payload.args)) !== JSON.stringify(want)) return bad('gateway/arguments-invalid');
    if (method === 'session/list') return ok({ items: sessions.map(s => ({ ...s, projections: { values: { title: 'x' } } })) });
    const s = sessions.find(x => x.sessionId === body.payload.args.request.sessionId);
    if (!s) return bad('session/not-found');
    if (method === 'session/state') return ok({ cursor: 3, active: true, running: s.running, queue: [], pendingInput: s.pendingInput || [] });
    s.running = false; s.pendingInput = [];
    return ok({ accepted: true });
  }
  const localStorage = { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)) };
  const ctx = vm.createContext({ fetch, localStorage, setTimeout, Date, Math, JSON, Promise });
  const run = async js => JSON.parse(JSON.stringify(await vm.runInContext(js, ctx)));
  return { run, calls, store };
}

test('pair answer: cookie shape (spec §1.5) or the token-path fallback; malformed answers are refused', () => {
  const name = 'dsh-auth-kaPB7isyg8r6MukKrpGQczR4YmXYWskGPjWuTsZtjfo';
  const p = D.pairPlan({ path: '/', cookie: { name, value: 'v1.eyJhIjoxfQ.c2ln', maxAge: 2592000 } });
  assert.deepStrictEqual(p, { path: '/', cookie: { name, value: 'v1.eyJhIjoxfQ.c2ln', maxAge: 2592000 }, resumeSince: null });
  assert.deepStrictEqual(D.pairPlan({ path: '/?token=abc_DEF-1' }), { path: '/?token=abc_DEF-1', cookie: null, resumeSince: null });
  assert.strictEqual(D.pairPlan({ path: '/', cookie: { name, value: 'v1.x' } }).cookie.maxAge, 2592000, 'missing maxAge → DSH default');
  assert.throws(() => D.pairPlan({ path: '/', cookie: { name: 'a b', value: 'x' } }), /Cookie/);
  assert.throws(() => D.pairPlan({ path: '/', cookie: { name, value: 'a;b' } }), /Cookie/);
  assert.throws(() => D.pairPlan({ path: '/', cookie: { name, value: '' } }), /Cookie/);
  assert.throws(() => D.pairPlan({ path: 'http://evil/' }), /路徑/);
  assert.throws(() => D.pairPlan({ path: '//evil/' }), /路徑/);
  assert.throws(() => D.pairPlan(null), /路徑/);
  const c = D.cookieDetails('http://127.0.0.1:47401', p.cookie, 1000000 * 1000);
  assert.deepStrictEqual(c, { url: 'http://127.0.0.1:47401', name, value: 'v1.eyJhIjoxfQ.c2ln', path: '/', httpOnly: true, sameSite: 'strict', expirationDate: 1000000 + 2592000 });
});

test('pair answer: optional resumeSince (ms epoch) with either shape; anything but a positive number = no restriction', () => {
  const cookie = { name: 'dsh-auth-x', value: 'v1.a.b', maxAge: 60 };
  assert.strictEqual(D.pairPlan({ path: '/', cookie, resumeSince: 1765800000123 }).resumeSince, 1765800000123);
  assert.strictEqual(D.pairPlan({ path: '/?token=t', resumeSince: 1765800000123.7 }).resumeSince, 1765800000123);
  for (const bad of [undefined, null, 0, -5, '1765800000123', true, NaN, Infinity, {}]) {
    assert.strictEqual(D.pairPlan({ path: '/', cookie, resumeSince: bad }).resumeSince, null, String(bad));
  }
  assert.strictEqual(D.STUB_PATH, '/__as/v1/info', 'our own unauthenticated API page, never proxied to DSH');
});

test('resume: resumeSince — only a session with updatedAt >= resumeSince is reopened', () => {
  const items = [
    { sessionId: 's-blank', updatedAt: 900, blank: true },
    { sessionId: 's-old', updatedAt: 100, blank: false },
    { sessionId: 's-new', updatedAt: 500, blank: false }
  ];
  assert.strictEqual(D.pickResume({ ok: true, items, current: null }, null), 's-new', 'null = no restriction');
  assert.strictEqual(D.pickResume({ ok: true, items, current: null }, undefined), 's-new');
  assert.strictEqual(D.pickResume({ ok: true, items, current: null }, 100), 's-new');
  assert.strictEqual(D.pickResume({ ok: true, items, current: null }, 500), 's-new', 'equal counts');
  assert.strictEqual(D.pickResume({ ok: true, items, current: null }, 501), null, 'all sessions with content are older; blank never');
  // the newest allowed one wins; one below resumeSince never does
  const mixed = [{ sessionId: 'a', updatedAt: 300, blank: false }, { sessionId: 'b', updatedAt: 250, blank: false }];
  assert.strictEqual(D.pickResume({ ok: true, items: mixed, current: null }, 260), 'a');
  assert.strictEqual(D.pickResume({ ok: true, items: [{ sessionId: 'x', blank: false }], current: null }, 1), null, 'no updatedAt → not proven recent');
});

test('resume: newest session with content (blank false) by updatedAt, unless DSH already shows it', () => {
  const items = [
    { sessionId: 's-blank', updatedAt: 300, blank: true },
    { sessionId: 's-old', updatedAt: 100, blank: false },
    { sessionId: 's-new', updatedAt: 200, blank: false }
  ];
  assert.strictEqual(D.pickResume({ ok: true, items, current: 's-blank' }), 's-new');
  assert.strictEqual(D.pickResume({ ok: true, items, current: null }), 's-new');
  assert.strictEqual(D.pickResume({ ok: true, items, current: 's-new' }), null, 'already current');
  assert.strictEqual(D.pickResume({ ok: true, items: [{ sessionId: 'a', updatedAt: 1, blank: true }], current: 'a' }), null, 'only blank sessions');
  assert.strictEqual(D.pickResume({ ok: true, items: [{ sessionId: 'a', updatedAt: 1 }], current: null }), null, 'blank unknown → not picked');
  assert.strictEqual(D.pickResume({ ok: false, items: [] }), null);
  assert.strictEqual(D.pickResume(null), null);
});

test('probe parsing: running sessions; approval / question pending counts once per session', () => {
  const res = {
    ok: true,
    items: [{ sessionId: 'a', running: true }, { sessionId: 'b', running: true }, { sessionId: 'c', running: false }, { sessionId: 'd', running: true }],
    pending: { a: ['approval'], b: [], d: ['question', 'other'] }
  };
  assert.deepStrictEqual(D.parseProbe(res), { active: ['a', 'b', 'd'], pending: 2 });
  assert.deepStrictEqual(D.parseProbe({ ok: true, items: [{ sessionId: 'x', running: true }], pending: { x: ['other'] } }), { active: ['x'], pending: 0 });
  assert.deepStrictEqual(D.parseProbe({ ok: true, items: [], pending: {} }), { active: [], pending: 0 });
  assert.strictEqual(D.parseProbe({ ok: false }), null);
  assert.strictEqual(D.parseProbe(null), null);
});

test('in-page probe / cancel / resume scripts speak DSH\'s RPC envelope', async () => {
  const sessions = [
    { sessionId: 'session-a', updatedAt: 50, running: true, blank: false, pendingInput: ['approval'] },
    { sessionId: 'session-b', updatedAt: 70, running: false, blank: false },
    { sessionId: 'session-c', updatedAt: 90, running: true, blank: false, pendingInput: ['question'] },
    { sessionId: 'session-new', updatedAt: 99, running: false, blank: true }
  ];
  const page = fakePage(sessions, { localStorage: { 'dsh.sessions.current': JSON.stringify({ sessionId: 'session-new' }) } });
  const probe = await page.run(D.PROBE);
  assert.strictEqual(probe.ok, true);
  assert.deepStrictEqual(D.parseProbe(probe), { active: ['session-a', 'session-c'], pending: 2 });
  assert.deepStrictEqual(page.calls.map(c => c.method), ['session/list', 'session/state', 'session/state']);
  assert.deepStrictEqual(page.calls[0].body.payload, { args: { _request: {} } });
  assert.deepStrictEqual(page.calls[1].body.payload, { args: { request: { sessionId: 'session-a' } } });

  const resume = await page.run(D.resumeScript(2000));
  assert.strictEqual(resume.current, 'session-new');
  assert.strictEqual(D.pickResume(resume), 'session-c');
  assert.strictEqual(await page.run(D.setCurrentScript('session-c')), true);
  assert.strictEqual(page.store.get('dsh.sessions.current'), '{"sessionId":"session-c"}');

  page.calls.length = 0;
  assert.strictEqual(await page.run(D.CANCEL), 2);
  assert.deepStrictEqual(page.calls.map(c => c.method), ['session/list', 'session/cancel', 'session/cancel']);
  assert.deepStrictEqual(page.calls[1].body.payload, { args: { request: { sessionId: 'session-a' } } });
  assert.deepStrictEqual(D.parseProbe(await page.run(D.PROBE)), { active: [], pending: 0 });
});

test('probe asks the full session list only every LIST_EVERY_MS; in between session/state of running + current', async () => {
  const sessions = [
    { sessionId: 'old-1', updatedAt: 10, running: false, blank: false },
    { sessionId: 'run-1', updatedAt: 50, running: true, blank: false },
    { sessionId: 'cur', updatedAt: 90, running: false, blank: false }
  ];
  const page = fakePage(sessions, { localStorage: { 'dsh.sessions.current': JSON.stringify({ sessionId: 'cur' }) } });
  assert.deepStrictEqual(D.parseProbe(await page.run(D.PROBE)), { active: ['run-1'], pending: 0 });
  assert.deepStrictEqual(page.calls.map(c => c.method), ['session/list', 'session/state']);

  // staff starts a run in the session the UI shows; it waits for an approval → seen without a list call
  sessions[2].running = true; sessions[2].pendingInput = ['approval'];
  page.calls.length = 0;
  assert.deepStrictEqual(D.parseProbe(await page.run(D.PROBE)), { active: ['run-1', 'cur'], pending: 1 });
  assert.deepStrictEqual(page.calls.map(c => [c.method, c.body.payload.args.request && c.body.payload.args.request.sessionId]),
    [['session/state', 'run-1'], ['session/state', 'cur']]);

  // a state call failing (session gone) → not ok this round only if nothing answered, and the next round lists again
  sessions.splice(1, 1);
  page.calls.length = 0;
  assert.deepStrictEqual(D.parseProbe(await page.run(D.PROBE)), { active: ['cur'], pending: 1 });
  page.calls.length = 0;
  await page.run(D.PROBE);
  assert.strictEqual(page.calls[0].method, 'session/list');
});

test('in-page scripts: an unauthorised page (401) → probe not ok, cancel -1, resume not ok', async () => {
  const page = fakePage([], { status: 401 });
  assert.deepStrictEqual(await page.run(D.PROBE), { ok: false });
  assert.strictEqual(await page.run(D.CANCEL), -1);
  const r = await page.run(D.resumeScript(0));
  assert.deepStrictEqual(r, { ok: false, items: [], current: null, error: 'HTTP 401' });
  assert.strictEqual(D.pickResume(r), null);
});

test('resume script on the stub page: no wait (nothing writes the key there), one list call, reason on failure', async () => {
  const page = fakePage([{ sessionId: 's1', updatedAt: 1, running: false, blank: false }]);
  const t0 = Date.now();
  const r = await page.run(D.resumeScript(0));
  assert.ok(Date.now() - t0 < 300);
  assert.deepStrictEqual(r, { ok: true, items: [{ sessionId: 's1', updatedAt: 1, running: false, blank: false }], current: null, error: null });
  assert.deepStrictEqual(page.calls.map(c => c.method), ['session/list']);
  // an RPC-level error names DSH's error code; a network failure says so
  const vmBad = await vm.runInContext(D.resumeScript(0), vm.createContext({ fetch: async () => ({ ok: true, status: 200, json: async () => ({ result: { ok: false, error: { code: 'gateway/unavailable' } } }) }), localStorage: { getItem: () => null }, setTimeout, Date, Math, JSON, Promise }));
  assert.strictEqual(vmBad.error, 'RPC gateway/unavailable');
  const vmNet = await vm.runInContext(D.resumeScript(0), vm.createContext({ fetch: async () => { throw new TypeError('Failed to fetch'); }, localStorage: { getItem: () => null }, setTimeout, Date, Math, JSON, Promise }));
  assert.strictEqual(vmNet.error, 'fetch failed');
});

test('resume waits for DSH\'s front end to settle on its own session (bounded)', async () => {
  const page = fakePage([{ sessionId: 's1', updatedAt: 1, running: false, blank: false }]);
  setTimeout(() => page.store.set('dsh.sessions.current', JSON.stringify({ sessionId: 's2' })), 300);
  const t0 = Date.now();
  const r = await page.run(D.resumeScript(3000));
  assert.ok(Date.now() - t0 < 1500, 'returned once the key was there');
  assert.strictEqual(r.current, 's2');
  assert.strictEqual(D.pickResume(r), 's1');
  const page2 = fakePage([]);
  const t1 = Date.now();
  await page2.run(D.resumeScript(400));
  assert.ok(Date.now() - t1 < 1200, 'bounded wait when the front end never writes the key');
});
