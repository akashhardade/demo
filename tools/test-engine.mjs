// Headless test of the full pipeline. Usage: node tools/test-engine.mjs [site] [scenario] [outDir]
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { inflateSync, deflateSync } from 'node:zlib';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const E = require(join(ROOT, 'js/engine.js'));
const CFG = require(join(ROOT, 'js/sites.js'));
const P = require(join(ROOT, 'js/pipeline.js'));

const [siteId = 'wairau', scen = 'aep1', outDir = join(ROOT, 'tools/out'), gridN = '192'] = process.argv.slice(2);

// --- minimal PNG decode (8-bit RGB/RGBA, non-interlaced)
function decodePNG(buf) {
  let p = 8, w, h, ct, idat = [];
  while (p < buf.length) {
    const len = buf.readUInt32BE(p), type = buf.toString('ascii', p + 4, p + 8), data = buf.subarray(p + 8, p + 8 + len);
    if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); ct = data[9]; if (data[8] !== 8 || data[12]) throw new Error('unsupported png'); }
    else if (type === 'IDAT') idat.push(data);
    p += 12 + len;
  }
  const bpp = ct === 6 ? 4 : ct === 2 ? 3 : 0;
  if (!bpp) throw new Error('png colour type ' + ct);
  const raw = inflateSync(Buffer.concat(idat)), stride = w * bpp, out = new Uint8Array(w * h * 4), prev = new Uint8Array(stride), cur = new Uint8Array(stride);
  for (let y = 0; y < h; y++) {
    const ft = raw[y * (stride + 1)], row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0, b = prev[x], c = x >= bpp ? prev[x - bpp] : 0;
      let v = row[x];
      if (ft === 1) v += a; else if (ft === 2) v += b; else if (ft === 3) v += (a + b) >> 1;
      else if (ft === 4) { const pp = a + b - c, pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      cur[x] = v & 255;
    }
    for (let x = 0; x < w; x++) { out[(y * w + x) * 4] = cur[x * bpp]; out[(y * w + x) * 4 + 1] = cur[x * bpp + 1]; out[(y * w + x) * 4 + 2] = cur[x * bpp + 2]; out[(y * w + x) * 4 + 3] = 255; }
    prev.set(cur);
  }
  return { w, h, rgba: out };
}
// --- minimal PNG encode (RGBA)
const crcT = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function encodePNG(w, h, rgba) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) Buffer.from(rgba.buffer, rgba.byteOffset + y * w * 4, w * 4).copy(raw, y * (w * 4 + 1) + 1);
  const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const ih = Buffer.alloc(13); ih.writeUInt32BE(w, 0); ih.writeUInt32BE(h, 4); ih[8] = 8; ih[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ih), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

// --- load site data
const win = {};
new Function('window', readFileSync(join(ROOT, `data/${siteId}.js`), 'utf8'))(win);
const data = win.NFIP_SITE_DATA[siteId];
const site = CFG.SITES[siteId];
const span = data.dem ? data.dem.tilesPerSide : site.span, W = 256 * span;
const mosaic = new Uint8Array(W * W * 4);
(data.dem ? data.dem.tiles : data.tiles).forEach((uri, k) => {
  const { rgba } = decodePNG(Buffer.from(uri.split(',')[1], 'base64'));
  const tx = k % span, ty = (k / span) | 0;
  for (let y = 0; y < 256; y++) mosaic.set(rgba.subarray(y * 1024, (y + 1) * 1024), ((ty * 256 + y) * W + tx * 256) * 4);
});
const b = Buffer.from(data.buildings.data, 'base64');
const u16 = new Uint16Array(b.buffer, b.byteOffset, b.length / 2);

const t = (label, fn) => { const t0 = performance.now(); const r = fn(); console.log(`  [${(performance.now() - t0).toFixed(0).padStart(5)} ms] ${label}: ${r?.summary ?? ''}`); return r; };
const ctx = P.createContext(site, scen, data, { N: +gridN });
const print = (r) => r.logs.forEach(([lvl, m]) => console.log(`        ${lvl.padEnd(5)} ${m}`));
console.log(`\n== ${site.name} · ${CFG.SCENARIOS[scen].long}`);
print(t('ingest', () => P.ingest(ctx, mosaic, u16)));
print(t('terrain', () => P.terrain(ctx)));
print(t('hydro', () => P.hydro(ctx)));
print(t('mesh', () => P.mesh(ctx)));
print(t('bcs', () => P.bcs(ctx)));
const S = P.createSolver(ctx);
const t0 = performance.now();
while (!S.done) S.run(50, () => performance.now());
const wall = performance.now() - t0;
print(t('run', () => P.runSummary(ctx, wall)));
print(t('risk', () => P.risk(ctx)));
print(t('qa', () => P.qa(ctx)));
ctx.checks.forEach((c) => console.log(`        ${c.status.padEnd(5)} ${c.group} · ${c.name}: ${c.detail}`));
console.log('  decisions:', ctx.decisions.length, 'review:', ctx.decisions.filter((d) => d.review).length);
console.log('  series a10:', S.series.filter((_, k) => k % 6 === 0).map((s) => s.a10.toFixed(2)).join(' '));

// --- preview images: hillshade + max depth (shared renderer), and hazard
mkdirSync(outDir, { recursive: true });
const R = require(join(ROOT, 'js/render.js'));
const hs = E.hillshade(ctx.elevFull, W, ctx.cellFull);
const terr = R.terrainRGBA(ctx, hs);
const compose = (layer) => {
  const img = new Uint8Array(W * W * 4);
  for (let p = 0; p < W * W; p++) {
    const o = p * 4;
    let r = 236, g = 236, b = 232; // basemap stand-in
    const ta = terr[o + 3] / 255; r = r * (1 - ta) + terr[o] * ta; g = g * (1 - ta) + terr[o + 1] * ta; b = b * (1 - ta) + terr[o + 2] * ta;
    const la = layer[o + 3] / 255; r = r * (1 - la) + layer[o] * la; g = g * (1 - la) + layer[o + 1] * la; b = b * (1 - la) + layer[o + 2] * la;
    img[o] = r; img[o + 1] = g; img[o + 2] = b; img[o + 3] = 255;
  }
  return img;
};
const dl = new Uint8ClampedArray(W * W * 4);
R.floodRGBA(ctx, S.maxH, dl, { mode: 'depth' });
writeFileSync(join(outDir, `${siteId}-${scen}-depth.png`), encodePNG(W, W, compose(dl)));
const hz = new Uint8ClampedArray(W * W * 4);
R.floodRGBA(ctx, S.maxH, hz, { mode: 'hazard', hazard: ctx.res.hazard });
writeFileSync(join(outDir, `${siteId}-${scen}-hazard.png`), encodePNG(W, W, compose(hz)));
writeFileSync(join(outDir, `${siteId}-catchments.png`), encodePNG(W, W, compose(R.catchmentRGBA(ctx))));
console.log('  wrote previews to', outDir);
