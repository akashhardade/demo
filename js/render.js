/*
 * Raster rendering for map overlays (pure: typed arrays in, RGBA out). Used by the app and the Node preview.
 * Flood depth is downscaled from the solver grid to the 8 m terrain by water-surface interpolation.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.FloodRender = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const hex = (h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];

  // Sequential blue (magnitude) — light → dark, stepped from the reference ramp
  const DEPTH_STOPS = [[0.1, '#9dc8f7'], [0.2, '#6aabf1'], [0.4, '#338ced'], [0.8, '#2370cd'], [1.5, '#1757ac'], [3.0, '#0e3d7e']];
  // Ordinal orange (hazard classes H1–H6 / exposure bands)
  const HAZARD = ['#fde0c5', '#fbc08f', '#f8a05c', '#f47230', '#c8461a', '#8a2c0c'];
  const EXPOSURE = { none: '#c3c9d1', low: '#fbc08f', medium: '#f47230', high: '#a3330f' };
  // Sequential teal (velocity)
  const VEL_STOPS = [[0.2, '#c8f0e5'], [0.5, '#7fdcc4'], [1.0, '#2fbf9c'], [2.0, '#00967a'], [3.5, '#006b57']];
  // Categorical (identity) — fixed order, never cycled; extra catchments fold into "other"
  const CATEGORICAL = ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2', '#ec4647'];
  const OTHER = '#b9bec6';

  function rampLUT(stops, max, n) {
    const lut = new Uint8Array(n * 3);
    const S = stops.map(([v, c]) => [v, hex(c)]);
    for (let k = 0; k < n; k++) {
      const v = (k / (n - 1)) * max;
      let c = S[0][1];
      if (v >= S[S.length - 1][0]) c = S[S.length - 1][1];
      else
        for (let s = 0; s < S.length - 1; s++) {
          if (v >= S[s][0] && v < S[s + 1][0]) {
            const t = (v - S[s][0]) / (S[s + 1][0] - S[s][0]);
            c = S[s][1].map((a, j) => a + (S[s + 1][1][j] - a) * t);
            break;
          }
        }
      lut[k * 3] = c[0]; lut[k * 3 + 1] = c[1]; lut[k * 3 + 2] = c[2];
    }
    return lut;
  }
  const DEPTH_MAX = 3.5, DEPTH_N = 351, DEPTH_LUT = rampLUT(DEPTH_STOPS, DEPTH_MAX, DEPTH_N);
  const VEL_MAX = 4, VEL_N = 401, VEL_LUT = rampLUT(VEL_STOPS, VEL_MAX, VEL_N);
  const HAZ_RGB = HAZARD.map(hex);

  /** Hillshade × hypsometric tint over land; water left transparent so the basemap shows. */
  function terrainRGBA(ctx, hs) {
    const W = ctx.W, z = ctx.elevFull, sea = ctx.seaFine, lake = ctx.lakeFine, out = new Uint8ClampedArray(W * W * 4);
    const zmax = Math.max(20, ctx.terrainStats.max);
    const tint = [[0, [214, 226, 196]], [0.15, [200, 214, 170]], [0.4, [222, 210, 160]], [0.7, [205, 176, 132]], [1, [176, 146, 118]]];
    for (let p = 0; p < W * W; p++) {
      const o = p * 4;
      if (sea[p] || (lake && lake[p])) { out[o] = 120; out[o + 1] = 160; out[o + 2] = 200; out[o + 3] = 70; continue; }
      const v = Math.min(1, Math.max(0, z[p] / zmax));
      let c = tint[0][1];
      for (let s = 0; s < tint.length - 1; s++)
        if (v <= tint[s + 1][0]) { const t = (v - tint[s][0]) / (tint[s + 1][0] - tint[s][0]); c = tint[s][1].map((a, j) => a + (tint[s + 1][1][j] - a) * t); break; }
      const l = 0.45 + 0.75 * hs[p];
      out[o] = c[0] * l; out[o + 1] = c[1] * l; out[o + 2] = c[2] * l; out[o + 3] = 215;
    }
    return out;
  }

  /**
   * Downscaled flood depth on the fine terrain grid. Blends bilinear coarse depth (sheet flow) with
   * water-surface downscaling (ponds / channels) so extents follow the 8 m terrain.
   * mode: 'depth' | 'hazard' | 'velocity'. Returns the number of wet pixels.
   */
  function floodRGBA(ctx, h, out, opts = {}) {
    const { W, N, f } = ctx, zf = ctx.elevFull, zH = ctx.zH, perm = ctx.perm, seaF = ctx.seaFine, lakeF = ctx.lakeFine;
    const mode = opts.mode || 'depth', thr = opts.threshold ?? 0.1, haz = opts.hazard, vel = opts.velocity;
    const alpha = opts.alpha ?? 1;
    let wet = 0;
    const inv = 1 / f;
    for (let py = 0; py < W; py++) {
      const v = (py + 0.5) * inv - 0.5;
      let j0 = Math.floor(v), fy = v - j0;
      if (j0 < 0) { j0 = 0; fy = 0; } else if (j0 >= N - 1) { j0 = N - 2; fy = 1; }
      for (let px = 0; px < W; px++) {
        const p = py * W + px, o = p * 4;
        if (seaF[p] || (lakeF && lakeF[p])) { out[o + 3] = 0; continue; }
        const u = (px + 0.5) * inv - 0.5;
        let i0 = Math.floor(u), fx = u - i0;
        if (i0 < 0) { i0 = 0; fx = 0; } else if (i0 >= N - 1) { i0 = N - 2; fx = 1; }
        const a = j0 * N + i0, b = a + 1, c = a + N, d = c + 1;
        const wa = (1 - fx) * (1 - fy), wb = fx * (1 - fy), wc = (1 - fx) * fy, wd = fx * fy;
        const ha = perm[a] ? 0 : h[a], hb = perm[b] ? 0 : h[b], hc = perm[c] ? 0 : h[c], hd = perm[d] ? 0 : h[d];
        const hbil = ha * wa + hb * wb + hc * wc + hd * wd;
        if (hbil < thr * 0.6) { out[o + 3] = 0; continue; }
        // water surface from wet neighbours only
        let ws = 0, ww = 0;
        if (ha > 0.02) { ws += (zH[a] + ha) * wa; ww += wa; }
        if (hb > 0.02) { ws += (zH[b] + hb) * wb; ww += wb; }
        if (hc > 0.02) { ws += (zH[c] + hc) * wc; ww += wc; }
        if (hd > 0.02) { ws += (zH[d] + hd) * wd; ww += wd; }
        let dep = hbil;
        if (ww > 0) {
          const df = ws / ww - zf[p];
          const t = hbil <= 0.1 ? 0 : hbil >= 0.3 ? 1 : (hbil - 0.1) / 0.2;
          dep = (1 - t) * hbil + t * (df > 0 ? df : 0);
        }
        if (dep < thr) { out[o + 3] = 0; continue; }
        wet++;
        let r, g, bl, al;
        if (mode === 'hazard') {
          const nearest = (fy < 0.5 ? j0 : j0 + 1) * N + (fx < 0.5 ? i0 : i0 + 1);
          const k = Math.max(1, haz[nearest]) - 1;
          const cc = HAZ_RGB[k]; r = cc[0]; g = cc[1]; bl = cc[2]; al = 215;
        } else if (mode === 'velocity') {
          const vv = vel[a] * wa + vel[b] * wb + vel[c] * wc + vel[d] * wd;
          const k = Math.min(VEL_N - 1, Math.max(0, Math.round((vv / VEL_MAX) * (VEL_N - 1)))) * 3;
          r = VEL_LUT[k]; g = VEL_LUT[k + 1]; bl = VEL_LUT[k + 2]; al = 215;
        } else {
          const k = Math.min(DEPTH_N - 1, Math.round((dep / DEPTH_MAX) * (DEPTH_N - 1))) * 3;
          r = DEPTH_LUT[k]; g = DEPTH_LUT[k + 1]; bl = DEPTH_LUT[k + 2];
          al = dep < 0.2 ? 165 : dep < 0.5 ? 200 : 225;
        }
        out[o] = r; out[o + 1] = g; out[o + 2] = bl; out[o + 3] = al * alpha;
      }
    }
    return wet;
  }

  /** Catchment fill (top 8 by area get categorical hues, the rest fold to grey) with darker boundaries. */
  function catchmentRGBA(ctx) {
    const { W, N, f } = ctx, label = ctx.cat.label, out = new Uint8ClampedArray(W * W * 4);
    const col = (l) => (l <= 0 ? hex(OTHER) : l <= 8 ? hex(CATEGORICAL[l - 1]) : hex(OTHER));
    const at = (x, y) => label[Math.min(N - 1, Math.max(0, (y / f) | 0)) * N + Math.min(N - 1, Math.max(0, (x / f) | 0))];
    for (let py = 0; py < W; py++)
      for (let px = 0; px < W; px++) {
        const p = py * W + px, o = p * 4, l = at(px, py);
        if (l < 0 || ctx.seaFine[p]) { out[o + 3] = 0; continue; }
        const edge = at(px + 1, py) !== l || at(px - 1, py) !== l || at(px, py + 1) !== l || at(px, py - 1) !== l;
        const c = col(l);
        if (edge) { out[o] = c[0] * 0.55; out[o + 1] = c[1] * 0.55; out[o + 2] = c[2] * 0.55; out[o + 3] = 230; }
        else { out[o] = c[0]; out[o + 1] = c[1]; out[o + 2] = c[2]; out[o + 3] = l > 8 || l === 0 ? 40 : 70; }
      }
    return out;
  }

  return { DEPTH_STOPS, HAZARD, EXPOSURE, VEL_STOPS, CATEGORICAL, OTHER, terrainRGBA, floodRGBA, catchmentRGBA, hex };
});
