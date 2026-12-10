'use strict';
// 傳送 HWiNFO (spec 3.4.0 §3.1/§3.2): destination check, zip central directory check, local copy, streamed upload.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const HW = require('../src/main/hwinfo');
const { hwinfoError } = require('../src/main/errors');
const { makeZip } = require('./zip-helper');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'as-hw-'));
const sha = b => crypto.createHash('sha256').update(b).digest('hex');

test('位置: valid destinations are normalised', () => {
  const ok = v => { const r = HW.validateDest(v); assert.ok(r.ok, v + ': ' + r.message); return r.value; };
  assert.strictEqual(ok(HW.DEST_DEFAULT), '%LOCALAPPDATA%\\AfterSale\\tools\\HWiNFO');
  assert.strictEqual(ok(' c:\\AfterSale\\HWiNFO\\ '), 'C:\\AfterSale\\HWiNFO');
  assert.strictEqual(ok('%APPDATA%/AfterSale/hwinfo-8'), '%APPDATA%\\AfterSale\\hwinfo-8');
  assert.strictEqual(ok('D:\\tools\\My HWiNFO'), 'D:\\tools\\My HWiNFO');
});

test('位置: refuses relative, UNC, root, Windows / Program Files, .., bad characters and non-HWiNFO folders', () => {
  const bad = (v, re) => { const r = HW.validateDest(v); assert.strictEqual(r.ok, false, v); if (re) assert.match(r.message, re, v); };
  bad('', /完整路徑/); bad('HWiNFO', /完整路徑/); bad('C:HWiNFO', /完整路徑/); bad('\\AfterSale\\HWiNFO', /完整路徑/);
  bad('\\\\server\\share\\HWiNFO', /網路路徑/);
  bad('C:\\', /根目錄/); bad('C:', /完整路徑/); bad('%LOCALAPPDATA%', /完整路徑/);
  bad('C:\\Windows\\HWiNFO', /Windows 或 Program Files/); bad('c:\\program files\\HWiNFO', /Program Files/); bad('C:\\Program Files (x86)\\HWiNFO', /Program Files/);
  bad('%WINDIR%\\HWiNFO', /Windows/); bad('%SystemRoot%\\Temp\\HWiNFO', /Windows/); bad('%ProgramFiles%\\HWiNFO', /Program Files/);
  bad('C:\\AfterSale\\..\\HWiNFO', /\.\./); bad('C:\\a\\.\\HWiNFO', /\.\./);
  bad('C:\\a\\b?c\\HWiNFO', /不接受的字元/); bad('C:\\a\\%TEMP%\\HWiNFO', /不接受的字元/); bad('C:\\a\\b.\\HWiNFO', /不接受的字元/);
  bad('%USERPROFILE%\\Documents', /包含 HWiNFO/); bad('%LOCALAPPDATA%\\Temp', /包含 HWiNFO/); bad('C:\\AfterSale', /包含 HWiNFO/);
  bad('C:\\' + 'x\\'.repeat(120) + 'HWiNFO', /完整路徑/);
});

test('zip check reads the central directory (plain and ZIP64)', () => {
  const d = tmp();
  const f = (name, buf) => { const p = path.join(d, name); fs.writeFileSync(p, buf); return p; };
  const both = f('hwi_860.zip', makeZip({ 'HWiNFO64.exe': 'x', 'HWiNFO_ARM64.exe': 'a', 'HWiNFO32.exe': 'b', 'readme.txt': 'r' }));
  assert.deepStrictEqual(HW.zipEntryNames(both), ['HWiNFO64.exe', 'HWiNFO_ARM64.exe', 'HWiNFO32.exe', 'readme.txt']);
  assert.deepStrictEqual(HW.checkZip(both), { ok: true, exes: ['arm64', 'x64'], entries: ['HWiNFO64.exe', 'HWiNFO_ARM64.exe'] });
  const z64 = f('z64.zip', makeZip({ 'hwinfo64.EXE': 'x' }, { zip64: true }));
  assert.deepStrictEqual(HW.checkZip(z64).exes, ['x64']);
  const sub = f('sub.zip', makeZip({ 'hwi/HWiNFO_ARM64.exe': 'a' }));
  assert.deepStrictEqual(HW.checkZip(sub).exes, ['arm64']);
  const none = f('none.zip', makeZip({ 'HWiNFO32.exe': 'b' }));
  assert.match(HW.checkZip(none).message, /沒有 HWiNFO64\.exe 或 HWiNFO_ARM64\.exe/);
  const junk = f('junk.zip', Buffer.from('this is not a zip file at all, really not'));
  assert.match(HW.checkZip(junk).message, /不是有效的 zip/);
  const trunc = f('trunc.zip', makeZip({ 'HWiNFO64.exe': 'x' }).subarray(0, 40));
  assert.strictEqual(HW.checkZip(trunc).ok, false);
});

test('importFile copies into <userData>/hwinfo with size + SHA256; limits', async () => {
  const src = tmp(), dir = path.join(tmp(), 'hwinfo');
  const zipBuf = makeZip({ 'HWiNFO64.exe': crypto.randomBytes(5000), 'HWiNFO_ARM64.exe': 'a' });
  fs.writeFileSync(path.join(src, 'hwi_860.zip'), zipBuf);
  const z = await HW.importFile('zip', path.join(src, 'hwi_860.zip'), dir);
  assert.ok(z.ok, z.message);
  assert.deepStrictEqual([z.meta.name, z.meta.size, z.meta.sha256, z.meta.exes], ['hwi_860.zip', zipBuf.length, sha(zipBuf), ['arm64', 'x64']]);
  assert.deepStrictEqual(fs.readFileSync(HW.filePath(dir, 'zip')), zipBuf);
  const key = Buffer.from('NAME=Test\r\nKEY=ABCD-1234\r\n');
  fs.writeFileSync(path.join(src, 'my license.txt'), key);
  const k = await HW.importFile('key', path.join(src, 'my license.txt'), dir);
  assert.ok(k.ok);
  assert.deepStrictEqual([k.meta.name, k.meta.size, k.meta.sha256], ['my license.txt', key.length, sha(key)]);
  assert.ok(!fs.readdirSync(dir).some(n => n.endsWith('.tmp')));
  fs.writeFileSync(path.join(src, 'big.key'), Buffer.alloc(64 * 1024 + 1));
  assert.match((await HW.importFile('key', path.join(src, 'big.key'), dir)).message, /64 KB/);
  fs.writeFileSync(path.join(src, 'empty.key'), '');
  assert.match((await HW.importFile('key', path.join(src, 'empty.key'), dir)).message, /空的/);
  fs.writeFileSync(path.join(src, 'hwi.7z'), zipBuf);
  assert.match((await HW.importFile('zip', path.join(src, 'hwi.7z'), dir)).message, /\.zip/);
  assert.match((await HW.importFile('zip', path.join(src, 'missing.zip'), dir)).message, /讀不到/);
  HW.removeFile(dir, 'key');
  assert.ok(!fs.existsSync(HW.filePath(dir, 'key')));
});

// A stand-in for the controlled side's PUT /__as/v1/tools/hwinfo.
function server(t, handler) {
  return new Promise(res => {
    const s = http.createServer(handler);
    s.listen(0, '127.0.0.1', () => { t.after(() => s.close()); res(s.address().port); });
  });
}
function files(size) {
  const d = tmp();
  const zip = crypto.randomBytes(size);
  const key = Buffer.from('KEY-CONTENT-ä-1234');
  fs.writeFileSync(path.join(d, 'z'), zip); fs.writeFileSync(path.join(d, 'k'), key);
  return { zipFile: path.join(d, 'z'), zipSize: zip.length, zipSha256: sha(zip), keyFile: path.join(d, 'k'), keySha256: sha(key), zip, key };
}

test('upload: headers per spec §3.2, streamed body, progress up to verifying', async t => {
  const f = files(3 * 1024 * 1024 + 17);
  let seen = null;
  const port = await server(t, (req, res) => {
    const h = crypto.createHash('sha256'); let n = 0;
    req.on('data', d => { h.update(d); n += d.length; });
    req.on('end', () => {
      seen = { method: req.method, url: req.url, headers: req.headers, n, sha: h.digest('hex') };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, version: '8.60-6120', exe: 'C:\\x\\HWiNFO64.exe', dir: 'C:\\x' }));
    });
  });
  const prog = [];
  const up = HW.uploadHwinfo({ port, token: 'tok', ...f, dest: '%LOCALAPPDATA%\\AfterSale\\tools\\HWiNFO', cleanup: true }, p => prog.push(p));
  const r = await up.done;
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.version, '8.60-6120');
  assert.strictEqual(seen.method, 'PUT');
  assert.strictEqual(seen.url, '/__as/v1/tools/hwinfo');
  assert.strictEqual(seen.headers.authorization, 'Bearer tok');
  assert.strictEqual(seen.headers['content-type'], 'application/zip');
  assert.strictEqual(Number(seen.headers['content-length']), f.zipSize);
  assert.strictEqual(seen.headers['x-as-dest'], '%25LOCALAPPDATA%25%5CAfterSale%5Ctools%5CHWiNFO');
  assert.strictEqual(decodeURIComponent(seen.headers['x-as-dest']), '%LOCALAPPDATA%\\AfterSale\\tools\\HWiNFO');
  assert.strictEqual(seen.headers['x-as-cleanup'], '1');
  assert.strictEqual(seen.headers['x-as-zip-sha256'], f.zipSha256);
  assert.deepStrictEqual(Buffer.from(seen.headers['x-as-key'], 'base64'), f.key);
  assert.strictEqual(seen.headers['x-as-key-sha256'], f.keySha256);
  assert.strictEqual(seen.n, f.zipSize); assert.strictEqual(seen.sha, f.zipSha256);
  assert.ok(prog.length > 3);
  assert.strictEqual(prog[0].sent, f.key.length);
  assert.ok(prog.every((p, i) => i === 0 || p.sent >= prog[i - 1].sent));
  assert.deepStrictEqual(prog[prog.length - 1], { sent: f.zipSize + f.key.length, total: f.zipSize + f.key.length, phase: 'verifying' });
});

test('upload: cleanup off header, early error answer, abort mid-way, stall, missing local file', async t => {
  const f = files(8 * 1024 * 1024);
  // Expect: 100-continue — a request rejected on its headers is answered before any body byte is sent
  let bodyBytes = 0;
  const p1 = await new Promise(res => {
    const s = http.createServer((req, r) => { req.on('data', d => { bodyBytes += d.length; }); req.on('end', () => r.end('{}')); });
    s.on('checkContinue', (req, r) => { r.writeHead(409, { 'content-type': 'application/json' }); r.end('{"error":"no_session"}'); });
    s.listen(0, '127.0.0.1', () => { t.after(() => s.close()); res(s.address().port); });
  });
  const r1 = await HW.uploadHwinfo({ port: p1, token: 't', ...f, dest: 'C:\\HWiNFO', cleanup: false }, () => {}).done;
  assert.strictEqual(r1.status, 409, JSON.stringify(r1));
  assert.strictEqual(bodyBytes, 0);
  assert.strictEqual(hwinfoError(r1), '這次協助已結束，請重新連線');
  // a server that answers early without 100-continue support (and closes): answer or a connection error, never a hang
  const p1b = await server(t, (req, res) => { res.writeHead(409, { 'content-type': 'application/json', connection: 'close' }); res.end('{"error":"no_session"}'); req.resume(); });
  const r1b = await HW.uploadHwinfo({ port: p1b, token: 't', ...f, dest: 'C:\\HWiNFO', cleanup: false }, () => {}).done;
  assert.ok(r1b.status === 409 || r1b.error, JSON.stringify(r1b));
  // abort: the server sees the client go away
  let aborted = false, cleanupHdr = null;
  const p2 = await server(t, req => { cleanupHdr = req.headers['x-as-cleanup']; req.on('data', () => {}); req.on('aborted', () => { aborted = true; }); req.on('close', () => { aborted = aborted || !req.complete; }); });
  const up = HW.uploadHwinfo({ port: p2, token: 't', ...f, dest: 'C:\\HWiNFO', cleanup: false }, p => { if (p.sent > 2 * 1024 * 1024) up.abort(); });
  assert.deepStrictEqual(await up.done, { aborted: true });
  await new Promise(r => setTimeout(r, 200));
  assert.strictEqual(cleanupHdr, '0');
  assert.ok(aborted, 'server should see the abort');
  // stall: the server never reads
  const p3 = await server(t, req => { req.pause(); });
  const r3 = await HW.uploadHwinfo({ port: p3, token: 't', ...files(32 * 1024 * 1024), dest: 'C:\\HWiNFO', cleanup: true, stallMs: 600 }, () => {}).done;
  assert.deepStrictEqual(r3, { error: 'stalled' });
  assert.match(hwinfoError(r3), /60 秒沒有進度/);
  // our copy changed size since it was picked
  const r4 = await HW.uploadHwinfo({ port: p3, token: 't', ...f, zipSize: f.zipSize + 1, dest: 'C:\\HWiNFO', cleanup: true }, () => {}).done;
  assert.deepStrictEqual(r4, { error: 'local_files' });
});

test('upload error codes become zh-Hant text', () => {
  const m = (status, error) => hwinfoError({ status, json: error ? { error } : null });
  assert.match(m(400, 'bad_dest'), /不能是磁碟根目錄/);

  assert.match(m(400, 'bad_key'), /授權檔/);
  assert.match(m(413, 'body_too_large'), /64 MB/);
  assert.match(m(422, 'hash_mismatch'), /SHA256/);
  assert.match(m(422, 'bad_zip'), /官方免安裝 zip/);
  assert.match(m(422, 'no_exe_for_arch'), /HWiNFO_ARM64\.exe/);
  assert.match(m(404, 'not_found'), /版本太舊/);
  assert.match(m(500, null), /傳送 HWiNFO失敗（500）/);
  // contract §3 codes added by the controlled side
  assert.match(m(400, 'bad_request'), /缺少 zip 的 SHA256/);
  assert.match(m(400, 'upload_aborted'), /60 秒沒有收到資料.*再傳一次/);
  assert.match(m(409, 'busy'), /正在清理上一次的工具/);
  assert.ok(!/其他客服/.test(m(409, 'busy')), 'busy here is not the session busy');
  assert.match(m(409, 'in_use'), /還在執行或被佔用/);
  assert.match(m(500, 'install_failed'), /安裝 HWiNFO 失敗/);
  assert.strictEqual(hwinfoError({ status: 500, json: { error: 'install_failed', message: '寫入暫存檔失敗：磁碟已滿' } }), '客戶電腦安裝 HWiNFO 失敗（寫入暫存檔失敗：磁碟已滿），請再傳一次');
  assert.match(hwinfoError({ status: 400, json: { error: 'bad_dest', message: '目標資料夾已存在且裡面有其他檔案，請換一個新的資料夾' } }), /已經有這個資料夾.*不是我們放的檔案.*新的資料夾/);
  assert.match(hwinfoError({ status: 400, json: { error: 'bad_dest', message: 'HWiNFO 位置裡有無法展開的環境變數' } }), /^客戶電腦拒絕這個位置：HWiNFO 位置裡有無法展開的環境變數。/);
});
