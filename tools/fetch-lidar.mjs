// Bakes LINZ 1 m LiDAR DEMs (AWS Open Data "nz-elevation", CC BY 4.0) into each site's data file.
//  - reads the 2 m overview of each Cloud-Optimised GeoTIFF with HTTP range requests (only the site window)
//  - resamples NZTM2000 (EPSG:2193, NZVD2016 heights) onto the app's Web Mercator grid at z15 (≈3.8 m)
//  - fills gaps (sea, unsurveyed) from the existing 8 m DEM tiles, after removing the datum offset
//  - compares the latest survey with the previous one → real terrain-change statistics + change raster
// Usage: node tools/fetch-lidar.mjs [site ...]      (requires `npm install` in tools/)
import { readFileSync, writeFileSync } from 'node:fs';
import { inflateSync, deflateSync } from 'node:zlib';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fromUrl } from 'geotiff';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BUCKET = 'https://nz-elevation.s3.ap-southeast-2.amazonaws.com';
const OUT_W = 1536; // 6 × 6 tiles of 256 px over the 3 × 3 z14 window (z15 equivalent)

export const LIDAR = {
  wairau: {
    primary: { name: 'Auckland Part 1 LiDAR 1m DEM (2024)', path: 'auckland/auckland-part-1_2024', captured: '2024', tiles: ['BA31_10000_0205', 'BA31_10000_0305', 'BA32_10000_0201', 'BA32_10000_0301'] },
    previous: { name: 'Auckland North LiDAR 1m DEM (2016-2018)', path: 'auckland/auckland-north_2016-2018', captured: '2016–2018', tiles: ['BA31_10000_0205', 'BA31_10000_0305', 'BA32_10000_0201', 'BA32_10000_0301'] },
  },
  napier: {
    primary: { name: "Hawke's Bay LiDAR 1m DEM (2023-2024)", path: 'hawkes-bay/hawkes-bay_2023', captured: '2023–2024', tiles: ['BJ39_10000_0502', 'BJ39_10000_0503', 'BK39_10000_0102', 'BK39_10000_0103'] },
    previous: { name: "Hawke's Bay LiDAR 1m DEM (2020-2021)", path: 'hawkes-bay/hawkes-bay_2020-2021', captured: '2020–2021', tiles: ['BJ39_10000_0502', 'BJ39_10000_0503', 'BK39_10000_0102', 'BK39_10000_0103'] },
  },
  dunedin: {
    primary: { name: 'Otago - Dunedin and Mosgiel LiDAR 1m DEM (2021)', path: 'otago/dunedin-and-mosgiel_2021', captured: '2021', tiles: ['CE17_10000_0303', 'CE17_10000_0402', 'CE17_10000_0403'] },
    fill: [{ name: 'Otago - Coastal Catchments LiDAR 1m DEM (2021)', path: 'otago/coastal-catchments_2021', captured: '2021', tiles: ['CE17_10000_0302', 'CE17_10000_0303', 'CE17_10000_0402', 'CE17_10000_0403'] }],
    previous: { name: 'Otago LiDAR 1m DEM (2016)', path: 'otago/otago_2016', captured: '2016', tiles: ['CE17_10000_0302'] },
  },
};

// ---------------------------------------------------------------- geodesy
const lon2x = (lon, z) => ((lon + 180) / 360) * 2 ** z;
const lat2y = (lat, z) => { const r = (lat * Math.PI) / 180; return ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** z; };
const x2lon = (x, z) => (x / 2 ** z) * 360 - 180;
const y2lat = (y, z) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / 2 ** z))) * 180) / Math.PI;
/** NZTM2000 forward (GRS80 transverse Mercator; LINZ parameters). */
export function nztm(lat, lon) {
  const a = 6378137, f = 1 / 298.257222101, k0 = 0.9996, lon0 = (173 * Math.PI) / 180, FE = 1600000, FN = 10000000;
  const e2 = 2 * f - f * f, ep2 = e2 / (1 - e2), phi = (lat * Math.PI) / 180, lam = (lon * Math.PI) / 180;
  const s = Math.sin(phi), c = Math.cos(phi), t = Math.tan(phi);
  const Nn = a / Math.sqrt(1 - e2 * s * s), T = t * t, C = ep2 * c * c, A = (lam - lon0) * c, e4 = e2 * e2, e6 = e4 * e2;
  const M = a * ((1 - e2 / 4 - (3 * e4) / 64 - (5 * e6) / 256) * phi - ((3 * e2) / 8 + (3 * e4) / 32 + (45 * e6) / 1024) * Math.sin(2 * phi) + ((15 * e4) / 256 + (45 * e6) / 1024) * Math.sin(4 * phi) - ((35 * e6) / 3072) * Math.sin(6 * phi));
  const x = k0 * Nn * (A + ((1 - T + C) * A ** 3) / 6 + ((5 - 18 * T + T * T + 72 * C - 58 * ep2) * A ** 5) / 120);
  const y = k0 * (M + Nn * t * ((A * A) / 2 + ((5 - T + 9 * C + 4 * C * C) * A ** 4) / 24 + ((61 - 58 * T + T * T + 600 * C - 330 * ep2) * A ** 6) / 720));
  return [FE + x, FN + y];
}

// ---------------------------------------------------------------- PNG (decode RGB/RGBA/gray 8-bit; encode RGB or gray with adaptive filters)
function decodePNG(buf) {
  let p = 8, w, h, ct, idat = [];
  while (p < buf.length) {
    const len = buf.readUInt32BE(p), type = buf.toString('ascii', p + 4, p + 8), data = buf.subarray(p + 8, p + 8 + len);
    if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); ct = data[9]; }
    else if (type === 'IDAT') idat.push(data);
    p += 12 + len;
  }
  const bpp = ct === 6 ? 4 : ct === 2 ? 3 : 1, raw = inflateSync(Buffer.concat(idat)), stride = w * bpp;
  const out = new Uint8Array(w * h * 4), prev = new Uint8Array(stride), cur = new Uint8Array(stride);
  for (let y = 0; y < h; y++) {
    const ft = raw[y * (stride + 1)], row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0, b = prev[x], c = x >= bpp ? prev[x - bpp] : 0;
      let v = row[x];
      if (ft === 1) v += a; else if (ft === 2) v += b; else if (ft === 3) v += (a + b) >> 1;
      else if (ft === 4) { const pp = a + b - c, pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      cur[x] = v & 255;
    }
    for (let x = 0; x < w; x++) for (let k = 0; k < 3; k++) out[(y * w + x) * 4 + k] = cur[x * bpp + (bpp === 1 ? 0 : k)];
    prev.set(cur);
  }
  return { w, h, rgba: out };
}
const CRC = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = (b) => { let c = 0xffffffff; for (const x of b) c = CRC[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function encodePNG(w, h, px, bpp) { // px: Uint8Array of w*h*bpp; bpp 3 (RGB) or 1 (gray)
  const stride = w * bpp, raw = Buffer.alloc((stride + 1) * h), prev = new Uint8Array(stride), filt = new Uint8Array(stride);
  for (let y = 0; y < h; y++) {
    const row = px.subarray(y * stride, (y + 1) * stride);
    let best = 0, bestSum = Infinity, bestBuf = null;
    for (let ft = 0; ft <= 4; ft++) {
      let sum = 0;
      for (let x = 0; x < stride; x++) {
        const a = x >= bpp ? row[x - bpp] : 0, b = y ? prev[x] : 0, c = x >= bpp && y ? prev[x - bpp] : 0;
        let pred = 0;
        if (ft === 1) pred = a; else if (ft === 2) pred = b; else if (ft === 3) pred = (a + b) >> 1;
        else if (ft === 4) { const pp = a + b - c, pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c); pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
        const v = (row[x] - pred) & 255;
        filt[x] = v; sum += v < 128 ? v : 256 - v;
      }
      if (sum < bestSum) { bestSum = sum; best = ft; bestBuf = Buffer.from(filt); }
    }
    raw[y * (stride + 1)] = best;
    bestBuf.copy(raw, y * (stride + 1) + 1);
    prev.set(row);
  }
  const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc32(td)); return Buffer.concat([l, td, c]); };
  const ih = Buffer.alloc(13); ih.writeUInt32BE(w, 0); ih.writeUInt32BE(h, 4); ih[8] = 8; ih[9] = bpp === 3 ? 2 : 0;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ih), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

// ---------------------------------------------------------------- LiDAR sampling
async function openTiles(spec, bbox) {
  const out = [];
  for (const t of spec.tiles) {
    const url = `${BUCKET}/${spec.path}/dem_1m/2193/${t}.tiff`;
    try {
      // large block cache: geotiff.js's BlockedSource can evict blocks mid-read on big windows
      let tiff = null;
      for (let attempt = 0; attempt < 4 && !tiff; attempt++) {
        try { tiff = await fromUrl(url, { cacheSize: 8000, blockSize: 262144 }); await tiff.getImage(1); }
        catch (e) { tiff = null; if (attempt === 3) throw e; await new Promise((r) => setTimeout(r, 1500 * (attempt + 1))); }
      }
      const img0 = await tiff.getImage(0), img = await tiff.getImage(1);
      const [ox, oy] = img0.getOrigin(), s = img0.getWidth() / img.getWidth(), res = img0.getResolution()[0] * s;
      const W = img.getWidth(), H = img.getHeight(), nodata = img0.getGDALNoData();
      // window of the overview covering the site bbox (NZTM) + 2 px margin
      const x0 = Math.max(0, Math.floor((bbox[0] - ox) / res) - 2), x1 = Math.min(W, Math.ceil((bbox[2] - ox) / res) + 2);
      const y0 = Math.max(0, Math.floor((oy - bbox[3]) / res) - 2), y1 = Math.min(H, Math.ceil((oy - bbox[1]) / res) + 2);
      if (x1 <= x0 || y1 <= y0) continue;
      const t0 = Date.now(), w = x1 - x0, h = y1 - y0, data = new Float32Array(w * h).fill(nodata);
      // read 512-aligned blocks one at a time: sparse (empty) COG blocks over the sea and transient
      // network errors then only cost that block, which stays no-data
      let failed = 0;
      for (let by = Math.floor(y0 / 512) * 512; by < y1; by += 512)
        for (let bx = Math.floor(x0 / 512) * 512; bx < x1; bx += 512) {
          const wx0 = Math.max(x0, bx), wy0 = Math.max(y0, by), wx1 = Math.min(x1, bx + 512), wy1 = Math.min(y1, by + 512);
          let block = null;
          for (let attempt = 0; attempt < 3 && !block; attempt++) {
            try { block = (await img.readRasters({ window: [wx0, wy0, wx1, wy1], samples: [0] }))[0]; }
            catch (e) { if (attempt === 2) failed++; else await new Promise((r) => setTimeout(r, 800)); }
          }
          if (!block) continue;
          const bw = wx1 - wx0;
          for (let yy = wy0; yy < wy1; yy++) data.set(block.subarray((yy - wy0) * bw, (yy - wy0 + 1) * bw), (yy - y0) * w + (wx0 - x0));
        }
      const r = [data];
      console.log(`    ${t}: ${w}×${h} px @ ${res} m in ${((Date.now() - t0) / 1000).toFixed(1)} s${failed ? ` (${failed} empty/unreadable blocks)` : ''}`);
      out.push({ name: t, url, data: r[0], w, h, ox: ox + x0 * res, oy: oy - y0 * res, res, nodata });
    } catch (e) {
      console.log(`    ${t}: unavailable (${e.message})`);
    }
  }
  return out;
}
function sampleTiles(tiles, E, N) {
  for (const t of tiles) {
    const u = (E - t.ox) / t.res - 0.5, v = (t.oy - N) / t.res - 0.5;
    if (u < 0 || v < 0 || u > t.w - 1 || v > t.h - 1) continue;
    const i0 = Math.floor(u), j0 = Math.floor(v), fx = u - i0, fy = v - j0;
    const i1 = Math.min(t.w - 1, i0 + 1), j1 = Math.min(t.h - 1, j0 + 1);
    const vals = [t.data[j0 * t.w + i0], t.data[j0 * t.w + i1], t.data[j1 * t.w + i0], t.data[j1 * t.w + i1]];
    const wts = [(1 - fx) * (1 - fy), fx * (1 - fy), (1 - fx) * fy, fx * fy];
    let s = 0, ws = 0;
    for (let k = 0; k < 4; k++) if (vals[k] !== t.nodata && vals[k] > -1000 && Number.isFinite(vals[k])) { s += vals[k] * wts[k]; ws += wts[k]; }
    if (ws > 0.25) return s / ws;
  }
  return NaN;
}

async function bake(id) {
  const file = join(ROOT, 'data', `${id}.js`);
  const win = {};
  new Function('window', readFileSync(file, 'utf8'))(win);
  const payload = win.NFIP_SITE_DATA[id];
  const tw = payload.tileWindow, z = payload.z, span = tw.x1 - tw.x0, cfg = LIDAR[id];
  console.log(`[${id}] ${cfg.primary.name}`);

  // NZTM coordinates of every output pixel centre, and the NZTM bbox of the window
  const E = new Float64Array(OUT_W * OUT_W), Nn = new Float64Array(OUT_W * OUT_W);
  const bbox = [Infinity, Infinity, -Infinity, -Infinity];
  for (let py = 0; py < OUT_W; py++) {
    const lat = y2lat(tw.y0 + ((py + 0.5) / OUT_W) * span, z);
    for (let px = 0; px < OUT_W; px++) {
      const [e, n] = nztm(lat, x2lon(tw.x0 + ((px + 0.5) / OUT_W) * span, z));
      const i = py * OUT_W + px;
      E[i] = e; Nn[i] = n;
      if (e < bbox[0]) bbox[0] = e; if (n < bbox[1]) bbox[1] = n; if (e > bbox[2]) bbox[2] = e; if (n > bbox[3]) bbox[3] = n;
    }
  }

  // existing 8 m DEM (fallback) bilinearly upsampled
  const W8 = 256 * span, dem8 = new Float32Array(W8 * W8);
  payload.tiles.forEach((uri, k) => {
    const { rgba } = decodePNG(Buffer.from(uri.split(',')[1], 'base64'));
    const tx = k % span, ty = (k / span) | 0;
    for (let y = 0; y < 256; y++) for (let x = 0; x < 256; x++) {
      const o = (y * 256 + x) * 4;
      dem8[(ty * 256 + y) * W8 + tx * 256 + x] = rgba[o] * 256 + rgba[o + 1] + rgba[o + 2] / 256 - 32768;
    }
  });
  const sample8 = (px, py) => {
    const u = ((px + 0.5) / OUT_W) * W8 - 0.5, v = ((py + 0.5) / OUT_W) * W8 - 0.5;
    const i0 = Math.max(0, Math.min(W8 - 2, Math.floor(u))), j0 = Math.max(0, Math.min(W8 - 2, Math.floor(v)));
    const fx = Math.min(1, Math.max(0, u - i0)), fy = Math.min(1, Math.max(0, v - j0));
    const a = dem8[j0 * W8 + i0], b = dem8[j0 * W8 + i0 + 1], c = dem8[(j0 + 1) * W8 + i0], d = dem8[(j0 + 1) * W8 + i0 + 1];
    return a * (1 - fx) * (1 - fy) + b * fx * (1 - fy) + c * (1 - fx) * fy + d * fx * fy;
  };

  const tilesP = await openTiles(cfg.primary, bbox);
  for (const extra of cfg.fill || []) { console.log(`[${id}] fill: ${extra.name}`); tilesP.push(...(await openTiles(extra, bbox))); }
  const dem = new Float32Array(OUT_W * OUT_W), valid = new Uint8Array(OUT_W * OUT_W);
  let nValid = 0;
  const diffs = [];
  for (let i = 0; i < dem.length; i++) {
    const v = sampleTiles(tilesP, E[i], Nn[i]);
    if (Number.isFinite(v)) {
      dem[i] = v; valid[i] = 1; nValid++;
      if (i % 97 === 0) { const o = sample8(i % OUT_W, (i / OUT_W) | 0); if (o > 2) diffs.push(v - o); }
    }
  }
  diffs.sort((a, b) => a - b);
  // median |LiDAR − 8 m DEM| on land documents how wrong the old DEM was; gaps (mostly sea) are filled without offset
  const absd = diffs.map(Math.abs).sort((a, b) => a - b);
  const oldDemError = absd.length ? absd[absd.length >> 1] : 0;
  const offset = 0;
  for (let i = 0; i < dem.length; i++) if (!valid[i]) dem[i] = sample8(i % OUT_W, (i / OUT_W) | 0) + offset;
  console.log(`[${id}] LiDAR coverage ${(100 * nValid / dem.length).toFixed(1)} % of window; median |LiDAR − old 8 m DEM| on land ${oldDemError.toFixed(2)} m`);

  // terrarium-encode into 6 × 6 PNG tiles
  const tps = OUT_W / 256, tiles = [];
  for (let ty = 0; ty < tps; ty++) for (let tx = 0; tx < tps; tx++) {
    const px = new Uint8Array(256 * 256 * 3);
    for (let y = 0; y < 256; y++) for (let x = 0; x < 256; x++) {
      const v = Math.max(0, Math.min(65535.996, dem[(ty * 256 + y) * OUT_W + tx * 256 + x] + 32768));
      const o = (y * 256 + x) * 3, r = Math.floor(v / 256), g = Math.floor(v - r * 256), b = Math.floor((v - Math.floor(v)) * 256);
      px[o] = r; px[o + 1] = g; px[o + 2] = b;
    }
    tiles.push('data:image/png;base64,' + encodePNG(256, 256, px, 3).toString('base64'));
  }

  // change detection against the previous survey
  let change = null;
  if (cfg.previous) {
    console.log(`[${id}] previous: ${cfg.previous.name}`);
    const tilesO = await openTiles(cfg.previous, bbox);
    const CW = OUT_W / 2, img = new Uint8Array(CW * CW); // int8 decimetres + 128; 0 = no data
    let both = 0, changed = 0, fill = 0, cut = 0;
    const ds = [];
    for (let cy = 0; cy < CW; cy++) for (let cx = 0; cx < CW; cx++) {
      let s = 0, n = 0;
      for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) {
        const i = (cy * 2 + dy) * OUT_W + cx * 2 + dx;
        if (!valid[i]) continue;
        const o = sampleTiles(tilesO, E[i], Nn[i]);
        if (!Number.isFinite(o)) continue;
        const d = dem[i] - o;
        s += d; n++; both++;
        if (Math.abs(d) > 0.15) changed++;
        if (d > 0.5) fill++; else if (d < -0.5) cut++;
        if (i % 13 === 0) ds.push(d);
      }
      if (n) img[cy * CW + cx] = Math.max(1, Math.min(255, Math.round((s / n) * 10) + 128));
    }
    ds.sort((a, b) => a - b);
    const px2 = (OUT_W > 0 ? (E[1] - E[0]) : 0) || 3.8;
    const cellA = px2 * px2;
    change = {
      previous: { name: cfg.previous.name, captured: cfg.previous.captured },
      comparedKm2: +((both * cellA) / 1e6).toFixed(2),
      changedPct: +((100 * changed) / Math.max(1, both)).toFixed(1),
      fillKm2: +((fill * cellA) / 1e6).toFixed(3),
      cutKm2: +((cut * cellA) / 1e6).toFixed(3),
      medianDiff: ds.length ? +ds[ds.length >> 1].toFixed(3) : 0,
      threshold: 0.15,
      raster: { W: CW, encoding: 'gray8: round(dz*10)+128, 0 = no data', png: 'data:image/png;base64,' + encodePNG(CW, CW, img, 1).toString('base64') },
    };
    console.log(`[${id}] change vs ${cfg.previous.captured}: ${change.changedPct}% of ${change.comparedKm2} km² changed > 0.15 m; fill ${change.fillKm2} km², cut ${change.cutKm2} km², median Δ ${change.medianDiff} m`);
  }

  payload.dem = {
    W: OUT_W, tilesPerSide: tps, encoding: 'terrarium', tiles,
    source: `LINZ ${[cfg.primary, ...(cfg.fill || [])].map((c) => c.name).join(' + ')}, 2 m overview of 1 m COGs (CC BY 4.0), NZVD2016`,
    survey: cfg.primary.name, captured: cfg.primary.captured,
    coveragePct: +((100 * nValid) / dem.length).toFixed(1), oldDemMedianAbsError: +oldDemError.toFixed(2),
    tilesUsed: tilesP.map((t) => t.name), datum: 'NZVD2016',
  };
  payload.change = change;
  payload.sources.terrain = payload.dem.source;
  writeFileSync(file, `window.NFIP_SITE_DATA = window.NFIP_SITE_DATA || {};\nwindow.NFIP_SITE_DATA[${JSON.stringify(id)}] = ${JSON.stringify(payload)};\n`);
  console.log(`[${id}] wrote ${file} (${(readFileSync(file).length / 1e6).toFixed(1)} MB)`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const ids = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(LIDAR);
  for (const id of ids) await bake(id);
}
