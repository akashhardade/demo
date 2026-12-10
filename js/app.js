/* FloodIntel concept demo — UI, map and orchestration. */
(function () {
  'use strict';
  const E = window.FloodEngine, P = window.FloodPipeline, R = window.FloodRender, CFG = window.NFIP_CONFIG;
  const ML = window.MapLayers, Ch = window.Charts, PKG = window.ModelPackage, REP = window.Report;
  const nf = P.nf, pct = P.pct;
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const nextFrame = () => new Promise((r) => requestAnimationFrame(() => r()));
  const fmtT = Ch.fmtT;
  const ICON = { ok: '✓', warn: '!', info: '·', muted: '·', fail: '✕' };
  const TARGET_ENGINES = ['tuflow', 'hecras', 'infoworks'];

  // ------------------------------------------------------------------ state
  const S = {
    tab: 'programme',
    siteId: 'wairau', scenarioId: 'aep1', engine: 'tuflow', gridN: 192,
    running: false, t0: 0,
    steps: {}, selStep: null,
    ctx: null,
    runs: {},
    frame: null, playing: false, playTimer: null,
    floodMode: 'depth',
    layers: { terrain: false, change: false, catch: false, bench: false, flow: false, mesh: false, flood: false, buildings: false, flags: false },
    basemap: 'light',
    pub: { scen: 'aep1', sel: null, results: [], busy: false, progress: 0, note: '' },
    reportCache: null,
  };
  const runKey = (siteId, N) => `${siteId}|${N}`;
  const PUBLIC_N = 192; // the public view always uses the fast 31 m grid (three 24-h scenarios in the background)
  const gpuOK = () => !!(window.GPUSolver && window.GPUSolver.supported());

  // ------------------------------------------------------------------ map
  const map = L.map('map', { zoomControl: false, minZoom: 4, maxZoom: 18 });
  L.control.zoom({ position: 'topright' }).addTo(map);
  L.control.scale({ position: 'bottomright', imperial: false }).addTo(map);
  [['terrainPane', 360], ['catchPane', 370], ['floodPane', 390], ['vecPane', 410], ['bldPane', 420]].forEach(([n, z]) => { map.createPane(n).style.zIndex = z; });
  const lp = map.createPane('labels');
  lp.style.zIndex = 450; lp.style.pointerEvents = 'none';
  const ESRI = 'https://server.arcgisonline.com/ArcGIS/rest/services';
  const basemaps = {
    light: L.tileLayer(`${ESRI}/Canvas/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}`, { maxNativeZoom: 16, maxZoom: 19, attribution: 'Basemap &copy; Esri, HERE, Garmin, &copy; OpenStreetMap contributors' }),
    imagery: L.tileLayer(`${ESRI}/World_Imagery/MapServer/tile/{z}/{y}/{x}`, { maxNativeZoom: 19, maxZoom: 19, attribution: 'Imagery &copy; Esri, Maxar, Earthstar Geographics' }),
  };
  const labels = L.tileLayer(`${ESRI}/Canvas/World_Light_Gray_Reference/MapServer/tile/{z}/{y}/{x}`, { maxZoom: 16, pane: 'labels' }); // no upscaled labels
  basemaps.light.addTo(map);
  labels.addTo(map);
  map.attributionControl.addAttribution('Terrain: LINZ LiDAR (CC BY 4.0) · Benchmark: Auckland Council · Buildings &amp; coastline: OpenStreetMap (ODbL)');
  const NZ = L.latLngBounds([-47.3, 166.3], [-34.3, 178.7]);
  map.fitBounds(NZ);

  const LY = { programme: L.layerGroup(), window: null, terrain: null, catch: null, flood: null, floodCanvas: null, floodImg: null, flow: null, mesh: null, buildings: null, bench: null, change: null, flags: L.layerGroup(), pubMarker: null };

  function siteBounds(site) {
    const z = site.z, cx = Math.floor(E.geo.lon2x(site.lon, z)), cy = Math.floor(E.geo.lat2y(site.lat, z)), h = Math.floor(site.span / 2);
    const x0 = cx - h, y0 = cy - h;
    return L.latLngBounds([E.geo.y2lat(y0 + site.span, z), E.geo.x2lon(x0, z)], [E.geo.y2lat(y0, z), E.geo.x2lon(x0 + site.span, z)]);
  }

  function setBasemap(k) {
    if (S.basemap === k) return;
    map.removeLayer(basemaps[S.basemap]);
    basemaps[k].addTo(map);
    if (k === 'imagery') map.removeLayer(labels); else labels.addTo(map);
    S.basemap = k;
    renderLayersCard();
  }

  // ------------------------------------------------------------------ data loading
  function loadSite(id) {
    if (window.NFIP_SITE_DATA && window.NFIP_SITE_DATA[id]) return Promise.resolve(window.NFIP_SITE_DATA[id]);
    return new Promise((res, rej) => {
      const s = document.createElement('script');
      s.src = `data/${id}.js`;
      s.onload = () => res(window.NFIP_SITE_DATA[id]);
      s.onerror = () => rej(new Error(`Could not load data/${id}.js`));
      document.head.appendChild(s);
    });
  }
  async function mosaicRGBA(data, span) {
    if (data.dem) span = data.dem.tilesPerSide;
    const tiles = data.dem ? data.dem.tiles : data.tiles;
    const W = 256 * span, c = document.createElement('canvas');
    c.width = W; c.height = W;
    const g = c.getContext('2d', { willReadFrequently: true });
    await Promise.all(tiles.map(async (uri, k) => {
      let img;
      try {
        const blob = await (await fetch(uri)).blob();
        img = await createImageBitmap(blob, { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
      } catch (e) {
        img = new Image(); img.src = uri; await img.decode();
      }
      g.drawImage(img, (k % span) * 256, Math.floor(k / span) * 256);
    }));
    return g.getImageData(0, 0, W, W).data;
  }
  function b64ToU16(b64) {
    const bin = atob(b64), u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return new Uint16Array(u8.buffer);
  }

  // ------------------------------------------------------------------ site layers
  function clearSiteLayers() {
    ['window', 'terrain', 'catch', 'flood', 'flow', 'mesh', 'buildings', 'bench', 'change'].forEach((k) => { if (LY[k]) { map.removeLayer(LY[k]); LY[k] = null; } });
    LY.flags.clearLayers();
    if (LY.pubMarker) { map.removeLayer(LY.pubMarker); LY.pubMarker = null; }
  }
  function ctxBounds(ctx) { return L.latLngBounds([ctx.tw.south, ctx.tw.west], [ctx.tw.north, ctx.tw.east]); }
  function rasterLayer(rgba, W, pane, bounds, opacity = 1) {
    const c = document.createElement('canvas');
    c.width = W; c.height = W;
    c.getContext('2d').putImageData(new ImageData(rgba, W, W), 0, 0);
    return new ML.CanvasOverlay(c, bounds, { pane, opacity, interactive: false });
  }
  function bColor(b) {
    const ctx = S.ctx, t = ctx.B.type[b];
    if (ctx.exposure && (S.tab !== 'build' || ['run', 'risk', 'qa', 'report'].includes(S.selStep) || !S.running)) {
      const band = (S.tab === 'public' ? pubExposure() : ctx.exposure)?.band[b] ?? 0;
      if (band === 0) return t === 6 ? 'rgba(150,158,170,0.25)' : 'rgba(120,128,140,0.42)';
      return [null, R.EXPOSURE.low, R.EXPOSURE.medium, R.EXPOSURE.high][band];
    }
    return t === 6 ? 'rgba(110,120,135,0.3)' : 'rgba(84,96,112,0.55)';
  }
  function attachSite(ctx) {
    clearSiteLayers();
    const bounds = ctxBounds(ctx);
    LY.window = L.rectangle(bounds, { color: '#17202b', weight: 1.5, dashArray: '6 5', fill: false, interactive: false });
    LY.buildings = new ML.VectorCanvas(ML.buildingsDraw(ctx, bColor, { selected: () => (S.tab === 'public' && S.pub.sel ? S.pub.sel.b : -1) }), { pane: 'bldPane' });
    LY.floodCanvas = document.createElement('canvas');
    LY.floodCanvas.width = ctx.W; LY.floodCanvas.height = ctx.W;
    LY.floodImg = new ImageData(ctx.W, ctx.W);
    LY.flood = new ML.CanvasOverlay(LY.floodCanvas, bounds, { pane: 'floodPane', interactive: false });
    ctx.hit = ML.buildingIndex(ctx);
    if (ctx.hs) makeTerrain(ctx);
    if (ctx.cat) makeHydro(ctx);
    if (ctx.qt) makeMesh(ctx);
    if (ctx.decisions && ctx.checks) makeFlags(ctx);
    if (ctx.validation) makeBench(ctx);
    makeChange(ctx);
  }
  function makeTerrain(ctx) { LY.terrain = rasterLayer(R.terrainRGBA(ctx, ctx.hs), ctx.W, 'terrainPane', ctxBounds(ctx), 0.9); }
  const BENCH_COL = { both: '#0f9d8a', model: '#f2a600', ref: '#7b4ce2' };
  function makeBench(ctx) {
    if (!ctx.validation || !ctx.benchModel || !ctx.data._benchMask) return;
    const W = ctx.W, out = new Uint8ClampedArray(W * W * 4), ref = ctx.data._benchMask, mod = ctx.benchModel, hex = R.hex;
    const cb = hex(BENCH_COL.both), cm = hex(BENCH_COL.model), cr = hex(BENCH_COL.ref);
    for (let i = 0; i < W * W; i++) {
      if (ctx.seaFine[i] || (ctx.lakeFine && ctx.lakeFine[i])) continue; // permanent water is not scored, so not drawn
      const c = mod[i] && ref[i] ? cb : mod[i] ? cm : ref[i] ? cr : null;
      if (!c) continue;
      out[i * 4] = c[0]; out[i * 4 + 1] = c[1]; out[i * 4 + 2] = c[2]; out[i * 4 + 3] = 165;
    }
    LY.bench = rasterLayer(out, W, 'catchPane', ctxBounds(ctx));
  }
  async function makeChange(ctx) {
    const ch = ctx.data.change;
    if (!ch || !(ch.comparedKm2 > 0) || !ch.raster) return;
    const img = new Image();
    img.src = ch.raster.png;
    await img.decode();
    const CW = ch.raster.W, c = document.createElement('canvas');
    c.width = CW; c.height = CW;
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(img, 0, 0);
    const px = g.getImageData(0, 0, CW, CW), d = px.data;
    const ramp = (t) => { // t in [-1, 1]: blue (lowered) … red (raised)
      const a = t < 0 ? [23, 87, 172] : [163, 63, 18], b = [239, 239, 239], u = Math.min(1, Math.abs(t));
      return a.map((v, k) => b[k] + (v - b[k]) * u);
    };
    for (let i = 0; i < CW * CW; i++) {
      const v = d[i * 4];
      const dz = (v - 128) / 10;
      if (!v || Math.abs(dz) < 0.15) { d[i * 4 + 3] = 0; continue; }
      const [r, gg, b] = ramp(Math.max(-1, Math.min(1, dz)));
      d[i * 4] = r; d[i * 4 + 1] = gg; d[i * 4 + 2] = b; d[i * 4 + 3] = 200;
    }
    g.putImageData(px, 0, 0);
    if (S.ctx === ctx) { LY.change = new ML.CanvasOverlay(c, ctxBounds(ctx), { pane: 'terrainPane', interactive: false }); applyLayers(); }
  }
  function makeHydro(ctx) {
    LY.catch = rasterLayer(R.catchmentRGBA(ctx), ctx.W, 'catchPane', ctxBounds(ctx));
    LY.flow = new ML.VectorCanvas(ML.streamsDraw(ctx), { pane: 'vecPane' });
  }
  function makeMesh(ctx) { LY.mesh = new ML.VectorCanvas(ML.quadtreeDraw(ctx), { pane: 'vecPane' }); }

  function flagItems(ctx) {
    const items = [];
    ctx.decisions.forEach((d, k) => { if (d.where) items.push({ kind: 'decision', k, lat: d.where[0], lon: d.where[1], title: d.topic, text: d.decision, status: d.status, cls: d.status === 'flagged' ? 'fail' : d.status === 'pending' ? 'review' : 'warn' }); });
    (ctx.checks || []).forEach((c, k) => { if (c.where && c.status !== 'pass') items.push({ kind: 'check', k, lat: c.where[0], lon: c.where[1], title: c.name, text: c.detail, status: c.status, cls: c.status === 'fail' ? 'fail' : 'warn' }); });
    return items;
  }
  function makeFlags(ctx) {
    LY.flags.clearLayers();
    ctx.flagMarkers = [];
    flagItems(ctx).forEach((it, n) => {
      const icon = L.divIcon({ className: '', html: `<div class="pin ${it.cls}" data-flag="${n}"><span>${n + 1}</span></div>`, iconSize: [24, 24], iconAnchor: [12, 26] });
      const m = L.marker([it.lat, it.lon], { icon, pane: 'markerPane' }).bindPopup(`<div class="pop-title">${esc(it.title)}</div><div>${esc(it.text)}</div><div style="margin-top:6px"><span class="status ${it.status}">${esc(it.status)}</span></div>`);
      m.addTo(LY.flags);
      ctx.flagMarkers.push({ ...it, marker: m });
    });
  }

  function renderFlood() {
    const ctx = S.ctx;
    if (!ctx || !ctx.solver || !LY.floodImg) return;
    const sv = ctx.solver;
    let h, mode = S.floodMode;
    if (S.running && S.steps.run && S.steps.run.status === 'running') { h = sv.h; mode = 'depth'; }
    else if (S.frame != null && sv.frames[S.frame]) { h = sv.frameDepth(S.frame); mode = 'depth'; }
    else h = sv.maxH;
    if (S.tab === 'public') { const pc = pubCtx(); if (pc && pc.solver) { h = pc.solver.maxH; mode = 'depth'; R.floodRGBA(pc, h, LY.floodImg.data, { mode }); LY.floodCanvas.getContext('2d').putImageData(LY.floodImg, 0, 0); return; } }
    R.floodRGBA(ctx, h, LY.floodImg.data, { mode, hazard: ctx.res && ctx.res.hazard, velocity: sv.maxV });
    LY.floodCanvas.getContext('2d').putImageData(LY.floodImg, 0, 0);
  }

  const AVAIL = {
    bench: () => !!LY.bench, change: () => !!LY.change,
    terrain: () => !!LY.terrain, catch: () => !!LY.catch, flow: () => !!LY.flow, mesh: () => !!LY.mesh,
    flood: () => !!(S.ctx && S.ctx.solver), buildings: () => !!LY.buildings, flags: () => !!(S.ctx && S.ctx.flagMarkers && S.ctx.flagMarkers.length),
  };
  function setLayers(on) {
    Object.keys(S.layers).forEach((k) => { S.layers[k] = !!on[k]; });
    applyLayers();
  }
  function applyLayers() {
    const siteTab = S.tab !== 'programme';
    const want = (k) => siteTab && S.layers[k] && AVAIL[k]();
    if (LY.window) { if (siteTab) LY.window.addTo(map); else map.removeLayer(LY.window); }
    [['terrain', LY.terrain], ['change', LY.change], ['catch', LY.catch], ['bench', LY.bench], ['flow', LY.flow], ['mesh', LY.mesh], ['flood', LY.flood], ['buildings', LY.buildings], ['flags', LY.flags]].forEach(([k, lyr]) => {
      if (!lyr) return;
      if (want(k)) { if (!map.hasLayer(lyr)) lyr.addTo(map); } else if (map.hasLayer(lyr)) map.removeLayer(lyr);
    });
    if (LY.buildings && map.hasLayer(LY.buildings)) LY.buildings.redraw();
    if (S.tab === 'programme') LY.programme.addTo(map); else map.removeLayer(LY.programme);
    renderLayersCard();
    renderTimeline();
  }

  // ------------------------------------------------------------------ layers card / legend / timeline
  const LAYER_META = [
    ['flood', 'Flood result'], ['buildings', 'Buildings'], ['bench', 'Council flood plain (benchmark)'], ['flags', 'Review flags'], ['flow', 'Overland flow paths'],
    ['catch', 'Catchments'], ['mesh', 'Quadtree mesh plan'], ['change', 'Terrain change between LiDAR surveys'], ['terrain', 'Terrain (LiDAR, processed)'],
  ];
  function legendFor(k) {
    const ctx = S.ctx;
    if (k === 'bench') return `<div class="swatches"><span class="sw"><i style="background:${BENCH_COL.both}"></i>Both</span><span class="sw"><i style="background:${BENCH_COL.model}"></i>Model only</span><span class="sw"><i style="background:${BENCH_COL.ref}"></i>Council only</span></div><div class="tiny muted" style="margin-top:3px">${ctx.validation ? `CSI ${nf(ctx.validation.csi, 2)}${ctx.validation.comparable ? '' : ' (different scenario)'}` : ''}</div>`;
    if (k === 'change') return `<div class="ramp" style="background:linear-gradient(90deg,#1757ac,#84b9f3,#efefef,#f8a05c,#a33f12)"></div><div class="ramp-labels"><span>−1 m</span><span>lowered</span><span>raised</span><span>+1 m</span></div><div class="tiny muted" style="margin-top:3px">${esc(ctx.data.change.previous.captured)} → ${esc(ctx.data.dem.captured)}; |Δ| &lt; 0.15 m hidden</div>`;
    if (k === 'flood') {
      if (S.floodMode === 'hazard' && S.frame == null) return `<div class="swatches">${R.HAZARD.map((c, i) => `<span class="sw"><i style="background:${c}"></i>H${i + 1}</span>`).join('')}</div>`;
      if (S.floodMode === 'velocity' && S.frame == null) return `<div class="ramp" style="background:linear-gradient(90deg,${R.VEL_STOPS.map((s) => s[1]).join(',')})"></div><div class="ramp-labels"><span>0.2</span><span>1</span><span>2</span><span>3.5+ m/s</span></div>`;
      return `<div class="ramp" style="background:linear-gradient(90deg,${R.DEPTH_STOPS.map((s) => s[1]).join(',')})"></div><div class="ramp-labels"><span>0.1</span><span>0.4</span><span>1.5</span><span>3+ m</span></div>`;
    }
    if (k === 'buildings' && ctx && ctx.exposure) return `<div class="swatches"><span class="sw"><i style="background:${R.EXPOSURE.high}"></i>High &gt;0.4 m</span><span class="sw"><i style="background:${R.EXPOSURE.medium}"></i>Medium</span><span class="sw"><i style="background:${R.EXPOSURE.low}"></i>Low</span><span class="sw"><i style="background:#9aa1ab"></i>None</span></div>`;
    if (k === 'catch' && ctx && ctx.cat) return `<div class="swatches">${ctx.cat.list.slice(0, 8).map((c, i) => `<span class="sw"><i style="background:${R.CATEGORICAL[i]}"></i>C${c.id} ${nf(c.areaKm2, 1)} km²</span>`).join('')}${ctx.cat.list.length > 8 ? `<span class="sw"><i style="background:${R.OTHER}"></i>Other</span>` : ''}</div>`;
    if (k === 'mesh') return `<div class="swatches"><span class="sw"><i style="background:rgba(24,88,200,0.9)"></i>2 m</span><span class="sw"><i style="background:rgba(24,88,200,0.55)"></i>4 m</span><span class="sw"><i style="background:rgba(68,79,93,0.5)"></i>8–16 m</span></div>`;
    if (k === 'flags') return `<div class="swatches"><span class="sw"><i style="background:var(--agent)"></i>Awaiting review</span><span class="sw"><i style="background:#c98a12"></i>Warning / accepted</span><span class="sw"><i style="background:var(--bad)"></i>Flagged</span></div>`;
    return '';
  }
  let layersCollapsed = false;
  function renderLayersCard() {
    const el = $('#layersCard');
    if (S.tab === 'programme' || S.tab === 'report' || !S.ctx) { el.innerHTML = ''; return; }
    const rows = LAYER_META.map(([k, label]) => {
      const av = AVAIL[k]();
      const on = S.layers[k] && av;
      let extra = '';
      if (k === 'flood' && on && S.tab !== 'public') {
        const live = S.frame != null || (S.running && S.steps.run && S.steps.run.status === 'running');
        extra = `<div class="seg" style="margin:4px 0 6px 26px">${['depth', 'hazard', 'velocity'].map((m) => `<button data-fmode="${m}" class="${S.floodMode === m ? 'on' : ''}" ${live && m !== 'depth' ? 'disabled' : ''}>${m[0].toUpperCase() + m.slice(1)}</button>`).join('')}</div>`;
      }
      return `<label class="lyr ${av ? '' : 'disabled'}"><input type="checkbox" data-layer="${k}" ${on ? 'checked' : ''} ${av ? '' : 'disabled'}/>${label}</label>${extra}${on ? `<div class="lyr-legend">${legendFor(k)}</div>` : ''}`;
    }).join('');
    el.innerHTML = `<div class="lc-head"><span>Map layers</span><button class="icon-btn" id="lcToggle" title="Collapse">${layersCollapsed ? '▸' : '▾'}</button></div>
      <div class="lc-body ${layersCollapsed ? 'collapsed' : ''}">${rows}
      <div class="basemaps"><button data-bm="light" class="${S.basemap === 'light' ? 'on' : ''}">Map</button><button data-bm="imagery" class="${S.basemap === 'imagery' ? 'on' : ''}">Imagery</button></div></div>`;
  }
  $('#layersCard').addEventListener('click', (e) => {
    const t = e.target;
    if (t.id === 'lcToggle') { layersCollapsed = !layersCollapsed; renderLayersCard(); return; }
    if (t.dataset.bm) { setBasemap(t.dataset.bm); return; }
    if (t.dataset.fmode) { S.floodMode = t.dataset.fmode; S.frame = null; renderFlood(); renderLayersCard(); renderTimeline(); }
  });
  $('#layersCard').addEventListener('change', (e) => {
    const k = e.target.dataset.layer;
    if (!k) return;
    S.layers[k] = e.target.checked;
    applyLayers();
  });

  function renderTimeline() {
    const el = $('#timeline'), ctx = S.ctx;
    const show = ctx && ctx.solver && ['build', 'qa'].includes(S.tab) && S.layers.flood;
    el.hidden = !show;
    if (!show) return;
    const sv = ctx.solver, live = S.running && S.steps.run && S.steps.run.status === 'running';
    if (live) {
      el.innerHTML = `<span class="agent-tag">● Simulating</span><div style="flex:1"><div class="progress"><span style="width:${(100 * sv.t) / sv.tEnd}%"></span></div><div class="tl-sub" style="margin-top:4px">Rain ${nf(sv.rainRate(sv.t) * 3.6e6, 0)} mm/h · ${nf(sv.steps)} steps · Δt ${nf(sv.lastDt || 0, 2)} s</div></div><div class="tl-time">T+${fmtT(sv.t)}</div>`;
      return;
    }
    const n = sv.frames.length, v = S.frame == null ? n : S.frame;
    el.innerHTML = `<button class="btn btn-sm" id="tlPlay">${S.playing ? '❚❚' : '▶'}</button>
      <input type="range" id="tlRange" min="0" max="${n}" step="1" value="${v}" aria-label="Simulation time"/>
      <div><div class="tl-time">${S.frame == null ? 'Maximum' : `T+${fmtT(sv.frameTimes[S.frame])}`}</div><div class="tl-sub">${S.frame == null ? 'Peak of event' : `Rain ${nf(sv.rainRate(Math.max(0, sv.frameTimes[S.frame] - 1)) * 3.6e6, 0)} mm/h`}</div></div>`;
  }
  $('#timeline').addEventListener('input', (e) => {
    if (e.target.id !== 'tlRange') return;
    const sv = S.ctx.solver, v = +e.target.value;
    S.frame = v >= sv.frames.length ? null : v;
    if (S.frame != null) S.floodMode = 'depth';
    renderFlood(); renderTimelineLabel(); renderLayersCard();
  });
  function renderTimelineLabel() {
    const sv = S.ctx.solver, el = $('#timeline');
    const t = el.querySelector('.tl-time'), sub = el.querySelector('.tl-sub');
    if (!t) return;
    t.textContent = S.frame == null ? 'Maximum' : `T+${fmtT(sv.frameTimes[S.frame])}`;
    sub.textContent = S.frame == null ? 'Peak of event' : `Rain ${nf(sv.rainRate(Math.max(0, sv.frameTimes[S.frame] - 1)) * 3.6e6, 0)} mm/h`;
    if (S.charts) S.charts.forEach((c) => c.setCursor(S.frame == null ? null : sv.frameTimes[S.frame]));
  }
  $('#timeline').addEventListener('click', (e) => {
    if (e.target.id !== 'tlPlay') return;
    if (S.playing) stopPlay(); else startPlay();
  });
  function startPlay() {
    const sv = S.ctx && S.ctx.solver;
    if (!sv) return;
    S.playing = true; S.floodMode = 'depth';
    if (S.frame == null || S.frame >= sv.frames.length - 1) S.frame = 0;
    renderTimeline();
    S.playTimer = setInterval(() => {
      S.frame++;
      if (S.frame >= sv.frames.length) { S.frame = null; stopPlay(); }
      renderFlood();
      const r = $('#tlRange');
      if (r) r.value = S.frame == null ? sv.frames.length : S.frame;
      renderTimelineLabel();
    }, 160);
  }
  function stopPlay() { S.playing = false; clearInterval(S.playTimer); S.playTimer = null; renderTimeline(); renderLayersCard(); }

  function setMapTitle(html) { $('#mapTitle').innerHTML = html || ''; }
  let toastT = null;
  function toast(msg, ms = 2600) {
    const el = $('#mapToast');
    el.textContent = msg; el.hidden = false;
    clearTimeout(toastT);
    toastT = setTimeout(() => { el.hidden = true; }, ms);
  }

  // ------------------------------------------------------------------ programme
  function initProgrammeLayer() {
    CFG.MODEL_AREAS.forEach((a) => {
      const st = CFG.STATUS[a.status];
      const m = L.circleMarker([a.lat, a.lon], { radius: a.site ? 9 : 7, color: '#fff', weight: 2, fillColor: st.color, fillOpacity: 1 });
      m.bindPopup(() => `<div class="pop-title">${esc(a.name)}</div><div class="pop-grid"><span>Status</span><span>${st.label}</span><span>LiDAR</span><span>${a.lidar}</span><span>Model updated</span><span>${a.updated}</span></div>${a.site ? `<div style="margin-top:8px"><button class="btn btn-sm btn-primary" data-open-site="${a.site}">Open automated build →</button></div>` : ''}`);
      if (a.site) m.bindTooltip(a.name, { permanent: true, direction: 'right', offset: [10, 0], className: 'area-label' });
      m.addTo(LY.programme);
    });
  }
  map.on('popupopen', (e) => {
    const btn = e.popup.getElement().querySelector('[data-open-site]');
    if (btn) btn.addEventListener('click', () => { map.closePopup(); S.siteId = btn.dataset.openSite; setTab('build'); });
  });

  function renderProgramme() {
    const areas = CFG.MODEL_AREAS, counts = {};
    areas.forEach((a) => { counts[a.status] = (counts[a.status] || 0) + 1; });
    const order = ['current', 'building', 'review', 'rebuild'];
    const icons = { lidar: '⛰', dev: '▦', climate: '☂' };
    $('#panel').innerHTML = `
      <div class="p-head"><div class="eyebrow">National Flood Model programme</div><div class="p-title">Portfolio overview</div>
        <div class="p-sub">The platform watches national datasets and rebuilds affected model areas automatically when something changes.</div></div>
      <div class="p-sec">
        <div class="kpis">
          <div class="kpi"><div class="v">${areas.length}</div><div class="l">Model areas</div></div>
          <div class="kpi"><div class="v">${counts.current || 0}</div><div class="l">Current</div></div>
          <div class="kpi"><div class="v">${(counts.rebuild || 0) + (counts.building || 0)}</div><div class="l">Rebuild triggered / running</div></div>
          <div class="kpi"><div class="v">${counts.review || 0}</div><div class="l">Awaiting peer review</div></div>
        </div>
        <div class="status-bar" style="margin-top:12px" role="img" aria-label="Model status mix">${order.map((k) => `<span style="flex:${counts[k] || 0};background:${CFG.STATUS[k].color}" title="${CFG.STATUS[k].label}: ${counts[k] || 0}"></span>`).join('')}</div>
        <div class="legend-row">${order.map((k) => `<span class="li"><span class="dot" style="background:${CFG.STATUS[k].color}"></span>${CFG.STATUS[k].label} (${counts[k] || 0})</span>`).join('')}</div>
        <div class="tiny muted" style="margin-top:8px">Illustrative portfolio. Not actual programme status.</div>
      </div>
      <div class="p-sec">
        <div class="sec-title">Change triggers <span class="aside agent-tag">● Agent watching</span></div>
        ${CFG.TRIGGERS.map((t, i) => `<div class="trigger"><div class="t-head"><div class="t-ico ${t.kind}">${icons[t.kind]}</div><div><div class="t-title">${esc(t.title)}</div><div class="t-when">${esc(t.when)} · affects ${esc(CFG.SITES[t.site].name)}</div></div></div>
          <div class="t-detail">${esc(t.detail)}</div><div class="t-actions">${t.done ? `<span class="status pass">✓ Rebuilt · awaiting review</span> <button class="btn btn-ghost btn-sm" data-trigger="${i}">Rebuild again</button>` : `<button class="btn btn-sm btn-primary" data-trigger="${i}">Rebuild affected model →</button>`}</div></div>`).join('')}
      </div>
      <div class="p-sec">
        <div class="sec-title">Model areas <span class="aside muted">LiDAR · updated</span></div>
        <div class="areas">${areas.map((a, i) => `<div class="area" data-area="${i}"><span class="dot" style="background:${CFG.STATUS[a.status].color}"></span><span class="a-name">${esc(a.name)}${a.site ? ' <span class="chip" style="padding:0 6px;font-size:10.5px">demo</span>' : ''}</span><span class="a-meta">${a.lidar} · ${a.updated}</span></div>`).join('')}</div>
      </div>
      <div class="p-sec"><div class="note">The platform sits above existing engines (TUFLOW, HEC-RAS, InfoWorks). It automates terrain processing, model build, QA, reporting and maintenance, and leaves the hydraulic solver to them.</div></div>`;
  }
  $('#panel').addEventListener('click', (e) => {
    const t = e.target.closest('[data-trigger],[data-area],[data-site],[data-scen],[data-grid],[data-run],[data-step],[data-goto],[data-flag-go],[data-decide],[data-pub-site],[data-pub-pick],[data-pkg],[data-nav-fly],[data-show-bench]');
    if (!t) return;
    if (t.dataset.showBench != null) { S.layers.bench = true; S.layers.buildings = false; applyLayers(); if (S.ctx) map.flyToBounds(ctxBounds(S.ctx), { duration: 0.8 }); toast('Teal = both maps flood · amber = this model only · purple = council only'); return; }
    if (t.dataset.trigger != null) {
      const tr = CFG.TRIGGERS[+t.dataset.trigger];
      S.siteId = tr.site; S.scenarioId = tr.kind === 'climate' ? 'aep1cc' : 'aep1';
      setTab('build');
      runBuild();
    } else if (t.dataset.area != null) {
      const a = CFG.MODEL_AREAS[+t.dataset.area];
      map.flyTo([a.lat, a.lon], 10, { duration: 1 });
      LY.programme.eachLayer((m) => { const ll = m.getLatLng(); if (ll.lat === a.lat && ll.lng === a.lon) setTimeout(() => m.openPopup(), 1000); });
    } else if (t.dataset.site && !S.running) {
      S.siteId = t.dataset.site; S.ctx = currentCtx(); S.frame = null; renderBuild(); showSiteOnMap();
    } else if (t.dataset.scen && !S.running) {
      S.scenarioId = t.dataset.scen; S.ctx = currentCtx(); S.frame = null; renderBuild(); showSiteOnMap();
    } else if (t.dataset.grid && !S.running) {
      S.gridN = +t.dataset.grid; S.ctx = currentCtx(); renderBuild(); showSiteOnMap();
    } else if (t.dataset.run != null) {
      runBuild();
    } else if (t.dataset.step) {
      selectStep(t.dataset.step);
    } else if (t.dataset.goto) {
      if (t.dataset.goto === 'package') openPackage(); else setTab(t.dataset.goto);
    } else if (t.dataset.flagGo != null) {
      goFlag(+t.dataset.flagGo);
    } else if (t.dataset.decide) {
      const [k, st] = t.dataset.decide.split(':');
      S.ctx.decisions[+k].status = st;
      S.ctx.decisions[+k].reviewedAt = new Date().toISOString();
      makeFlags(S.ctx); applyLayers(); renderQA(); updateBadges();
      toast(st === 'accepted' ? 'Decision accepted and recorded in the register' : 'Decision flagged for rework and recorded in the register');
    } else if (t.dataset.pubSite) {
      S.siteId = t.dataset.pubSite; S.pub.sel = null; S.pub.results = []; renderPublic(); preparePublic();
    } else if (t.dataset.pubPick != null) {
      const r = S.pub.results[+t.dataset.pubPick];
      pickPublic(+r.lat, +r.lon, r.display_name.split(',').slice(0, 3).join(','));
    } else if (t.dataset.navFly) {
      const c = S.ctx; if (c) map.flyToBounds(ctxBounds(c), { duration: 0.8 });
    }
  });
  $('#panel').addEventListener('change', (e) => {
    if (e.target.id === 'engineSel') { S.engine = e.target.value; if (S.ctx && S.ctx.solver) { S.ctx.engine = S.engine; S.ctx.pkg = PKG.build(S.ctx, S.engine); } }
  });

  // ------------------------------------------------------------------ build tab
  function currentCtx() {
    const r = S.runs[runKey(S.siteId, S.gridN)];
    return (r && r[S.scenarioId]) || null;
  }
  function stepState(id) {
    if (S.running && S.steps[id]) return S.steps[id];
    if (!S.running && S.ctx && S.ctx.stepLog && S.ctx.stepLog[id]) return S.ctx.stepLog[id];
    return { status: 'pending', summary: '', ms: 0, logs: [] };
  }
  function renderBuild() {
    const site = CFG.SITES[S.siteId], ctx = S.ctx, done = ctx && ctx.solver && ctx.solver.done && ctx.exposure;
    const dis = S.running ? 'disabled' : '';
    $('#panel').innerHTML = `
      <div class="p-head"><div class="eyebrow">Automated model build</div><div class="p-title">${esc(site.name)}</div><div class="p-sub">${esc(site.region)} · ${esc(site.blurb)}</div></div>
      <div class="p-sec">
        <div class="field"><label>Model area</label><div class="sites">${Object.values(CFG.SITES).map((s) => `<button class="site-btn ${s.id === S.siteId ? 'on' : ''}" data-site="${s.id}" ${dis}><div class="n">${esc(s.name)}</div><div class="r">${esc(s.region.split(' · ')[0])}</div></button>`).join('')}</div></div>
        <div class="field"><label>Design scenario</label><div class="seg">${Object.values(CFG.SCENARIOS).map((s) => `<button data-scen="${s.id}" class="${s.id === S.scenarioId ? 'on' : ''}" ${dis}>${s.label}</button>`).join('')}</div></div>
        <div class="row" style="gap:10px;align-items:flex-end">
          <div class="field" style="flex:1;margin:0"><label for="engineSel">Target engine</label><select id="engineSel" ${dis}>${TARGET_ENGINES.map((k) => `<option value="${k}" ${k === S.engine ? 'selected' : ''}>${CFG.ENGINES[k].name}</option>`).join('')}</select></div>
          <div class="field" style="margin:0"><label>Hydraulic grid <span class="info" title="Cell size of the 2D solver. Finer grids resolve narrower flow paths: against Auckland Council's flood plains at Wairau the 31 m grid scores CSI 0.59 and the 15 m grid 0.63. A 24-hour storm takes about 20 s (31 m), 3 min (15 m) or 12+ min (7.7 m) on integrated graphics; discrete GPUs are several times faster.">ⓘ</span></label><div class="seg">${[[192, '31 m'], [384, '15 m'], [768, '7.7 m']].map(([n, l]) => `<button data-grid="${n}" class="${S.gridN === n ? 'on' : ''}" ${dis || (n > 192 && !gpuOK() ? 'disabled title="Needs WebGL2 float textures"' : '')}>${l}</button>`).join('')}</div></div>
        </div>
        <button class="btn btn-primary btn-block" style="margin-top:14px" data-run ${dis}>${S.running ? '<span class="spinner"></span> Building…' : ctx ? '↻ Re-run automated build' : '▶ Run automated build'}</button>
        <div class="tiny muted" style="margin-top:6px">Preview results are computed in your browser. The production run is dispatched to the target engine with the generated package.</div>
      </div>
      <div class="p-sec"><div class="sec-title">Pipeline <span class="aside muted" id="buildClock">${ctx && ctx.buildMs ? `${nf(ctx.buildMs / 1000, 1)} s total` : ''}</span></div><ul class="steps" id="steps"></ul></div>
      <div class="p-sec" id="chartsSec" ${ctx && ctx.hyeto ? '' : 'hidden'}><div class="sec-title">Event</div><div id="chartRain"></div><div id="chartArea" style="margin-top:8px"></div></div>
      <div class="p-sec" id="resultsSec" ${done ? '' : 'hidden'}></div>
      <div class="p-sec"><div class="sec-title">Agent log <span class="aside agent-tag">● FloodIntel agent</span></div><div class="console" id="console"></div></div>`;
    renderSteps();
    renderConsole();
    if (ctx && ctx.hyeto) makeCharts(ctx);
    if (done) renderResults();
  }
  function renderSteps() {
    const el = $('#steps');
    if (!el) return;
    el.innerHTML = P.STEPS.map((s) => {
      const st = stepState(s.id), clickable = st.status === 'done' || st.status === 'warn';
      const ico = st.status === 'done' ? '✓' : st.status === 'warn' ? '!' : st.status === 'running' ? '' : P.STEPS.indexOf(s) + 1;
      const detail = S.selStep === s.id && clickable && st.logs.length ? `<div class="step-detail"><div class="muted" style="margin-bottom:4px">${esc(s.desc || '')}</div>${st.logs.map(([l, m]) => `<div class="ln"><i style="color:${l === 'ok' ? 'var(--good)' : l === 'warn' ? 'var(--warn)' : 'var(--muted)'}">${ICON[l]}</i><span>${esc(m)}</span></div>`).join('')}</div>` : '';
      return `<li class="step ${st.status} ${clickable ? 'clickable' : ''} ${S.selStep === s.id ? 'sel' : ''}" data-step="${s.id}"><div class="s-ico">${ico}</div><div><div class="s-name">${s.name}</div>${st.summary ? `<div class="s-sum">${esc(st.summary)}</div>` : ''}</div><div class="s-time">${st.ms ? (st.ms > 1000 ? `${nf(st.ms / 1000, 1)} s` : `${nf(st.ms)} ms`) : ''}</div></li>${detail}`;
    }).join('');
  }
  function renderConsole() {
    const el = $('#console');
    if (!el) return;
    const lines = S.running ? S.logLines : (S.ctx && S.ctx.logLines) || [];
    el.innerHTML = lines.map(lineHTML).join('') + (S.running ? '<div><span class="cursor"></span></div>' : '');
    el.scrollTop = el.scrollHeight;
  }
  function lineHTML(l) {
    if (l.lvl === 'step') return `<div class="l"><span class="ts">${l.ts}</span><span class="step">▸ ${esc(l.msg)}</span></div>`;
    return `<div class="l"><span class="ts">${l.ts}</span><span class="${l.lvl}">${ICON[l.lvl] || '·'} ${esc(l.msg)}</span></div>`;
  }
  function log(lvl, msg) {
    const t = (performance.now() - S.t0) / 1000;
    const line = { lvl, msg, ts: `${String(Math.floor(t / 60)).padStart(2, '0')}:${(t % 60).toFixed(1).padStart(4, '0')}` };
    S.logLines.push(line);
    const el = $('#console');
    if (el && S.tab === 'build') {
      const cur = el.querySelector('.cursor');
      if (cur) cur.parentElement.remove();
      el.insertAdjacentHTML('beforeend', lineHTML(line) + '<div><span class="cursor"></span></div>');
      el.scrollTop = el.scrollHeight;
    }
  }
  function makeCharts(ctx) {
    const sec = $('#chartsSec');
    if (!sec) return;
    sec.hidden = false;
    const xMax = Math.max(26 * 3600, ctx.solver && ctx.solver.done ? ctx.solver.t : 0);
    const rain = Array.from(ctx.hyeto).map((v, k) => ({ t: k * 600, v: v * 6 }));
    const area = ctx.solver ? ctx.solver.series.map((s) => ({ t: s.t, v: s.a10 })) : [];
    S.charts = [
      Ch.timeChart($('#chartRain'), { title: 'Rainfall intensity', unit: 'mm/h', data: rain, kind: 'bar', xMax, barSec: 600, color: '#257de0', height: 78, fmtV: (v) => nf(v, 0) }),
      Ch.timeChart($('#chartArea'), { title: 'Land flooded deeper than 0.1 m', unit: 'km²', data: area, kind: 'line', xMax, color: '#1757ac', height: 78, fmtV: (v) => nf(v, 2) }),
    ];
    if (ctx.solver && S.frame != null) S.charts.forEach((c) => c.setCursor(ctx.solver.frameTimes[S.frame]));
  }
  function renderResults() {
    const ctx = S.ctx, el = $('#resultsSec');
    if (!el || !ctx || !ctx.exposure) return;
    const ex = ctx.exposure, tot = ex.counts.reduce((s, v) => s + v, 0), q = ctx.qaCounts;
    const pending = ctx.decisions.filter((d) => d.status === 'pending').length;
    el.hidden = false;
    el.innerHTML = `<div class="sec-title">Results · ${esc(ctx.scenario.long)}</div>
      <div class="kpis result-kpis">
        <div class="kpi"><div class="v">${nf(ctx.res.areaKm2.d10, 2)}<small>km²</small></div><div class="l">Land flooded &gt; 0.1 m</div></div>
        <div class="kpi"><div class="v">${nf(ctx.res.maxDepth, 1)}<small>m</small></div><div class="l">Maximum depth</div></div>
        <div class="kpi"><div class="v">${nf(ex.counts[3])}</div><div class="l">Buildings &gt; 0.4 m (high)</div></div>
        <div class="kpi"><div class="v">${q.pass}<small>/ ${q.pass + q.warn + q.fail}</small></div><div class="l">QA checks passed</div></div>
      </div>
      ${ctx.validation ? `<div class="note ${ctx.validation.comparable ? 'agent' : ''}" style="margin-top:10px"><b>Accuracy:</b> CSI ${nf(ctx.validation.csi, 2)}, buildings F1 ${nf(ctx.validation.buildings.f1, 2)} against ${esc(ctx.validation.name)}${ctx.validation.comparable ? '' : ' (benchmark is the 1 % AEP future scenario; reference only)'}. <a href="#" data-goto="qa">Details</a></div>` : ''}
      <div class="tiny muted" style="margin-top:6px">${esc(ctx.engineUsed || '')} · ${nf(ctx.dx, 1)} m grid · ${nf(ctx.solver.steps)} time steps in ${nf((ctx.runWallMs || 0) / 1000, 1)} s</div>
      <div style="margin-top:12px" class="small"><b>Building exposure</b> <span class="muted">· ${nf(tot)} buildings assessed</span></div>
      <div class="band-bar" role="img" aria-label="Building exposure bands">${[0, 1, 2, 3].map((k) => `<span style="flex:${Math.max(ex.counts[k], tot * 0.004)};background:${['#c3c9d1', R.EXPOSURE.low, R.EXPOSURE.medium, R.EXPOSURE.high][k]}" title="${E.BANDS[k].label}: ${nf(ex.counts[k])}"></span>`).join('')}</div>
      <div class="legend-row">${[3, 2, 1, 0].map((k) => `<span class="li"><span class="dot" style="background:${['#c3c9d1', R.EXPOSURE.low, R.EXPOSURE.medium, R.EXPOSURE.high][k]}"></span>${E.BANDS[k].short} ${nf(ex.counts[k])}</span>`).join('')}</div>
      <div class="row" style="margin-top:14px;flex-wrap:wrap">
        <button class="btn btn-sm" data-goto="qa">QA &amp; review${pending ? ` <span class="status pending">${pending} pending</span>` : ''}</button>
        <button class="btn btn-sm" data-goto="report">Open report</button>
        <button class="btn btn-sm" data-goto="package">Model package</button>
        <button class="btn btn-sm" data-goto="public">Public view</button>
      </div>`;
  }

  const PRESETS = {
    ingest: { buildings: 1 }, terrain: { terrain: 1, change: 0 }, hydro: { terrain: 1, catch: 1, flow: 1, flags: 1 }, mesh: { terrain: 1, mesh: 1 },
    bcs: { terrain: 1, flow: 1 }, run: { flood: 1 }, risk: { flood: 1, buildings: 1 }, qa: { flood: 1, buildings: 1, flags: 1 }, report: { flood: 1, buildings: 1 },
  };
  function selectStep(id) {
    const st = stepState(id);
    if (!(st.status === 'done' || st.status === 'warn')) return;
    S.selStep = S.selStep === id && !S.running ? null : id;
    if (S.selStep) setLayers(PRESETS[id]);
    renderSteps();
  }

  function showSiteOnMap() {
    const site = CFG.SITES[S.siteId];
    const ctx = S.ctx;
    if (ctx) {
      attachSite(ctx);
      renderFlood();
      setLayers(PRESETS.report);
      if (S.tab === 'qa') setLayers(PRESETS.qa);
      map.flyToBounds(ctxBounds(ctx), { duration: 0.9, padding: [20, 20] });
    } else {
      clearSiteLayers();
      LY.window = L.rectangle(siteBounds(site), { color: '#17202b', weight: 1.5, dashArray: '6 5', fill: false, interactive: false });
      applyLayers();
      map.flyToBounds(siteBounds(site), { duration: 0.9, padding: [20, 20] });
    }
    updateMapTitle();
  }
  function updateMapTitle() {
    const site = CFG.SITES[S.siteId], ctx = S.ctx;
    if (S.tab === 'programme') { setMapTitle('<div class="mt-name">New Zealand · flood model areas</div><div class="mt-sub">Click a marker for status, or a demo area to rebuild it</div>'); return; }
    if (S.tab === 'public') { setMapTitle(`<div class="mt-name">${esc(site.name)}</div><div class="mt-sub">Flood depth in a 1-in-100-year rainstorm · click any building</div>`); return; }
    const sc = CFG.SCENARIOS[S.scenarioId];
    setMapTitle(`<div class="mt-name">${esc(site.name)} · ${esc(sc.long)}</div><div class="mt-sub">${ctx && ctx.solver ? `Preview build ${nf(ctx.dx, 0)} m grid · target ${CFG.ENGINES[S.engine].name}` : 'Not yet built for this scenario'}</div>`);
  }

  async function runBuild() {
    if (S.running) return;
    stopPlay();
    S.running = true; S.frame = null; S.selStep = null; S.t0 = performance.now();
    S.steps = {}; P.STEPS.forEach((s) => { S.steps[s.id] = { status: 'pending', summary: '', ms: 0, logs: [] }; });
    S.logLines = [];
    const site = CFG.SITES[S.siteId], scenId = S.scenarioId, gridN = S.gridN;
    S.ctx = null;
    if (S.tab !== 'build') setTab('build'); else renderBuild();
    updateBadges();
    let ctx;
    try {
      log('step', `Build requested · ${site.name} · ${CFG.SCENARIOS[scenId].long} · target ${CFG.ENGINES[S.engine].name}`);
      const data = await loadSite(site.id);
      ctx = P.createContext(site, scenId, data, { N: gridN });
      ctx.engine = S.engine; ctx.logLines = S.logLines;
      S.ctx = ctx;
      updateMapTitle();
      await doStep('ingest', async () => P.ingest(ctx, await mosaicRGBA(data, site.span), b64ToU16(data.buildings.data)), () => {
        attachSite(ctx); setLayers(PRESETS.ingest); map.flyToBounds(ctxBounds(ctx), { duration: 1.2, padding: [20, 20] });
      });
      await doStep('terrain', () => P.terrain(ctx), () => { ctx.hs = E.hillshade(ctx.elevFull, ctx.W, ctx.cellFull); makeTerrain(ctx); setLayers(PRESETS.terrain); });
      await doStep('hydro', () => P.hydro(ctx), () => { makeHydro(ctx); ctx.checks = []; makeFlags(ctx); setLayers(PRESETS.hydro); });
      await doStep('mesh', () => P.mesh(ctx), () => { makeMesh(ctx); setLayers(PRESETS.mesh); });
      await doStep('bcs', () => P.bcs(ctx), () => { setLayers(PRESETS.bcs); makeCharts(ctx); });
      await doStep('run', () => simulate(ctx), () => { S.frame = null; renderFlood(); setLayers(PRESETS.run); });
      await doStep('risk', () => P.risk(ctx), () => { setLayers(PRESETS.risk); });
      await doStep('qa', () => P.qa(ctx), () => { makeFlags(ctx); makeBench(ctx); setLayers(ctx.validation ? { ...PRESETS.qa, bench: 1, buildings: 0 } : PRESETS.qa); });
      await doStep('report', () => reportStep(ctx), () => setLayers(PRESETS.report));
      ctx.buildMs = performance.now() - S.t0;
      log('ok', `Build complete in ${nf(ctx.buildMs / 1000, 1)} s.`);
      ctx.stepLog = S.steps;
      const key = runKey(site.id, gridN);
      S.runs[key] = S.runs[key] || {};
      S.runs[key][scenId] = ctx;
      if (!S.runs[key].base) S.runs[key].base = ctx;
      markRebuilt(site.id);
    } catch (err) {
      console.error(err);
      log('warn', `Build failed: ${err.message}`);
      toast(`Build failed: ${err.message}`, 5000);
    } finally {
      S.running = false;
      if (S.tab === 'build') { renderBuild(); renderConsole(); }
      S.selStep = 'report';
      if (S.tab === 'build') renderSteps();
      applyLayers(); updateMapTitle(); updateBadges();
    }
  }
  async function doStep(id, fn, after) {
    const st = S.steps[id], meta = P.STEPS.find((s) => s.id === id);
    st.status = 'running'; S.selStep = id;
    renderSteps();
    log('step', meta.name);
    await sleep(240);
    const t0 = performance.now();
    const r = await fn();
    st.ms = performance.now() - t0;
    if (after) after();
    for (const [lvl, msg] of r.logs) { st.logs.push([lvl, msg]); log(lvl, msg); await sleep(85); }
    st.summary = r.summary;
    st.status = r.logs.some((l) => l[0] === 'warn') ? 'warn' : 'done';
    renderSteps();
    const clock = $('#buildClock');
    if (clock) clock.textContent = `${nf((performance.now() - S.t0) / 1000, 1)} s`;
  }
  // Solver runs in a Web Worker built from the engine's own source (works from file://); main-thread fallback.
  let workerURL = null;
  function solverWorker() {
    if (!workerURL) {
      const src = `const FloodEngine = (${E.factorySource})();
self.onmessage = (e) => {
  const sv = new FloodEngine.Solver(e.data);
  let last = 0;
  while (!sv.done) {
    sv.step();
    const now = performance.now();
    if (now - last > 120) { last = now; self.postMessage({ type: 'progress', t: sv.t, steps: sv.steps, lastDt: sv.lastDt, h: sv.h.slice(), series: sv.series }); }
  }
  const st = { h: sv.h, maxH: sv.maxH, maxV: sv.maxV, maxDV: sv.maxDV, tPeak: sv.tPeak, frames: sv.frames, frameTimes: sv.frameTimes, series: sv.series, t: sv.t, steps: sv.steps, lastDt: sv.lastDt, vol: sv.vol, nanHit: sv.nanHit, hmax: sv.hmax };
  self.postMessage({ type: 'done', st }, [sv.h.buffer, sv.maxH.buffer, sv.maxV.buffer, sv.maxDV.buffer, sv.tPeak.buffer, ...sv.frames.map((f) => f.buffer)]);
};`;
      workerURL = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
    }
    return new Worker(workerURL);
  }
  // GPU runs are serialised (one WebGL context at a time) and step in short bursts between frames.
  let gpuQueue = Promise.resolve();
  const withGPU = (fn) => { const p = gpuQueue.then(fn, fn); gpuQueue = p.catch(() => {}); return p; };
  const yieldUI = () => (document.hidden ? sleep(0) : nextFrame());
  async function runSolverGPU(ctx, onProgress) {
    const sv = new window.GPUSolver(P.solverOptions(ctx));
    ctx.solver = sv;
    const t0 = performance.now();
    let lastSync = 0;
    while (!sv.done) {
      const tf = performance.now();
      while (!sv.done && performance.now() - tf < 16) sv.step();
      if (onProgress && performance.now() - lastSync > 800) { sv.syncDepth(); lastSync = performance.now(); onProgress(sv); }
      await yieldUI();
    }
    sv.finish();
    if (sv.nanHit) throw new Error('GPU solver became unstable');
    ctx.engineUsed = 'WebGL2 GPU';
    return performance.now() - t0;
  }
  async function runSolver(ctx, onProgress) {
    if (gpuOK()) {
      try { return await withGPU(() => runSolverGPU(ctx, onProgress)); }
      catch (err) { console.warn('GPU solver failed; using the CPU worker', err); toast('Graphics card unavailable, so the simulation is using the CPU (slower).', 4000); }
    }
    ctx.engineUsed = 'CPU (Web Worker)';
    const opts = P.solverOptions(ctx), NN = ctx.N * ctx.N;
    const live = Object.create(E.Solver.prototype);
    Object.assign(live, { alpha: 0.7, dtMax: 10 }, opts, {
      h: new Float32Array(NN), maxH: new Float32Array(NN), maxV: new Float32Array(NN), maxDV: new Float32Array(NN), tPeak: new Float32Array(NN),
      t: 0, steps: 0, lastDt: 0, series: [], frames: [], frameTimes: [], nanHit: false, cellArea: ctx.dx * ctx.dx,
      vol: { rain: 0, gross: 0, loss: 0, edgeOut: 0, toSea: 0, network: 0, clamp: 0 },
    });
    ctx.solver = live;
    const t0 = performance.now();
    try {
      const w = solverWorker();
      await new Promise((res, rej) => {
        w.onmessage = (e) => {
          const m = e.data;
          if (m.type === 'progress') { live.h = m.h; live.t = m.t; live.steps = m.steps; live.lastDt = m.lastDt; live.series = m.series; if (onProgress) onProgress(live); }
          else { Object.assign(live, m.st); w.terminate(); res(); }
        };
        w.onerror = (err) => { w.terminate(); rej(err); };
        w.postMessage(opts);
      });
    } catch (err) {
      console.warn('Worker unavailable; solving on the main thread', err);
      const sv = new E.Solver(opts);
      ctx.solver = sv;
      while (!sv.done) { sv.run(40, () => performance.now()); if (onProgress) onProgress(sv); await sleep(0); }
    }
    return performance.now() - t0;
  }
  async function simulate(ctx) {
    S.floodMode = 'depth';
    const st = S.steps.run;
    let last = 0, first = true;
    const wall = await runSolver(ctx, (sv) => {
      if (first) { first = false; setLayers({ flood: 1, terrain: 0 }); }
      const now = performance.now();
      if (now - last < (ctx.W > 1000 ? 900 : 200)) return; // full-resolution redraws block the GPU queue
      last = now;
      renderFlood();
      st.summary = `T+${fmtT(sv.t)} of ${fmtT(sv.tEnd)} · ${nf(sv.steps)} steps`;
      const el = $(`.step[data-step="run"] .s-sum`);
      if (el) el.textContent = st.summary; else renderSteps();
      if (S.charts && S.charts[1]) { S.charts[1].update(sv.series.map((s) => ({ t: s.t, v: s.a10 }))); S.charts.forEach((c) => c.setCursor(sv.t)); }
      renderTimeline();
    });
    const sv = ctx.solver, r = P.runSummary(ctx, wall);
    if (S.charts) { S.charts[1].update(sv.series.map((s) => ({ t: s.t, v: s.a10 }))); S.charts.forEach((c) => c.setCursor(null)); }
    return r;
  }

  function reportStep(ctx) {
    ctx.pkg = PKG.build(ctx, S.engine);
    const pend = ctx.decisions.filter((d) => d.review).length;
    return {
      summary: `${ctx.pkg.files.length} files · ${CFG.ENGINES[S.engine].name}`,
      logs: [
        ['ok', `${CFG.ENGINES[S.engine].name} package generated: ${ctx.pkg.files.length} files (control files, boundary database, rainfall, GIS review layers, provenance manifest).`],
        ['ok', 'Build report drafted: 9 sections, 3 figures, QA results and the decision register.'],
        [pend ? 'warn' : 'ok', `${pend} decision${pend === 1 ? '' : 's'} await peer review before the production run is released.`],
      ],
    };
  }
  const stepRecord = (r, ms) => ({ status: r.logs.some((l) => l[0] === 'warn') ? 'warn' : 'done', summary: r.summary, logs: r.logs, ms });
  function markRebuilt(siteId) {
    const a = CFG.MODEL_AREAS.find((m) => m.site === siteId);
    if (a) { a.status = 'review'; a.updated = new Date().toISOString().slice(0, 7); }
    CFG.TRIGGERS.forEach((t) => { if (t.site === siteId) t.done = true; });
    LY.programme.clearLayers();
    initProgrammeLayer();
  }

  // ------------------------------------------------------------------ QA tab
  function renderQA() {
    const ctx = S.ctx;
    if (!ctx || !ctx.checks || !ctx.checks.length || !ctx.exposure) {
      $('#panel').innerHTML = `<div class="p-head"><div class="eyebrow">QA &amp; peer review</div><div class="p-title">Nothing to review yet</div></div><div class="empty"><div class="e-ico">🔍</div>Run an automated build to generate QA checks and the decision register.<div style="margin-top:14px"><button class="btn btn-primary" data-goto="build">Go to model build</button></div></div>`;
      return;
    }
    const q = ctx.qaCounts, groups = [...new Set(ctx.checks.map((c) => c.group))];
    const flags = ctx.flagMarkers || [];
    const flagIdx = (kind, k) => flags.findIndex((f) => f.kind === kind && f.k === k);
    const pending = ctx.decisions.filter((d) => d.status === 'pending').length;
    $('#panel').innerHTML = `
      <div class="p-head"><div class="eyebrow">QA &amp; peer review</div><div class="p-title">${esc(ctx.site.name)}</div><div class="p-sub">${esc(ctx.scenario.long)} · automated checks run against national modelling standards</div></div>
      <div class="p-sec"><div class="qa-sum">
        <div class="kpi"><div class="v" style="color:var(--good)">${q.pass}</div><div class="l">✓ Passed</div></div>
        <div class="kpi"><div class="v" style="color:var(--warn)">${q.warn}</div><div class="l">! Warnings</div></div>
        <div class="kpi"><div class="v" style="color:var(--bad)">${q.fail}</div><div class="l">✕ Failed</div></div></div>
        <div class="note agent" style="margin-top:12px"><b>Peer review assistant:</b> ${pending ? `${pending} automated decision${pending === 1 ? '' : 's'} need${pending === 1 ? 's' : ''} a modeller's sign-off before the production run. Each one links to its map location.` : 'All automated decisions have been reviewed. The production run can be released.'}</div>
      </div>
      ${accuracyHTML(ctx)}
      ${sourcesHTML(ctx)}
      <div class="p-sec"><div class="sec-title">Automated checks</div>
        ${groups.map((g) => `<div class="group-title">${g}</div>${ctx.checks.map((c, k) => (c.group !== g ? '' : `<div class="check"><div class="c-name">${esc(c.name)}</div><span class="status ${c.status}">${c.status === 'pass' ? '✓ Pass' : c.status === 'warn' ? '! Warn' : '✕ Fail'}</span><div class="c-detail">${esc(c.detail)}</div>${flagIdx('check', k) >= 0 ? `<div class="c-loc"><button class="btn btn-ghost btn-sm" data-flag-go="${flagIdx('check', k)}">◎ Show on map (#${flagIdx('check', k) + 1})</button></div>` : ''}</div>`)).join('')}`).join('')}
      </div>
      <div class="p-sec"><div class="sec-title">Decision register <span class="aside muted">${ctx.decisions.length} recorded</span></div>
        ${ctx.decisions.map((d, k) => {
          const fi = flagIdx('decision', k);
          return `<div class="decision"><div class="d-top"><span class="d-topic">${esc(d.topic)}</span><span class="status ${d.status}">${d.status === 'auto-accepted' ? 'auto-accepted' : d.status}</span></div>
            <div class="d-text">${esc(d.decision)}</div><div class="d-why">${esc(d.rationale)}</div>
            <div class="d-foot"><span class="conf">Confidence <span class="bar"><span style="width:${Math.round(d.confidence * 100)}%"></span></span>${Math.round(d.confidence * 100)}%</span>
            <span class="row">${fi >= 0 ? `<button class="btn btn-ghost btn-sm" data-flag-go="${fi}">◎ #${fi + 1}</button>` : ''}${d.review ? `<button class="btn btn-sm" data-decide="${k}:accepted">Accept</button><button class="btn btn-sm" data-decide="${k}:flagged">Flag</button>` : ''}</span></div></div>`;
        }).join('')}
      </div>`;
  }
  const meter = (v, good, ok) => `<span class="meter"><span style="width:${Math.round(Math.max(0, Math.min(1, v)) * 100)}%;background:${v >= good ? 'var(--good)' : v >= ok ? '#d79b16' : 'var(--bad)'}"></span></span>`;
  function accuracyHTML(ctx) {
    const v = ctx.validation;
    if (!v) {
      return `<div class="p-sec"><div class="sec-title">Accuracy <span class="aside muted">no open benchmark</span></div>
        <div class="note">There is no independent flood map for this area in open data, so accuracy can't be scored here. The same engine is scored against Auckland Council's published flood plains at Wairau Valley. Connecting regional council flood maps (Hawke's Bay, Otago) would enable scoring here.</div></div>`;
    }
    const b = v.buildings;
    return `<div class="p-sec"><div class="sec-title">Accuracy vs independent benchmark <span class="info" title="Scores compare this model's flood extent (depth ≥ ${v.thr} m) with flood maps produced independently by council consultants using TUFLOW and InfoWorks ICM. CSI = overlap ÷ union; 1 is perfect.">ⓘ</span></div>
      <div class="small" style="margin-bottom:8px">${esc(v.name)}: ${esc(v.description)}.${v.comparable ? '' : ' <b>This scenario differs from the benchmark scenario</b>, so the scores are for reference only; run the 1 % AEP future scenario for a like-for-like comparison.'}</div>
      <table class="t acc">
        <tr><td>Critical success index <span class="muted">(overlap ÷ union)</span></td><td class="r"><b>${nf(v.csi, 2)}</b></td><td>${meter(v.csi, 0.6, 0.4)}</td></tr>
        <tr><td>Hit rate <span class="muted">(council area reproduced)</span></td><td class="r">${pct(v.pod, 0)}</td><td>${meter(v.pod, 0.75, 0.5)}</td></tr>
        <tr><td>False-alarm ratio <span class="muted">(model area not in council map)</span></td><td class="r">${pct(v.far, 0)}</td><td>${meter(1 - v.far, 0.75, 0.5)}</td></tr>
        <tr><td>Extent bias <span class="muted">(model ÷ council area)</span></td><td class="r">${nf(v.bias, 2)}</td><td class="muted small">${nf(v.modelKm2, 2)} vs ${nf(v.refKm2, 2)} km²</td></tr>
        <tr><td>Buildings: F1 <span class="muted">(precision ${pct(b.precision, 0)}, recall ${pct(b.recall, 0)})</span></td><td class="r"><b>${nf(b.f1, 2)}</b></td><td>${meter(b.f1, 0.6, 0.4)}</td></tr>
      </table>
      ${v.flow.length ? `<div class="small" style="margin:10px 0 4px"><b>Council overland flow paths reproduced</b> <span class="muted">(within one cell + 15 m)</span></div>
        <table class="t acc">${v.flow.map((g) => `<tr><td>Class ${g.group} <span class="muted">(median model catchment ${nf(g.medianModelHa, 1)} ha)</span></td><td class="r">${pct(g.capture, 0)}</td><td>${meter(g.capture, 0.8, 0.6)}</td></tr>`).join('')}</table>` : ''}
      <div class="tiny muted" style="margin-top:8px">Benchmark maps assume maximum probable development and future climate, and include piped networks and culverts that this preview approximates. Finer grids (15 m, 7.7 m) usually raise these scores.</div>
      <div style="margin-top:8px"><button class="btn btn-sm" data-show-bench>◎ Show agreement on map</button></div></div>`;
  }
  function sourcesHTML(ctx) {
    const d = ctx.data, site = ctx.site, rows = [];
    if (d.dem) rows.push(['Terrain', `${d.dem.survey} (captured ${d.dem.captured}), 1 m LiDAR resampled to ${nf(ctx.cellFull, 1)} m; ${nf(d.dem.coveragePct, 1)} % of the window. The previous national 8 m DEM was off by a median ${nf(d.dem.oldDemMedianAbsError, 1)} m here.`]);
    rows.push(['Design rainfall', site.rain.source]);
    rows.push(['Climate change', `HIRDS v4 Table 6 change factors (Carey-Smith et al. 2018, NIWA) × ${CFG.CC_DEG} °C; +${CFG.SLR_M} m sea level; maximum probable development.`]);
    rows.push(['Losses', site.loss.note]);
    rows.push(['Sea level', site.tide.source]);
    rows.push(['Buildings', d.sources.buildings]);
    rows.push(['Coastline', d.sources.coastline || '—']);
    if (d.benchmark) rows.push(['Benchmark', `${d.benchmark.name} (${d.benchmark.rings.length} polygons, fetched ${d.benchmark.fetched}); ${d.benchmarkFlowPaths ? `${nf(d.benchmarkFlowPaths.lines.length)} overland flow paths` : ''}`]);
    return `<div class="p-sec"><div class="sec-title">Data &amp; methods <span class="aside muted">${esc(ctx.engineUsed || '')}</span></div><table class="t src">${rows.map(([k, v]) => `<tr><td>${k}</td><td>${esc(v)}</td></tr>`).join('')}</table></div>`;
  }
  function goFlag(n) {
    const f = S.ctx.flagMarkers[n];
    if (!f) return;
    S.layers.flags = true; applyLayers();
    map.flyTo([f.lat, f.lon], 16, { duration: 0.9 });
    setTimeout(() => { f.marker.openPopup(); const el = document.querySelector(`[data-flag="${n}"]`); if (el) { el.classList.remove('pulse'); void el.offsetWidth; el.classList.add('pulse'); } }, 950);
  }
  function updateBadges() {
    const tab = $('.tab[data-tab="qa"]');
    const ctx = S.ctx, n = ctx && ctx.decisions && ctx.checks && ctx.checks.length ? ctx.decisions.filter((d) => d.status === 'pending').length : 0;
    tab.innerHTML = `QA &amp; review${n ? `<span class="badge">${n}</span>` : ''}`;
  }

  // ------------------------------------------------------------------ report
  function renderReport() {
    const dv = $('#docview'), ctx = S.ctx;
    if (!ctx || !ctx.exposure || !ctx.checks || !ctx.checks.length) {
      dv.innerHTML = `<div class="doc" style="text-align:center"><div class="empty"><div class="e-ico">📄</div><h2 style="border:0;margin:0 0 8px">No report yet</h2>The report is written automatically at the end of a model build.<div style="margin-top:14px"><button class="btn btn-primary" id="repGoBuild">Go to model build</button></div></div></div>`;
      $('#repGoBuild').onclick = () => setTab('build');
      return;
    }
    dv.innerHTML = `<div class="doc-toolbar"><div class="row"><span class="agent-tag">● Drafted by FloodIntel agent</span><span class="small muted">${esc(ctx.site.name)} · ${esc(ctx.scenario.long)}</span></div>
      <div class="row"><button class="btn btn-sm" id="repMd">Download Markdown</button><button class="btn btn-sm" id="repPrint">Print / Save PDF</button><button class="btn btn-sm btn-primary" id="repPkg">Model package</button></div></div>
      <div id="repBody"><div class="doc"><div class="muted">Composing report…</div></div></div>`;
    $('#repMd').onclick = () => PKG.download(`${ctx.site.id}_${ctx.scenario.id}_report.md`, REP.markdown(ctx, S.engine), 'text/markdown');
    $('#repPrint').onclick = () => window.print();
    $('#repPkg').onclick = openPackage;
    setTimeout(() => { $('#repBody').innerHTML = REP.html(ctx, S.engine, ctx.hs); }, 30);
  }

  function openPackage() {
    const ctx = S.ctx;
    if (!ctx || !ctx.solver) return;
    ctx.pkg = PKG.build(ctx, S.engine);
    const files = ctx.pkg.files.filter((f) => f.engine === 'all' || f.engine === S.engine);
    let sel = 0;
    const draw = () => {
      $('#modalTitle').textContent = `Model package · ${CFG.ENGINES[S.engine].name} · ${ctx.site.name}`;
      $('#modalBody').innerHTML = `<div class="row between" style="margin-bottom:12px"><span class="small muted">${files.length} files · NZTM2000 · generated from this build</span><button class="btn btn-sm btn-primary" id="pkgZip">Download all (.zip)</button></div>
        <div class="files"><div class="file-list">${files.map((f, i) => `<button data-f="${i}" class="${i === sel ? 'on' : ''}">${esc(f.path)}</button>`).join('')}</div>
        <div><div class="row between" style="margin-bottom:6px"><b class="small">${esc(files[sel].path)}</b><button class="btn btn-sm" id="pkgOne">Download file</button></div><pre class="code">${esc(files[sel].text)}</pre></div></div>`;
      $$('#modalBody [data-f]').forEach((b) => { b.onclick = () => { sel = +b.dataset.f; draw(); }; });
      $('#pkgOne').onclick = () => PKG.download(files[sel].path.split('/').pop(), files[sel].text);
      $('#pkgZip').onclick = () => PKG.download(`${ctx.site.id}_${ctx.scenario.id}_${S.engine}_package.zip`, PKG.zip(files.map((f) => ({ path: `${ctx.site.id}_${ctx.scenario.id}/${f.path}`, text: f.text }))));
    };
    draw();
    $('#modal').hidden = false;
  }
  $('#modalClose').onclick = () => { $('#modal').hidden = true; };
  $('#modal').addEventListener('click', (e) => { if (e.target.id === 'modal') $('#modal').hidden = true; });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') $('#modal').hidden = true; });

  // ------------------------------------------------------------------ public "Will I Flood?"
  function pubRuns() { return S.runs[runKey(S.siteId, PUBLIC_N)] || {}; }
  function pubCtx() { return pubRuns()[S.pub.scen] || null; }
  function pubExposure() { const c = pubCtx(); return c && c.exposure; }

  async function ensureBase(siteId, gridN) {
    const key = runKey(siteId, gridN);
    S.runs[key] = S.runs[key] || {};
    if (S.runs[key].base) return S.runs[key].base;
    if (S.runs[key].basePromise) return S.runs[key].basePromise;
    S.runs[key].basePromise = (async () => {
      const site = CFG.SITES[siteId], data = await loadSite(siteId);
      const base = P.createContext(site, 'aep1', data, { N: gridN });
      base.engine = S.engine; base.logLines = [];
      const rgba = await mosaicRGBA(data, site.span), u16 = b64ToU16(data.buildings.data);
      const sl = {};
      const rec = (id, fn) => { const t0 = performance.now(); const r = fn(); sl[id] = stepRecord(r, performance.now() - t0); };
      rec('ingest', () => P.ingest(base, rgba, u16));
      rec('terrain', () => P.terrain(base)); base.hs = E.hillshade(base.elevFull, base.W, base.cellFull);
      rec('hydro', () => P.hydro(base));
      rec('mesh', () => P.mesh(base));
      base.stepLogBase = sl;
      S.runs[key].base = base;
      return base;
    })();
    return S.runs[key].basePromise;
  }
  async function buildSilent(siteId, scenId, gridN, onProgress) {
    const key = runKey(siteId, gridN);
    const base = await ensureBase(siteId, gridN);
    const c = { ...base, scenario: CFG.SCENARIOS[scenId], decisions: base.decisions.filter((d) => d.step !== 'bcs' && d.step !== 'run').map((d) => ({ ...d })), solver: null, res: null, exposure: null, checks: null, pkg: null, logLines: [] };
    const baseLog = base.stepLogBase || Object.fromEntries(['ingest', 'terrain', 'hydro', 'mesh'].map((k) => [k, base.stepLog[k]]));
    const sl = { ...baseLog };
    let t0 = performance.now();
    sl.bcs = stepRecord(P.bcs(c), performance.now() - t0);
    const wall = await runSolver(c, (sv) => { if (onProgress) onProgress(sv.t / sv.tEnd); });
    sl.run = stepRecord(P.runSummary(c, wall), wall);
    t0 = performance.now(); sl.risk = stepRecord(P.risk(c), performance.now() - t0);
    t0 = performance.now(); sl.qa = stepRecord(P.qa(c), performance.now() - t0);
    sl.report = stepRecord(reportStep(c), 0);
    c.stepLog = sl;
    c.buildMs = Object.values(sl).reduce((a, s) => a + (s.ms || 0), 0);
    c.logLines = [{ lvl: 'muted', ts: '--:--', msg: 'Built in the background for the public view.' }];
    P.STEPS.forEach((st) => { c.logLines.push({ lvl: 'step', ts: '--:--', msg: st.name }); sl[st.id].logs.forEach(([lvl, msg]) => c.logLines.push({ lvl, ts: '--:--', msg })); });
    S.runs[key][scenId] = c;
    return c;
  }
  async function preparePublic() {
    if (S.pub.busy) return;
    const order = ['aep1', 'aep10', 'aep1cc'], siteId = S.siteId, N = PUBLIC_N;
    const missing = order.filter((s) => !(S.runs[runKey(siteId, N)] || {})[s]);
    if (!missing.length) { pubShow(); return; }
    S.pub.busy = true;
    try {
      // geometry once, then all missing scenarios in parallel workers
      S.pub.note = 'Preparing terrain, catchments and buildings…';
      await ensureBase(siteId, N);
      if (S.tab === 'public' && S.siteId === siteId) pubShow();
      const prog = missing.map(() => 0);
      S.pub.note = `Simulating ${missing.length} rainfall scenario${missing.length > 1 ? 's' : ''} in parallel…`;
      const tick = () => {
        S.pub.progress = prog.reduce((a, v) => a + v, 0) / missing.length;
        const bar = $('#pubProg'); if (bar) bar.style.width = `${S.pub.progress * 100}%`;
        const nt = $('#pubNote'); if (nt) nt.textContent = S.pub.note;
      };
      tick();
      await Promise.all(missing.map((sid, j) => buildSilent(siteId, sid, N, (p) => { prog[j] = p; tick(); }).then(() => {
        if (S.tab === 'public' && S.siteId === siteId) { renderPublic(); if (sid === S.pub.scen) pubShow(); }
      })));
    } finally {
      S.pub.busy = false; S.pub.note = '';
      if (S.tab === 'public') { renderPublic(); pubShow(); }
    }
  }
  function pubShow() {
    if (S.tab !== 'public') return;
    const c = pubCtx() || pubRuns().base;
    if (!c) return;
    if (S.ctx !== c || !LY.buildings) { S.ctx = c; attachSite(c); map.flyToBounds(ctxBounds(c), { duration: 0.8 }); }
    renderFlood();
    setLayers({ flood: !!(pubCtx() && pubCtx().solver), buildings: 1 });
    if (S.pub.sel) renderPublic();
  }
  function renderPublic() {
    const site = CFG.SITES[S.siteId], runs = pubRuns();
    const ready = !!runs.aep1;
    let card = '';
    const sel = S.pub.sel;
    if (sel && ready) {
      const get = (sid) => { const c = runs[sid]; if (!c) return null; return sel.b >= 0 ? c.exposure.depth[sel.b] : c.solver.maxH[sel.cell] || 0; };
      const d10 = get('aep10'), d1 = get('aep1'), dcc = get('aep1cc');
      const lvl = (d10 != null && d10 >= 0.2) || d1 >= 0.4 ? 'high' : d1 >= 0.1 || (dcc != null && dcc >= 0.2) ? 'moderate' : 'low';
      const headline = { high: 'This property is likely to flood in a large storm', moderate: 'This property could be affected by flooding', low: 'Low flood risk from rainfall' }[lvl];
      const body = {
        high: `Modelled water reaches about ${nf(d1, 2)} m at the building in a 1-in-100-year storm. That is deep enough to enter many homes.`,
        moderate: `Water could gather around the building in a 1-in-100-year storm (about ${nf(Math.max(d1, 0), 2)} m)${dcc != null && dcc > d1 + 0.05 ? `, rising to ${nf(dcc, 2)} m with future climate change` : ''}. Low entrances, garages and basements are most at risk.`,
        low: 'The model shows little or no water at this building, even in a 1-in-100-year storm. Nearby streets may still flood.',
      }[lvl];
      const c1 = runs.aep1, near = (() => { const x = sel.gx | 0, y = sel.gy | 0; for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const i = (y + dy) * c1.N + (x + dx); if (c1.acc[i] >= c1.streamThr && !c1.sea[i]) return true; } return false; })();
      const rung = (sid, label, sub) => {
        const v = get(sid);
        const col = v == null ? '#ddd' : v >= 0.4 ? R.EXPOSURE.high : v >= 0.2 ? R.EXPOSURE.medium : v >= 0.1 ? R.EXPOSURE.low : '#c3c9d1';
        return `<div class="rung"><div class="r-name"><b>${label}</b><span>${sub}</span></div><div class="r-bar"><span style="width:${v == null ? 0 : Math.min(100, (v / 1) * 100)}%;background:${col}"></span></div><div class="r-val">${v == null ? '…' : v < 0.05 ? 'Dry' : `${nf(v, 2)} m`}</div></div>`;
      };
      card = `<div class="p-sec">
        <div class="small muted" style="margin-bottom:8px">📍 ${esc(sel.label)}</div>
        <div class="verdict ${lvl}"><div class="v-label">${lvl === 'low' ? '✓' : '!'} ${lvl} risk</div><div class="v-head">${headline}</div><div class="v-body">${body}</div></div>
        <div class="sec-title" style="margin-top:16px">Water depth at the building</div>
        <div class="ladder">${rung('aep10', 'Frequent storm', '1-in-10-year · 10% chance each year')}${rung('aep1', 'Rare storm', '1-in-100-year · 1% chance each year')}${rung('aep1cc', 'Rare storm, future climate', '1-in-100-year with +3.8 °C warming')}</div>
        ${near ? '<div class="note" style="margin-top:10px">〰 An overland flow path passes within about 40 m. Water moves along it quickly during heavy rain.</div>' : ''}
      </div>
      <div class="p-sec"><div class="sec-title">What you can do</div><ul class="tips">
        <li>Keep drains, gutters and the street kerb outside your property clear.</li>
        ${lvl !== 'low' ? '<li>Store valuables and electrical items above floor level, and know how to turn off the power.</li><li>Plan a route to higher ground and sign up for local emergency alerts.</li>' : '<li>Check your insurance covers flood damage.</li>'}
        <li>Never walk or drive through floodwater: 15 cm of moving water can knock you over.</li></ul></div>`;
    } else if (ready) {
      card = '<div class="p-sec"><div class="empty" style="padding:24px 10px"><div class="e-ico">🏠</div>Search for an address above, or click any building on the map to see its flood risk.</div></div>';
    }
    $('#panel').innerHTML = `
      <div class="public-hero"><div class="public-brand">≋ Will I Flood?</div><h2>Check flood risk at your place</h2><p>See how deep water could get at any building in ${esc(site.name)} during heavy rain, now and with climate change.</p>
        <div class="search-box"><span class="s-ico">⌕</span><input type="search" id="pubSearch" placeholder="Search an address in ${esc(site.name)}…" autocomplete="off"/></div>
        <div id="pubResults"></div>
        <div class="row" style="margin-top:10px;gap:6px">${Object.values(CFG.SITES).map((s) => `<button class="btn btn-sm ${s.id === S.siteId ? 'btn-public' : ''}" data-pub-site="${s.id}">${esc(s.name)}</button>`).join('')}</div>
      </div>
      ${S.pub.busy || !ready ? `<div class="p-sec"><div class="small" id="pubNote">${esc(S.pub.note || 'Preparing flood information…')}</div><div class="progress" style="margin-top:8px"><span id="pubProg" style="width:${S.pub.progress * 100}%"></span></div><div class="tiny muted" style="margin-top:6px">Computed in your browser from national terrain and building data.</div></div>` : ''}
      ${card}
      <div class="p-sec"><div class="disclaimer"><b>Demonstration only.</b> This is not an official flood hazard assessment and must not be used for property, insurance or safety decisions. Rainfall and sea levels are indicative, and the model leaves out pipes and culverts in detail. For official information, contact your local council.</div></div>`;
    const inp = $('#pubSearch');
    let deb = null;
    inp.addEventListener('input', () => { clearTimeout(deb); deb = setTimeout(() => pubSearch(inp.value), 450); });
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { clearTimeout(deb); pubSearch(inp.value, true); } });
  }
  async function pubSearch(q, pickFirst) {
    const box = $('#pubResults');
    if (!q || q.trim().length < 3) { box.innerHTML = ''; return; }
    const b = siteBounds(CFG.SITES[S.siteId]);
    const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=5&countrycodes=nz&bounded=1&viewbox=${b.getWest()},${b.getNorth()},${b.getEast()},${b.getSouth()}&q=${encodeURIComponent(q)}`;
    try {
      const res = await (await fetch(url, { headers: { Accept: 'application/json' } })).json();
      S.pub.results = res;
      if (!res.length) { box.innerHTML = '<div class="search-results"><div class="small muted" style="padding:9px 12px">No matches inside the model area. Try a street name, or click the map.</div></div>'; return; }
      if (pickFirst) { pickPublic(+res[0].lat, +res[0].lon, res[0].display_name.split(',').slice(0, 3).join(',')); return; }
      box.innerHTML = `<div class="search-results">${res.map((r, i) => `<button data-pub-pick="${i}">${esc(r.display_name.split(',').slice(0, 4).join(','))}</button>`).join('')}</div>`;
    } catch (e) {
      box.innerHTML = '<div class="search-results"><div class="small muted" style="padding:9px 12px">Address search is unavailable offline. Click a building on the map instead.</div></div>';
    }
  }
  function pickPublic(lat, lon, label) {
    const c = pubRuns().base || S.ctx;
    if (!c) return;
    const [gx, gy] = c.T.toGrid(lon, lat);
    if (gx < 0 || gy < 0 || gx >= c.N || gy >= c.N) { toast('That location is outside the modelled area'); return; }
    let b = c.hit(gx, gy);
    if (b < 0) { // nearest building within ~1 cell
      let best = -1, bd = 1.2;
      for (let k = 0; k < c.B.count; k++) { const d = Math.hypot(c.B.cx[k] - gx, c.B.cy[k] - gy); if (d < bd) { bd = d; best = k; } }
      b = best;
    }
    const cell = (gy | 0) * c.N + (gx | 0);
    S.pub.sel = { lat, lon, gx: b >= 0 ? c.B.cx[b] : gx, gy: b >= 0 ? c.B.cy[b] : gy, b, cell, label: label || (b >= 0 ? `Building at ${lat.toFixed(5)}, ${lon.toFixed(5)}` : `Location ${lat.toFixed(5)}, ${lon.toFixed(5)}`) };
    if (LY.pubMarker) map.removeLayer(LY.pubMarker);
    LY.pubMarker = L.circleMarker([lat, lon], { radius: 6, color: '#fff', weight: 2, fillColor: '#0f7d74', fillOpacity: 1 }).addTo(map);
    if (map.getZoom() < 16) map.flyTo([lat, lon], 17, { duration: 0.8 });
    if (LY.buildings) LY.buildings.redraw();
    renderPublic();
  }

  // ------------------------------------------------------------------ map clicks
  map.on('click', (e) => {
    const ctx = S.ctx;
    if (!ctx || !ctx.T || S.tab === 'programme') return;
    if (S.tab === 'public') { if (pubRuns().aep1) pickPublic(e.latlng.lat, e.latlng.lng); return; }
    const [gx, gy] = ctx.T.toGrid(e.latlng.lng, e.latlng.lat);
    if (gx < 0 || gy < 0 || gx >= ctx.N || gy >= ctx.N) return;
    const i = (gy | 0) * ctx.N + (gx | 0);
    const b = ctx.hit ? ctx.hit(gx, gy) : -1;
    const rows = [];
    const p = Math.min(ctx.W - 1, Math.floor(gy * ctx.f)) * ctx.W + Math.min(ctx.W - 1, Math.floor(gx * ctx.f));
    if (ctx.elevFull) rows.push(['Ground level', `${nf(ctx.elevFull[p], 1)} m`]);
    if (ctx.cat) { const l = ctx.cat.label[i]; rows.push(['Catchment', l > 0 ? `C${l} (${nf(ctx.cat.list[l - 1].areaKm2, 2)} km²)` : l === 0 ? 'minor coastal' : 'sea']); rows.push(['Upstream area', `${nf((ctx.acc[i] * ctx.cellArea) / 1e4, 1)} ha`]); }
    if (ctx.solver && ctx.solver.done) {
      rows.push(['Max depth', ctx.perm[i] ? 'permanent water' : `${nf(ctx.solver.maxH[i], 2)} m`]);
      rows.push(['Max velocity', `${nf(ctx.solver.maxV[i], 2)} m/s`]);
      rows.push(['Hazard', ctx.res.hazard[i] ? `H${ctx.res.hazard[i]}` : '–']);
      rows.push(['Time of peak', ctx.solver.maxH[i] > 0.05 ? `T+${fmtT(ctx.solver.tPeak[i])}` : '–']);
    }
    if (ctx.data._benchMask && ctx.data._benchMask.length === ctx.W * ctx.W) rows.push(['Council flood plain', ctx.data._benchMask[p] ? 'inside' : 'outside']);
    if (b >= 0) {
      rows.push(['Building', E.BTYPES[ctx.B.type[b]]]);
      if (ctx.exposure) rows.push(['Exposure', `${E.BANDS[ctx.exposure.band[b]].short} · ${nf(ctx.exposure.depth[b], 2)} m`]);
    }
    L.popup().setLatLng(e.latlng).setContent(`<div class="pop-title">${b >= 0 ? 'Building' : 'Location'}</div><div class="pop-grid">${rows.map(([k, v]) => `<span>${k}</span><span>${v}</span>`).join('')}</div>`).openOn(map);
  });

  // ------------------------------------------------------------------ tabs
  function setTab(tab) {
    if (S.running && tab !== 'build') { toast('A build is running. Results will be ready shortly.'); return; }
    S.tab = tab;
    $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === tab));
    const isDoc = tab === 'report';
    $('#docview').hidden = !isDoc;
    $('#stage').style.display = isDoc ? 'none' : '';
    $('#panel').style.display = isDoc ? 'none' : '';
    map.closePopup();
    if (tab === 'programme') {
      renderProgramme(); applyLayers(); map.flyToBounds(NZ, { duration: 0.9 });
    } else if (tab === 'build') {
      if (!S.running) { S.ctx = currentCtx() || (S.ctx && S.ctx.site.id === S.siteId && S.ctx.scenario.id === S.scenarioId ? S.ctx : null); if (S.ctx) S.selStep = S.selStep || 'report'; }
      renderBuild(); if (!S.running) showSiteOnMap();
    } else if (tab === 'qa') {
      S.ctx = currentCtx() || S.ctx;
      renderQA();
      if (S.ctx && S.ctx.checks) { attachSite(S.ctx); renderFlood(); setLayers(PRESETS.qa); map.flyToBounds(ctxBounds(S.ctx), { duration: 0.8 }); }
    } else if (tab === 'report') {
      S.ctx = currentCtx() || S.ctx;
      renderReport();
    } else if (tab === 'public') {
      S.pub.sel = null;
      renderPublic();
      const c = pubCtx() || pubRuns().base;
      if (c) { S.ctx = c; attachSite(c); renderFlood(); setLayers({ flood: !!(pubCtx()), buildings: 1 }); map.flyToBounds(ctxBounds(c), { duration: 0.8 }); }
      else { clearSiteLayers(); map.flyToBounds(siteBounds(CFG.SITES[S.siteId]), { duration: 0.8 }); }
      preparePublic();
    }
    if (tab !== 'report') setTimeout(() => map.invalidateSize(), 50);
    updateMapTitle();
    renderLayersCard(); renderTimeline(); updateBadges();
  }
  $$('.tab').forEach((t) => t.addEventListener('click', () => setTab(t.dataset.tab)));

  // ------------------------------------------------------------------ boot
  initProgrammeLayer();
  setTab('programme');
  window.FloodIntelApp = { S, runBuild, setTab, map };
})();
