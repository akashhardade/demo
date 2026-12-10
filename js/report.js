/* Auto-generated model build report (HTML + Markdown) from a completed build context. */
(function (root) {
  'use strict';
  const pl = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  /** Composite figure: terrain + max depth + building exposure (or catchments + flow paths). */
  function figure(ctx, hs, kind) {
    const R = root.FloodRender, W = ctx.W, k = 1.5, S = Math.round(W * k);
    const base = document.createElement('canvas');
    base.width = W; base.height = W;
    const bg = base.getContext('2d');
    bg.fillStyle = '#dfe8ef'; bg.fillRect(0, 0, W, W);
    const tmp = document.createElement('canvas');
    tmp.width = W; tmp.height = W;
    const tg = tmp.getContext('2d');
    tg.putImageData(new ImageData(R.terrainRGBA(ctx, hs), W, W), 0, 0);
    bg.drawImage(tmp, 0, 0);
    if (kind === 'depth') {
      const d = new Uint8ClampedArray(W * W * 4);
      R.floodRGBA(ctx, ctx.solver.maxH, d, { mode: 'depth' });
      tg.clearRect(0, 0, W, W); tg.putImageData(new ImageData(d, W, W), 0, 0); bg.drawImage(tmp, 0, 0);
    } else if (kind === 'hazard') {
      const d = new Uint8ClampedArray(W * W * 4);
      R.floodRGBA(ctx, ctx.solver.maxH, d, { mode: 'hazard', hazard: ctx.res.hazard });
      tg.clearRect(0, 0, W, W); tg.putImageData(new ImageData(d, W, W), 0, 0); bg.drawImage(tmp, 0, 0);
    } else {
      tg.clearRect(0, 0, W, W); tg.putImageData(new ImageData(R.catchmentRGBA(ctx), W, W), 0, 0); bg.drawImage(tmp, 0, 0);
    }
    const out = document.createElement('canvas');
    out.width = S; out.height = S;
    const g = out.getContext('2d');
    g.imageSmoothingEnabled = true;
    g.drawImage(base, 0, 0, S, S);
    const sc = ctx.f * k, N = ctx.N;
    if (kind === 'depth' && ctx.exposure) {
      const B = ctx.B, cols = ['rgba(120,128,140,0.55)', R.EXPOSURE.low, R.EXPOSURE.medium, R.EXPOSURE.high];
      for (let band = 0; band < 4; band++) {
        g.beginPath();
        for (let b = 0; b < B.count; b++) {
          if (ctx.exposure.band[b] !== band || B.type[b] === 6) continue;
          const o = B.off[b], n = B.n[b];
          g.moveTo(B.X[o] * sc, B.Y[o] * sc);
          for (let q = 1; q < n; q++) g.lineTo(B.X[o + q] * sc, B.Y[o + q] * sc);
          g.closePath();
        }
        g.fillStyle = cols[band]; g.fill();
      }
    }
    if (kind === 'catchments') {
      g.lineCap = 'round'; g.strokeStyle = '#1757ac';
      for (let i = 0; i < N * N; i++) {
        const a = ctx.acc[i], r = ctx.rcv[i];
        if (a < ctx.streamThr || r < 0 || ctx.sea[i]) continue;
        g.lineWidth = 0.8 + Math.min(2.6, Math.log10(a / ctx.streamThr) * 1.4);
        g.beginPath(); g.moveTo(((i % N) + 0.5) * sc, (((i / N) | 0) + 0.5) * sc); g.lineTo(((r % N) + 0.5) * sc, (((r / N) | 0) + 0.5) * sc); g.stroke();
      }
      ctx.hc.breaches.forEach((b) => {
        const x = ((b.at % N) + 0.5) * sc, y = (((b.at / N) | 0) + 0.5) * sc;
        g.beginPath(); g.arc(x, y, 7, 0, Math.PI * 2); g.fillStyle = '#c98a12'; g.fill(); g.lineWidth = 2; g.strokeStyle = '#fff'; g.stroke();
      });
    }
    // scale bar
    const m = ctx.cellFull / k, len = 1000 / m;
    g.fillStyle = 'rgba(255,255,255,0.9)'; g.fillRect(16, S - 44, len + 24, 30);
    g.fillStyle = '#17202b'; g.fillRect(28, S - 26, len, 4);
    g.font = '600 13px Inter, system-ui, sans-serif'; g.fillText('1 km', 28, S - 31);
    return out.toDataURL('image/png');
  }

  function data(ctx) {
    const P = root.FloodPipeline, E = root.FloodEngine, nf = P.nf;
    const S = ctx.solver, res = ctx.res, ex = ctx.exposure;
    const rain = Array.from(ctx.hyeto).map((v, k) => ({ t: k * 600, v: v * 6 }));
    const area = S.series.map((s) => ({ t: s.t, v: s.a10 }));
    const types = [1, 2, 3, 4, 5, 0];
    return { P, E, nf, S, res, ex, rain, area, types };
  }

  function html(ctx, engineId, hs) {
    const { P, E, nf, S, res, ex, rain, area, types } = data(ctx);
    const CFG = root.NFIP_CONFIG, Ch = root.Charts;
    const date = new Date().toLocaleDateString('en-NZ', { day: 'numeric', month: 'long', year: 'numeric' });
    const pending = ctx.decisions.filter((d) => d.status === 'pending').length;
    const qa = ctx.qaCounts;
    const tot = ex.counts.reduce((s, v) => s + v, 0);
    const cat = ctx.cat.list.slice(0, 6);
    const figD = figure(ctx, hs, 'depth'), figC = figure(ctx, hs, 'catchments'), figH = figure(ctx, hs, 'hazard');
    const hzNames = ['', 'H1 Generally safe', 'H2 Unsafe for small vehicles', 'H3 Unsafe for vehicles, children, elderly', 'H4 Unsafe for people and vehicles', 'H5 Unsafe; buildings vulnerable to damage', 'H6 Unsafe; all building types vulnerable'];
    return `
<article class="doc" id="reportDoc">
  <div class="eyebrow">Automated model build report · ${esc(CFG.ENGINES[engineId].name)} package</div>
  <h1>${esc(ctx.site.name)} flood model — ${esc(ctx.scenario.long)}</h1>
  <div class="doc-meta"><span>${esc(ctx.site.region)}</span><span>Generated ${date}</span><span>Preview grid ${nf(ctx.dx, 0)} m</span><span>Review items pending: ${pending}</span></div>
  <div class="callout warn"><b>Concept demonstration.</b> Terrain (LINZ 8 m DEM), building footprints and coastline are real open data. Design rainfall, sea levels, roughness and the preview hydraulics are indicative. Results must not be used for property, planning or emergency decisions.</div>

  <h2>1. Summary</h2>
  <p>The platform rebuilt the ${esc(ctx.site.name)} model automatically from national datasets. It processed ${nf(ctx.areaKm2, 1)} km² of terrain, delineated ${ctx.cat.list.length} catchments, configured boundary conditions for the ${esc(ctx.scenario.long)} event and ran a 2D hydraulic simulation. ${nf(res.areaKm2.d10, 2)} km² of land floods deeper than 0.1 m and ${nf(res.areaKm2.d30, 2)} km² deeper than 0.3 m. ${nf(ex.counts[3])} buildings are in the high exposure band (&gt; 0.4 m at the footprint) and ${nf(ex.counts[2])} in the medium band.</p>
  <div class="kpis">
    <div class="kpi"><div class="v">${nf(res.areaKm2.d10, 2)}<small>km²</small></div><div class="l">Flooded &gt; 0.1 m</div></div>
    <div class="kpi"><div class="v">${nf(res.maxDepth, 1)}<small>m</small></div><div class="l">Maximum depth</div></div>
    <div class="kpi"><div class="v">${nf(ex.counts[3])}</div><div class="l">Buildings, high band</div></div>
    <div class="kpi"><div class="v">${qa.pass}/${qa.pass + qa.warn + qa.fail}</div><div class="l">QA checks passed</div></div>
  </div>
  <figure><img src="${figD}" alt="Maximum flood depth and building exposure"/><figcaption>Figure 1 — Maximum flood depth (blue, darker = deeper) downscaled to 8 m terrain, with buildings coloured by exposure band. ${esc(ctx.scenario.long)}.</figcaption></figure>

  <h2>2. Study area and input data</h2>
  <table class="t"><thead><tr><th>Dataset</th><th>Source used in this build</th><th>Production source</th></tr></thead><tbody>
    <tr><td>Terrain</td><td>${esc(ctx.data.dem ? `${ctx.data.dem.survey}, captured ${ctx.data.dem.captured}, resampled to ${nf(ctx.cellFull, 1)} m` : ctx.data.sources.terrain)}</td><td>LINZ LiDAR 1 m DEM (full resolution)</td></tr>
    <tr><td>Buildings</td><td>${nf(ctx.B.count)} footprints — ${esc(ctx.data.sources.buildings)}</td><td>LINZ NZ Building Outlines</td></tr>
    <tr><td>Coastline</td><td>${esc(ctx.data.sources.coastline || 'n/a')}</td><td>LINZ NZ Coastlines (Topo50)</td></tr>
    <tr><td>Rainfall</td><td>${esc(ctx.rain.method)}${ctx.rain.ccNote ? `, ${esc(ctx.rain.ccNote)}` : ''}: ${nf(ctx.rainDepth, 0)} mm in 24 h. ${esc(ctx.site.rain.source)}</td><td>Site-specific HIRDS v4 / council design standard</td></tr>
    <tr><td>Losses</td><td>${esc(ctx.site.loss.note)}</td><td>Council soil and land-use layers</td></tr>
    <tr><td>Sea level</td><td>${nf(ctx.tide, 2)} m NZVD2016 static ${ctx.scenario.cc ? '(MHWS + 1 m sea-level rise)' : '(MHWS)'}. ${esc(ctx.site.tide.source)}</td><td>Regional council coastal hazard levels</td></tr>
    <tr><td>Stormwater network</td><td>${nf(ctx.networkMmH, 0)} mm/h sink in urban cells (half a 10 % AEP design capacity)</td><td>Council three-waters asset GIS (1D)</td></tr>
  </tbody></table>

  <h2>3. Automated model build</h2>
  <h3>3.1 Terrain processing</h3>
  <p>The ${ctx.site.span ** 2} elevation tiles were mosaicked at ${nf(ctx.cellFull, 1)} m. ${nf(ctx.terrainStats.voids)} no-data pixel${ctx.terrainStats.voids === 1 ? ' was' : 's were'} infilled and ${nf(ctx.terrainStats.spikes)} spike${ctx.terrainStats.spikes === 1 ? '' : 's'} removed. Tidal water was classified from the coastline dataset and elevation together. ${ctx.waterBodies.length} hydro-flattened water bod${ctx.waterBodies.length === 1 ? 'y was' : 'ies were'} identified as permanent water. Land elevation ranges from ${nf(ctx.terrainStats.min, 1)} m to ${nf(ctx.terrainStats.max, 1)} m, and ${P.pct(ctx.terrainStats.lowFrac)} of land lies within 1 m of MHWS.</p>
  <h3>3.2 Hydro-conditioning and catchments</h3>
  <p>Priority-Flood analysis found ${ctx.hc.stats.total} closed depressions:</p>
  <ul><li>${pl(ctx.hc.stats.artefacts, 'small artefact was', 'small artefacts were')} filled.</li><li>${pl(ctx.hc.stats.pits, 'deep isolated pit was', 'deep isolated pits were')} filled as probable LiDAR artefacts and flagged for review.</li><li>${pl(ctx.hc.stats.breached, 'embankment across a flow path was', 'embankments across flow paths were')} breached as assumed culverts and flagged for review.</li><li>${pl(ctx.hc.stats.retained, 'real depression was', 'real depressions were')} retained as storage.</li></ul>
  <p>The D8 network has ${nf(ctx.streamKm, 1)} km of overland flow paths with more than 0.15 km² of upstream area.</p>
  <figure><img src="${figC}" alt="Catchments and flow paths"/><figcaption>Figure 2 — Delineated catchments (eight largest coloured), overland flow paths and assumed culvert locations (amber).</figcaption></figure>
  <table class="t"><thead><tr><th>Catchment</th><th class="r">Area (km²)</th><th>Drains to</th></tr></thead><tbody>
    ${cat.map((c) => `<tr><td>C${c.id}</td><td class="r">${nf(c.areaKm2, 2)}</td><td>${esc(c.drainsTo)}</td></tr>`).join('')}
    <tr><td class="muted">Minor coastal / boundary areas</td><td class="r">${nf(ctx.cat.minorKm2, 2)}</td><td class="muted">various</td></tr>
  </tbody></table>
  <h3>3.3 Domain and mesh</h3>
  <p>A quadtree refinement plan for the production engine uses 2 m cells on major flow paths, 4 m on minor paths and dense urban areas, 8 m where local relief exceeds 3 m, and 16 m elsewhere. That gives about ${nf(ctx.qt.prodCells / 1e6, 2)} M cells against ${nf(ctx.qt.uniform2m / 1e6, 2)} M for a uniform 2 m grid, ${P.pct(ctx.qt.reduction, 0)} fewer.</p>
  <h3>3.4 Boundary conditions</h3>
  <p>The model uses direct rainfall from a ${esc(ctx.rain.method)}${ctx.rain.ccNote ? `, ${esc(ctx.rain.ccNote)}` : ''}: ${nf(ctx.rainDepth, 0)} mm in 24 hours, peaking at ${nf(ctx.peakIntensity, 0)} mm/h for 10 minutes at 12:00, with ${nf(ctx.rain.max1h, 0)} mm in the wettest hour. Rainfall excess uses the SCS curve-number method (pervious CN ${ctx.loss.cnP}, impervious CN 98) with a mean imperviousness of ${P.pct(ctx.meanImp, 0)}${ctx.scenario.cc ? ' under maximum probable development' : ''}. The downstream boundary is a static sea level of ${nf(ctx.tide, 2)} m NZVD2016, and land edges drain by free outfall.</p>
  <div class="two">
    <div>${Ch.staticTimeChart({ title: 'Rainfall intensity', data: rain, kind: 'bar', xMax: Math.max(26 * 3600, S.t), barSec: 600, color: '#257de0', width: 380, height: 130 })}<div class="tiny muted">Rainfall intensity (mm/h), 10-minute blocks</div></div>
    <div>${Ch.staticTimeChart({ title: 'Flooded area', data: area, kind: 'line', xMax: Math.max(26 * 3600, S.t), color: '#1757ac', width: 380, height: 130 })}<div class="tiny muted">Land area flooded deeper than 0.1 m (km²)</div></div>
  </div>

  <h2>4. Results</h2>
  <p>The model simulated ${nf(S.t / 3600, 1)} hours in ${nf(S.steps)} adaptive time steps on a ${nf(ctx.dx, 1)} m grid (${esc(ctx.engineUsed || 'CPU')}). Flood extent peaks at T+${nf(res.peakTime / 3600, 1)} h. The maximum depth is ${nf(res.maxDepth, 2)} m. The cumulative volume balance error is ${nf(ctx.mb.errorPct, 3)} %.</p>
  <div class="two">
    <table class="t"><thead><tr><th>Depth class</th><th class="r">Area (km²)</th></tr></thead><tbody>
      <tr><td>&gt; 0.05 m</td><td class="r">${nf(res.areaKm2.d05, 2)}</td></tr>
      <tr><td>&gt; 0.1 m</td><td class="r">${nf(res.areaKm2.d10, 2)}</td></tr>
      <tr><td>&gt; 0.3 m</td><td class="r">${nf(res.areaKm2.d30, 2)}</td></tr>
      <tr><td>&gt; 1.0 m</td><td class="r">${nf(res.areaKm2.d100, 2)}</td></tr>
    </tbody></table>
    <table class="t"><thead><tr><th>Hazard class (ARR)</th><th class="r">Area (km²)</th></tr></thead><tbody>
      ${[1, 2, 3, 4, 5, 6].map((h) => `<tr><td>${hzNames[h]}</td><td class="r">${nf(res.hazardKm2[h], 3)}</td></tr>`).join('')}
    </tbody></table>
  </div>
  <figure><img src="${figH}" alt="Flood hazard classification"/><figcaption>Figure 3 — Combined flood hazard (depth × velocity), classes H1 (light) to H6 (dark).</figcaption></figure>

  <h2>5. Asset exposure</h2>
  <p>${nf(tot)} buildings were assessed (garages and sheds excluded). Exposure is the median flood depth over five points on the building footprint, downscaled to the 8 m terrain.</p>
  <table class="t"><thead><tr><th>Building type</th><th class="r">Low<br/>0.10–0.20 m</th><th class="r">Medium<br/>0.20–0.40 m</th><th class="r">High<br/>&gt; 0.40 m</th></tr></thead><tbody>
    ${types.map((t) => `<tr><td>${E.BTYPES[t]}</td><td class="r">${nf(ex.byType[t][1])}</td><td class="r">${nf(ex.byType[t][2])}</td><td class="r">${nf(ex.byType[t][3])}</td></tr>`).join('')}
    <tr><td><b>All buildings</b></td><td class="r"><b>${nf(ex.counts[1])}</b></td><td class="r"><b>${nf(ex.counts[2])}</b></td><td class="r"><b>${nf(ex.counts[3])}</b></td></tr>
  </tbody></table>

  ${ctx.validation ? `<h2>6. Accuracy against an independent benchmark</h2>
  <p>The modelled flood extent (depth ≥ ${ctx.validation.thr} m on the ${nf(ctx.cellFull, 1)} m LiDAR grid) was compared with the <b>${esc(ctx.validation.name)}</b>: ${esc(ctx.validation.description)}.${ctx.validation.comparable ? '' : ' The benchmark is for the 1 % AEP future scenario, so these figures are indicative for this scenario.'}</p>
  <table class="t"><thead><tr><th>Measure</th><th class="r">Value</th><th>Meaning</th></tr></thead><tbody>
    <tr><td>Critical success index</td><td class="r"><b>${nf(ctx.validation.csi, 2)}</b></td><td>Overlap ÷ union of the two flood extents (1 = identical; ≥ 0.6 is good)</td></tr>
    <tr><td>Hit rate</td><td class="r">${P.pct(ctx.validation.pod, 0)}</td><td>Share of the council flood plain this model also floods</td></tr>
    <tr><td>False-alarm ratio</td><td class="r">${P.pct(ctx.validation.far, 0)}</td><td>Share of this model's flood extent outside the council flood plain</td></tr>
    <tr><td>Bias</td><td class="r">${nf(ctx.validation.bias, 2)}</td><td>Model area ÷ council area (${nf(ctx.validation.modelKm2, 2)} vs ${nf(ctx.validation.refKm2, 2)} km²)</td></tr>
    <tr><td>Buildings F1</td><td class="r"><b>${nf(ctx.validation.buildings.f1, 2)}</b></td><td>Agreement on which buildings are flood-affected (precision ${P.pct(ctx.validation.buildings.precision, 0)}, recall ${P.pct(ctx.validation.buildings.recall, 0)})</td></tr>
    ${ctx.validation.flow.map((g) => `<tr><td>Flow paths, class ${g.group}</td><td class="r">${P.pct(g.capture, 0)}</td><td>Council overland flow paths reproduced (median model catchment ${nf(g.medianModelHa, 1)} ha)</td></tr>`).join('')}
  </tbody></table>
  <p class="small">Differences are expected: the council models include the piped network, culverts and floor levels, run on 1–4 m grids, and assume maximum probable development everywhere. Finer hydraulic grids in this platform raise agreement.</p>` : ''}

  <h2>${ctx.validation ? 7 : 6}. Automated QA/QC</h2>
  <table class="t"><thead><tr><th>Group</th><th>Check</th><th>Result</th><th>Detail</th></tr></thead><tbody>
    ${ctx.checks.map((c) => `<tr><td>${c.group}</td><td>${esc(c.name)}</td><td><span class="status ${c.status}">${c.status === 'pass' ? '✓ Pass' : c.status === 'warn' ? '! Warn' : '✕ Fail'}</span></td><td>${esc(c.detail)}</td></tr>`).join('')}
  </tbody></table>

  <h2>${ctx.validation ? 8 : 7}. Decision and assumption register</h2>
  <p>Every automated modelling decision is recorded with its rationale, its confidence and its review status. This keeps the model's reasoning available after the build, rather than leaving it with the individual modeller.</p>
  <table class="t"><thead><tr><th>Step</th><th>Decision</th><th>Rationale</th><th class="r">Conf.</th><th>Status</th></tr></thead><tbody>
    ${ctx.decisions.map((d) => `<tr><td>${esc(d.topic)}</td><td>${esc(d.decision)}</td><td class="small">${esc(d.rationale)}</td><td class="r">${Math.round(d.confidence * 100)}%</td><td><span class="status ${d.status}">${d.status}</span></td></tr>`).join('')}
  </tbody></table>

  <h2>${ctx.validation ? 9 : 8}. Limitations</h2>
  <ul>
    <li>The hydraulic grid is ${nf(ctx.dx, 1)} m. Depths are downscaled to the ${nf(ctx.cellFull, 1)} m LiDAR terrain for mapping and exposure. Production runs use the target engine on a 2 m quadtree with sub-grid sampling.</li>
    <li>Culverts are represented as open breaches and the piped network as a uniform sink. Both are flagged for replacement with council asset data.</li>
    <li>Building footprints are OpenStreetMap; production uses LINZ outlines with floor levels where available.</li>
    <li>Design rainfall: ${esc(ctx.site.rain.source)}</li>
    <li>Sea level: ${esc(ctx.site.tide.source)}</li>
    <li>Runoff from outside the model window is not represented${ctx.inflows.length ? ` (${ctx.inflows.length} inflowing valley(s) flagged)` : ''}.</li>
  </ul>

  <h2>${ctx.validation ? 10 : 9}. Model package</h2>
  <p>${esc(CFG.ENGINES[engineId].name)} control files, the boundary database, rainfall, GIS review layers, the QA results and a provenance manifest were generated for this build. Use <b>Model package</b> on the toolbar to inspect or download them.</p>
</article>`;
  }

  function markdown(ctx, engineId) {
    const { P, E, nf, S, res, ex, types } = data(ctx);
    const CFG = root.NFIP_CONFIG;
    const L = [];
    L.push(`# ${ctx.site.name} flood model — ${ctx.scenario.long}`, '', `*Automated model build report · ${CFG.ENGINES[engineId].name} package · ${new Date().toISOString().slice(0, 10)}*`, '');
    L.push('> **Concept demonstration.** Terrain, buildings and coastline are real open data. Rainfall, sea levels and the preview hydraulics are indicative. Do not use for decisions.', '');
    L.push('## Summary', '', `- Flooded area > 0.1 m: **${nf(res.areaKm2.d10, 2)} km²** (> 0.3 m: ${nf(res.areaKm2.d30, 2)} km²)`, `- Maximum depth: ${nf(res.maxDepth, 2)} m; peak extent at T+${nf(res.peakTime / 3600, 1)} h`, `- Buildings: ${nf(ex.counts[3])} high, ${nf(ex.counts[2])} medium, ${nf(ex.counts[1])} low exposure`, `- QA: ${ctx.qaCounts.pass} pass, ${ctx.qaCounts.warn} warn, ${ctx.qaCounts.fail} fail; volume balance error ${nf(ctx.mb.errorPct, 3)} %`, '');
    L.push('## Model build', '', `- Terrain: ${nf(ctx.areaKm2, 1)} km², ${nf(ctx.cellFull, 1)} m mosaic; preview grid ${nf(ctx.dx, 0)} m`);
    L.push(`- Depressions: ${ctx.hc.stats.total} total; ${pl(ctx.hc.stats.artefacts, 'artefact', 'artefacts')} filled; ${pl(ctx.hc.stats.pits, 'pit', 'pits')} filled (review); ${pl(ctx.hc.stats.breached, 'culvert', 'culverts')} assumed (review); ${ctx.hc.stats.retained} retained`);
    L.push(`- Catchments > 0.3 km²: ${ctx.cat.list.length}; flow paths ${nf(ctx.streamKm, 1)} km`, `- Quadtree: ${nf(ctx.qt.prodCells / 1e6, 2)} M cells (${P.pct(ctx.qt.reduction, 0)} fewer than uniform 2 m)`, `- Rainfall: ${ctx.rain.method}${ctx.rain.ccNote ? `, ${ctx.rain.ccNote}` : ''}; ${nf(ctx.rainDepth, 0)} mm / 24 h, peak ${nf(ctx.peakIntensity, 0)} mm/h; sea level ${nf(ctx.tide, 2)} m NZVD2016`, '');
    if (ctx.validation) L.push('## Accuracy', '', `Against ${ctx.validation.name}${ctx.validation.comparable ? '' : ' (different scenario; indicative)'}: CSI **${nf(ctx.validation.csi, 2)}**, hit rate ${P.pct(ctx.validation.pod, 0)}, false-alarm ratio ${P.pct(ctx.validation.far, 0)}, bias ${nf(ctx.validation.bias, 2)}; buildings F1 ${nf(ctx.validation.buildings.f1, 2)}.`, '');
    L.push('## Exposure by building type', '', '| Type | Low | Medium | High |', '|---|---:|---:|---:|');
    types.forEach((t) => L.push(`| ${E.BTYPES[t]} | ${ex.byType[t][1]} | ${ex.byType[t][2]} | ${ex.byType[t][3]} |`));
    L.push('', '## QA/QC', '', '| Group | Check | Result | Detail |', '|---|---|---|---|');
    ctx.checks.forEach((c) => L.push(`| ${c.group} | ${c.name} | ${c.status} | ${c.detail} |`));
    L.push('', '## Decision register', '', '| Topic | Decision | Rationale | Confidence | Status |', '|---|---|---|---:|---|');
    ctx.decisions.forEach((d) => L.push(`| ${d.topic} | ${d.decision} | ${d.rationale} | ${Math.round(d.confidence * 100)}% | ${d.status} |`));
    L.push('', `*Simulated ${nf(S.t / 3600, 1)} h in ${nf(S.steps)} steps with the in-browser preview solver.*`, '');
    return L.join('\n');
  }

  root.Report = { html, markdown, figure };
})(window);
