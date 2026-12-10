// Pre-bakes open data for the demo sites so the demo runs without slow live API calls.
//   Terrain : Terrarium elevation tiles (AWS Open Data, LINZ 8 m DEM over NZ) — stored as PNG data URIs
//   Buildings: OpenStreetMap building footprints via Overpass — quantised to the site bbox
//   Coastline: OpenStreetMap natural=coastline (sea mask; stands in for LINZ coastlines)
// Usage: node tools/fetch-data.mjs [siteId ...]   |   node tools/fetch-data.mjs --coast-only [siteId ...]
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const UA = 'flood-intel-demo-data-fetch/1.0';

// Keep in sync with js/sites.js (centre + zoom + tile span define the model window)
export const SITES = {
  wairau: { lat: -36.7655, lon: 174.7350, z: 14, span: 3 },
  napier: { lat: -39.5030, lon: 176.8930, z: 14, span: 3 },
  dunedin: { lat: -45.9000, lon: 170.5150, z: 14, span: 3 },
};

const lon2x = (lon, z) => ((lon + 180) / 360) * 2 ** z;
const lat2y = (lat, z) => {
  const r = (lat * Math.PI) / 180;
  return ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** z;
};
const x2lon = (x, z) => (x / 2 ** z) * 360 - 180;
const y2lat = (y, z) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / 2 ** z))) * 180) / Math.PI;

export function tileWindow(s) {
  const cx = Math.floor(lon2x(s.lon, s.z));
  const cy = Math.floor(lat2y(s.lat, s.z));
  const h = Math.floor(s.span / 2);
  const x0 = cx - h, y0 = cy - h, x1 = x0 + s.span, y1 = y0 + s.span;
  return { x0, y0, x1, y1, west: x2lon(x0, s.z), east: x2lon(x1, s.z), north: y2lat(y0, s.z), south: y2lat(y1, s.z) };
}

async function fetchBuf(url, opts = {}, tries = 3) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { ...opts, headers: { 'User-Agent': UA, ...(opts.headers || {}) } });
      if (!r.ok) throw new Error(`${r.status} ${url}`);
      return Buffer.from(await r.arrayBuffer());
    } catch (e) {
      if (i === tries - 1) throw e;
      await new Promise((res) => setTimeout(res, 3000 * (i + 1)));
    }
  }
}

/** OSM coastline (land on the left of each way), clipped to the window expanded by 30 %. */
async function fetchCoast(w) {
  const q = `[out:json][timeout:60];way["natural"="coastline"](${w.south},${w.west},${w.north},${w.east});out geom;`;
  const res = JSON.parse((await fetchBuf('https://overpass-api.de/api/interpreter', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: 'data=' + encodeURIComponent(q),
  })).toString('utf8'));
  const mx = (w.east - w.west) * 0.3, my = (w.north - w.south) * 0.3;
  const inside = (p) => p.lon >= w.west - mx && p.lon <= w.east + mx && p.lat >= w.south - my && p.lat <= w.north + my;
  const lines = [];
  for (const el of res.elements) {
    let cur = [];
    const g = el.geometry || [];
    for (let k = 0; k < g.length; k++) {
      const keep = inside(g[k]) || (k > 0 && inside(g[k - 1])) || (k < g.length - 1 && inside(g[k + 1]));
      if (keep) cur.push(+g[k].lon.toFixed(6), +g[k].lat.toFixed(6));
      else if (cur.length) { if (cur.length >= 4) lines.push(cur); cur = []; }
    }
    if (cur.length >= 4) lines.push(cur);
  }
  return lines;
}

async function bake(id) {
  const s = SITES[id];
  const w = tileWindow(s);
  console.log(`[${id}] tiles x${w.x0}-${w.x1 - 1} y${w.y0}-${w.y1 - 1}  bbox ${w.south.toFixed(4)},${w.west.toFixed(4)},${w.north.toFixed(4)},${w.east.toFixed(4)}`);

  const tiles = [];
  for (let ty = w.y0; ty < w.y1; ty++) {
    for (let tx = w.x0; tx < w.x1; tx++) {
      const buf = await fetchBuf(`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${s.z}/${tx}/${ty}.png`);
      tiles.push('data:image/png;base64,' + buf.toString('base64'));
    }
  }
  console.log(`[${id}] ${tiles.length} terrain tiles`);

  const q = `[out:json][timeout:120];way["building"](${w.south},${w.west},${w.north},${w.east});out geom qt;`;
  const ovp = JSON.parse(
    (await fetchBuf('https://overpass-api.de/api/interpreter', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: 'data=' + encodeURIComponent(q),
    })).toString('utf8'),
  );

  // Encode: Uint16 stream of [n, type, x0, y0, x1, y1, ...] with coords quantised to bbox (≈0.1 m)
  // type: 0 other, 1 residential, 2 commercial/industrial, 3 education, 4 health, 5 civic/community/emergency, 6 minor (garage/shed)
  const typeOf = (t = {}) => {
    const b = t.building || '', a = t.amenity || '';
    if (/^(school|kindergarten|college|university)$/.test(b) || /^(school|kindergarten|college|university|childcare)$/.test(a)) return 3;
    if (/^(hospital)$/.test(b) || /^(hospital|clinic|doctors|nursing_home)$/.test(a) || t.healthcare) return 4;
    if (/^(civic|public|government|fire_station|church|community_centre)$/.test(b) || /^(fire_station|police|community_centre|place_of_worship|townhall)$/.test(a)) return 5;
    if (/^(house|residential|detached|semidetached_house|terrace|apartments|bungalow|dormitory)$/.test(b)) return 1;
    if (/^(commercial|retail|industrial|warehouse|office|supermarket|hotel|manufacture)$/.test(b) || t.shop) return 2;
    if (/^(garage|garages|shed|carport|roof|hut|greenhouse)$/.test(b)) return 6;
    return 0;
  };
  const out = [];
  let count = 0, skipped = 0;
  const qx = (lon) => Math.max(0, Math.min(65535, Math.round(((lon - w.west) / (w.east - w.west)) * 65535)));
  const qy = (lat) => Math.max(0, Math.min(65535, Math.round(((w.north - lat) / (w.north - w.south)) * 65535)));
  for (const el of ovp.elements) {
    if (!el.geometry || el.geometry.length < 4) { skipped++; continue; }
    let g = el.geometry;
    if (g[0].lat === g[g.length - 1].lat && g[0].lon === g[g.length - 1].lon) g = g.slice(0, -1);
    if (g.length > 400) { skipped++; continue; }
    out.push(g.length, typeOf(el.tags));
    for (const p of g) out.push(qx(p.lon), qy(p.lat));
    count++;
  }
  const b64 = Buffer.from(new Uint16Array(out).buffer).toString('base64');
  const coast = await fetchCoast(w);
  console.log(`[${id}] coastline: ${coast.length} lines`);
  console.log(`[${id}] ${count} buildings (${skipped} skipped), ${(b64.length / 1e6).toFixed(2)} MB encoded`);

  const payload = {
    id,
    fetched: new Date().toISOString().slice(0, 10),
    z: s.z,
    tileWindow: w,
    tiles,
    buildings: { count, encoding: 'u16 [n,type,x,y...] bbox-quantised', data: b64 },
    coast,
    sources: {
      terrain: 'Terrarium elevation tiles (AWS Open Data / Mapzen); NZ source: LINZ 8 m DEM',
      buildings: `OpenStreetMap contributors (ODbL), Overpass API, ${ovp.osm3s?.timestamp_osm_base || ''}`,
      coastline: 'OpenStreetMap natural=coastline (ODbL)',
    },
  };
  const file = join(ROOT, 'data', `${id}.js`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `window.NFIP_SITE_DATA = window.NFIP_SITE_DATA || {};\nwindow.NFIP_SITE_DATA[${JSON.stringify(id)}] = ${JSON.stringify(payload)};\n`);
  console.log(`[${id}] wrote ${file}`);
}

/** Add / refresh only the coastline in an existing data file. */
async function patchCoast(id) {
  const file = join(ROOT, 'data', `${id}.js`);
  const win = {};
  new Function('window', readFileSync(file, 'utf8'))(win);
  const payload = win.NFIP_SITE_DATA[id];
  payload.coast = await fetchCoast(payload.tileWindow);
  payload.sources.coastline = 'OpenStreetMap natural=coastline (ODbL)';
  writeFileSync(file, `window.NFIP_SITE_DATA = window.NFIP_SITE_DATA || {};\nwindow.NFIP_SITE_DATA[${JSON.stringify(id)}] = ${JSON.stringify(payload)};\n`);
  console.log(`[${id}] coastline patched: ${payload.coast.length} lines`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args[0] === '--coast-only') {
    for (const id of args.slice(1).length ? args.slice(1) : Object.keys(SITES)) { await patchCoast(id); await new Promise((r) => setTimeout(r, 1500)); }
    process.exit(0);
  }
  const ids = args.length ? args : Object.keys(SITES);
  for (const id of ids) {
    await bake(id);
    await new Promise((r) => setTimeout(r, 2000)); // be polite to Overpass
  }
}
