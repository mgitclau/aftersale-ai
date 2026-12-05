'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cfg = require('../src/main/rustdesk/config');
const toml = require('../src/main/rustdesk/toml');
const { titleMatches } = require('../src/main/rustdesk/manager');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'as-rd-'));

test('server and local options are merged, never overwriting other keys', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'RustDesk2.toml'), "rendezvous_server = '1.2.3.4:21116'\nnat_type = 1\n\n[options]\napprove-mode = 'password'\nkey = 'old'\n");
  cfg.ensureServer({ host: '129.225.174.172', relay: '129.225.174.172', key: 'K=' }, dir);
  const t = fs.readFileSync(path.join(dir, 'RustDesk2.toml'), 'utf8');
  assert.strictEqual(toml.get(t, 'options', 'approve-mode'), 'password'); // controlled side's key untouched
  assert.strictEqual(toml.get(t, 'options', 'key'), 'K=');
  assert.strictEqual(toml.get(t, 'options', 'custom-rendezvous-server'), '129.225.174.172');
  assert.strictEqual(toml.get(t, '', 'nat_type'), 1);
  assert.ok(!t.startsWith('﻿'));
  cfg.ensureLocalOptions(dir);
  const l = fs.readFileSync(path.join(dir, 'RustDesk_local.toml'), 'utf8');
  assert.strictEqual(toml.get(l, 'options', 'enable-open-new-connections-in-tabs'), 'N');
  assert.strictEqual(toml.get(l, 'options', 'enable-confirm-closing-tabs'), 'N');
  assert.strictEqual(toml.get(l, 'options', 'enable-check-update'), 'N');
  assert.strictEqual(toml.get(l, 'options', 'enable-port-forward-mux'), undefined);
});

test('peer file: one mapping, alias, toolbar hidden, platform kept, password dropped', () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'peers'));
  fs.writeFileSync(path.join(dir, 'peers', '857392614.toml'), "password = [9, 9]\nport_forwards = [[47001, '127.0.0.1', 22], [47002, '127.0.0.1', 47321]]\n\n[options]\ncodec-preference = 'vp9'\n\n[info]\nusername = 'u'\nplatform = 'Windows'\n");
  assert.strictEqual(cfg.readPeerPort('857392614', dir), 47002);
  cfg.writePeer('857392614', 47410, {}, dir);
  const t = fs.readFileSync(path.join(dir, 'peers', '857392614.toml'), 'utf8');
  assert.deepStrictEqual(toml.get(t, '', 'port_forwards'), [[47410, '127.0.0.1', 47321]]);
  assert.strictEqual(toml.get(t, '', 'password'), undefined);
  assert.strictEqual(toml.get(t, '', 'view_style'), 'adaptive');
  assert.strictEqual(toml.get(t, 'options', 'alias'), 'AS-857392614');
  assert.strictEqual(toml.get(t, 'options', 'hide-toolbar'), 'Y');
  assert.strictEqual(toml.get(t, 'options', 'codec-preference'), 'vp9');
  assert.strictEqual(toml.get(t, 'info', 'platform'), 'Windows');
  // new peer file gets [info] platform (RustDesk deletes peer files without it)
  cfg.writePeer('newpc01', 47411, {}, dir);
  const n = fs.readFileSync(path.join(dir, 'peers', 'newpc01.toml'), 'utf8');
  assert.strictEqual(toml.get(n, 'info', 'platform'), 'Windows');
  assert.strictEqual(cfg.readPeerPort('newpc01', dir), 47411);
  assert.throws(() => cfg.writePeer('../evil', 1, {}, dir));
});

test('window titles: our alias, exact ID, kind', () => {
  assert.ok(titleMatches('AS-857392614 - Remote Desktop - RustDesk', '857392614', 'remote'));
  assert.ok(titleMatches('AS-857392614@aftersale-vm - Port Forward - RustDesk', '857392614', 'forward'));
  assert.ok(!titleMatches('AS-8573926140 - Remote Desktop - RustDesk', '857392614', 'remote'));
  assert.ok(!titleMatches('AS-857392614 - Port Forward - RustDesk', '857392614', 'remote'));
  assert.ok(!titleMatches('857392614 - Remote Desktop - RustDesk', '857392614', 'remote'));
  assert.ok(titleMatches('AS-1 - File Transfer - RustDesk', null, 'files'));
});
