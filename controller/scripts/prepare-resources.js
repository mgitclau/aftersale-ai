#!/usr/bin/env node
'use strict';
// Build step: copy the component manifest and download the official RustDesk exe for one arch
// (URL + SHA256 + size from components/manifest.json) into vendor/, plus third-party notices.
// Usage: node scripts/prepare-resources.js [--arch x64|arm64]

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const argArch = (() => { const i = process.argv.indexOf('--arch'); return i > 0 ? process.argv[i + 1] : null; })();
const ARCH = argArch || process.env.TARGET_ARCH || process.arch;
if (!['x64', 'arm64'].includes(ARCH)) { console.error('unsupported arch ' + ARCH); process.exit(1); }

const manifestPath = path.join(ROOT, '..', 'components', 'manifest.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const vendor = path.join(ROOT, 'vendor');
fs.mkdirSync(vendor, { recursive: true });
fs.copyFileSync(manifestPath, path.join(vendor, 'manifest.json'));

const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

async function download(url, dest) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, { redirect: 'follow' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const buf = Buffer.from(await res.arrayBuffer());
      fs.writeFileSync(dest, buf);
      return;
    } catch (e) {
      console.warn(`download failed (${attempt}/3): ${url}: ${e.message}`);
      if (attempt === 3) throw e;
      await new Promise(r => setTimeout(r, 3000 * attempt));
    }
  }
}

(async () => {
  const rd = manifest.rustdesk[ARCH];
  const dir = path.join(vendor, 'rustdesk', ARCH);
  fs.mkdirSync(dir, { recursive: true });
  const name = decodeURIComponent(rd.url.split('/').pop());
  const dest = path.join(dir, name);
  for (const f of fs.readdirSync(dir)) if (f !== name) fs.rmSync(path.join(dir, f), { force: true });
  if (!(fs.existsSync(dest) && sha256(dest) === rd.sha256)) {
    console.log(`downloading RustDesk ${manifest.rustdesk.version} (${ARCH}) …`);
    await download(rd.url, dest + '.part');
    const got = sha256(dest + '.part');
    const size = fs.statSync(dest + '.part').size;
    if (got !== rd.sha256 || (rd.size && size !== rd.size)) {
      fs.rmSync(dest + '.part', { force: true });
      throw new Error(`RustDesk checksum mismatch: got ${got} (${size} bytes), expected ${rd.sha256} (${rd.size})`);
    }
    fs.renameSync(dest + '.part', dest);
  }
  console.log(`RustDesk OK: ${path.relative(ROOT, dest)} sha256=${rd.sha256}`);

  // Third-party notices (RustDesk is AGPL-3.0: ship the licence and where to get the source).
  const lic = path.join(vendor, 'licenses');
  fs.mkdirSync(lic, { recursive: true });
  const tag = manifest.rustdesk.version;
  try {
    if (!fs.existsSync(path.join(lic, 'RustDesk-LICENCE.txt'))) await download(`https://raw.githubusercontent.com/rustdesk/rustdesk/${tag}/LICENCE`, path.join(lic, 'RustDesk-LICENCE.txt'));
  } catch (e) {
    if (process.env.CI) throw e;
    console.warn('could not fetch the RustDesk licence text: ' + e.message);
  }
  fs.writeFileSync(path.join(lic, 'THIRD-PARTY-NOTICES.txt'), [
    '售後 AI 控制中心 — third-party software',
    '',
    `RustDesk ${tag} (${name})`,
    '  Official, unmodified binary from https://github.com/rustdesk/rustdesk/releases/tag/' + tag,
    '  SHA256 ' + rd.sha256,
    '  License: GNU Affero General Public License v3.0 (see RustDesk-LICENCE.txt).',
    '  Corresponding source code: https://github.com/rustdesk/rustdesk/tree/' + tag,
    '  (including the libs/hbb_common submodule at the commit referenced by that tag).',
    '  RustDesk is a trademark of its owners; this product is not affiliated with or endorsed by RustDesk.',
    '',
    'Electron — MIT License, https://github.com/electron/electron',
    'Koffi — MIT License, https://github.com/Koromix/koffi',
    ''
  ].join('\r\n'));
  console.log('resources ready for ' + ARCH);
})().catch(e => { console.error(e.message); process.exit(1); });
