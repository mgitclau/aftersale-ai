#!/usr/bin/env node
'use strict';
// Generates assets/icon.png + assets/icon.ico (the Demo v5 "AI" logo: blue→teal rounded square,
// dark letters). No dependencies: tiny supersampled rasterizer + PNG/ICO writers.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const inTri = (px, py, a, b, c) => {
  const s = (p, q, r) => (p[0] - r[0]) * (q[1] - r[1]) - (q[0] - r[0]) * (p[1] - r[1]);
  const P = [px, py], d1 = s(P, a, b), d2 = s(P, b, c), d3 = s(P, c, a);
  return !((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0));
};
const inPoly = (x, y, pts) => { // convex polygon as triangle fan
  for (let i = 1; i < pts.length - 1; i++) if (inTri(x, y, pts[0], pts[i], pts[i + 1])) return true;
  return false;
};
function shade(u, v) { // u,v in 0..256
  const r = 56, m = 8; // rounded square with margin
  const cx = Math.min(Math.max(u, m + r), 256 - m - r), cy = Math.min(Math.max(v, m + r), 256 - m - r);
  if ((u - cx) ** 2 + (v - cy) ** 2 > r * r) return null;
  const letter = (inTri(u, v, [58, 192], [162, 192], [110, 62]) && !inTri(u, v, [100.8, 140], [119.2, 140], [110, 117]) &&
    !inPoly(u, v, [[98.8, 160], [121.2, 160], [140, 193], [80, 193]])) || (u >= 176 && u <= 198 && v >= 62 && v <= 192);
  if (letter) return [6, 21, 35];
  const t = (u + v) / 512;
  return [Math.round(0x44 + (0x82 - 0x44) * t), Math.round(0x8f + (0xdb - 0x8f) * t), Math.round(0xf0 + (0xd0 - 0xf0) * t)];
}
function render(size) {
  const ss = 4, px = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    let r = 0, g = 0, b = 0, a = 0;
    for (let j = 0; j < ss; j++) for (let i = 0; i < ss; i++) {
      const c = shade((x + (i + 0.5) / ss) * 256 / size, (y + (j + 0.5) / ss) * 256 / size);
      if (c) { r += c[0]; g += c[1]; b += c[2]; a++; }
    }
    const o = (y * size + x) * 4;
    if (a) { px[o] = r / a; px[o + 1] = g / a; px[o + 2] = b / a; }
    px[o + 3] = Math.round(255 * a / (ss * ss));
  }
  return px;
}
const CRC = (() => { const t = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; } return t; })();
const crc32 = buf => { let c = -1; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; };
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(size) {
  const px = render(size);
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) { raw[y * (size * 4 + 1)] = 0; px.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4); }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}
const sizes = [16, 24, 32, 48, 64, 128, 256];
const pngs = sizes.map(png);
const head = Buffer.alloc(6); head.writeUInt16LE(0, 0); head.writeUInt16LE(1, 2); head.writeUInt16LE(sizes.length, 4);
let offset = 6 + 16 * sizes.length;
const dir = Buffer.concat(sizes.map((s, i) => { const e = Buffer.alloc(16); e[0] = s >= 256 ? 0 : s; e[1] = s >= 256 ? 0 : s; e.writeUInt16LE(1, 4); e.writeUInt16LE(32, 6); e.writeUInt32LE(pngs[i].length, 8); e.writeUInt32LE(offset, 12); offset += pngs[i].length; return e; }));
const out = path.join(__dirname, '..', 'assets');
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, 'icon.ico'), Buffer.concat([head, dir, ...pngs]));
fs.writeFileSync(path.join(out, 'icon.png'), png(512));
console.log('assets/icon.ico, assets/icon.png written');
