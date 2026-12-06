'use strict';
// 3.2.3: 記住這台電腦 and the typed name are committed only when the connection succeeded.
const test = require('node:test');
const assert = require('node:assert');
const { blankCustomer, connectWithCustomer } = require('../src/main/customers');

// Same split as main.js: remembered customers are persisted, the others live in memory only.
function makeBook(initial = []) {
  const saved = new Map(), transient = new Map();
  for (const c of initial) (c.remembered ? saved : transient).set(c.rid, c);
  return {
    saved, transient,
    get: rid => saved.get(rid) || transient.get(rid) || null,
    put: c => { if (c.remembered) { transient.delete(c.rid); saved.set(c.rid, c); } else { saved.delete(c.rid); transient.set(c.rid, c); } },
    remembered: () => Array.from(saved.values()).filter(c => c.remembered)
  };
}
const remembered = (rid, extra) => ({ ...blankCustomer(rid), remembered: true, ...extra });

test('failed attempt with 記住這台電腦 does not remember a new computer', async () => {
  const b = makeBook();
  const r = await connectWithCustomer(b, '123456789', { name: '黃小姐', remember: true }, async () => ({ ok: false }));
  assert.strictEqual(r.ok, false);
  assert.deepStrictEqual(b.remembered(), [], 'not in 最近連線過 / 客戶與裝置');
  assert.strictEqual(b.get('123456789').remembered, false);
  assert.strictEqual(b.get('123456789').name, '', 'typed name not committed either');
});

test('cancelled attempt (connect resolves not ok) leaves nothing remembered', async () => {
  const b = makeBook();
  await connectWithCustomer(b, '123456789', { name: '', remember: true }, async () => ({ ok: false }));
  assert.strictEqual(b.saved.size, 0);
});

test('successful attempt remembers the computer and the typed name', async () => {
  const b = makeBook();
  let shown = null;
  const r = await connectWithCustomer(b, '123456789', { name: '黃小姐', remember: true }, async n => { shown = n; return { ok: true, machineName: 'DESKTOP-1' }; });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(shown, '黃小姐', 'the tab shows the typed name while connecting');
  const c = b.saved.get('123456789');
  assert.ok(c && c.remembered);
  assert.strictEqual(c.name, '黃小姐');
  assert.strictEqual(c.device, 'DESKTOP-1');
});

test('successful attempt without 記住這台電腦 stays memory-only', async () => {
  const b = makeBook();
  await connectWithCustomer(b, '123456789', { name: '黃小姐', remember: false }, async () => ({ ok: true }));
  assert.strictEqual(b.saved.size, 0);
  assert.strictEqual(b.transient.get('123456789').name, '黃小姐');
});

test('failed attempt keeps a remembered computer and its name unchanged', async () => {
  const b = makeBook([remembered('123456789', { name: '黃小姐', device: 'PC-1', tags: ['VIP'] })]);
  let shown = null;
  await connectWithCustomer(b, '123456789', { name: '打錯的名字', remember: true }, async n => { shown = n; return { ok: false }; });
  assert.strictEqual(shown, '打錯的名字');
  const c = b.saved.get('123456789');
  assert.deepStrictEqual(c, remembered('123456789', { name: '黃小姐', device: 'PC-1', tags: ['VIP'] }));
});

test('unticking 記住 on a remembered computer does not forget it', async () => {
  const b = makeBook([remembered('123456789', { name: '黃小姐' })]);
  await connectWithCustomer(b, '123456789', { name: '', remember: false }, async n => { assert.strictEqual(n, '黃小姐'); return { ok: true }; });
  assert.ok(b.saved.get('123456789').remembered);
});

test('notes typed while connecting survive into the remembered record', async () => {
  const b = makeBook();
  await connectWithCustomer(b, '123456789', { name: '', remember: true }, async () => {
    const c = b.get('123456789'); c.memo = '連線中寫的備忘'; b.put(c);
    return { ok: true };
  });
  assert.strictEqual(b.saved.get('123456789').memo, '連線中寫的備忘');
});

test('failed first attempt then successful retry remembers it', async () => {
  const b = makeBook();
  await connectWithCustomer(b, '123456789', { name: '黃小姐', remember: true }, async () => ({ ok: false }));
  await connectWithCustomer(b, '123456789', { name: '黃小姐', remember: true }, async () => ({ ok: true }));
  assert.strictEqual(b.saved.get('123456789').name, '黃小姐');
});
