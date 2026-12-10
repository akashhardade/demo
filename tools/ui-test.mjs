// End-to-end browser test (headless Chrome over the DevTools protocol).
//   node tools/ui-test.mjs [outDir] [--quick]
// Exercises every tab, GPU and CPU solvers, accuracy scoring, report, package and the public view.
// Fails (exit 1) on any assertion or browser console error. Screenshots go to outDir.
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2), QUICK = args.includes('--quick');
const OUT = args.find((a) => !a.startsWith('--')) || mkdtempSync(join(tmpdir(), 'floodintel-ui-'));
mkdirSync(OUT, { recursive: true });
const CHROME = ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(existsSync);
if (!CHROME) { console.error('Chrome/Chromium not found'); process.exit(2); }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const port = 9400 + Math.floor(Math.random() * 400);
const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${join(OUT, 'profile')}`, '--window-size=1440,900', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check', '--allow-file-access-from-files', 'about:blank'], { stdio: 'ignore' });
let targets = [];
for (let i = 0; i < 60 && !targets.length; i++) { try { targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).filter((t) => t.type === 'page'); } catch {} await sleep(250); }
const ws = new WebSocket(targets[0].webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r));
let id = 0;
const pending = new Map(), errors = [];
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
  if (m.method === 'Runtime.exceptionThrown') errors.push(`exception: ${m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text}`);
  if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push(`console.error: ${m.params.args.map((a) => a.value ?? a.description).join(' ')}`);
  if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error' && !/favicon|net::ERR_INTERNET|tile|arcgisonline|nominatim/i.test(m.params.entry.text + (m.params.entry.url || ''))) errors.push(`log: ${m.params.entry.text} ${m.params.entry.url || ''}`);
});
const send = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const js = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text);
  return r.result?.result?.value;
};
const waitFor = async (expr, ms = 120000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await js(expr)) return true; await sleep(400); } return false; };
const shot = async (name) => { const r = await send('Page.captureScreenshot', { format: 'png' }); writeFileSync(join(OUT, `${name}.png`), Buffer.from(r.result.data, 'base64')); };
await send('Runtime.enable'); await send('Log.enable'); await send('Page.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

let failures = 0;
const check = (name, ok, detail = '') => { if (!ok) failures++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`); };
const A = 'window.FloodIntelApp';
const click = (sel) => js(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) throw new Error('missing ' + ${JSON.stringify(sel)}); el.click(); return true; })()`);
async function build(site, scen, grid, label) {
  await click('.tab[data-tab="build"]'); await sleep(300);
  await click(`[data-site="${site}"]`); await sleep(200);
  await click(`[data-scen="${scen}"]`); await sleep(200);
  await click(`[data-grid="${grid}"]`); await sleep(200);
  await click('[data-run]');
  const ok = await waitFor(`${A}.S.ctx && ${A}.S.ctx.site.id === '${site}' && ${A}.S.ctx.N === ${grid} && ${A}.S.ctx.buildMs && !${A}.S.running`, 600000);
  const info = await js(`(() => { const c = ${A}.S.ctx; return { ok: !!c.buildMs, engine: c.engineUsed, runS: +(c.runWallMs / 1000).toFixed(1), steps: c.solver.steps, qa: c.qaCounts, err: +c.mb.errorPct.toFixed(4), area: +c.res.areaKm2.d10.toFixed(2), csi: c.validation ? +c.validation.csi.toFixed(3) : null, f1: c.validation ? +c.validation.buildings.f1.toFixed(3) : null, stepsDone: Object.values(c.stepLog).every((s) => s.status === 'done' || s.status === 'warn') }; })()`);
  check(`Build ${label}`, ok && info.stepsDone && info.qa.fail === 0 && info.err < 0.5, JSON.stringify(info));
  await sleep(800); await shot(`build-${site}-${scen}-${grid}`);
  return info;
}

// 1. load
await send('Page.navigate', { url: pathToFileURL(join(ROOT, 'index.html')).href });
await sleep(2500);
check('Page loads without errors', errors.length === 0, errors.join(' | '));
const gpu = await js(`!!(window.GPUSolver && window.GPUSolver.supported())`);
check('WebGL2 GPU solver available', gpu, gpu ? 'float render targets supported' : 'falling back to CPU');
await shot('programme');
const trig = await js(`document.querySelectorAll('[data-trigger]').length`);
check('Programme shows change triggers', trig === 3, `${trig} triggers`);

// 2. GPU equivalence page
await send('Page.navigate', { url: pathToFileURL(join(ROOT, 'tools/gpu-test.html')).href + '#exact' });
if (await waitFor('window.__result', 60000)) {
  const r = await js('window.__result');
  check('GPU solver matches CPU solver', r.ok && r.h.maxAbs < 1e-3 && Math.abs(r.vol.cpu.rain - r.vol.gpu.rain) < 1 && Math.abs(r.vol.cpu.storage - r.vol.gpu.storage) / r.vol.cpu.storage < 1e-3, r.ok ? `max |Δh| ${r.h.maxAbs.toExponential(1)} m, storage ${r.vol.cpu.storage.toFixed(0)} vs ${r.vol.gpu.storage.toFixed(0)} m³` : r.error);
} else check('GPU solver matches CPU solver', false, 'timed out');
await send('Page.navigate', { url: pathToFileURL(join(ROOT, 'index.html')).href });
await sleep(2500);

// 3. builds
const grids = gpu ? (QUICK ? [192] : [192, 384]) : [192]; // 7.7 m takes 12+ min on integrated graphics; run it manually
const acc = {};
for (const g of grids) acc[g] = await build('wairau', 'aep1cc', g, `Wairau 1 % AEP future on ${g === 192 ? '31' : g === 384 ? '15' : '7.7'} m grid`);
check('Accuracy scored against council flood plains', grids.every((g) => acc[g].csi != null), grids.map((g) => `${g}: CSI ${acc[g].csi}, F1 ${acc[g].f1}`).join('; '));

// 4. QA tab
await click('.tab[data-tab="qa"]'); await sleep(1200);
const qaText = await js(`document.getElementById('panel').innerText`);
check('QA tab shows accuracy and data sources', /Critical success index/.test(qaText) && /Data & methods/i.test(qaText) && /TP108/.test(qaText) && /LiDAR/.test(qaText));
await click('[data-show-bench]'); await sleep(1500);
check('Benchmark agreement layer on map', await js(`${A}.S.layers.bench === true`));
await shot('qa-accuracy');
await click('[data-decide]'); await sleep(300);
check('Peer-review decisions can be accepted', /accepted/.test(await js(`document.getElementById('panel').innerText`)));

// 5. report + package
await click('.tab[data-tab="report"]'); await sleep(3000);
const rep = await js(`(() => { const d = document.getElementById('reportDoc'); return d ? { h2: d.querySelectorAll('h2').length, figs: d.querySelectorAll('figure img').length, acc: /Accuracy against an independent benchmark/.test(d.innerText), tp108: /TP108/.test(d.innerText) } : null; })()`);
check('Report generated with accuracy section', rep && rep.h2 >= 10 && rep.figs === 3 && rep.acc && rep.tp108, JSON.stringify(rep));
await shot('report');
await click('#repPkg'); await sleep(600);
const files = await js(`document.querySelectorAll('#modalBody [data-f]').length`);
check('Model package lists files', files >= 12, `${files} files`);
await click('#modalClose');

// 6. public view
await click('.tab[data-tab="public"]');
const pubReady = await waitFor(`(() => { const r = ${A}.S.runs['wairau|192']; return !!(r && r.aep1 && r.aep10 && r.aep1cc); })()`, 600000);
check('Public view prepares all three scenarios', pubReady);
const pick = await js(`(() => { const c = ${A}.S.runs['wairau|192'].aep1; let b = -1; for (let k = 0; k < c.B.count; k++) if (c.exposure.band[k] >= 2 && c.B.type[k] === 1) { b = k; break; } if (b < 0) return null; const [lon, lat] = c.T.toLonLat(c.B.cx[b], c.B.cy[b]); ${A}.map.fire('click', { latlng: L.latLng(lat, lon) }); return b; })()`);
await sleep(1500);
const verdict = await js(`(() => { const v = document.querySelector('.verdict'); return v ? v.innerText.split('\\n')[0] : null; })()`);
check('Public view gives a building verdict', pick != null && !!verdict, verdict || 'no verdict');
await shot('public');

// 7. other sites
if (!QUICK) {
  await build('napier', 'aep1', gpu ? 384 : 192, 'Napier 1 % AEP');
  await build('dunedin', 'aep1cc', gpu ? 384 : 192, 'South Dunedin 1 % AEP future');
}
check('No browser errors during the session', errors.length === 0, errors.slice(0, 5).join(' | '));
console.log(`\n${failures ? `${failures} FAILED` : 'All UI checks passed'} — screenshots in ${OUT}`);
ws.close(); chrome.kill();
process.exit(failures ? 1 : 0);
