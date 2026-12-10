// Bakes independent benchmark data into a site's data file for accuracy assessment.
//  Wairau: Auckland Council published flood plains (1% AEP, MPD, MfE 2018 +3.8 °C; TUFLOW / InfoWorks ICM models)
//          and overland flow paths (ArcGIS Online feature services, Auckland Council open data).
// Usage: node tools/fetch-benchmark.mjs [site]
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const UA = 'flood-intel-demo-data-fetch/1.0';
const AC = 'https://services1.arcgis.com/n4yPwebTjJCmXB6W/ArcGIS/rest/services';

export const BENCHMARKS = {
  wairau: {
    floodPlains: { service: `${AC}/Flood_Plains/FeatureServer/0`, name: 'Auckland Council Flood Plains', fields: 'Hazard,YEAR_PRODUCED,Model_Type,RAINFALL_EVENT,CLIMATE_CHANGE_ADJUSTED,DEVELOPMENT_SCENARIO,SOFTWARE_USED,Company,RainfallStandard,DOCUMENT_NAME' },
    flowPaths: { service: `${AC}/Overland_Flow_Paths/FeatureServer/0`, name: 'Auckland Council Overland Flow Paths' },
  },
};

async function query(service, w, extra) {
  const all = [];
  let offset = 0;
  for (;;) {
    const params = new URLSearchParams({
      where: '1=1', geometry: `${w.west},${w.south},${w.east},${w.north}`, geometryType: 'esriGeometryEnvelope', inSR: '4326',
      spatialRel: 'esriSpatialRelIntersects', outSR: '4326', returnGeometry: 'true', geometryPrecision: '6',
      maxAllowableOffset: '0.000008', resultOffset: String(offset), resultRecordCount: '1000', f: 'json', ...extra,
    });
    const r = await fetch(`${service}/query?${params}`, { headers: { 'User-Agent': UA } });
    if (!r.ok) throw new Error(`${r.status} ${service}`);
    const d = await r.json();
    if (d.error) throw new Error(JSON.stringify(d.error));
    all.push(...d.features);
    if (!d.exceededTransferLimit || !d.features.length) break;
    offset += d.features.length;
  }
  return all;
}

async function bake(id) {
  const cfg = BENCHMARKS[id];
  if (!cfg) { console.log(`[${id}] no benchmark configured`); return; }
  const file = join(ROOT, 'data', `${id}.js`);
  const win = {};
  new Function('window', readFileSync(file, 'utf8'))(win);
  const payload = win.NFIP_SITE_DATA[id], w = payload.tileWindow;

  const fp = await query(cfg.floodPlains.service, w, { outFields: cfg.floodPlains.fields });
  const meta = {};
  for (const f of fp) for (const k of ['RAINFALL_EVENT', 'CLIMATE_CHANGE_ADJUSTED', 'DEVELOPMENT_SCENARIO', 'SOFTWARE_USED', 'Company', 'RainfallStandard', 'Model_Type', 'DOCUMENT_NAME', 'YEAR_PRODUCED']) {
    meta[k] = meta[k] || {};
    const v = String(f.attributes[k]);
    meta[k][v] = (meta[k][v] || 0) + 1;
  }
  const rings = [];
  for (const f of fp) for (const ring of f.geometry?.rings || []) rings.push(ring.flat().map((v) => +v.toFixed(6)));
  console.log(`[${id}] flood plains: ${fp.length} features, ${rings.length} rings, ${rings.reduce((s, r) => s + r.length / 2, 0)} vertices`);

  let lines = [];
  try {
    const ol = await query(cfg.flowPaths.service, w, { outFields: '*' });
    const keys = ol[0] ? Object.keys(ol[0].attributes) : [];
    const areaKey = keys.find((k) => /area|catch/i.test(k) && !/shape/i.test(k));
    for (const f of ol) for (const p of f.geometry?.paths || []) lines.push({ a: areaKey ? f.attributes[areaKey] : null, c: p.flat().map((v) => +v.toFixed(6)) });
    console.log(`[${id}] overland flow paths: ${ol.length} features (${lines.length} paths); fields: ${keys.join(', ')}; area field: ${areaKey || 'none'}`);
    payload.benchmarkFlowPaths = { name: cfg.flowPaths.name, source: cfg.flowPaths.service, areaField: areaKey || null, lines };
  } catch (e) {
    console.log(`[${id}] overland flow paths unavailable: ${e.message}`);
  }

  payload.benchmark = {
    name: cfg.floodPlains.name, source: cfg.floodPlains.service, fetched: new Date().toISOString().slice(0, 10),
    description: '1% AEP flood plain, maximum probable development, MfE 2018 climate change +3.8 °C (council hydraulic models)',
    licence: 'Auckland Council open data; no warranty of accuracy (see service terms)',
    attributes: meta, rings,
  };
  writeFileSync(file, `window.NFIP_SITE_DATA = window.NFIP_SITE_DATA || {};\nwindow.NFIP_SITE_DATA[${JSON.stringify(id)}] = ${JSON.stringify(payload)};\n`);
  console.log(`[${id}] wrote ${file} (${(readFileSync(file).length / 1e6).toFixed(1)} MB)`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const id of process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(BENCHMARKS)) await bake(id);
}
