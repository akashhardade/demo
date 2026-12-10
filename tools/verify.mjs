// Engine verification suite: analytical solutions and published reference values.  node tools/verify.mjs
// Exit code 1 if any check fails.
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const E = require(join(ROOT, 'js/engine.js'));
const { nztm } = await import(join(ROOT, 'tools/fetch-lidar.mjs'));

let failed = 0;
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}
const close = (a, b, tol) => Math.abs(a - b) <= tol;

// ------------------------------------------------------------ hydraulics
function basin(N, zfn) {
  const NN = N * N, z = new Float32Array(NN);
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) z[y * N + x] = zfn(x, y);
  return z;
}
const noRain = new Float32Array(6);
const exactLoss = { cnP: 100, iaP: 0, cnI: 100, iaI: 0 }; // net rain = gross rain

{ // 1. Lake at rest (well-balanced): bumpy bed under a flat surface, walls at the edge
  const N = 48, z = basin(N, (x, y) => (x === 0 || y === 0 || x === N - 1 || y === N - 1 ? 20 : 2 + 0.8 * Math.sin(x / 3) * Math.cos(y / 4)));
  const S = new E.Solver({ N, dx: 10, z, sea: new Uint8Array(N * N), tide: 0, manning: new Float32Array(N * N).fill(0.03), hyeto: noRain, blockSec: 600, tEnd: 3600, loss: exactLoss });
  for (let i = 0; i < N * N; i++) if (z[i] < 10) S.h[i] = 5 - z[i];
  S.hmax = 5;
  while (!S.done) S.step();
  let maxDeta = 0, maxQ = 0;
  for (let i = 0; i < N * N; i++) if (z[i] < 10) { maxDeta = Math.max(maxDeta, Math.abs(z[i] + S.h[i] - 5)); maxQ = Math.max(maxQ, Math.abs(S.qx[i]), Math.abs(S.qy[i])); }
  check("Lake at rest stays at rest (float32 round-off only)", maxDeta < 1e-4 && maxQ < 1e-4, `max |Δη| ${maxDeta.toExponential(1)} m, max |q| ${maxQ.toExponential(1)} m²/s after ${S.steps} steps`);
}

{ // 2. Mass conservation: rain into a closed bowl with pits
  const N = 40, z = basin(N, (x, y) => (x === 0 || y === 0 || x === N - 1 || y === N - 1 ? 30 : 0.02 * ((x - 20) ** 2 + (y - 20) ** 2) + (((x * 7 + y * 3) % 5) === 0 ? -0.4 : 0)));
  const hy = new Float32Array(6).fill(20);
  const S = new E.Solver({ N, dx: 15, z, sea: new Uint8Array(N * N), tide: 0, manning: new Float32Array(N * N).fill(0.04), hyeto: hy, blockSec: 600, tEnd: 4 * 3600, loss: exactLoss });
  while (!S.done) S.step();
  const mb = S.massBalance(), expect = 120 / 1000 * (N * N) * 15 * 15;
  check('Volume conserved (error < 10 ppm of rain)', mb.errorPct < 1e-3 && close(mb.rain, expect, expect * 1e-6), `rain ${expect.toFixed(1)} m³ = stored ${mb.storage.toFixed(1)} + drained off the wall edges ${mb.edgeOut.toFixed(1)} m³; error ${mb.errorPct.toExponential(1)} %`);
}

{ // 3. Kinematic-wave plane: steady rain on a uniform slope → h(x) = (n r x / √S0)^(3/5)
  const N = 64, dx = 10, S0 = 0.01, n = 0.05, r = 50 / 3.6e6; // 50 mm/h
  const z = basin(N, (x, y) => (y === 0 || y === N - 1 || x === 0 ? 50 : 10 - S0 * dx * x));
  const hy = new Float32Array(48).fill(50 / 6); // 50 mm/h in 10-min blocks for 8 h
  const S = new E.Solver({ N, dx, z, sea: new Uint8Array(N * N), tide: 0, manning: new Float32Array(N * N).fill(n), hyeto: hy, blockSec: 600, tEnd: 6 * 3600, loss: exactLoss, alpha: 0.5 });
  while (!S.done) S.step();
  let worst = 0;
  const rows = [];
  for (const x of [16, 32, 48, 60]) {
    const L = (x - 0.5) * dx, h = (n * r * L / Math.sqrt(S0)) ** 0.6, sim = S.h[32 * N + x], err = Math.abs(sim - h) / h;
    worst = Math.max(worst, err);
    rows.push(`x=${x * dx} m: ${(sim * 1000).toFixed(1)} vs ${(h * 1000).toFixed(1)} mm`);
  }
  check("Steady sheet flow matches the kinematic-wave solution (within 8 %; the solver also carries diffusive effects)", worst < 0.08, `worst error ${(worst * 100).toFixed(1)} % (${rows.join('; ')})`);
}

{ // 4. Positivity: steep dry slope with a sudden pulse never produces negative depth
  const N = 32, z = basin(N, (x) => 40 - 1.2 * x);
  const hy = new Float32Array(3); hy[1] = 60;
  const S = new E.Solver({ N, dx: 5, z, sea: new Uint8Array(N * N), tide: 0, manning: new Float32Array(N * N).fill(0.03), hyeto: hy, blockSec: 600, tEnd: 1800, loss: exactLoss });
  let minH = 0;
  while (!S.done) { S.step(); for (const v of S.h) if (v < minH) minH = v; }
  const mb = S.massBalance();
  check('Depths stay non-negative on steep terrain', minH >= 0 && mb.clamp / Math.max(1, mb.rain) < 1e-6, `min depth ${minH}, clamped volume ${mb.clamp.toExponential(1)} m³`);
}

// ------------------------------------------------------------ hydrology
{ // 5. Priority-Flood fills a pit to its spill level; accumulation on a plane counts upstream cells
  const N = 16, z = basin(N, (x, y) => 10 - 0.1 * x + (x === 8 && y === 8 ? -3 : 0));
  const sea = new Uint8Array(N * N);
  const pf = E.priorityFlood(z, N, sea, 0);
  const spill = Math.min(...[[7, 7], [7, 8], [7, 9], [8, 7], [8, 9], [9, 7], [9, 8], [9, 9]].map(([x, y]) => z[y * N + x]));
  check('Priority-Flood fills a pit to its spill level', close(pf.filled[8 * N + 8], spill, 1e-6), `filled ${pf.filled[8 * N + 8].toFixed(3)} m, spill ${spill.toFixed(3)} m`);
  const plane = basin(N, (x) => 10 - 0.1 * x), pfe = E.priorityFlood(plane, N, sea, 1e-4), rcv = E.d8Receivers(pfe.filled, N, sea), acc = E.accumulate(rcv, pfe.order);
  const row = 7, ok = [3, 9, 14].every((x) => acc[row * N + x] >= x + 1 && acc[row * N + x] <= (x + 1) * 1.5);
  let total = 0; for (let i = 0; i < N * N; i++) if (rcv[i] < 0) total += acc[i];
  check('Flow accumulation is conservative', ok && total === N * N, `outlets drain ${total} of ${N * N} cells; mid-row accumulations ${[3, 9, 14].map((x) => acc[row * N + x]).join(', ')}`);
}

// ------------------------------------------------------------ design rainfall
{
  const t = E.tp108Storm(210), sum = t.reduce((a, v) => a + v, 0);
  check('TP108 storm matches Table 2.1', close(sum, 210 * 1439.2 / 1440, 0.01) && close(t[72] * 6, (16.2 * 210) / 24, 0.01), `24-h total ${sum.toFixed(2)} mm, 12:00–12:10 intensity ${(t[72] * 6).toFixed(1)} mm/h (= 16.2 × I24)`);
  const ddf = { 10: 16.3, 20: 24.8, 30: 31.5, 60: 49.6, 120: 66.8, 360: 110.9, 720: 152.2, 1440: 208 }, ns = E.nestedStorm(ddf);
  const worst = Math.max(...Object.entries(ddf).map(([d, v]) => Math.abs(E.maxBurst(ns, +d) - v) / v));
  check('Nested storm reproduces every HIRDS duration', worst < 0.001, `worst error ${(worst * 100).toFixed(3)} % over 10 min – 24 h`);
  check('HIRDS v4 Table 6 change factors', E.ccPctPerDegree(24, 100) === 8.6 && E.ccPctPerDegree(1, 100) === 13.6 && E.ccPctPerDegree(1 / 6, 100) === 13.6 && E.ccPctPerDegree(6, 10) === 10.8, `24 h/100 y ${E.ccPctPerDegree(24, 100)} %, 1 h/100 y ${E.ccPctPerDegree(1, 100)} %, 6 h/10 y ${E.ccPctPerDegree(6, 10)} % per °C; ×3.8 °C on 24 h = ${(8.6 * 3.8).toFixed(1)} % (Auckland Council uses 32.7 %)`);
  const q = E.scsRunoff(100, 80, 0.2 * (25400 / 80 - 254));
  check('SCS curve-number runoff', close(q, 50.54, 0.05), `P 100 mm, CN 80 → Q ${q.toFixed(2)} mm (textbook 50.5 mm)`);
}

// ------------------------------------------------------------ geodesy & validation maths
{
  const [e, n] = nztm(-36.749306, 174.6937182);
  check('NZTM2000 projection', close(e, 1751200, 0.05) && close(n, 5931600, 0.05), `LINZ tile BA31_10000_0305 corner → ${e.toFixed(2)}, ${n.toFixed(2)} (expected 1751200, 5931600)`);
  const W = 20, a = new Uint8Array(W * W), b = new Uint8Array(W * W), dom = new Uint8Array(W * W).fill(1);
  E.fillRing([2, 2, 12, 2, 12, 12, 2, 12], W, a); E.fillRing([7, 2, 17, 2, 17, 12, 7, 12], W, b);
  const c = E.contingency(a, b, dom);
  check('Flood-extent contingency scores', c.tp === 50 && close(c.csi, 1 / 3, 1e-12) && close(c.pod, 0.5, 1e-12), `two 10×10 squares offset by half: CSI ${c.csi.toFixed(3)}, hit rate ${c.pod}`);
  // depthAt: flat water surface over sloping fine terrain → depth = WSE − ground
  const N = 4, f = 4, Wf = 16, h = new Float32Array(N * N).fill(0.5), zH = new Float32Array(N * N).fill(1), zf = new Float32Array(Wf * Wf), perm = new Uint8Array(N * N);
  for (let i = 0; i < Wf * Wf; i++) zf[i] = 1 + 0.01 * (i % Wf);
  const d = E.depthAt(h, zH, perm, zf, N, Wf, f, 2.1, 2.1), expect = 1.5 - zf[8 * Wf + 8];
  check('Depth downscaling to fine terrain', close(d, expect, 1e-6), `${d.toFixed(4)} m vs ${expect.toFixed(4)} m`);
}

console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
