'use strict';
// 傳送 HWiNFO (spec 3.4.0 §3.1/§3.2): the staff picks the official portable zip and the Pro key file once
// (copied to <userData>/hwinfo/), and sends them through the customer's tunnel with a streamed PUT.
// The key file is a licence: it is never logged, and only travels base64-encoded in the X-AS-Key header.

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

const DEST_DEFAULT = '%LOCALAPPDATA%\\AfterSale\\tools\\HWiNFO';
const ZIP_MAX = 64 * 1024 * 1024; // = the controlled side's body limit for this route
const KEY_MAX = 64 * 1024;
const EXES = { 'hwinfo64.exe': 'x64', 'hwinfo_arm64.exe': 'arm64' };
const FILE_NAMES = { zip: 'hwinfo.zip', key: 'license.key' };

// ---------- 位置 (destination on the customer PC) ----------
// Unexpanded on purpose (%VAR% is expanded by the controlled program for its own user). The controlled side checks
// again; here we refuse what can never be right. The folder is replaced on every send and deleted at 斷開, so its
// last segment must be a dedicated HWiNFO folder — never e.g. %USERPROFILE%\Documents.
const BAD_VARS = new Set(['WINDIR', 'SYSTEMROOT', 'PROGRAMFILES', 'PROGRAMW6432', 'COMMONPROGRAMFILES', 'COMMONPROGRAMW6432', 'PROGRAMFILES(X86)', 'COMMONPROGRAMFILES(X86)']);
const BAD_TOP = /^(windows|program files|program files \(x86\))$/i;
const DEST_EXAMPLE = '請填完整路徑，例如 %LOCALAPPDATA%\\AfterSale\\tools\\HWiNFO 或 C:\\AfterSale\\HWiNFO';

function validateDest(v) {
  let s = String(v == null ? '' : v).trim().replace(/\//g, '\\');
  while (s.length > 3 && s.endsWith('\\')) s = s.slice(0, -1);
  if (!s || s.length > 200) return { ok: false, message: DEST_EXAMPLE };
  if (/^\\\\/.test(s)) return { ok: false, message: '不能用網路路徑（\\\\伺服器\\…），請填客戶電腦本機的資料夾' };
  const m = /^(?:%([A-Za-z_][A-Za-z0-9_]*)%|([A-Za-z]):)\\(.*)$/.exec(s);
  if (!m) return { ok: false, message: DEST_EXAMPLE };
  const parts = m[3] ? m[3].split('\\') : [];
  if (!parts.length || parts.some(x => !x)) return { ok: false, message: m[2] ? '不能直接放在磁碟根目錄，請指定一個資料夾，例如 C:\\AfterSale\\HWiNFO' : DEST_EXAMPLE };
  for (const x of parts) {
    if (x === '.' || x === '..') return { ok: false, message: '路徑裡不能有 . 或 ..' };
    if (/[<>:"|?*%\u0000-\u001f]/.test(x) || /[. ]$/.test(x)) return { ok: false, message: `資料夾名稱「${x}」有 Windows 不接受的字元` };
  }
  if (m[1] && BAD_VARS.has(m[1].toUpperCase())) return { ok: false, message: '不能放在 Windows 或 Program Files 資料夾' };
  if (m[2] && BAD_TOP.test(parts[0])) return { ok: false, message: '不能放在 Windows 或 Program Files 資料夾' };
  if (!/hwinfo/i.test(parts[parts.length - 1])) return { ok: false, message: '最後一層資料夾的名稱要包含 HWiNFO（每次傳送會整個換掉、斷開時會整個刪除這個資料夾）' };
  const root = m[1] ? `%${m[1]}%` : `${m[2].toUpperCase()}:`;
  return { ok: true, value: `${root}\\${parts.join('\\')}` };
}

// ---------- zip central directory ----------
// Only the names are read (end of central directory → central directory), nothing is extracted.
function zipEntryNames(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    if (size < 22) throw new Error('too small');
    const tailLen = Math.min(size, 0xffff + 22);
    const tail = Buffer.alloc(tailLen);
    fs.readSync(fd, tail, 0, tailLen, size - tailLen);
    let e = -1;
    for (let i = tailLen - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) { e = i; break; }
    if (e < 0) throw new Error('no end of central directory');
    let count = tail.readUInt16LE(e + 10);
    let cdSize = tail.readUInt32LE(e + 12);
    let cdOff = tail.readUInt32LE(e + 16);
    if (count === 0xffff || cdSize === 0xffffffff || cdOff === 0xffffffff) { // ZIP64
      const loc = e - 20;
      if (loc < 0 || tail.readUInt32LE(loc) !== 0x07064b50) throw new Error('bad zip64 locator');
      const z = Buffer.alloc(56);
      fs.readSync(fd, z, 0, 56, Number(tail.readBigUInt64LE(loc + 8)));
      if (z.readUInt32LE(0) !== 0x06064b50) throw new Error('bad zip64 record');
      count = Number(z.readBigUInt64LE(32)); cdSize = Number(z.readBigUInt64LE(40)); cdOff = Number(z.readBigUInt64LE(48));
    }
    if (cdOff + cdSize > size || cdSize > 16 * 1024 * 1024) throw new Error('bad central directory bounds');
    const cd = Buffer.alloc(cdSize);
    fs.readSync(fd, cd, 0, cdSize, cdOff);
    const names = [];
    let p = 0;
    for (let i = 0; i < count; i++) {
      if (p + 46 > cd.length || cd.readUInt32LE(p) !== 0x02014b50) throw new Error('bad central directory entry');
      const flags = cd.readUInt16LE(p + 8);
      const n = cd.readUInt16LE(p + 28), x = cd.readUInt16LE(p + 30), c = cd.readUInt16LE(p + 32);
      const nb = cd.subarray(p + 46, p + 46 + n);
      names.push(flags & 0x800 ? nb.toString('utf8') : nb.toString('latin1'));
      p += 46 + n + x + c;
    }
    return names;
  } finally {
    fs.closeSync(fd);
  }
}

// → { ok, exes: ['x64','arm64'], entries: ['HWiNFO64.exe', …], message }
function checkZip(file) {
  let names;
  try { names = zipEntryNames(file); } catch (_) {
    return { ok: false, message: '這不是有效的 zip 檔，請選 HWiNFO 官方免安裝 zip（例如 hwi_860.zip）' };
  }
  const entries = names.filter(n => EXES[n.split(/[\\/]/).pop().toLowerCase()]);
  const exes = [...new Set(entries.map(n => EXES[n.split(/[\\/]/).pop().toLowerCase()]))].sort();
  if (!exes.length) return { ok: false, message: '這個 zip 裡沒有 HWiNFO64.exe 或 HWiNFO_ARM64.exe，請選 HWiNFO 官方免安裝 zip（例如 hwi_860.zip）' };
  return { ok: true, exes, entries };
}

// ---------- keep a copy under <userData>/hwinfo ----------
function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('error', reject).on('data', d => h.update(d)).on('end', () => resolve(h.digest('hex')));
  });
}

// kind = 'zip' | 'key'. Checks, copies (tmp → rename) and hashes the copy. → { ok, meta } | { ok:false, message }
async function importFile(kind, src, dir) {
  let st;
  try { st = fs.statSync(src); } catch (_) { return { ok: false, message: '讀不到這個檔案' }; }
  if (!st.isFile()) return { ok: false, message: '請選一個檔案' };
  let extra = {};
  if (kind === 'zip') {
    if (!/\.zip$/i.test(src)) return { ok: false, message: '請選 HWiNFO 官方免安裝 .zip（例如 hwi_860.zip）' };
    if (st.size > ZIP_MAX) return { ok: false, message: '檔案太大（上限 64 MB）。請選 HWiNFO 官方免安裝 zip' };
    const z = checkZip(src);
    if (!z.ok) return z;
    extra = { exes: z.exes, entries: z.entries };
  } else {
    if (!st.size) return { ok: false, message: '授權檔是空的' };
    if (st.size > KEY_MAX) return { ok: false, message: '授權檔太大（上限 64 KB），請確認選的是 HWiNFO 授權檔' };
  }
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, FILE_NAMES[kind]);
  const tmp = dest + '.tmp';
  try {
    fs.copyFileSync(src, tmp);
    const sha256 = await sha256File(tmp);
    const size = fs.statSync(tmp).size;
    fs.renameSync(tmp, dest);
    return { ok: true, meta: { name: path.basename(src), size, sha256, at: Date.now(), ...extra } };
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    return { ok: false, message: '無法複製檔案：' + (e.code || e.message) };
  }
}

function filePath(dir, kind) { return path.join(dir, FILE_NAMES[kind]); }

function removeFile(dir, kind) {
  try { fs.unlinkSync(filePath(dir, kind)); } catch (_) {}
}

// ---------- upload (spec §3.2) ----------
// o: { port, token, zipFile, zipSize, zipSha256, keyFile, keySha256, dest, cleanup, stallMs, responseMs }
// onProgress({ sent, total, phase: 'sending' | 'verifying' }). Returns { done: Promise<result>, abort() }.
// result: { status, json } | { aborted: true } | { error }
function uploadHwinfo(o, onProgress) {
  const progress = typeof onProgress === 'function' ? onProgress : () => {};
  let settled = false, req = null, rs = null, timer = null, aborted = false;
  let resolveDone;
  const done = new Promise(r => { resolveDone = r; });
  const finish = v => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    try { if (rs) rs.destroy(); } catch (_) {}
    try { if (req) req.destroy(); } catch (_) {} // also after an early answer: the body is never sent
    resolveDone(v);
  };
  const arm = (ms, why) => { clearTimeout(timer); timer = setTimeout(() => finish({ error: why }), ms); };
  const abort = () => { aborted = true; finish({ aborted: true }); };

  let key;
  try {
    key = fs.readFileSync(o.keyFile);
    const zs = fs.statSync(o.zipFile).size;
    if (zs !== o.zipSize) throw new Error('changed');
  } catch (_) {
    finish({ error: 'local_files' });
    return { done, abort };
  }
  const total = o.zipSize + key.length;
  let sent = key.length; // the key travels in the headers
  const headers = {
    Accept: 'application/json',
    Authorization: 'Bearer ' + o.token,
    'Content-Type': 'application/zip',
    'Content-Length': o.zipSize,
    'X-AS-Dest': encodeURIComponent(o.dest),
    'X-AS-Cleanup': o.cleanup ? '1' : '0',
    'X-AS-Zip-Sha256': o.zipSha256,
    'X-AS-Key': key.toString('base64'),
    'X-AS-Key-Sha256': o.keySha256,
    // The controlled side (hyper) checks the headers first: with 100-continue a rejected request (400 bad_dest,
    // 409 no_session, 413 …) is answered before any of the 20 MB is sent, and never races a closed socket.
    Expect: '100-continue'
  };
  key = null;
  const stallMs = o.stallMs || 60000;
  req = http.request({ host: '127.0.0.1', port: o.port, method: 'PUT', path: '/__as/v1/tools/hwinfo', headers, agent: false });
  let responded = false;
  req.on('response', res => {
    responded = true;
    // The controlled side may answer early (e.g. 409 no_session) while we are still sending: stop sending.
    if (rs) { try { rs.unpipe(req); rs.destroy(); } catch (_) {} }
    const chunks = [];
    res.on('data', c => chunks.push(c));
    res.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch (_) {}
      finish({ status: res.statusCode, json });
    });
    res.on('error', () => finish({ error: 'reset' }));
  });
  // A server that answers early and closes (EPIPE / ECONNRESET on our write) may still have sent its answer:
  // give the response parser a moment before reporting a connection error.
  req.on('error', e => {
    if (aborted) return finish({ aborted: true });
    setTimeout(() => finish({ error: e.code || 'error' }), responded ? 2000 : 300);
  });
  req.on('finish', () => { if (!settled) { progress({ sent: total, total, phase: 'verifying' }); arm(o.responseMs || 180000, 'timeout'); } });
  let started = false;
  const startBody = () => {
    if (started || settled || responded) return;
    started = true;
    rs = fs.createReadStream(o.zipFile, { highWaterMark: 256 * 1024 });
    rs.on('data', d => { sent += d.length; arm(stallMs, 'stalled'); progress({ sent: Math.min(sent, total), total, phase: 'sending' }); });
    rs.on('error', () => finish({ error: 'read' }));
    arm(stallMs, 'stalled');
    rs.pipe(req);
  };
  req.on('continue', startBody);
  setTimeout(startBody, o.continueMs || 3000); // a server that ignores Expect gets the body anyway
  req.flushHeaders();
  arm(stallMs, 'stalled');
  setImmediate(() => { if (!settled) progress({ sent, total, phase: 'sending' }); }); // after the caller has the handle
  return { done, abort };
}

module.exports = { DEST_DEFAULT, ZIP_MAX, KEY_MAX, FILE_NAMES, validateDest, zipEntryNames, checkZip, sha256File, importFile, filePath, removeFile, uploadHwinfo };
