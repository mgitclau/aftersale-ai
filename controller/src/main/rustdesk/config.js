'use strict';
// RustDesk config files on the controller PC (contract §4 step 2, §6 shared machine rule).
// We merge only our own keys; approve-mode / password keys are never written.

const fs = require('fs');
const path = require('path');
const toml = require('./toml');

const B_PORT = 47321; // contract §1: fixed port of the controlled program's service

function configDir() {
  const appData = process.env.APPDATA || path.join(require('os').homedir(), 'AppData', 'Roaming');
  return path.join(appData, 'RustDesk', 'config');
}

function readText(file) {
  try { return toml.stripBom(fs.readFileSync(file, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return ''; throw e; }
}

// UTF-8 without BOM, via temp file + rename so RustDesk never reads a half-written file.
function writeText(file, text) {
  toml.validate(text);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.as-tmp';
  fs.writeFileSync(tmp, text, { encoding: 'utf8' });
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    // Rename can fail if RustDesk holds the file open for a moment; fall back to an in-place write.
    fs.writeFileSync(file, text, { encoding: 'utf8' });
    try { fs.unlinkSync(tmp); } catch (_) {}
  }
}

function mergeFile(file, table, kv) {
  const before = readText(file);
  const after = toml.set(before, table, kv);
  if (after !== before) writeText(file, after);
  return after !== before;
}

// server = { host, relay, key }
function ensureServer(server, dir) {
  const d = dir || configDir();
  const kv = { 'custom-rendezvous-server': server.host, key: server.key };
  if (server.relay) kv['relay-server'] = server.relay;
  return mergeFile(path.join(d, 'RustDesk2.toml'), 'options', kv);
}

function ensureLocalOptions(dir) {
  const d = dir || configDir();
  return mergeFile(path.join(d, 'RustDesk_local.toml'), 'options', {
    'enable-open-new-connections-in-tabs': 'N',
    'enable-confirm-closing-tabs': 'N',
    'enable-check-update': 'N'
  });
}

function peerFile(id, dir) {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error('bad peer id');
  return path.join(dir || configDir(), 'peers', id + '.toml');
}

// Local port of an existing `[[P, '127.0.0.1', 47321]]` mapping, if any.
function readPeerPort(id, dir) {
  const v = toml.get(readText(peerFile(id, dir)), '', 'port_forwards');
  if (!Array.isArray(v)) return null;
  const hit = v.find(x => Array.isArray(x) && x[1] === '127.0.0.1' && Number(x[2]) === B_PORT);
  return hit ? Number(hit[0]) : null;
}

// Peer file: exactly one mapping, our alias, no toolbar, adaptive scaling (fits the embedded area),
// info.platform kept/added (RustDesk deletes peer files without it). Any remembered password is dropped.
function writePeer(id, port, opts, dir) {
  const o = opts || {};
  const file = peerFile(id, dir);
  let text = readText(file);
  text = toml.set(text, '', {
    password: undefined,
    port_forwards: [[port, '127.0.0.1', B_PORT]],
    view_style: 'adaptive'
  });
  const clip = o.disableClipboard === false ? undefined : true;
  text = toml.set(text, '', { disable_clipboard: clip });
  text = toml.set(text, 'options', { alias: 'AS-' + id, 'hide-toolbar': 'Y' });
  const platform = toml.get(text, 'info', 'platform');
  if (!platform) text = toml.set(text, 'info', { platform: 'Windows' });
  writeText(file, text);
  return file;
}

// Remove a remembered password RustDesk may have written back at session end.
function scrubPeerPassword(id, dir) {
  const file = peerFile(id, dir);
  const text = readText(file);
  if (!text) return false;
  const pw = toml.get(text, '', 'password');
  if (pw === undefined || (Array.isArray(pw) && pw.length === 0)) return false;
  writeText(file, toml.set(text, '', { password: undefined }));
  return true;
}

module.exports = { B_PORT, configDir, ensureServer, ensureLocalOptions, readPeerPort, writePeer, scrubPeerPassword, peerFile, readText };
