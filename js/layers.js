/* Leaflet layers: canvas raster overlay + viewport vector canvas, and draw functions bound to a build context. */
(function (root) {
  'use strict';

  /** ImageOverlay whose image is a live <canvas> (pixels can be updated in place). */
  const CanvasOverlay = L.ImageOverlay.extend({
    _initImage() {
      const el = (this._image = this._url);
      L.DomUtil.addClass(el, 'leaflet-image-layer');
      if (this._zoomAnimated) L.DomUtil.addClass(el, 'leaflet-zoom-animated');
      if (this.options.className) L.DomUtil.addClass(el, this.options.className);
      el.onselectstart = L.Util.falseFn;
      el.onmousemove = L.Util.falseFn;
    },
  });

  /** Screen-sized canvas redrawn on move/zoom; draw(g, view) receives the viewport in global pixels. */
  const VectorCanvas = L.Layer.extend({
    options: { pane: 'overlayPane', padding: 0.3 },
    initialize(draw, options) { this._draw = draw; L.setOptions(this, options); },
    onAdd(map) {
      this._canvas = L.DomUtil.create('canvas', 'leaflet-vector-canvas');
      this.getPane().appendChild(this._canvas);
      map.on('moveend zoomend resize viewreset', this._redraw, this);
      map.on('zoomstart', this._hide, this);
      this._redraw();
    },
    onRemove(map) {
      L.DomUtil.remove(this._canvas);
      map.off('moveend zoomend resize viewreset', this._redraw, this);
      map.off('zoomstart', this._hide, this);
    },
    setDraw(draw) { this._draw = draw; this.redraw(); },
    redraw() { if (this._map) this._redraw(); },
    _hide() { this._canvas.style.visibility = 'hidden'; },
    _redraw() {
      const map = this._map;
      if (!map) return;
      const size = map.getSize(), px = Math.round(size.x * this.options.padding), py = Math.round(size.y * this.options.padding);
      const topLeft = map.containerPointToLayerPoint([-px, -py]).round();
      const w = size.x + 2 * px, h = size.y + 2 * py, dpr = Math.min(2, window.devicePixelRatio || 1);
      const c = this._canvas;
      c.width = w * dpr; c.height = h * dpr;
      c.style.width = `${w}px`; c.style.height = `${h}px`;
      L.DomUtil.setPosition(c, topLeft);
      const g = c.getContext('2d');
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, w, h);
      const origin = map.getPixelOrigin().add(topLeft);
      try { this._draw && this._draw(g, { zoom: map.getZoom(), w, h, ox: origin.x, oy: origin.y }); } catch (e) { console.error(e); }
      c.style.visibility = '';
    },
  });

  // ---- draw functions (coordinates: global Web Mercator pixels at the data zoom, z0)
  function frame(ctx) {
    const z0 = ctx.data.z, offX = ctx.tw.x0 * 256, offY = ctx.tw.y0 * 256, f = ctx.f;
    return { z0, offX, offY, f, gx: (x) => offX + x * f, gy: (y) => offY + y * f };
  }

  function buildingsDraw(ctx, colorOf, opts = {}) {
    const F = frame(ctx), B = ctx.B;
    return (g, v) => {
      if (v.zoom < (opts.minZoom ?? 13)) return;
      const s = 2 ** (v.zoom - F.z0), ox = v.ox, oy = v.oy;
      const vx0 = ox / s, vy0 = oy / s, vx1 = (ox + v.w) / s, vy1 = (oy + v.h) / s;
      const paths = new Map();
      for (let b = 0; b < B.count; b++) {
        const x0 = F.gx(B.bx0[b]), x1 = F.gx(B.bx1[b]), y0 = F.gy(B.by0[b]), y1 = F.gy(B.by1[b]);
        if (x1 < vx0 || x0 > vx1 || y1 < vy0 || y0 > vy1) continue;
        const col = colorOf(b);
        if (!col) continue;
        let p = paths.get(col);
        if (!p) { p = new Path2D(); paths.set(col, p); }
        if ((x1 - x0) * s < 1.6) { p.rect(((x0 + x1) / 2) * s - ox - 0.8, ((y0 + y1) / 2) * s - oy - 0.8, 1.6, 1.6); continue; }
        const o = B.off[b], n = B.n[b];
        p.moveTo(F.gx(B.X[o]) * s - ox, F.gy(B.Y[o]) * s - oy);
        for (let k = 1; k < n; k++) p.lineTo(F.gx(B.X[o + k]) * s - ox, F.gy(B.Y[o + k]) * s - oy);
        p.closePath();
      }
      for (const [col, p] of paths) { g.fillStyle = col; g.fill(p); }
      if (v.zoom >= 16) { g.strokeStyle = 'rgba(23,32,43,0.35)'; g.lineWidth = 0.7; for (const p of paths.values()) g.stroke(p); }
      const sel = opts.selected && opts.selected();
      if (sel != null && sel >= 0) {
        const o = B.off[sel], n = B.n[sel];
        g.beginPath();
        g.moveTo(F.gx(B.X[o]) * s - ox, F.gy(B.Y[o]) * s - oy);
        for (let k = 1; k < n; k++) g.lineTo(F.gx(B.X[o + k]) * s - ox, F.gy(B.Y[o + k]) * s - oy);
        g.closePath();
        g.lineWidth = 3; g.strokeStyle = '#17202b'; g.stroke();
        g.lineWidth = 1.2; g.strokeStyle = '#fff'; g.stroke();
      }
    };
  }

  function streamsDraw(ctx) {
    const F = frame(ctx), N = ctx.N, segs = [[], [], [], []];
    for (let i = 0; i < N * N; i++) {
      const a = ctx.acc[i], r = ctx.rcv[i];
      if (a < ctx.streamThr || r < 0 || ctx.sea[i]) continue;
      const c = Math.min(3, Math.floor(Math.log10(a / ctx.streamThr) * 1.6));
      segs[c].push(F.gx((i % N) + 0.5), F.gy(((i / N) | 0) + 0.5), F.gx((r % N) + 0.5), F.gy(((r / N) | 0) + 0.5));
    }
    const widths = [1.1, 1.7, 2.5, 3.4];
    return (g, v) => {
      const s = 2 ** (v.zoom - F.z0), k = v.zoom >= 15 ? 1.5 : v.zoom <= 12 ? 0.7 : 1;
      g.lineCap = 'round'; g.lineJoin = 'round';
      segs.forEach((arr, c) => {
        g.beginPath();
        for (let j = 0; j < arr.length; j += 4) { g.moveTo(arr[j] * s - v.ox, arr[j + 1] * s - v.oy); g.lineTo(arr[j + 2] * s - v.ox, arr[j + 3] * s - v.oy); }
        g.strokeStyle = 'rgba(255,255,255,0.85)'; g.lineWidth = widths[c] * k + 2; g.stroke();
        g.strokeStyle = '#1757ac'; g.lineWidth = widths[c] * k; g.stroke();
      });
    };
  }

  function quadtreeDraw(ctx) {
    const F = frame(ctx), groups = new Map();
    for (const l of ctx.qt.leaves) { if (l.sea) continue; if (!groups.has(l.s)) groups.set(l.s, []); groups.get(l.s).push(l); }
    const style = (sz) => (sz <= 2 ? ['rgba(24,88,200,0.9)', 'rgba(24,88,200,0.10)'] : sz <= 4 ? ['rgba(24,88,200,0.55)', null] : sz <= 8 ? ['rgba(68,79,93,0.5)', null] : ['rgba(68,79,93,0.4)', null]);
    const sizes = [...groups.keys()].sort((a, b) => b - a);
    return (g, v) => {
      const s = 2 ** (v.zoom - F.z0);
      for (const sz of sizes) {
        g.beginPath();
        for (const l of groups.get(sz)) g.rect(F.gx(l.x) * s - v.ox, F.gy(l.y) * s - v.oy, l.s * F.f * s, l.s * F.f * s);
        const [stroke, fill] = style(sz);
        if (fill) { g.fillStyle = fill; g.fill(); }
        g.strokeStyle = stroke; g.lineWidth = sz <= 2 ? 0.7 : 0.9; g.stroke();
      }
    };
  }

  /** Spatial bucket index for building hit-testing in grid coordinates. */
  function buildingIndex(ctx) {
    const B = ctx.B, N = ctx.N, buckets = new Map();
    for (let b = 0; b < B.count; b++) {
      const k = Math.floor(B.cy[b]) * N + Math.floor(B.cx[b]);
      if (!buckets.has(k)) buckets.set(k, []);
      buckets.get(k).push(b);
    }
    const inside = (b, x, y) => {
      const o = B.off[b], n = B.n[b];
      let c = false;
      for (let i = 0, j = n - 1; i < n; j = i++) {
        const xi = B.X[o + i], yi = B.Y[o + i], xj = B.X[o + j], yj = B.Y[o + j];
        if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
      }
      return c;
    };
    return (gx, gy) => {
      const cx = Math.floor(gx), cy = Math.floor(gy);
      let best = -1, bestD = Infinity;
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const arr = buckets.get((cy + dy) * N + (cx + dx));
          if (!arr) continue;
          for (const b of arr) {
            if (gx < B.bx0[b] || gx > B.bx1[b] || gy < B.by0[b] || gy > B.by1[b]) continue;
            if (inside(b, gx, gy)) {
              const d = (B.cx[b] - gx) ** 2 + (B.cy[b] - gy) ** 2;
              if (d < bestD) { bestD = d; best = b; }
            }
          }
        }
      return best;
    };
  }

  root.MapLayers = { CanvasOverlay, VectorCanvas, buildingsDraw, streamsDraw, quadtreeDraw, buildingIndex };
})(window);
