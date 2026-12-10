/*
 * Automated model-build pipeline. Each step consumes/extends a shared context and returns
 * { summary, logs, decisions }. The "agent" narrative is generated from the actual computed values.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./engine.js'), require('./sites.js'));
  else root.FloodPipeline = factory(root.FloodEngine, root.NFIP_CONFIG);
})(typeof self !== 'undefined' ? self : this, function (E, CFG) {
  'use strict';

  const nf = (v, d = 0) => Number(v).toLocaleString('en-NZ', { minimumFractionDigits: d, maximumFractionDigits: d });
  const pct = (v, d = 1) => `${nf(v * 100, d)} %`;

  const STEPS = [
    { id: 'ingest', name: 'Ingest national datasets', short: 'Ingest', desc: 'Pulls LiDAR terrain, building footprints, coastline, design rainfall and sea levels for the model window.' },
    { id: 'terrain', name: 'Terrain processing', short: 'Terrain', desc: 'Cleans the LiDAR mosaic, separates sea and lakes, and resamples to the hydraulic grid.' },
    { id: 'hydro', name: 'Hydro-conditioning & catchments', short: 'Catchments', desc: 'Finds depressions, opens culverts through road embankments, and maps catchments and overland flow paths.' },
    { id: 'mesh', name: 'Domain & mesh optimisation', short: 'Mesh', desc: 'Plans where a production model needs fine cells (flow paths, dense urban) and where coarse cells are enough.' },
    { id: 'bcs', name: 'Boundary conditions', short: 'Boundaries', desc: 'Sets the design storm, rainfall losses, roughness, pipe-network capacity and sea level.' },
    { id: 'run', name: 'Hydraulic simulation', short: 'Simulate', desc: 'Solves the 2D shallow-water equations through the full 24-hour design storm.' },
    { id: 'risk', name: 'Asset risk assessment', short: 'Risk', desc: 'Measures flood depth at every building footprint and groups buildings into exposure bands.' },
    { id: 'qa', name: 'Automated QA/QC & peer review', short: 'QA/QC', desc: 'Runs automated checks, scores accuracy against independent council flood maps, and queues decisions for review.' },
    { id: 'report', name: 'Report & model package', short: 'Report', desc: 'Writes the build report and the engine-ready model package.' },
  ];

  /** opts.N: solver grid size; with the 1536-px LiDAR mosaic N = 192 (≈31 m), 384 (≈15 m) or 768 (≈7.7 m). */
  function createContext(site, scenarioId, data, opts = {}) {
    const W = data.dem ? data.dem.W : 256 * site.span, N = opts.N || 192, f = W / N;
    if (!Number.isInteger(f) || N % 64) throw new Error(`Grid ${N} does not divide the ${W}-px terrain mosaic`);
    const cellFull = (E.geo.groundRes(site.lat, data.z) * 256 * site.span) / W;
    const ctx = {
      site, scenario: CFG.SCENARIOS[scenarioId], data,
      N, W, f, cellFull, dx: cellFull * f,
      tw: data.tileWindow,
      T: E.makeGridTransform(data.tileWindow, data.z, N),
      decisions: [],
      startedAt: new Date(),
    };
    ctx.cellArea = ctx.dx * ctx.dx;
    ctx.streamThr = Math.round(0.15e6 / ctx.cellArea);
    return ctx;
  }

  const decide = (ctx, step, topic, decision, rationale, opts = {}) => {
    const d = { step, topic, decision, rationale, confidence: opts.confidence ?? 0.9, review: !!opts.review, where: opts.where, status: opts.review ? 'pending' : 'auto-accepted' };
    ctx.decisions.push(d);
    return d;
  };

  // ------------------------------------------------------------------ steps
  function ingest(ctx, rgba, u16) {
    const { W, tw } = ctx;
    ctx.elevFull = E.decodeTerrarium(rgba, W * W);
    const q2ll = (qx, qy) => [tw.west + (qx / 65535) * (tw.east - tw.west), tw.north - (qy / 65535) * (tw.north - tw.south)];
    ctx.B = E.decodeBuildings(u16, ctx.T.toGrid, q2ll);
    const types = new Array(7).fill(0);
    for (let b = 0; b < ctx.B.count; b++) types[ctx.B.type[b]]++;
    ctx.buildingTypes = types;
    const sideKm = (W * ctx.cellFull) / 1000;
    ctx.areaKm2 = sideKm * sideKm;
    const logs = [
      ['info', `Model window ${nf(sideKm, 1)} × ${nf(sideKm, 1)} km (${nf(ctx.areaKm2, 1)} km²) centred on ${ctx.site.name}.`],
      ctx.data.dem
        ? ['ok', `Terrain: ${ctx.data.dem.survey} (captured ${ctx.data.dem.captured}), resampled from the 1 m survey to a ${W}×${W} grid at ${nf(ctx.cellFull, 1)} m; ${nf(ctx.data.dem.coveragePct, 1)} % of the window surveyed (gaps are sea).`]
        : ['warn', `Terrain: ${ctx.site.span ** 2} elevation tiles mosaicked → ${W}×${W} grid at ${nf(ctx.cellFull, 1)} m (LINZ 8 m DEM, no LiDAR available).`],
      ['ok', `Building footprints: ${nf(ctx.B.count)} outlines (OpenStreetMap). ${nf(types[1])} residential, ${nf(types[2])} commercial/industrial, ${nf(types[3])} education, ${nf(types[4])} health, ${nf(types[5])} civic.`],
      ['info', `Design rainfall: ${ctx.site.rain.standard === 'TP108' ? 'Auckland TP108 24-h design storm' : 'NIWA HIRDS depth–duration–frequency'}; climate change from HIRDS v4 Table 6. Sea level: LINZ tide levels.`],
      ...(ctx.data.benchmark ? [['ok', `Independent benchmark loaded: ${ctx.data.benchmark.name} (${ctx.data.benchmark.rings.length} polygons) for accuracy assessment.`]] : []),
      ['muted', 'Not yet connected: LINZ building outlines, council three-waters network (pipes and culverts), floor levels.'],
    ];
    decide(ctx, 'ingest', 'Building data source', 'Use OpenStreetMap footprints for the preview build.', 'LINZ NZ Building Outlines is the production source; OSM coverage in these suburbs is comparable for demonstration.', { confidence: 0.8 });
    return { summary: `${nf(ctx.areaKm2, 1)} km² · ${nf(ctx.B.count)} buildings`, logs };
  }

  function terrain(ctx) {
    const { N, W, f } = ctx;
    const voids = E.fillVoids(ctx.elevFull, W);
    // Sea: coastline dataset (authoritative where present) ∪ elevation-based tidal water that does not cross it
    const z = ctx.data.z, x0 = ctx.tw.x0, y0 = ctx.tw.y0, pxPerTile = W / (ctx.tw.x1 - ctx.tw.x0);
    const lines = (ctx.data.coast || []).map((L) => {
      const o = [];
      for (let k = 0; k < L.length; k += 2) o.push((E.geo.lon2x(L[k], z) - x0) * pxPerTile, (E.geo.lat2y(L[k + 1], z) - y0) * pxPerTile);
      return o;
    });
    const cs = lines.length ? E.coastSea(ctx.elevFull, W, lines) : null;
    const tw = E.tidalWater(ctx.elevFull, W, 0.3, Math.round(0.006e6 / (ctx.cellFull * ctx.cellFull)), cs && cs.barrier);
    if (cs) for (let i = 0; i < W * W; i++) if (cs.sea[i]) tw.sea[i] = 1;
    // sea pixels carrying land-like values (mosaic artefacts) are lowered so the sea acts as a free outlet
    let lowered = 0;
    for (let i = 0; i < W * W; i++) if (tw.sea[i] && ctx.elevFull[i] > -0.5) { ctx.elevFull[i] = -0.5; lowered++; }
    ctx.coastLines = lines;
    ctx.seaFine = tw.sea;
    // land pixels well below sea level that are not tidal water: spurious (bridge decks removed, interpolation)
    const sub = E.fillVoids(ctx.elevFull, W, (v, i) => !tw.sea[i] && v < -0.5);
    const ds = E.downsampleMasked(ctx.elevFull, W, f, tw.sea);
    ctx.z0 = ds.z;
    const clean = E.cleanTerrain(ctx.z0, N);
    clean.voids += voids;
    clean.sub = sub;
    const sea = ds.water;
    let count = 0;
    for (let i = 0; i < N * N; i++) count += sea[i];
    ctx.sea = sea;
    ctx.tidalInlets = tw.inlets;
    const wb = E.detectWaterBodies(ctx.elevFull, W, f, Math.round(0.03e6 / (ctx.cellFull * ctx.cellFull)));
    ctx.lakeFine = wb.fine;
    ctx.lake = wb.coarse;
    ctx.perm = new Uint8Array(N * N);
    let lakeCells = 0;
    for (let i = 0; i < N * N; i++) { if (sea[i]) ctx.lake[i] = 0; if (ctx.lake[i]) lakeCells++; ctx.perm[i] = sea[i] || ctx.lake[i]; }
    ctx.waterBodies = wb.bodies.map((b) => ({ ...b, areaKm2: (b.px * ctx.cellFull * ctx.cellFull) / 1e6, lonlat: ctx.T.toLonLat(b.cx / f, b.cy / f) }));
    let mn = Infinity, mx = -Infinity, s = 0, land = 0, low = 0;
    for (let i = 0; i < N * N; i++) {
      if (sea[i]) continue;
      const v = ctx.z0[i]; land++; s += v;
      if (v < mn) mn = v; if (v > mx) mx = v;
      if (v < ctx.site.tide.mhws + 1) low++;
    }
    ctx.landCells = land;
    ctx.terrainStats = { min: mn, max: mx, mean: s / land, seaFrac: count / (N * N), voids: clean.voids, voidFrac: voids / (W * W), spikes: clean.spikes, lowFrac: low / land };
    const logs = [
      ['ok', `Mosaic checked: ${clean.voids ? `${nf(clean.voids)} no-data pixels infilled` : 'no voids'}; ${nf(clean.sub)} isolated sub-sea-level land pixels repaired; ${nf(clean.spikes)} spikes or pits removed (> 8 m from all neighbours).`],
      ['ok', `Resampled to a ${N}×${N} preview grid at ${nf(ctx.dx, 1)} m (block mean ${f}×${f}).`],
      ['ok', `Sea mask from the national coastline (${lines.length} line${lines.length === 1 ? '' : 's'}) combined with elevation. ${nf(lowered)} sea pixels with land-like mosaic values were corrected.`],
      ['info', `Land elevation ${nf(mn, 1)} to ${nf(mx, 1)} m (mean ${nf(s / land, 1)} m). Sea and estuary: ${pct(count / (N * N))} of the window${tw.inlets ? `, including ${tw.inlets} tidal inlet${tw.inlets > 1 ? 's' : ''} behind causeways` : ''}.`],
    ];
    if (ctx.waterBodies.length) {
      const wb0 = ctx.waterBodies[0];
      logs.push(['ok', `${ctx.waterBodies.length} hydro-flattened water bod${ctx.waterBodies.length > 1 ? 'ies' : 'y'} detected (largest ${nf(wb0.areaKm2, 2)} km² at ${nf(wb0.level, 1)} m). Treated as permanent water, not flooding.`]);
      decide(ctx, 'terrain', 'Permanent water', `Classify ${ctx.waterBodies.length} flat water surface(s) as lakes or ponds.`, 'LiDAR DEMs flatten water surfaces. Rain on these cells raises the lake level, but they are excluded from flood-extent and exposure statistics.', { confidence: 0.9 });
    }
    if (ctx.terrainStats.lowFrac > 0.05)
      logs.push(['warn', `${pct(ctx.terrainStats.lowFrac)} of land lies within 1 m of MHWS. Coastal boundary is a key sensitivity.`]);
    if (ctx.data.change && ctx.data.change.comparedKm2 > 0)
      logs.push(['info', `Change since the ${ctx.data.change.previous.captured} survey: ${nf(ctx.data.change.changedPct, 1)} % of ${nf(ctx.data.change.comparedKm2, 1)} km² moved by more than ${ctx.data.change.threshold} m (fill ${nf(ctx.data.change.fillKm2, 2)} km², cut ${nf(ctx.data.change.cutKm2, 2)} km² beyond 0.5 m).`]);
    decide(ctx, 'terrain', 'Hydraulic grid', `Run the hydraulics on ${nf(ctx.dx, 1)} m cells; production on a 2 m quadtree.`, `Depths are downscaled to the ${nf(ctx.cellFull, 1)} m LiDAR terrain for mapping and building exposure. Finer grids resolve narrower flow paths but take longer.`, { confidence: 0.95 });
    decide(ctx, 'terrain', 'Sea mask', 'Use the coastline dataset, plus water ≤ 0.3 m NZVD2016 connected to the open sea and submerged inlets behind causeways.', 'LiDAR has no returns over water, so the sea is defined by the coastline. The connectivity rule stops low-lying land being classified as sea.', { confidence: 0.88 });
    if (tw.inlets) decide(ctx, 'terrain', 'Tidal inlets', `Connect ${tw.inlets} enclosed inlet${tw.inlets > 1 ? 's' : ''} to the tidal boundary.`, 'Bathymetry behind road causeways implies a culvert or bridge connection to the sea.', { confidence: 0.7, review: true });
    return { summary: `${nf(mn, 0)}–${nf(mx, 0)} m · ${nf(clean.spikes)} spike${clean.spikes === 1 ? '' : 's'} fixed`, logs };
  }

  function hydro(ctx) {
    const { N, sea, z0, cellArea, streamThr } = ctx;
    const pf0 = E.priorityFlood(z0, N, sea, 0);
    ctx.filled0 = pf0.filled;
    const pfe = E.priorityFlood(z0, N, sea, 1e-4);
    ctx.rcv = E.d8Receivers(pfe.filled, N, sea);
    ctx.order = pfe.order;
    ctx.acc = E.accumulate(ctx.rcv, pfe.order);
    const hc = E.hydroCondition(z0, N, sea, ctx.acc, ctx.rcv, pf0.filled, cellArea, streamThr);
    ctx.zH = hc.zH;
    ctx.hc = hc;
    ctx.cat = E.catchments(ctx.rcv, pfe.order, ctx.acc, N, sea, cellArea, 0.3);
    ctx.inflows = E.boundaryInflows(z0, N, sea, ctx.acc);
    let streamLen = 0;
    for (let i = 0; i < N * N; i++) {
      if (ctx.acc[i] < streamThr || ctx.rcv[i] < 0) continue;
      const r = ctx.rcv[i];
      streamLen += (r % N !== i % N && ((r / N) | 0) !== ((i / N) | 0) ? Math.SQRT2 : 1) * ctx.dx;
    }
    ctx.streamKm = streamLen / 1000;
    const st = hc.stats, big = ctx.cat.list[0];
    const logs = [
      ['ok', `Priority-Flood depression analysis: ${nf(st.total)} depressions found.`],
      ['info', `→ ${nf(st.artefacts)} small artefacts (≤ 2 cells, < 0.5 m) filled.`],
      [st.pits ? 'warn' : 'info', `→ ${nf(st.pits)} deep isolated pit${st.pits === 1 ? '' : 's'} (> 2.5 m, off the flow network) filled as probable LiDAR artefact${st.pits === 1 ? '' : 's'}.`],
      [st.breached ? 'warn' : 'info', `→ ${nf(st.breached)} embankment${st.breached === 1 ? '' : 's'} blocking a flow path (upstream area > 0.15 km²) breached as probable culverts or bridges.`],
      ['info', `→ ${nf(st.retained)} real depressions kept as flood storage (${nf(st.retainedVolume / 1000, 0)} ML).`],
      ['ok', `D8 flow network: ${nf(ctx.streamKm, 1)} km of overland flow paths with upstream area > 0.15 km².`],
      ['ok', `${ctx.cat.list.length} catchments over 0.3 km² delineated. Largest: ${nf(big.areaKm2, 2)} km², draining to the ${big.drainsTo}.`],
    ];
    if (ctx.inflows.length)
      logs.push(['warn', `${ctx.inflows.length} valley(s) cross the model boundary flowing inward. The upstream catchment lies outside the window (inflow not represented).`]);
    hc.breaches.slice(0, 6).forEach((b, k) => {
      const [lon, lat] = ctx.T.toLonLat((b.at % N) + 0.5, ((b.at / N) | 0) + 0.5);
      decide(ctx, 'hydro', `Culvert assumption #${k + 1}`, `Breach a ${nf(b.maxCut, 1)} m embankment (upstream area ${nf(b.upstreamKm2, 2)} km²) and assume an unblocked culvert.`,
        'Terrain shows a dam-like obstruction across a defined flow path. Production would insert a 1D culvert from the council asset register with a blockage factor.',
        { confidence: Math.max(0.45, 0.85 - b.maxCut * 0.08), review: true, where: [lat, lon] });
    });
    hc.pits.slice(0, 3).forEach((p) => {
      const [lon, lat] = ctx.T.toLonLat((p.low % N) + 0.5, ((p.low / N) | 0) + 0.5);
      decide(ctx, 'hydro', 'Suspect terrain pit', `Fill a ${nf(p.maxDepth, 1)} m deep, ${nf(p.area / 1e4, 1)} ha closed pit.`,
        'Conical pit with almost no contributing area, off the flow network. Likely a LiDAR void or interpolation artefact. If it is a real soakage or detention basin, restore it and add an outlet.',
        { confidence: 0.65, review: true, where: [lat, lon] });
    });
    ctx.inflows.slice(0, 3).forEach((f) => {
      const [lon, lat] = ctx.T.toLonLat((f.cell % N) + 0.5, ((f.cell / N) | 0) + 0.5);
      decide(ctx, 'hydro', `Boundary inflow (${f.side})`, 'Flag for domain extension or an inflow hydrograph.', `A valley ${nf(f.relief, 1)} m deep crosses the ${f.side} boundary and drains into the model. Upstream runoff is missing from the preview.`, { confidence: 0.7, review: true, where: [lat, lon] });
    });
    return { summary: `${ctx.cat.list.length} catchments · ${nf(st.breached)} culverts assumed`, logs };
  }

  function mesh(ctx) {
    const { N, B, zH, sea, acc, dx, streamThr } = ctx;
    ctx.bfrac = E.buildingFraction(B, N);
    ctx.qt = E.quadtreePlan(zH, sea, acc, ctx.bfrac, N, dx, streamThr);
    const a = ctx.qt.areaByCell, tot = Object.values(a).reduce((s, v) => s + v, 0);
    const share = (k) => pct((a[k] || 0) / tot, 0);
    const logs = [
      ['ok', `Active domain: ${nf((ctx.landCells * ctx.cellArea) / 1e6, 1)} km² of land plus a tidal boundary strip.`],
      ['ok', `Quadtree refinement: 2 m cells on major flow paths (${share(2)} of area), 4 m on minor paths and dense urban areas (${share(4)}), 8 m on varied terrain (${share(8)}), 16 m elsewhere (${share(16)}).`],
      ['ok', `Production mesh ≈ ${nf(ctx.qt.prodCells / 1e6, 2)} M cells vs ${nf(ctx.qt.uniform2m / 1e6, 2)} M for a uniform 2 m grid (${pct(ctx.qt.reduction, 0)} fewer cells).`],
    ];
    decide(ctx, 'mesh', 'Refinement criteria', 'Use 2 m cells on major flow paths, 4 m on minor paths and where building density exceeds 12 %, and 8 m where local relief exceeds 3 m.', 'Keeps 2 m detail where flow concentrates and spends fewer cells on uniform slopes and open space.', { confidence: 0.88 });
    return { summary: `${pct(ctx.qt.reduction, 0)} fewer cells than uniform 2 m`, logs };
  }

  /** Design storm for a site and scenario, with the climate method of the site's standard. */
  function designRain(site, scenario) {
    const R = site.rain, cc = scenario.cc ? CFG.CC_DEG : 0;
    let hyeto, depth24, method, ccNote = '';
    if (R.standard === 'TP108') {
      const p24 = R.p24[scenario.rainKey], f24 = E.ccPctPerDegree(24, scenario.ari);
      const up = cc ? 1 + (f24 * cc) / 100 : 1;
      depth24 = p24 * up;
      hyeto = E.tp108Storm(depth24);
      method = `TP108 24-h design storm, P24 ${nf(p24, 0)} mm`;
      if (cc) ccNote = `×${nf(up, 3)} (HIRDS v4 24-h factor ${nf(f24, 1)} %/°C × ${cc} °C, as applied by Auckland Council)`;
    } else {
      const ddf = R.ddf[scenario.rainKey], adj = {};
      for (const [d, v] of Object.entries(ddf)) adj[d] = v * (cc ? 1 + (E.ccPctPerDegree(+d / 60, scenario.ari) * cc) / 100 : 1);
      hyeto = E.nestedStorm(adj);
      depth24 = adj[1440];
      method = `HIRDS nested 24-h storm (${nf(ddf[60], 1)} mm in 1 h, ${nf(ddf[1440], 0)} mm in 24 h)`;
      if (cc) ccNote = `duration-specific HIRDS v4 factors × ${cc} °C (1 h +${nf(E.ccPctPerDegree(1, scenario.ari) * cc, 0)} %, 24 h +${nf(E.ccPctPerDegree(24, scenario.ari) * cc, 0)} %)`;
    }
    return { hyeto, depth24, method, ccNote, peak10: E.maxBurst(hyeto, 10) * 6, max1h: E.maxBurst(hyeto, 60), max6h: E.maxBurst(hyeto, 360) };
  }

  function bcs(ctx) {
    const { N, sea, bfrac, site, scenario, B } = ctx;
    const rain = designRain(site, scenario);
    ctx.rain = rain;
    ctx.rainDepth = rain.depth24;
    ctx.hyeto = rain.hyeto;
    ctx.peakIntensity = rain.peak10;
    ctx.tide = site.tide.mhws + (scenario.cc ? CFG.SLR_M : 0);
    // primary network capacity: half of a 10 % AEP rational-method design (C = 0.6, 20-min critical burst)
    const r10 = designRain(site, CFG.SCENARIOS.aep10);
    ctx.networkMmH = 0.5 * 0.6 * E.maxBurst(r10.hyeto, 20) * 3;
    const NN = N * N;
    // commercial roof share per cell (for maximum probable development)
    const com = new Float32Array(NN);
    for (let b = 0; b < B.count; b++) {
      if (B.type[b] !== 2) continue;
      const x = B.cx[b] | 0, y = B.cy[b] | 0;
      if (x >= 0 && y >= 0 && x < N && y < N) com[y * N + x] += B.areaG[b];
    }
    ctx.manning = new Float32Array(NN);
    ctx.imp = new Float32Array(NN);
    ctx.drain = new Float32Array(NN);
    let impSum = 0, urban = 0, mpdCells = 0;
    for (let i = 0; i < NN; i++) {
      if (sea[i]) { ctx.manning[i] = 0.025; continue; }
      let imp = Math.min(0.95, bfrac[i] * 2.0); // roofs plus a matching share of paving
      const isUrban = bfrac[i] >= 0.04;
      if (scenario.cc && isUrban) {
        const target = com[i] > 0.5 * bfrac[i] ? CFG.MPD.commercial : CFG.MPD.residential;
        if (imp < target) { imp = target; mpdCells++; }
      }
      ctx.imp[i] = imp;
      impSum += imp;
      ctx.manning[i] = Math.min(0.15, 0.035 + 0.12 * bfrac[i]);
      if (isUrban) { ctx.drain[i] = ctx.networkMmH / 3.6e6; urban++; }
    }
    ctx.loss = { cnP: site.loss.cnP, iaP: site.loss.iaP, cnI: 98, iaI: 0 };
    ctx.h0 = E.initialWaterLevel(ctx.zH, sea, N, ctx.tide);
    let iwl = 0;
    for (let i = 0; i < NN; i++) if (ctx.h0[i] > 0) iwl++;
    ctx.iwlKm2 = (iwl * ctx.cellArea) / 1e6;
    ctx.urbanFrac = urban / ctx.landCells;
    ctx.meanImp = impSum / ctx.landCells;
    const logs = [
      ['ok', `Design storm: ${scenario.long}. ${rain.method}${rain.ccNote ? `, ${rain.ccNote}` : ''}.`],
      ['ok', `24-h depth ${nf(rain.depth24, 0)} mm; peak 10-min intensity ${nf(rain.peak10, 0)} mm/h; ${nf(rain.max1h, 0)} mm in the wettest hour. Peak at 12:00.`],
      ['ok', `Losses: SCS curve number, pervious CN ${ctx.loss.cnP} (Ia ${ctx.loss.iaP} mm), impervious CN 98. Mean imperviousness ${pct(ctx.meanImp, 0)}${scenario.cc ? ` with maximum probable development (≥ ${pct(CFG.MPD.residential, 0)} residential, ≥ ${pct(CFG.MPD.commercial, 0)} commercial; ${nf(mpdCells)} cells raised)` : ' (current buildings)'}.`],
      ['ok', `Roughness: Manning's n 0.035 on open ground, rising with building density to 0.15 (buildings as roughness blocks).`],
      ['ok', `Primary stormwater network: ${nf(ctx.networkMmH, 0)} mm/h over ${pct(ctx.urbanFrac, 0)} of land (half a 10 % AEP design capacity).`],
      ['ok', `Downstream boundary: static sea level ${nf(ctx.tide, 2)} m NZVD2016${scenario.cc ? ` (MHWS + ${CFG.SLR_M} m sea-level rise)` : ' (MHWS)'}. Free outfall on land edges.`],
      [ctx.iwlKm2 > 0.05 ? 'warn' : 'ok', ctx.iwlKm2 > 0 ? `${nf(ctx.iwlKm2, 2)} km² of land lies below that sea level and is connected to the sea, so it starts wet (initial water level). Coastal defences narrower than the grid are not represented.` : 'No land connected to the sea lies below the boundary level.'],
    ];
    decide(ctx, 'bcs', 'Design rainfall', `${site.rain.standard === 'TP108' ? 'Auckland TP108 24-h storm' : 'HIRDS nested 24-h storm'} (${nf(rain.depth24, 0)} mm).`, site.rain.source, { confidence: site.rain.standard === 'TP108' ? 0.85 : 0.8 });
    if (scenario.cc) decide(ctx, 'bcs', 'Future scenario', `+${CFG.CC_DEG} °C rainfall uplift, +${CFG.SLR_M} m sea level and maximum probable development.`, 'Matches the scenario Auckland Council uses for its published flood plains (MfE 2018 3.8 °C, maximum probable development). Change factors from HIRDS v4 Table 6 (Carey-Smith et al. 2018).', { confidence: 0.85 });
    decide(ctx, 'bcs', 'Rainfall method', 'Direct rainfall (rain-on-grid) over the whole domain.', 'Captures overland flow paths and ponding without pre-defining sub-catchment inflows. This is standard for urban pluvial modelling in NZ.', { confidence: 0.92 });
    decide(ctx, 'bcs', 'Stormwater network', `Represent the piped network as a ${nf(ctx.networkMmH, 0)} mm/h sink in urban cells.`, 'No pipe data is connected. Half of a 10 % AEP rational-method capacity allows for blockage and surcharge. Production would couple the council 1D network from the three-waters GIS.', { confidence: 0.6, review: true });
    decide(ctx, 'bcs', 'Tailwater', `Static ${nf(ctx.tide, 2)} m sea level for the full event.`, `${site.tide.source}. Coincidence of design rainfall with MHWS is conservative; a joint-probability tide/surge analysis is recommended for production.`, { confidence: 0.75, review: true });
    return { summary: `${nf(rain.depth24, 0)} mm / 24 h · sea ${nf(ctx.tide, 2)} m`, logs };
  }

  const SIM_END_H = 36; // cap: runs stop adaptively once flooding has stopped rising after the 24-h storm (see E.autoStop)
  function solverOptions(ctx) {
    return {
      N: ctx.N, dx: ctx.dx, z: ctx.zH, sea: ctx.sea, tide: ctx.tide, manning: ctx.manning,
      imp: ctx.imp, loss: ctx.loss, drain: ctx.drain, perm: ctx.perm, h0: ctx.h0, hyeto: ctx.hyeto, blockSec: 600, tEnd: SIM_END_H * 3600, stopRiseFrac: 0.01,
      frameEvery: 900, frameDown: ctx.N > 384 ? 2 : 1, seriesEvery: 600, alpha: 0.7, dtMax: 10,
    };
  }
  function createSolver(ctx) {
    ctx.solver = new E.Solver(solverOptions(ctx));
    return ctx.solver;
  }

  function runSummary(ctx, wallMs) {
    const S = ctx.solver, mb = S.massBalance();
    ctx.mb = mb;
    ctx.res = E.summariseResults(S, ctx.N, ctx.dx, ctx.perm);
    ctx.runWallMs = wallMs;
    const r = ctx.res;
    const logs = [
      ['ok', `Simulated ${nf(S.t / 3600, 1)} h in ${nf(S.steps)} time steps (mean Δt ${nf(S.t / S.steps, 2)} s) in ${nf(wallMs / 1000, 1)} s wall-clock.`],
      ['ok', `Peak flood extent (> 0.1 m): ${nf(r.areaKm2.d10, 2)} km² at T+${nf(r.peakTime / 3600, 1)} h. ${nf(r.areaKm2.d30, 2)} km² deeper than 0.3 m.`],
      ['info', `Maximum depth ${nf(r.maxDepth, 2)} m. ${nf(r.hazardKm2[5] + r.hazardKm2[6], 3)} km² in hazard classes H5–H6 (unsafe for vehicles and buildings).`],
      [mb.errorPct < 1 ? 'ok' : 'warn', `Volume balance: ${nf(mb.rain / 1e3, 0)} ML net rain; ${nf((mb.edgeOut + mb.toSea) / 1e3, 0)} ML to boundaries and sea; ${nf(mb.network / 1e3, 0)} ML to the network; ${nf(mb.storage / 1e3, 0)} ML stored. Error ${nf(mb.errorPct, 2)} %.`],
    ];
    return { summary: `${nf(r.areaKm2.d10, 2)} km² flooded · max ${nf(r.maxDepth, 1)} m`, logs };
  }

  /**
   * Accuracy assessment against an independent benchmark (if the site has one): flood-extent contingency statistics at
   * the LiDAR resolution, building-level agreement, and overland flow path capture. Results go to ctx.validation.
   */
  function validate(ctx, thr = 0.1) {
    const bm = ctx.data.benchmark;
    if (!bm || !ctx.solver) return null;
    const { W, N, f, tw } = ctx, z = ctx.data.z, pxPerTile = W / (tw.x1 - tw.x0), S = ctx.solver;
    const toPx = (lon, lat) => [(E.geo.lon2x(lon, z) - tw.x0) * pxPerTile, (E.geo.lat2y(lat, z) - tw.y0) * pxPerTile];
    if (!ctx.data._benchMask || ctx.data._benchMask.length !== W * W) ctx.data._benchMask = E.rasterizeBenchmark(bm.rings, toPx, W);
    const ref = ctx.data._benchMask, model = new Uint8Array(W * W), dom = new Uint8Array(W * W);
    for (let py = 0; py < W; py++)
      for (let px = 0; px < W; px++) {
        const i = py * W + px;
        if (ctx.seaFine[i] || (ctx.lakeFine && ctx.lakeFine[i])) continue;
        dom[i] = 1;
        if (E.depthAt(S.maxH, ctx.zH, ctx.perm, ctx.elevFull, N, W, f, (px + 0.5) / f, (py + 0.5) / f) >= thr) model[i] = 1;
      }
    const c = E.contingency(model, ref, dom), pa = (ctx.cellFull * ctx.cellFull) / 1e6;
    // buildings: inside the council flood plain vs model exposure ≥ low band
    let btp = 0, bfp = 0, bfn = 0, btn = 0;
    if (ctx.exposure) {
      for (let b = 0; b < ctx.B.count; b++) {
        if (ctx.B.type[b] === 6) continue;
        const px = Math.min(W - 1, Math.max(0, Math.floor(ctx.B.cx[b] * f))), py = Math.min(W - 1, Math.max(0, Math.floor(ctx.B.cy[b] * f)));
        const r = ref[py * W + px], m = ctx.exposure.band[b] >= 1;
        if (m && r) btp++; else if (m) bfp++; else if (r) bfn++; else btn++;
      }
    }
    const prec = btp / Math.max(1, btp + bfp), rec = btp / Math.max(1, btp + bfn);
    // overland flow paths: share of council paths (by catchment class) within one cell + 15 m of a model flow path ≥ 1 ha
    const flow = [];
    const fp = ctx.data.benchmarkFlowPaths;
    if (fp) {
      const thrCells = Math.max(2, Math.round(1e4 / ctx.cellArea)), rad = Math.max(1, Math.round((ctx.dx + 15) / ctx.dx));
      const groups = {};
      for (const l of fp.lines) {
        const g = l.a ?? 0, G = (groups[g] = groups[g] || { group: g, pts: 0, hit: 0, areas: [] });
        for (let k = 0; k + 3 < l.c.length; k += 2) {
          const [x1, y1] = toPx(l.c[k], l.c[k + 1]), [x2, y2] = toPx(l.c[k + 2], l.c[k + 3]);
          const n = Math.max(1, Math.ceil(Math.hypot(x2 - x1, y2 - y1) / 3));
          for (let t = 0; t < n; t++) {
            const x = (x1 + ((x2 - x1) * t) / n) / f, y = (y1 + ((y2 - y1) * t) / n) / f, cx = x | 0, cy = y | 0;
            if (cx < rad || cy < rad || cx >= N - rad || cy >= N - rad) continue;
            G.pts++;
            let best = 0;
            for (let dy = -rad; dy <= rad; dy++) for (let dx = -rad; dx <= rad; dx++) { const a = ctx.acc[(cy + dy) * N + cx + dx]; if (a > best) best = a; }
            if (best >= thrCells) G.hit++;
            if (G.pts % 7 === 0) G.areas.push((best * ctx.cellArea) / 1e4);
          }
        }
      }
      for (const G of Object.values(groups)) {
        G.areas.sort((a, b) => a - b);
        flow.push({ group: G.group, samples: G.pts, capture: G.hit / Math.max(1, G.pts), medianModelHa: G.areas.length ? G.areas[G.areas.length >> 1] : 0 });
      }
      flow.sort((a, b) => a.group - b.group);
    }
    ctx.benchModel = model;
    ctx.validation = {
      name: bm.name, description: bm.description, thr, comparable: ctx.scenario.id === ctx.site.benchmarkScenario,
      ...c, modelKm2: (c.tp + c.fp) * pa, refKm2: (c.tp + c.fn) * pa, bothKm2: c.tp * pa,
      buildings: { tp: btp, fp: bfp, fn: bfn, tn: btn, precision: prec, recall: rec, f1: (2 * prec * rec) / Math.max(1e-9, prec + rec), accuracy: (btp + btn) / Math.max(1, btp + bfp + bfn + btn) },
      flow,
    };
    return ctx.validation;
  }

  function qa(ctx) {
    const { res, mb, terrainStats: ts, hc, inflows, qt, solver: S, N } = ctx;
    const checks = [];
    const add = (group, name, status, detail, where) => checks.push({ group, name, status, detail, where });
    const where = (cell) => { const [lon, lat] = ctx.T.toLonLat((cell % N) + 0.5, ((cell / N) | 0) + 0.5); return [lat, lon]; };

    const dem = ctx.data.dem;
    add('Terrain', 'Terrain source', dem ? 'pass' : 'warn', dem ? `${dem.survey}, ${nf(dem.coveragePct, 1)} % of the window (remainder is sea)` : 'No LiDAR: 8 m national DEM used (metres of error in valleys and flats)');
    add('Terrain', 'DEM voids', ts.voidFrac < 0.001 ? 'pass' : ts.voidFrac < 0.01 ? 'warn' : 'fail', ts.voids ? `${nf(ts.voids)} void pixels infilled (${pct(ts.voidFrac, 2)} of the mosaic)` : 'No voids in the mosaic');
    add('Terrain', 'Permanent water classified', 'pass', ctx.waterBodies.length ? `${ctx.waterBodies.length} water bod${ctx.waterBodies.length > 1 ? 'ies' : 'y'} excluded from flood statistics` : 'No inland water bodies detected');
    add('Terrain', 'Spikes / pits', ts.spikes / ctx.landCells < 0.001 ? 'pass' : 'warn', `${nf(ts.spikes)} isolated cells corrected (${pct(ts.spikes / ctx.landCells, 2)} of land)`);
    add('Terrain', 'Hydraulic connectivity', hc.breaches.length ? 'warn' : 'pass', hc.breaches.length ? `${hc.breaches.length} embankment${hc.breaches.length === 1 ? '' : 's'} breached as assumed culverts. Verify against the asset register.` : 'No blocking embankments on flow paths', hc.breaches[0] ? where(hc.breaches[0].at) : undefined);
    add('Domain', 'Upstream catchment captured', inflows.length ? 'warn' : 'pass', inflows.length ? `${inflows.length} inflowing valley(s) cross the boundary. Extend the domain or add inflow hydrographs.` : 'All contributing area lies inside the domain', inflows[0] ? where(inflows[0].cell) : undefined);
    add('Domain', 'Mesh refinement on flow paths', 'pass', `${nf(qt.leaves.filter((l) => !l.sea && l.s <= 2).length)} fine quadtree leaves follow the flow network`);
    const total = ctx.hyeto.reduce((a, v) => a + v, 0);
    let ddfErr = 0;
    if (ctx.site.rain.standard !== 'TP108') {
      const ddf = ctx.site.rain.ddf[ctx.scenario.rainKey], ari = ctx.scenario.ari, cc = ctx.scenario.cc ? CFG.CC_DEG : 0;
      for (const d of [10, 60, 360, 1440]) { const want = ddf[d] * (cc ? 1 + (E.ccPctPerDegree(d / 60, ari) * cc) / 100 : 1); ddfErr = Math.max(ddfErr, Math.abs(E.maxBurst(ctx.hyeto, d) - want) / want); }
    }
    add('Boundaries', 'Design storm integrity', Math.abs(total - ctx.rainDepth) / ctx.rainDepth < 0.002 && ddfErr < 0.005 ? 'pass' : 'fail', `Hyetograph totals ${nf(total, 1)} mm (design ${nf(ctx.rainDepth, 1)} mm)${ctx.site.rain.standard === 'TP108' ? '; TP108 Table 2.1 pattern' : `; nested depths reproduced within ${nf(ddfErr * 100, 2)} %`}`);
    add('Boundaries', 'Water ponding at land boundary', res.edgeWet > 20 ? 'warn' : 'pass', `${nf(res.edgeWet)} boundary cells deeper than 0.3 m${res.edgeWet > 20 ? '. Boundary may be affecting results.' : ''}`);
    add('Simulation', 'Run completed', S.nanHit ? 'fail' : 'pass', S.nanHit ? 'Solver produced invalid values' : `Reached T+${nf(S.t / 3600, 1)} h with no instabilities`);
    add('Simulation', 'Volume (mass) balance', mb.errorPct < 1 ? 'pass' : mb.errorPct < 3 ? 'warn' : 'fail', `Cumulative error ${nf(mb.errorPct, 3)} % of net rainfall (target < 1 %)`);
    add('Simulation', 'Velocity plausibility', res.fastCells === 0 ? 'pass' : res.fastCells < 60 ? 'warn' : 'fail', `${nf(res.fastCells)} cells exceed 6 m/s${res.fastCells ? ' (steep flow paths; check terrain at drops)' : ''}`);
    // were maxima reached before the end of the simulation?
    let wet = 0, late = 0;
    for (let i = 0; i < N * N; i++) if (!ctx.perm[i] && S.maxH[i] > 0.1) { wet++; if (S.tPeak[i] > S.tEnd - 3600) late++; }
    const lateShare = late / Math.max(1, wet);
    const rf = S.risingFrac ?? lateShare;
    add('Simulation', 'Simulation long enough', rf < 0.02 ? 'pass' : rf < 0.1 ? 'warn' : 'fail', `Ran to T+${nf(S.t / 3600, 1)} h (storm ends at 24 h); ${pct(rf)} of flooded cells still rising at the end (target < 2 %)`);
    add('Results', 'Depth plausibility', res.deepCells === 0 ? 'pass' : 'warn', res.deepCells ? `${nf(res.deepCells)} cells deeper than 5 m. Check against known lakes and quarries.` : `Maximum depth ${nf(res.maxDepth, 2)} m`, res.maxDepthCell >= 0 ? where(res.maxDepthCell) : undefined);
    add('Results', 'Peak timing', res.peakTime >= 12 * 3600 ? 'pass' : 'warn', `Peak extent at T+${nf(res.peakTime / 3600, 1)} h (storm peak T+12.0 h)`);
    const ex = ctx.exposure;
    if (ex) {
      const tot = ex.counts.reduce((a, v) => a + v, 0), hiShare = ex.counts[3] / tot;
      add('Results', 'Exposure sanity', hiShare < 0.15 ? 'pass' : 'warn', `${pct(hiShare)} of buildings in the high band`);
    }
    const v = validate(ctx);
    if (v) {
      if (v.comparable) {
        add('Validation', 'Flood extent vs council model', v.csi >= 0.6 ? 'pass' : v.csi >= 0.4 ? 'warn' : 'fail', `Critical success index ${nf(v.csi, 2)} against ${v.name} (hit rate ${pct(v.pod, 0)}, false alarm ${pct(v.far, 0)}, bias ${nf(v.bias, 2)}). Good agreement is ≥ 0.6.`);
        add('Validation', 'Buildings vs council flood plain', v.buildings.f1 >= 0.6 ? 'pass' : v.buildings.f1 >= 0.4 ? 'warn' : 'fail', `F1 ${nf(v.buildings.f1, 2)}: ${nf(v.buildings.tp)} buildings flagged by both, ${nf(v.buildings.fn)} only by the council, ${nf(v.buildings.fp)} only by this model.`);
      } else {
        add('Validation', 'Benchmark comparison', 'pass', `Benchmark is for the 1 % AEP future scenario; shown for reference (CSI ${nf(v.csi, 2)} against this scenario).`);
      }
    }
    ctx.checks = checks;
    const counts = { pass: 0, warn: 0, fail: 0 };
    checks.forEach((c) => counts[c.status]++);
    ctx.qaCounts = counts;
    const logs = [
      [counts.fail ? 'warn' : 'ok', `${checks.length} automated checks: ${counts.pass} pass, ${counts.warn} warn, ${counts.fail} fail.`],
      ...(v ? [[v.comparable ? (v.csi >= 0.6 ? 'ok' : 'warn') : 'info', `Validation against ${v.name}: CSI ${nf(v.csi, 2)}, hit rate ${pct(v.pod, 0)}, false alarm ${pct(v.far, 0)}; buildings F1 ${nf(v.buildings.f1, 2)}${v.flow.length ? `; council flow paths captured ${v.flow.map((g) => `class ${g.group} ${pct(g.capture, 0)}`).join(', ')}` : ''}.`]] : []),
      ['info', `${ctx.decisions.filter((d) => d.review).length} decisions routed to the peer-review queue with map locations.`],
    ];
    return { summary: `${counts.pass} pass · ${counts.warn} warn · ${counts.fail} fail`, logs };
  }

  function risk(ctx) {
    const ex = E.buildingExposure(ctx.B, ctx.solver.maxH, ctx.N, ctx.perm, { zH: ctx.zH, zf: ctx.elevFull, W: ctx.W, f: ctx.f });
    ctx.exposure = ex;
    const [, lo, me, hi] = ex.counts;
    const crit = [];
    [3, 4, 5].forEach((t) => { const n = ex.byType[t][2] + ex.byType[t][3]; if (n) crit.push(`${n} ${E.BTYPES[t].toLowerCase()}`); });
    const logs = [
      ['ok', `Exposure computed for ${nf(ctx.B.count)} buildings (minor structures excluded from counts).`],
      [hi ? 'warn' : 'ok', `High band (> 0.40 m at footprint): ${nf(hi)} buildings. Medium (0.20–0.40 m): ${nf(me)}. Low (0.10–0.20 m): ${nf(lo)}.`],
      [crit.length ? 'warn' : 'ok', crit.length ? `Critical facilities at medium/high exposure: ${crit.join(', ')}.` : 'No education, health or civic buildings at medium/high exposure.'],
    ];
    return { summary: `${nf(hi)} high · ${nf(me)} medium exposure`, logs };
  }

  return { STEPS, SIM_END_H, createContext, ingest, terrain, hydro, mesh, bcs, designRain, solverOptions, createSolver, runSummary, qa, validate, risk, nf, pct };
});
