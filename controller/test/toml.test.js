'use strict';
const test = require('node:test');
const assert = require('node:assert');
const t = require('../src/main/rustdesk/toml');

const PEER = [
  'password = [1, 2, 3]',
  "size = [0, 0, 0, 0]",
  "view_style = 'original'",
  'port_forwards = [',
  '    [',
  '    47001,',
  "    '127.0.0.1',",
  '    47100,',
  '],',
  ']',
  '',
  '[options]',
  "alias = 'old'",
  "codec-preference = 'auto'",
  '',
  '[ui_flutter]',
  'wm_RemoteDesktop = "{\\"width\\":1280.0}"',
  '',
  '[info]',
  "username = 'm'",
  "hostname = 'vm'",
  "platform = 'Windows'",
  ''
].join('\n');

test('reads values RustDesk writes, including multi-line arrays and escaped strings', () => {
  assert.deepStrictEqual(t.get(PEER, '', 'port_forwards'), [[47001, '127.0.0.1', 47100]]);
  assert.strictEqual(t.get(PEER, 'ui_flutter', 'wm_RemoteDesktop'), '{"width":1280.0}');
  assert.strictEqual(t.get(PEER, 'info', 'platform'), 'Windows');
  assert.strictEqual(t.get(PEER, 'options', 'missing'), undefined);
});

test('set replaces, deletes and inserts only our keys; other lines stay byte-identical', () => {
  let x = t.set(PEER, '', { password: undefined, port_forwards: [[47400, '127.0.0.1', 47321]], view_style: 'adaptive', disable_clipboard: true });
  x = t.set(x, 'options', { alias: 'AS-123456789', 'hide-toolbar': 'Y' });
  t.validate(x);
  assert.strictEqual(t.get(x, '', 'password'), undefined);
  assert.deepStrictEqual(t.get(x, '', 'port_forwards'), [[47400, '127.0.0.1', 47321]]);
  assert.strictEqual(t.get(x, '', 'disable_clipboard'), true);
  assert.strictEqual(t.get(x, 'options', 'alias'), 'AS-123456789');
  assert.strictEqual(t.get(x, 'options', 'hide-toolbar'), 'Y');
  assert.ok(x.includes("codec-preference = 'auto'"));
  assert.ok(x.includes('wm_RemoteDesktop = "{\\"width\\":1280.0}"'));
  // root keys must stay before the first table header
  const firstHeader = x.indexOf('\n[');
  assert.ok(x.indexOf('disable_clipboard') < firstHeader);
  assert.ok(x.indexOf('port_forwards') < firstHeader);
});

test('creates files and tables from scratch', () => {
  const a = t.set('', 'options', { 'custom-rendezvous-server': '129.225.174.172', key: 'jB+0HRv2NXRRANpuc9Pg9LEfAKSgsoxqlirUiuIknwU=' });
  assert.strictEqual(a, "[options]\ncustom-rendezvous-server = '129.225.174.172'\nkey = 'jB+0HRv2NXRRANpuc9Pg9LEfAKSgsoxqlirUiuIknwU='\n");
  const b = t.set("rendezvous_server = 'x'\nnat_type = 1\n", 'options', { a: 'b' });
  assert.strictEqual(b, "rendezvous_server = 'x'\nnat_type = 1\n\n[options]\na = 'b'\n");
  const c = t.set('[options]\nx = 1\n', '', { port_forwards: [[1, 'a', 2]] });
  assert.strictEqual(c, "port_forwards = [[1, 'a', 2]]\n\n[options]\nx = 1\n");
});

test('keeps CRLF line endings and strips a BOM', () => {
  const x = t.set('\ufeff[options]\r\nkey = "old"\r\n', 'options', { key: 'new' });
  assert.strictEqual(x, "[options]\r\nkey = 'new'\r\n");
});

test('serialize escapes strings that cannot be literal strings', () => {
  assert.strictEqual(t.serialize("it's"), '"it\'s"');
  assert.strictEqual(t.serialize('a\nb'), '"a\\nb"');
  assert.strictEqual(t.parseValue(t.serialize("it's \"q\"\\")), "it's \"q\"\\");
});

test('quoted keys and keys inside other tables are not confused', () => {
  const src = '[keys_confirmed]\n"129.225.174.172:21116" = true\n\n[options]\nkey = \'k\'\n';
  assert.strictEqual(t.get(src, 'keys_confirmed', '129.225.174.172:21116'), true);
  const x = t.set(src, 'options', { key: 'k2' });
  assert.ok(x.includes('"129.225.174.172:21116" = true'));
  assert.strictEqual(t.get(x, 'options', 'key'), 'k2');
});
