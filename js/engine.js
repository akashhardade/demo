/*
 * FloodIntel compute engine — pure functions, no DOM. Runs in the browser and in Node (for tests).
 *
 *  Terrain   : Terrarium decode, void/spike cleaning, sea mask, hillshade
 *  Hydrology : Priority-Flood (+ε) depression filling, D8 receivers, flow accumulation,
 *              depression classification + embankment breaching, catchments, boundary valley check
 *  Mesh      : quadtree refinement plan (for production engines)
 *  BCs       : alternating-block design storm, building-derived imperviousness / roughness
 *  Solver    : 2D local-inertial shallow-water scheme (Bates et al. 2010; de Almeida et al. 2012)
 *  Post      : hazard classes (ARR-style H1–H6), building exposure, QA/QC checks
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else { root.FloodEngine = factory(); root.FloodEngine.factorySource = factory.toString(); }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const G = 9.81;
  const D8X = [1, 1, 0, -1, -1, -1, 0, 1];
  const D8Y = [0, 1, 1, 1, 0, -1, -1, -1];
  const D8D = [1, Math.SQRT2, 1, Math.SQRT2, 1, Math.SQRT2, 1, Math.SQRT2];

  // ---------------------------------------------------------------- geo
  const geo = {
    lon2x: (lon, z) => ((lon + 180) / 360) * 2 ** z,
    lat2y: (lat, z) => {
      const r = (lat * Math.PI) / 180;
      return ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** z;
    },
    x2lon: (x, z) => (x / 2 ** z) * 360 - 180,
    y2lat: (y, z) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / 2 ** z))) * 180) / Math.PI,
    groundRes: (lat, z) => (156543.03392 * Math.cos((lat * Math.PI) / 180)) / 2 ** z,
  };

  /** Grid <-> lon/lat transform for a tile window (grid is linear in Web Mercator). */
  function makeGridTransform(tw, z, N) {
    const span = tw.x1 - tw.x0;
    return {
      toLonLat(gx, gy) {
        return [geo.x2lon(tw.x0 + (gx / N) * span, z), geo.y2lat(tw.y0 + (gy / N) * span, z)];
      },
      toGrid(lon, lat) {
        return [((geo.lon2x(lon, z) - tw.x0) / span) * N, ((geo.lat2y(lat, z) - tw.y0) / span) * N];
      },
    };
  }

  // ---------------------------------------------------------------- terrain
  function decodeTerrarium(rgba, n) {
    const out = new Float32Array(n);
    for (let i = 0, p = 0; i < n; i++, p += 4) out[i] = rgba[p] * 256 + rgba[p + 1] + rgba[p + 2] / 256 - 32768;
    return out;
  }

  /** Block mean using only pixels of the block's majority class (land vs water) — avoids bathymetry bleeding into coastal land. */
  function downsampleMasked(src, W, f, water) {
    const N = W / f, out = new Float32Array(N * N), isWater = new Uint8Array(N * N);
    for (let y = 0; y < N; y++)
      for (let x = 0; x < N; x++) {
        let sw = 0, cw = 0, sl = 0, cl = 0;
        for (let dy = 0; dy < f; dy++) {
          const row = (y * f + dy) * W + x * f;
          for (let dx = 0; dx < f; dx++) { const v = src[row + dx]; if (water[row + dx]) { sw += v; cw++; } else { sl += v; cl++; } }
        }
        const wmaj = cw * 2 >= f * f;
        isWater[y * N + x] = wmaj ? 1 : 0;
        out[y * N + x] = wmaj ? sw / cw : sl / cl;
      }
    return { z: out, water: isWater };
  }

  function downsampleMean(src, W, f) {
    const N = W / f, out = new Float32Array(N * N), inv = 1 / (f * f);
    for (let y = 0; y < N; y++)
      for (let x = 0; x < N; x++) {
        let s = 0;
        for (let dy = 0; dy < f; dy++) {
          const row = (y * f + dy) * W + x * f;
          for (let dx = 0; dx < f; dx++) s += src[row + dx];
        }
        out[y * N + x] = s * inv;
      }
    return out;
  }

  /** Repairs voids (no-data) and isolated spikes/pits. Mutates z. */
  function cleanTerrain(z, N, spikeT = 8) {
    let voids = 0, spikes = 0;
    const isVoid = (v) => !(v > -100 && v < 4000);
    // voids: iterative neighbour-mean infill
    let pending = [];
    for (let i = 0; i < z.length; i++) if (isVoid(z[i])) pending.push(i);
    voids = pending.length;
    for (let pass = 0; pass < 50 && pending.length; pass++) {
      const next = [];
      for (const i of pending) {
        const x = i % N, y = (i / N) | 0;
        let s = 0, c = 0;
        for (let k = 0; k < 8; k++) {
          const xx = x + D8X[k], yy = y + D8Y[k];
          if (xx < 0 || yy < 0 || xx >= N || yy >= N) continue;
          const v = z[yy * N + xx];
          if (!isVoid(v)) { s += v; c++; }
        }
        if (c >= 2) z[i] = s / c; else next.push(i);
      }
      pending = next;
    }
    // spikes/pits: cell above (below) all 8 neighbours by > spikeT → median
    const nb = new Float32Array(8);
    const fixes = [];
    for (let y = 1; y < N - 1; y++)
      for (let x = 1; x < N - 1; x++) {
        const i = y * N + x;
        let mn = Infinity, mx = -Infinity;
        for (let k = 0; k < 8; k++) {
          const v = z[i + D8Y[k] * N + D8X[k]];
          nb[k] = v; if (v < mn) mn = v; if (v > mx) mx = v;
        }
        if (z[i] > mx + spikeT || z[i] < mn - spikeT) {
          const s = Array.from(nb).sort((a, b) => a - b);
          fixes.push([i, (s[3] + s[4]) / 2]);
        }
      }
    for (const [i, v] of fixes) z[i] = v;
    spikes = fixes.length;
    return { voids, spikes };
  }

  /** No-data pixels (terrarium nodata decodes to large negatives) → iterative neighbour-mean infill. Mutates z. */
  function fillVoids(z, W, isBad = (v) => !(v > -100 && v < 4000)) {
    let pending = [];
    for (let i = 0; i < W * W; i++) if (isBad(z[i], i)) pending.push(i);
    const count = pending.length;
    const bad = new Uint8Array(W * W);
    for (const i of pending) bad[i] = 1;
    for (let pass = 0; pass < 200 && pending.length; pass++) {
      const next = [], fixed = [];
      for (const i of pending) {
        const x = i % W, y = (i / W) | 0;
        let s = 0, c = 0;
        for (let k = 0; k < 8; k++) {
          const xx = x + D8X[k], yy = y + D8Y[k];
          if (xx < 0 || yy < 0 || xx >= W || yy >= W) continue;
          const j = yy * W + xx;
          if (!bad[j]) { s += z[j]; c++; }
        }
        if (c >= 2) fixed.push([i, s / c]); else next.push(i);
      }
      for (const [i, v] of fixed) { z[i] = v; bad[i] = 0; }
      pending = next;
    }
    return count;
  }

  /**
   * Tidal water at full resolution: (a) ≤ seaThr connected to the window edge, plus (b) tidal inlets behind
   * causeways — sizeable bodies clearly below sea level (bathymetry ≤ -0.5 m) — grown through ≤ seaThr.
   */
  function tidalWater(z, W, seaThr = 0.3, minInletPx = 1000, blocked = null) {
    const sea = new Uint8Array(W * W), q = new Int32Array(W * W);
    let qh = 0, qt = 0;
    const push = (i) => { if (!sea[i] && z[i] <= seaThr && !(blocked && blocked[i])) { sea[i] = 1; q[qt++] = i; } };
    const grow = () => {
      while (qh < qt) {
        const i = q[qh++], x = i % W, y = (i / W) | 0;
        if (x > 0) push(i - 1); if (x < W - 1) push(i + 1);
        if (y > 0) push(i - W); if (y < W - 1) push(i + W);
      }
    };
    for (let k = 0; k < W; k++) { push(k); push((W - 1) * W + k); push(k * W); push(k * W + W - 1); }
    grow();
    const edgeSea = qt;
    // inlets: components of clearly-submerged pixels not yet reached
    const seen = new Uint8Array(W * W), cq = new Int32Array(W * W);
    let inlets = 0;
    for (let s = 0; s < W * W; s++) {
      if (seen[s] || sea[s] || z[s] > -0.5) continue;
      let h = 0, t = 0; cq[t++] = s; seen[s] = 1;
      while (h < t) {
        const i = cq[h++], x = i % W, y = (i / W) | 0;
        const nb = [x > 0 ? i - 1 : -1, x < W - 1 ? i + 1 : -1, y > 0 ? i - W : -1, y < W - 1 ? i + W : -1];
        for (const j of nb) if (j >= 0 && !seen[j] && !sea[j] && z[j] <= -0.5) { seen[j] = 1; cq[t++] = j; }
      }
      if (t >= minInletPx) { inlets++; for (let k = 0; k < t; k++) push(cq[k]); grow(); }
    }
    return { sea, count: qt, edgeSea, inlets };
  }

  /**
   * Sea from a coastline dataset. Lines (pixel coords, OSM convention: land on the left) are rasterised as a
   * 4-connected barrier; seeds are placed just to the right of each segment and flood-filled up to the barrier.
   */
  function coastSea(z, W, lines, seaThr = 0.3) {
    const barrier = new Uint8Array(W * W), sea = new Uint8Array(W * W);
    const inW = (x, y) => x >= 0 && y >= 0 && x < W && y < W;
    const mark = (x, y) => { if (inW(x, y)) barrier[y * W + x] = 1; };
    for (const L of lines) {
      for (let k = 0; k + 3 < L.length; k += 2) {
        // supercover walk (4-connected) between endpoints
        let x0 = L[k], y0 = L[k + 1];
        const x1 = L[k + 2], y1 = L[k + 3];
        const n = Math.ceil(Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0)) * 2) + 1;
        let px = Math.floor(x0), py = Math.floor(y0);
        mark(px, py);
        for (let s = 1; s <= n; s++) {
          const cx = Math.floor(x0 + ((x1 - x0) * s) / n), cy = Math.floor(y0 + ((y1 - y0) * s) / n);
          if (cx !== px && cy !== py) mark(cx, py); // close diagonal gaps
          mark(cx, cy); px = cx; py = cy;
        }
      }
    }
    // label regions separated by the coastline barrier (4-connected)
    const comp = new Int32Array(W * W).fill(-1), q = new Int32Array(W * W);
    let nComp = 0;
    for (let s = 0; s < W * W; s++) {
      if (barrier[s] || comp[s] >= 0) continue;
      let qh = 0, qt = 0; q[qt++] = s; comp[s] = nComp;
      while (qh < qt) {
        const i = q[qh++], x = i % W, y = (i / W) | 0;
        if (x > 0 && !barrier[i - 1] && comp[i - 1] < 0) { comp[i - 1] = nComp; q[qt++] = i - 1; }
        if (x < W - 1 && !barrier[i + 1] && comp[i + 1] < 0) { comp[i + 1] = nComp; q[qt++] = i + 1; }
        if (y > 0 && !barrier[i - W] && comp[i - W] < 0) { comp[i - W] = nComp; q[qt++] = i - W; }
        if (y < W - 1 && !barrier[i + W] && comp[i + W] < 0) { comp[i + W] = nComp; q[qt++] = i + W; }
      }
      nComp++;
    }
    // each segment votes: first free pixel on its right = sea, on its left = land (robust to corner rasterisation)
    const seaVotes = new Int32Array(nComp), landVotes = new Int32Array(nComp);
    const probe = (bx, by, nx, ny) => {
      for (let off = 0.5; off <= 3; off += 0.5) {
        const sx = Math.floor(bx + nx * off), sy = Math.floor(by + ny * off);
        if (!inW(sx, sy)) return -1;
        const i = sy * W + sx;
        if (!barrier[i]) return comp[i];
      }
      return -1;
    };
    for (const L of lines) {
      for (let k = 0; k + 3 < L.length; k += 2) {
        const dx = L[k + 2] - L[k], dy = L[k + 3] - L[k + 1], len = Math.hypot(dx, dy);
        if (len < 0.5) continue;
        const nx = -dy / len, ny = dx / len; // right-hand side in pixel space (y down) = sea side
        for (let t = 0.25; t < 1; t += Math.max(0.25, 3 / len)) {
          const bx = L[k] + dx * t, by = L[k + 1] + dy * t;
          const r = probe(bx, by, nx, ny), l = probe(bx, by, -nx, -ny);
          if (r >= 0) seaVotes[r]++;
          if (l >= 0) landVotes[l]++;
        }
      }
    }
    for (let i = 0; i < W * W; i++) { const c = comp[i]; if (c >= 0 && seaVotes[c] > landVotes[c]) sea[i] = 1; }
    // barrier pixels: sea if low or mostly surrounded by sea
    for (let i = 0; i < W * W; i++) {
      if (!barrier[i]) continue;
      const x = i % W, y = (i / W) | 0;
      let c = 0;
      if (x > 0 && sea[i - 1]) c++; if (x < W - 1 && sea[i + 1]) c++; if (y > 0 && sea[i - W]) c++; if (y < W - 1 && sea[i + W]) c++;
      if (z[i] <= seaThr && c > 0) sea[i] = 2;
    }
    let count = 0;
    for (let i = 0; i < W * W; i++) if (sea[i]) { sea[i] = 1; count++; }
    return { sea, barrier, count };
  }

  /**
   * Initial water level: land cells below the tide level that are hydraulically connected to the sea start wet at the
   * tide level (TUFLOW "Set IWL" equivalent), so static coastal inundation is not mistaken for rainfall flooding.
   */
  function initialWaterLevel(z, sea, N, tide) {
    const h0 = new Float32Array(N * N), q = new Int32Array(N * N), seen = new Uint8Array(N * N);
    let qh = 0, qt = 0;
    for (let i = 0; i < N * N; i++) if (sea[i]) { seen[i] = 1; q[qt++] = i; }
    while (qh < qt) {
      const i = q[qh++], x = i % N, y = (i / N) | 0;
      for (const j of [x > 0 ? i - 1 : -1, x < N - 1 ? i + 1 : -1, y > 0 ? i - N : -1, y < N - 1 ? i + N : -1]) {
        if (j < 0 || seen[j] || sea[j] || z[j] >= tide) continue;
        seen[j] = 1; h0[j] = tide - z[j]; q[qt++] = j;
      }
    }
    return h0;
  }

  /** Sea = cells at/below threshold connected to the grid edge. */
  function seaMask(z, N, thr = 0.2) {
    const sea = new Uint8Array(N * N), q = new Int32Array(N * N);
    let qh = 0, qt = 0;
    const push = (i) => { if (!sea[i] && z[i] <= thr) { sea[i] = 1; q[qt++] = i; } };
    for (let k = 0; k < N; k++) { push(k); push((N - 1) * N + k); push(k * N); push(k * N + N - 1); }
    while (qh < qt) {
      const i = q[qh++], x = i % N, y = (i / N) | 0;
      if (x > 0) push(i - 1); if (x < N - 1) push(i + 1);
      if (y > 0) push(i - N); if (y < N - 1) push(i + N);
    }
    return { sea, count: qt };
  }

  /**
   * Hydro-flattened water bodies: connected flat areas (3×3 range < 1 cm) above sea level, ≥ minPx pixels.
   * Returns fine mask, coarse (grid) mask and a list of bodies.
   */
  function detectWaterBodies(zf, W, f, minPx = 500) {
    const flat = new Uint8Array(W * W);
    for (let y = 1; y < W - 1; y++)
      for (let x = 1; x < W - 1; x++) {
        const i = y * W + x, v = zf[i];
        if (v <= 0.3) continue;
        let mn = v, mx = v;
        for (let dy = -1; dy <= 1; dy++)
          for (let dx = -1; dx <= 1; dx++) { const u = zf[i + dy * W + dx]; if (u < mn) mn = u; if (u > mx) mx = u; }
        if (mx - mn < 0.01) flat[i] = 1;
      }
    const fine = new Uint8Array(W * W), q = new Int32Array(W * W), seen = new Uint8Array(W * W), bodies = [];
    for (let s = 0; s < W * W; s++) {
      if (!flat[s] || seen[s]) continue;
      let qh = 0, qt = 0; q[qt++] = s; seen[s] = 1;
      while (qh < qt) {
        const i = q[qh++], x = i % W, y = (i / W) | 0;
        const nb = [x > 0 ? i - 1 : -1, x < W - 1 ? i + 1 : -1, y > 0 ? i - W : -1, y < W - 1 ? i + W : -1];
        for (const j of nb) if (j >= 0 && flat[j] && !seen[j]) { seen[j] = 1; q[qt++] = j; }
      }
      if (qt >= minPx) {
        let sx = 0, sy = 0;
        for (let k = 0; k < qt; k++) { fine[q[k]] = 1; sx += q[k] % W; sy += (q[k] / W) | 0; }
        bodies.push({ px: qt, level: zf[s], cx: sx / qt, cy: sy / qt });
      }
    }
    // grow each body over its shoreline pixels (the flatness test erodes the edge by a pixel or two)
    for (let it = 0; it < 3; it++) {
      const add = [];
      for (let i = 0; i < W * W; i++) {
        if (fine[i]) continue;
        const x = i % W, y = (i / W) | 0;
        const nb = [x > 0 ? i - 1 : -1, x < W - 1 ? i + 1 : -1, y > 0 ? i - W : -1, y < W - 1 ? i + W : -1];
        for (const j of nb) if (j >= 0 && fine[j] && zf[i] <= zf[j] + 0.25) { add.push(i); break; }
      }
      for (const i of add) fine[i] = 1;
    }
    const N = W / f, coarse = new Uint8Array(N * N), half = Math.ceil((f * f) / 2);
    for (let y = 0; y < N; y++)
      for (let x = 0; x < N; x++) {
        let c = 0;
        for (let dy = 0; dy < f; dy++) for (let dx = 0; dx < f; dx++) c += fine[(y * f + dy) * W + x * f + dx];
        if (c >= half) coarse[y * N + x] = 1;
      }
    return { fine, coarse, bodies: bodies.sort((a, b) => b.px - a.px) };
  }

  function hillshade(z, W, cell, azDeg = 315, altDeg = 45, zf = 1.6) {
    const out = new Float32Array(W * W);
    const az = ((360 - azDeg + 90) * Math.PI) / 180, zen = ((90 - altDeg) * Math.PI) / 180;
    const cz = Math.cos(zen), sz = Math.sin(zen);
    for (let y = 0; y < W; y++)
      for (let x = 0; x < W; x++) {
        const xm = x > 0 ? x - 1 : x, xp = x < W - 1 ? x + 1 : x;
        const ym = y > 0 ? y - 1 : y, yp = y < W - 1 ? y + 1 : y;
        const dzdx = ((z[y * W + xp] - z[y * W + xm]) / ((xp - xm) * cell)) * zf;
        const dzdy = ((z[yp * W + x] - z[ym * W + x]) / ((yp - ym) * cell)) * zf;
        const slope = Math.atan(Math.hypot(dzdx, dzdy));
        const aspect = Math.atan2(dzdy, -dzdx);
        let v = cz * Math.cos(slope) + sz * Math.sin(slope) * Math.cos(az - aspect);
        out[y * W + x] = v < 0 ? 0 : v;
      }
    return out;
  }

  // ---------------------------------------------------------------- hydrology
  class MinHeap {
    constructor(cap) { this.k = new Float64Array(cap); this.v = new Int32Array(cap); this.n = 0; }
    push(key, val) {
      let i = this.n++; const k = this.k, v = this.v;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (k[p] <= key) break;
        k[i] = k[p]; v[i] = v[p]; i = p;
      }
      k[i] = key; v[i] = val;
    }
    pop() {
      const k = this.k, v = this.v, top = v[0], lastK = k[--this.n], lastV = v[this.n];
      let i = 0;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= this.n) break;
        if (c + 1 < this.n && k[c + 1] < k[c]) c++;
        if (k[c] >= lastK) break;
        k[i] = k[c]; v[i] = v[c]; i = c;
      }
      k[i] = lastK; v[i] = lastV;
      return top;
    }
  }

  /** Priority-Flood (Barnes et al. 2014). eps>0 gives a drainable surface. Returns filled + pop order. */
  function priorityFlood(z, N, sea, eps) {
    const NN = N * N, filled = new Float64Array(NN), closed = new Uint8Array(NN), order = new Int32Array(NN);
    const heap = new MinHeap(NN);
    let oc = 0;
    for (let i = 0; i < NN; i++) {
      const x = i % N, y = (i / N) | 0;
      if (sea[i] || x === 0 || y === 0 || x === N - 1 || y === N - 1) {
        filled[i] = z[i]; closed[i] = 1; heap.push(z[i], i);
      }
    }
    while (heap.n) {
      const c = heap.pop();
      order[oc++] = c;
      const x = c % N, y = (c / N) | 0, fc = filled[c];
      for (let k = 0; k < 8; k++) {
        const xx = x + D8X[k], yy = y + D8Y[k];
        if (xx < 0 || yy < 0 || xx >= N || yy >= N) continue;
        const j = yy * N + xx;
        if (closed[j]) continue;
        closed[j] = 1;
        const fl = fc + eps;
        filled[j] = z[j] > fl ? z[j] : fl;
        heap.push(filled[j], j);
      }
    }
    return { filled, order };
  }

  /** Steepest-descent receivers on a drainable surface. -1 = outlet (sea / boundary). */
  function d8Receivers(f, N, sea) {
    const rcv = new Int32Array(N * N).fill(-1);
    for (let y = 0; y < N; y++)
      for (let x = 0; x < N; x++) {
        const i = y * N + x;
        if (sea[i]) continue;
        let best = -1, bs = 0;
        for (let k = 0; k < 8; k++) {
          const xx = x + D8X[k], yy = y + D8Y[k];
          if (xx < 0 || yy < 0 || xx >= N || yy >= N) continue;
          const j = yy * N + xx, s = (f[i] - f[j]) / D8D[k];
          if (s > bs) { bs = s; best = j; }
        }
        rcv[i] = best;
      }
    return rcv;
  }

  function accumulate(rcv, order) {
    const acc = new Float32Array(rcv.length).fill(1);
    for (let k = order.length - 1; k >= 0; k--) {
      const i = order[k], r = rcv[i];
      if (r >= 0) acc[r] += acc[i];
    }
    return acc;
  }

  /** Depression components, classification, and hydraulic DEM conditioning. */
  function hydroCondition(z, N, sea, acc, rcv, filled0, cellArea, streamThr) {
    const NN = N * N, zH = Float32Array.from(z);
    const comp = new Int32Array(NN).fill(-1), comps = [];
    const q = new Int32Array(NN);
    for (let s = 0; s < NN; s++) {
      if (comp[s] >= 0 || sea[s] || filled0[s] - z[s] < 0.05) continue;
      const id = comps.length;
      let qh = 0, qt = 0; q[qt++] = s; comp[s] = id;
      const c = { id, cells: [], maxDepth: 0, volume: 0, low: s, maxAcc: 0, spill: filled0[s] };
      while (qh < qt) {
        const i = q[qh++]; c.cells.push(i);
        const d = filled0[i] - z[i];
        c.volume += d * cellArea;
        if (d > c.maxDepth) c.maxDepth = d;
        if (z[i] < z[c.low]) c.low = i;
        if (acc[i] > c.maxAcc) c.maxAcc = acc[i];
        const x = i % N, y = (i / N) | 0;
        for (let k = 0; k < 8; k++) {
          const xx = x + D8X[k], yy = y + D8Y[k];
          if (xx < 0 || yy < 0 || xx >= N || yy >= N) continue;
          const j = yy * N + xx;
          if (comp[j] < 0 && !sea[j] && filled0[j] - z[j] >= 0.05) { comp[j] = id; q[qt++] = j; }
        }
      }
      comps.push(c);
    }
    const artefacts = [], breaches = [], retained = [], pits = [];
    for (const c of comps) {
      const area = c.cells.length * cellArea;
      if (c.cells.length <= 2 && c.maxDepth < 0.5) {
        for (const i of c.cells) zH[i] = filled0[i];
        artefacts.push(c); continue;
      }
      // Deep, compact pit off the flow network: typical LiDAR void / interpolation artefact → fill, flag for review
      if (c.maxAcc < streamThr && c.maxDepth > 2.5 && area < 0.15e6) {
        for (const i of c.cells) zH[i] = filled0[i];
        pits.push({ id: c.id, nCells: c.cells.length, area, maxDepth: c.maxDepth, volume: c.volume, low: c.low });
        continue;
      }
      if (c.maxAcc >= streamThr && c.maxDepth >= 0.4) {
        // Breach: follow receivers from the lowest cell, across the rim, until terrain drops below the
        // depression floor. Only narrow rims (≤ 12 cells outside the depression) look like embankments;
        // wide rims are natural basins (e.g. volcanic craters) and are retained.
        const zLow = z[c.low], path = [];
        let i = rcv[c.low], ok = false, outside = 0;
        while (i >= 0 && path.length < 600) {
          path.push(i);
          if (comp[i] !== c.id) {
            outside++;
            if (z[i] < zLow - 0.01) { ok = true; break; }
            if (outside > 12) break;
          }
          i = rcv[i];
        }
        if (i < 0 && outside <= 12) ok = path.length > 0;
        if (ok) {
          let maxCut = 0, at = path[0];
          path.forEach((p, k) => {
            const target = zLow - 0.002 * (k + 1);
            const cut = zH[p] - target;
            if (cut > 0) { if (cut > maxCut && comp[p] !== c.id) { maxCut = cut; at = p; } zH[p] = target; }
          });
          breaches.push({ ...c, cells: undefined, nCells: c.cells.length, area, path, maxCut, at, upstreamKm2: (c.maxAcc * cellArea) / 1e6 });
          continue;
        }
      }
      retained.push({ id: c.id, nCells: c.cells.length, area, maxDepth: c.maxDepth, volume: c.volume, low: c.low });
    }
    return {
      zH,
      stats: {
        total: comps.length,
        artefacts: artefacts.length,
        pits: pits.length,
        breached: breaches.length,
        retained: retained.length,
        retainedVolume: retained.reduce((s, c) => s + c.volume, 0),
      },
      breaches: breaches.sort((a, b) => b.maxCut - a.maxCut),
      retained: retained.sort((a, b) => b.volume - a.volume),
      pits: pits.sort((a, b) => b.maxDepth - a.maxDepth),
    };
  }

  function catchments(rcv, order, acc, N, sea, cellArea, minKm2 = 0.3) {
    const NN = N * N, outlet = new Int32Array(NN).fill(-1);
    for (let k = 0; k < order.length; k++) {
      const i = order[k], r = rcv[i];
      outlet[i] = r < 0 ? i : outlet[r];
    }
    const areaBy = new Map();
    for (let i = 0; i < NN; i++) if (!sea[i]) areaBy.set(outlet[i], (areaBy.get(outlet[i]) || 0) + 1);
    const big = [...areaBy.entries()].filter(([, n]) => (n * cellArea) / 1e6 >= minKm2).sort((a, b) => b[1] - a[1]);
    const idOf = new Map(big.map(([o], k) => [o, k + 1]));
    const label = new Int16Array(NN);
    for (let i = 0; i < NN; i++) label[i] = sea[i] ? -1 : idOf.get(outlet[i]) || 0;
    const list = big.map(([o, n], k) => {
      // outlet drains to the sea if its receiver chain ended next to a sea cell, else to a model boundary
      const x = o % N, y = (o / N) | 0;
      let toSea = !!sea[o];
      for (let d = 0; d < 8 && !toSea; d++) {
        const xx = x + D8X[d], yy = y + D8Y[d];
        if (xx >= 0 && yy >= 0 && xx < N && yy < N && sea[yy * N + xx]) toSea = true;
      }
      const edge = y === 0 ? 'north' : y === N - 1 ? 'south' : x === 0 ? 'west' : x === N - 1 ? 'east' : '';
      return { id: k + 1, outlet: o, cells: n, areaKm2: (n * cellArea) / 1e6, drainsTo: toSea ? 'coast' : edge ? `${edge} boundary` : 'coast' };
    });
    const minorKm2 = ([...areaBy.values()].reduce((s, n) => s + n, 0) * cellArea) / 1e6 - list.reduce((s, c) => s + c.areaKm2, 0);
    return { label, list, minorKm2 };
  }

  /** Valleys crossing the model boundary where flow enters the domain → upstream area missing. */
  function boundaryInflows(z, N, sea, acc) {
    const flags = [];
    const sides = [
      { name: 'north', at: (k, d) => d * N + k },
      { name: 'south', at: (k, d) => (N - 1 - d) * N + k },
      { name: 'west', at: (k, d) => k * N + d },
      { name: 'east', at: (k, d) => k * N + (N - 1 - d) },
    ];
    for (const s of sides) {
      for (let k = 6; k < N - 6; k++) {
        const e = s.at(k, 0);
        if (sea[e]) continue;
        let isMin = true;
        for (let w = -5; w <= 5; w++) if (w && z[s.at(k + w, 0)] < z[e]) { isMin = false; break; }
        if (!isMin) continue;
        const relief = Math.min(z[s.at(k - 5, 0)], z[s.at(k + 5, 0)]) - z[e];
        const inward = z[e] - z[s.at(k, 4)];
        if (relief > 2 && inward > 0.3) flags.push({ side: s.name, cell: e, relief, inward });
      }
    }
    return flags;
  }

  // ---------------------------------------------------------------- mesh plan
  function quadtreePlan(zH, sea, acc, bfrac, N, dx, streamThr) {
    const leaves = [];
    function rec(x, y, s) {
      let mn = Infinity, mx = -Infinity, land = 0, stream = false, major = false, bsum = 0;
      for (let yy = y; yy < y + s; yy++)
        for (let xx = x; xx < x + s; xx++) {
          const i = yy * N + xx;
          if (sea[i]) continue;
          land++;
          const v = zH[i];
          if (v < mn) mn = v; if (v > mx) mx = v;
          if (acc[i] >= streamThr) { stream = true; if (acc[i] >= 4 * streamThr) major = true; }
          bsum += bfrac[i];
        }
      if (!land) { leaves.push({ x, y, s, sea: true }); return; }
      const range = mx - mn, urban = bsum / land > 0.12;
      const split = s > 32 || (s > 2 && major) || (s > 4 && (stream || urban)) || (s > 8 && range > 3);
      if (split) {
        const h = s / 2;
        rec(x, y, h); rec(x + h, y, h); rec(x, y + h, h); rec(x + h, y + h, h);
      } else leaves.push({ x, y, s, sea: false, land });
    }
    for (let y = 0; y < N; y += 64) for (let x = 0; x < N; x += 64) rec(x, y, 64); // root tiles (N is a multiple of 64)
    const prodCell = (s) => (s <= 2 ? 2 : s <= 4 ? 4 : s <= 8 ? 8 : 16);
    let prodCells = 0, landCells = 0;
    const bySize = {};
    for (const l of leaves) {
      if (l.sea) continue;
      const pc = prodCell(l.s);
      prodCells += (l.land * dx * dx) / (pc * pc);
      landCells += l.land;
      bySize[pc] = (bySize[pc] || 0) + l.land * dx * dx;
    }
    const uniform2m = (landCells * dx * dx) / 4;
    return { leaves, prodCells: Math.round(prodCells), uniform2m: Math.round(uniform2m), reduction: 1 - prodCells / uniform2m, areaByCell: bySize };
  }

  // ---------------------------------------------------------------- design rainfall
  // TP108 (Auckland Regional Council 1999) Table 2.1 — normalised 24-h design storm: [start min, duration min, I/I24]
  const TP108 = [[0, 360, 0.34], [360, 180, 0.74], [540, 60, 0.96], [600, 60, 1.4], [660, 30, 2.2], [690, 10, 3.8], [700, 10, 4.8], [710, 10, 8.7],
    [720, 10, 16.2], [730, 10, 5.9], [740, 10, 4.2], [750, 30, 2.9], [780, 60, 1.7], [840, 60, 1.2], [900, 180, 0.75], [1080, 360, 0.4]];
  // HIRDS v4 (Carey-Smith et al. 2018, NIWA 2018022CH) Table 6: % increase in rainfall depth per °C of warming
  const HIRDS_CC = {
    aris: [2, 5, 10, 20, 30, 40, 50, 60, 80, 100],
    durH: [1, 2, 6, 12, 24, 48, 72, 96, 120],
    pct: [
      [12.2, 12.8, 13.1, 13.3, 13.4, 13.4, 13.5, 13.5, 13.6, 13.6], [11.7, 12.3, 12.6, 12.8, 12.9, 12.9, 13.0, 13.0, 13.1, 13.1],
      [9.8, 10.5, 10.8, 11.1, 11.2, 11.3, 11.3, 11.4, 11.4, 11.5], [8.5, 9.2, 9.5, 9.7, 9.8, 9.9, 9.9, 10.0, 10.0, 10.1],
      [7.2, 7.8, 8.1, 8.2, 8.3, 8.4, 8.4, 8.5, 8.5, 8.6], [6.1, 6.7, 7.0, 7.2, 7.3, 7.3, 7.4, 7.4, 7.5, 7.5],
      [5.5, 6.2, 6.5, 6.6, 6.7, 6.8, 6.8, 6.9, 6.9, 6.9], [5.1, 5.7, 6.0, 6.2, 6.3, 6.3, 6.4, 6.4, 6.4, 6.5],
      [4.8, 5.4, 5.7, 5.8, 5.9, 6.0, 6.0, 6.0, 6.1, 6.1],
    ],
  };
  const interp = (x, xs, ys) => {
    if (x <= xs[0]) return ys[0];
    for (let k = 1; k < xs.length; k++) if (x <= xs[k]) { const t = (x - xs[k - 1]) / (xs[k] - xs[k - 1]); return ys[k - 1] + t * (ys[k] - ys[k - 1]); }
    return ys[ys.length - 1];
  };
  /** HIRDS v4 change factor (% per °C) for a duration (h) and ARI (y). Durations < 1 h use the 1-h factor (NIWA guidance). */
  function ccPctPerDegree(durH, ari) {
    const lx = Math.log(Math.max(1, durH)), lds = HIRDS_CC.durH.map(Math.log);
    const la = Math.log(ari), las = HIRDS_CC.aris.map(Math.log);
    const col = HIRDS_CC.durH.map((_, r) => interp(la, las, HIRDS_CC.pct[r]));
    return interp(lx, lds, col);
  }
  /** TP108 24-h storm (mm per 10-min block, 144 blocks) for a 24-h depth P24. */
  function tp108Storm(P24) {
    const out = new Float32Array(144);
    for (const [start, dur, ratio] of TP108) for (let m = start; m < start + dur; m += 10) out[m / 10] = (ratio * P24 * 10) / 1440;
    return out;
  }
  /**
   * Nested (alternating-block) 24-h storm from a depth–duration table {minutes: mm}: every duration's depth is reproduced,
   * centred on 12:00 (same structure as TP108). Intermediate durations are interpolated log–log.
   */
  function nestedStorm(ddf) {
    const ds = Object.keys(ddf).map(Number).sort((a, b) => a - b), dl = ds.map(Math.log), vl = ds.map((d) => Math.log(ddf[d]));
    const depth = (m) => Math.exp(interp(Math.log(m), dl, vl) + (m > ds[ds.length - 1] ? 0 : 0));
    const inc = [];
    for (let k = 1; k <= 144; k++) inc.push(depth(k * 10) - (k > 1 ? depth((k - 1) * 10) : 0));
    // alternate the sorted increments around block 72 (12:00–12:10), longer bursts extending both sides
    const sorted = inc.map((v, k) => [v, k]).sort((a, b) => b[0] - a[0]).map((x) => x[0]);
    const out = new Float32Array(144);
    sorted.forEach((v, k) => { out[72 + (k % 2 ? -1 : 1) * Math.ceil(k / 2) - (k % 2 ? 0 : 0)] = v; });
    // the alternation above puts k=0 at 72, odd k left, even k right
    return out;
  }
  /** Max running depth (mm) over a duration (min) for a 10-min hyetograph. */
  function maxBurst(hyeto, durMin) {
    const n = Math.round(durMin / 10);
    let best = 0, s = 0;
    for (let k = 0; k < hyeto.length; k++) { s += hyeto[k]; if (k >= n) s -= hyeto[k - n]; if (s > best) best = s; }
    return best;
  }
  /** SCS curve-number cumulative runoff (mm) for cumulative rain P (mm). */
  function scsRunoff(P, cn, ia) {
    if (P <= ia) return 0;
    const S = 25400 / cn - 254;
    return ((P - ia) * (P - ia)) / (P - ia + S);
  }

  // ---------------------------------------------------------------- buildings
  function decodeBuildings(u16, toGrid, q2lonlat) {
    const nArr = [], tArr = [], off = [], gx = [], gy = [];
    let p = 0;
    while (p < u16.length) {
      const n = u16[p++], t = u16[p++];
      off.push(gx.length); nArr.push(n); tArr.push(t);
      for (let k = 0; k < n; k++) {
        const [lon, lat] = q2lonlat(u16[p++], u16[p++]);
        const [x, y] = toGrid(lon, lat);
        gx.push(x); gy.push(y);
      }
    }
    const count = nArr.length, X = Float32Array.from(gx), Y = Float32Array.from(gy);
    const cx = new Float32Array(count), cy = new Float32Array(count), areaG = new Float32Array(count);
    const bx0 = new Float32Array(count), by0 = new Float32Array(count), bx1 = new Float32Array(count), by1 = new Float32Array(count);
    for (let b = 0; b < count; b++) {
      const o = off[b], n = nArr[b];
      let a = 0, sx = 0, sy = 0, x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (let k = 0; k < n; k++) {
        const xa = X[o + k], ya = Y[o + k], xb = X[o + ((k + 1) % n)], yb = Y[o + ((k + 1) % n)];
        const cr = xa * yb - xb * ya;
        a += cr; sx += (xa + xb) * cr; sy += (ya + yb) * cr;
        if (xa < x0) x0 = xa; if (xa > x1) x1 = xa; if (ya < y0) y0 = ya; if (ya > y1) y1 = ya;
      }
      a /= 2;
      if (Math.abs(a) > 1e-9) { cx[b] = sx / (6 * a); cy[b] = sy / (6 * a); } else { cx[b] = (x0 + x1) / 2; cy[b] = (y0 + y1) / 2; }
      areaG[b] = Math.abs(a);
      bx0[b] = x0; by0[b] = y0; bx1[b] = x1; by1[b] = y1;
    }
    return { count, n: Uint16Array.from(nArr), type: Uint8Array.from(tArr), off: Int32Array.from(off), X, Y, cx, cy, areaG, bx0, by0, bx1, by1 };
  }

  /** Fraction of each cell covered by buildings (area binned at centroid). */
  function buildingFraction(B, N) {
    const f = new Float32Array(N * N);
    for (let b = 0; b < B.count; b++) {
      const x = B.cx[b] | 0, y = B.cy[b] | 0;
      if (x < 0 || y < 0 || x >= N || y >= N) continue;
      f[y * N + x] += B.areaG[b];
    }
    for (let i = 0; i < f.length; i++) if (f[i] > 0.95) f[i] = 0.95;
    return f;
  }

  // ---------------------------------------------------------------- solver
  /**
   * Local-inertial 2D solver on a uniform grid.
   * opts: N, dx, z (hydraulic DEM), sea, tide, manning(Float32), IL(m), CL(m/s), hyeto(mm/block), blockSec,
   *       tEnd(s), frameEvery(s), alpha, dtMax
   */
  // hf^(7/3) lookup (1 mm resolution to 4 m) — Math.cbrt dominated the momentum update cost
  const P73 = new Float64Array(16002); // 0.25 mm spacing: linear-interpolation error < 0.3 % even at 2 mm depth
  for (let k = 0; k < P73.length; k++) { const v = k / 4000; P73[k] = v * v * Math.cbrt(v); }
  let exactFriction = false; // tests: use exact hf^(7/3) (matches the GPU) instead of the 1 mm lookup table
  const pow73 = (hf) => {
    if (exactFriction || hf >= 4) return hf * hf * Math.cbrt(hf);
    const u = hf * 4000, k = u | 0;
    return P73[k] + (P73[k + 1] - P73[k]) * (u - k);
  };

  /**
   * Momentum on east (qx[i]) and south (qy[i]) faces + positivity-limiter factor per cell.
   * Local-inertial scheme (Bates et al. 2010) with q-centred flux blending (de Almeida et al. 2012, θ) and fully implicit
   * Manning friction (solve B·q|q| + q = C exactly). The implicit friction removes the period-2 oscillation of the
   * semi-implicit form in thin, steep sheet flow (verified against the kinematic-wave solution in tools/verify.mjs).
   * qxo/qyo hold the previous step's (limited) fluxes.
   */
  const THETA = 1.0; // q-centred blending off: with implicit friction it is unnecessary, and θ < 1 needs α ≤ 0.5 for stability
  function momentumPass(N, h, z, qx, qy, qxo, qyo, hfx, hfy, sea, nm, sc, gdt, invdx, dtdx) {
    const EPS = 2e-3, TH = THETA, TW = (1 - THETA) / 2;
    for (let y = 0; y < N; y++) {
      const row = y * N, hasS = y < N - 1;
      for (let x = 0; x < N; x++) {
        const i = row + x, hi = h[i], zi = z[i], ei = zi + hi, si = sea[i], ni = nm[i];
        if (x < N - 1) {
          const j = i + 1, hj = h[j];
          let q = 0, hfo = 0;
          if (!(si === 1 && sea[j] === 1) && (hi > EPS || hj > EPS)) {
            const zj = z[j], ej = zj + hj, hf = (ei > ej ? ei : ej) - (zi > zj ? zi : zj);
            if (hf > EPS) {
              hfo = hf;
              const qo = qxo[i], q0 = x > 0 && x < N - 2 ? TH * qo + TW * (qxo[i - 1] + qxo[i + 1]) : qo;
              const nn = 0.5 * (ni + nm[j]), C = q0 - gdt * hf * (ej - ei) * invdx, B = (gdt * nn * nn) / pow73(hf);
              q = (2 * C) / (1 + Math.sqrt(1 + 4 * B * (C < 0 ? -C : C))); // implicit friction: B q|q| + q = C
              const ql = hf * Math.sqrt(9.81 * hf);
              if (q > ql) q = ql; else if (q < -ql) q = -ql;
            }
          }
          qx[i] = q; hfx[i] = hfo;
        }
        if (hasS) {
          const j = i + N, hj = h[j];
          let q = 0, hfo = 0;
          if (!(si === 1 && sea[j] === 1) && (hi > EPS || hj > EPS)) {
            const zj = z[j], ej = zj + hj, hf = (ei > ej ? ei : ej) - (zi > zj ? zi : zj);
            if (hf > EPS) {
              hfo = hf;
              const qo = qyo[i], q0 = y > 0 && y < N - 2 ? TH * qo + TW * (qyo[i - N] + qyo[i + N]) : qo;
              const nn = 0.5 * (ni + nm[j]), C = q0 - gdt * hf * (ej - ei) * invdx, B = (gdt * nn * nn) / pow73(hf);
              q = (2 * C) / (1 + Math.sqrt(1 + 4 * B * (C < 0 ? -C : C)));
              const ql = hf * Math.sqrt(9.81 * hf);
              if (q > ql) q = ql; else if (q < -ql) q = -ql;
            }
          }
          qy[i] = q; hfy[i] = hfo;
        }
        let out = 0;
        if (x < N - 1) { const q = qx[i]; if (q > 0) out += q; }
        if (x > 0) { const q = qx[i - 1]; if (q < 0) out -= q; }
        if (hasS) { const q = qy[i]; if (q > 0) out += q; }
        if (y > 0) { const q = qy[i - N]; if (q < 0) out -= q; }
        const need = out * dtdx;
        sc[i] = si === 1 || need <= hi ? 1 : hi / need;
      }
    }
  }

  /** Limiter application, continuity, rainfall/losses, network sink, boundary outfall, max trackers. A = accumulators out. */
  function continuityPass(N, h, z, qx, qy, hfx, hfy, sea, nm, sc, imp, dP, dQp, dQi, drain, maxH, maxV, maxDV, tPeak, dt, invdx, tNow, A) {
    const EPS = 2e-3, dtdx = dt * invdx;
    let hmax = 0, rainV = 0, lossV = 0, grossV = 0, edgeV = 0, seaV = 0, netV = 0, clampV = 0;
    for (let y = 0; y < N; y++) {
      const row = y * N, hasS = y < N - 1, edgeRow = y === 0 || y === N - 1;
      for (let x = 0; x < N; x++) {
        const i = row + x;
        let qe = 0, qs = 0;
        if (x < N - 1) { const q = qx[i]; qe = q > 0 ? q * sc[i] : q * sc[i + 1]; qx[i] = qe; }
        if (hasS) { const q = qy[i]; qs = q > 0 ? q * sc[i] : q * sc[i + N]; qy[i] = qs; }
        const qw = x > 0 ? qx[i - 1] : 0, qn = y > 0 ? qy[i - N] : 0;
        const netIn = (qw - qe + qn - qs) * dtdx;
        if (sea[i] === 1) { seaV += netIn; continue; }
        let hn = h[i] + netIn;
        // rainfall excess this step (SCS curve number; impervious / pervious fractions of the cell)
        const ip = imp[i], avail = ip * dQi + (1 - ip) * dQp;
        grossV += dP; lossV += dP - avail;
        hn += avail; rainV += avail;
        // piped network sink
        let d = drain[i] * dt;
        if (d > hn) d = hn > 0 ? hn : 0;
        hn -= d; netV += d;
        // free outfall at land boundary (normal-depth approximation)
        if ((edgeRow || x === 0 || x === N - 1) && hn > EPS) {
          const ii = (x === 0 ? i + 1 : x === N - 1 ? i - 1 : i) + (y === 0 ? N : y === N - 1 ? -N : 0);
          let S = (z[ii] - z[i]) * invdx;
          S = S < 0.002 ? 0.002 : S > 0.1 ? 0.1 : S;
          let e = ((hn * Math.cbrt(hn * hn) * Math.sqrt(S)) / nm[i]) * dtdx;
          if (e > 0.5 * hn) e = 0.5 * hn;
          hn -= e; edgeV += e;
        }
        if (hn < 0) { clampV -= hn; hn = 0; }
        h[i] = hn;
        if (hn > hmax) hmax = hn;
        if (hn > maxH[i]) { maxH[i] = hn; tPeak[i] = tNow; }
        if (hn > 0.05) {
          // cell velocity from face velocities (q / face flow depth) — bounded by the Froude limiter
          const fe = x < N - 1 ? hfx[i] : 0, fw = x > 0 ? hfx[i - 1] : 0, fs = hasS ? hfy[i] : 0, fn = y > 0 ? hfy[i - N] : 0;
          const ux = 0.5 * ((fe > 0 ? qe / fe : 0) + (fw > 0 ? qw / fw : 0));
          const uy = 0.5 * ((fs > 0 ? qs / fs : 0) + (fn > 0 ? qn / fn : 0));
          const v = Math.sqrt(ux * ux + uy * uy), dv = v * hn;
          if (v > maxV[i]) maxV[i] = v;
          if (dv > maxDV[i]) maxDV[i] = dv;
        }
      }
    }
    A[0] = hmax; A[1] = rainV; A[2] = lossV; A[3] = grossV; A[4] = edgeV; A[5] = seaV; A[6] = netV; A[7] = clampV;
  }

  /** Depth snapshot as uint16 millimetres; s = 2 keeps the max of each 2×2 block (memory on fine grids). */
  function packFrame(h, sea, N, s) {
    const M = N / s, f = new Uint16Array(M * M);
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
      const i = y * N + x, v = sea[i] ? 0 : Math.min(65535, Math.round(h[i] * 1000)), j = ((y / s) | 0) * M + ((x / s) | 0);
      if (v > f[j]) f[j] = v;
    }
    return f;
  }

  /**
   * Adaptive end of simulation: after the storm, stop once < stopRiseFrac of flooded cells (> 0.1 m) rose by more than
   * 1 mm since the previous series record — so slow ponding areas reach their maximum (capped by tEnd).
   */
  function autoStop(S, h) {
    if (!S.stopRiseFrac) return;
    if (S.t > S.stormEnd + 1200 && S._prevH) {
      let wet = 0, rising = 0;
      for (let i = 0; i < h.length; i++) {
        if (S.sea[i] || (S.perm && S.perm[i]) || h[i] <= 0.1) continue;
        wet++;
        if (h[i] > S._prevH[i] + 0.001) rising++;
      }
      S.risingFrac = rising / Math.max(1, wet);
      if (S.risingFrac < S.stopRiseFrac && S.t < S.tEnd) S.tEnd = S.t;
    }
    if (S.t > S.stormEnd - S.seriesEvery) S._prevH = Float32Array.from(h);
  }

  class Solver {
    constructor(o) {
      Object.assign(this, { alpha: 0.7, dtMax: 10, frameEvery: 900, seriesEvery: 300, drain: null, perm: null, imp: null, loss: { cnP: 74, iaP: 5, cnI: 98, iaI: 0 } }, o);
      const N = this.N, NN = N * N;
      this.h = new Float32Array(NN);
      this.qx = new Float32Array(NN);
      this.qy = new Float32Array(NN);
      this.qxo = new Float32Array(NN);
      this.qyo = new Float32Array(NN);
      this.hfx = new Float32Array(NN);
      this.hfy = new Float32Array(NN);
      this.scale = new Float32Array(NN);
      this.maxH = new Float32Array(NN);
      this.maxV = new Float32Array(NN);
      this.maxDV = new Float32Array(NN);
      this.tPeak = new Float32Array(NN);
      if (!this.drain) this.drain = new Float32Array(NN);
      if (!this.imp) this.imp = new Float32Array(NN);
      this.cum = new Float64Array(this.hyeto.length + 1);
      for (let k = 0; k < this.hyeto.length; k++) this.cum[k + 1] = this.cum[k] + this.hyeto[k];
      this.Pt = 0; // cumulative gross rainfall (mm) at this.t
      for (let i = 0; i < NN; i++) if (this.sea[i]) this.h[i] = Math.max(0, this.tide - this.z[i]);
      if (this.h0) for (let i = 0; i < NN; i++) if (!this.sea[i] && this.h0[i] > 0) this.h[i] = this.h0[i]; // initial water level
      this.t = 0; this.steps = 0; this.hmax = 0; this.nanHit = false;
      this.vol = { rain: 0, gross: 0, loss: 0, edgeOut: 0, toSea: 0, network: 0, clamp: 0 };
      this.accum = new Float64Array(8);
      this.frames = []; this.frameTimes = [];
      this.series = [];
      this.nextFrame = 0; this.nextSeries = 0;
      this.cellArea = this.dx * this.dx;
      this.V0 = this.landStorage(); // includes the initial water level
      this.stormEnd = this.hyeto.length * this.blockSec;
      this.recordFrame();
      this.recordSeries();
    }
    rainRate(t) {
      const k = Math.floor(t / this.blockSec);
      return k < this.hyeto.length ? this.hyeto[k] / 1000 / this.blockSec : 0;
    }
    /** Cumulative gross rainfall (mm) at time t. */
    cumRain(t) {
      const k = Math.floor(t / this.blockSec), nb = this.hyeto.length;
      if (k >= nb) return this.cum[nb];
      return this.cum[k] + (this.hyeto[k] * (t - k * this.blockSec)) / this.blockSec;
    }
    /** Depth frame k as Float32 metres on the solver grid (frames are uint16 mm, optionally 2× downsampled). */
    frameDepth(k) {
      if (this._fk === k) return this._fd;
      const N = this.N, s = this.frameDown || 1, M = N / s, f = this.frames[k];
      const d = this._fd && this._fd.length === N * N ? this._fd : new Float32Array(N * N);
      for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) d[y * N + x] = f[((y / s) | 0) * M + ((x / s) | 0)] * 0.001;
      this._fk = k; this._fd = d;
      return d;
    }
    get done() { return this.t >= this.tEnd - 1e-6 || this.nanHit; }
    landStorage() {
      let v = 0; const h = this.h, sea = this.sea;
      for (let i = 0; i < h.length; i++) if (!sea[i]) v += h[i];
      return v * this.cellArea;
    }
    recordFrame() {
      const f = packFrame(this.h, this.sea, this.N, this.frameDown || 1);
      this._fk = -1;
      this.frames.push(f); this.frameTimes.push(this.t);
      this.nextFrame += this.frameEvery;
    }
    recordSeries() {
      const h = this.h, sea = this.sea, perm = this.perm;
      let a10 = 0, a30 = 0;
      for (let i = 0; i < h.length; i++) if (!sea[i] && !(perm && perm[i])) { if (h[i] > 0.1) a10++; if (h[i] > 0.3) a30++; }
      autoStop(this, h);
      this.series.push({ t: this.t, rain: this.rainRate(Math.max(0, this.t - 1)) * 3.6e6, a10: (a10 * this.cellArea) / 1e6, a30: (a30 * this.cellArea) / 1e6, storage: this.landStorage(), out: this.vol.edgeOut + this.vol.toSea + this.vol.network });
      this.nextSeries += this.seriesEvery;
    }
    step() {
      let dt = this.hmax > 0.01 ? (this.alpha * this.dx) / Math.sqrt(G * this.hmax) : this.dtMax;
      if (dt > this.dtMax) dt = this.dtMax;
      if (this.t + dt > this.tEnd) dt = this.tEnd - this.t;
      [this.qx, this.qxo] = [this.qxo, this.qx]; // previous (limited) fluxes → qxo; qx becomes the write buffer
      [this.qy, this.qyo] = [this.qyo, this.qy];
      momentumPass(this.N, this.h, this.z, this.qx, this.qy, this.qxo, this.qyo, this.hfx, this.hfy, this.sea, this.manning, this.scale, G * dt, 1 / this.dx, dt / this.dx);
      const tNow = this.t + dt, A = this.accum, L = this.loss;
      const P0 = this.Pt, P1 = this.cumRain(tNow);
      const dP = (P1 - P0) / 1000, dQp = (scsRunoff(P1, L.cnP, L.iaP) - scsRunoff(P0, L.cnP, L.iaP)) / 1000, dQi = (scsRunoff(P1, L.cnI, L.iaI) - scsRunoff(P0, L.cnI, L.iaI)) / 1000;
      this.Pt = P1;
      continuityPass(this.N, this.h, this.z, this.qx, this.qy, this.hfx, this.hfy, this.sea, this.manning, this.scale, this.imp, dP, dQp, dQi, this.drain,
        this.maxH, this.maxV, this.maxDV, this.tPeak, dt, 1 / this.dx, tNow, A);
      const hmax = A[0];
      if (!(hmax < 1e6)) this.nanHit = true;
      this.hmax = hmax;
      const V = this.vol, ca = this.cellArea;
      V.rain += A[1] * ca; V.loss += A[2] * ca; V.gross += A[3] * ca; V.edgeOut += A[4] * ca; V.toSea += A[5] * ca; V.network += A[6] * ca; V.clamp += A[7] * ca;
      this.t = tNow; this.steps++; this.lastDt = dt;
      if (this.t >= this.nextSeries - 1e-6 || this.done) this.recordSeries();
      if (this.t >= this.nextFrame - 1e-6 || this.done) this.recordFrame();
      return dt;
    }
    /** Run steps until the time budget (ms) is used. */
    run(budgetMs, now) {
      const t0 = now();
      let n = 0;
      while (!this.done && now() - t0 < budgetMs) { for (let k = 0; k < 4 && !this.done; k++) this.step(); n += 4; }
      return n;
    }
    massBalance() {
      const V = this.vol, storage = this.landStorage() - (this.V0 || 0); // change in storage since t = 0
      const expected = V.rain - V.edgeOut - V.toSea - V.network;
      const err = storage - expected;
      return { storage, expected, error: err, errorPct: V.rain > 0 ? (100 * Math.abs(err)) / V.rain : 0, ...V };
    }
  }

  // ---------------------------------------------------------------- validation against an independent benchmark
  /** Even-odd scanline fill of one ring (pixel coords, flat [x,y,...]) into mask (sets 1 inside). */
  function fillRing(ring, W, mask) {
    const n = ring.length / 2, rows = new Map();
    for (let k = 0; k < n; k++) {
      const x1 = ring[2 * k], y1 = ring[2 * k + 1], k2 = (k + 1) % n, x2 = ring[2 * k2], y2 = ring[2 * k2 + 1];
      if (y1 === y2) continue;
      const ya = Math.min(y1, y2), yb = Math.max(y1, y2);
      for (let row = Math.max(0, Math.ceil(ya - 0.5)); row <= Math.min(W - 1, Math.floor(yb - 0.5)); row++) {
        const yc = row + 0.5;
        if (yc < ya || yc >= yb) continue;
        if (!rows.has(row)) rows.set(row, []);
        rows.get(row).push(x1 + ((yc - y1) * (x2 - x1)) / (y2 - y1));
      }
    }
    for (const [row, xs] of rows) {
      xs.sort((a, b) => a - b);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const a = Math.max(0, Math.ceil(xs[k] - 0.5)), b = Math.min(W - 1, Math.floor(xs[k + 1] - 0.5));
        for (let x = a; x <= b; x++) mask[row * W + x] = 1;
      }
    }
  }
  /**
   * Rasterise benchmark polygons (lon/lat rings, ArcGIS orientation: outer clockwise, holes anticlockwise) onto the
   * fine grid. Outer rings are OR-ed and holes removed, so overlapping features from different models do not cancel.
   */
  function rasterizeBenchmark(rings, toPx, W) {
    const outer = new Uint8Array(W * W), hole = new Uint8Array(W * W);
    for (const r of rings) {
      let a = 0;
      const n = r.length / 2, px = new Float64Array(r.length);
      for (let k = 0; k < n; k++) {
        const k2 = (k + 1) % n;
        a += r[2 * k] * r[2 * k2 + 1] - r[2 * k2] * r[2 * k + 1];
        const [x, y] = toPx(r[2 * k], r[2 * k + 1]);
        px[2 * k] = x; px[2 * k + 1] = y;
      }
      fillRing(px, W, a < 0 ? outer : hole);
    }
    for (let i = 0; i < W * W; i++) if (hole[i]) outer[i] = 0;
    return outer;
  }
  /** Contingency statistics of a model mask against a reference mask over the evaluation domain. */
  function contingency(model, ref, domain) {
    let tp = 0, fp = 0, fn = 0, tn = 0;
    for (let i = 0; i < ref.length; i++) {
      if (!domain[i]) continue;
      const m = model[i], r = ref[i];
      if (m && r) tp++; else if (m) fp++; else if (r) fn++; else tn++;
    }
    const csi = tp / Math.max(1, tp + fp + fn), pod = tp / Math.max(1, tp + fn), far = fp / Math.max(1, tp + fp), bias = (tp + fp) / Math.max(1, tp + fn);
    return { tp, fp, fn, tn, csi, pod, far, bias };
  }

  // ---------------------------------------------------------------- post-processing
  /** ARR-style combined hazard (H1–H6) from depth (m) and depth×velocity (m²/s). */
  function hazardClass(d, dv) {
    if (d < 0.05) return 0;
    const v = d > 0 ? dv / d : 0;
    if (dv <= 0.3 && d <= 0.3 && v <= 2) return 1;
    if (dv <= 0.6 && d <= 0.5 && v <= 2) return 2;
    if (dv <= 0.6 && d <= 1.2 && v <= 2) return 3;
    if (dv <= 1.0 && d <= 2.0 && v <= 2) return 4;
    if (dv <= 4.0 && d <= 4.0 && v <= 4) return 5;
    return 6;
  }

  // Exposure bands on max depth at the building footprint (high ≈ above typical NZ floor freeboard)
  const BANDS = [
    { key: 'none', label: 'Not exposed', short: 'None', min: 0 },
    { key: 'low', label: 'Low (0.10–0.20 m)', short: 'Low', min: 0.1 },
    { key: 'medium', label: 'Medium (0.20–0.40 m)', short: 'Medium', min: 0.2 },
    { key: 'high', label: 'High (> 0.40 m)', short: 'High', min: 0.4 },
  ];
  const BTYPES = ['Other', 'Residential', 'Commercial / industrial', 'Education', 'Health', 'Civic / community', 'Minor structure'];

  /**
   * Flood depth at a point (grid coords) downscaled to the fine terrain — identical blend to the map renderer:
   * bilinear coarse depth for sheet flow, water-surface interpolation minus fine ground for ponds/channels.
   */
  function depthAt(h, zH, perm, zf, N, W, f, gx, gy) {
    const px = Math.min(W - 1, Math.max(0, Math.floor(gx * f))), py = Math.min(W - 1, Math.max(0, Math.floor(gy * f)));
    const u = (px + 0.5) / f - 0.5, v = (py + 0.5) / f - 0.5;
    let i0 = Math.floor(u), fx = u - i0, j0 = Math.floor(v), fy = v - j0;
    if (i0 < 0) { i0 = 0; fx = 0; } else if (i0 >= N - 1) { i0 = N - 2; fx = 1; }
    if (j0 < 0) { j0 = 0; fy = 0; } else if (j0 >= N - 1) { j0 = N - 2; fy = 1; }
    const a = j0 * N + i0, b = a + 1, c = a + N, d = c + 1;
    const wa = (1 - fx) * (1 - fy), wb = fx * (1 - fy), wc = (1 - fx) * fy, wd = fx * fy;
    const ha = perm[a] ? 0 : h[a], hb = perm[b] ? 0 : h[b], hc = perm[c] ? 0 : h[c], hd = perm[d] ? 0 : h[d];
    const hbil = ha * wa + hb * wb + hc * wc + hd * wd;
    let ws = 0, ww = 0;
    if (ha > 0.02) { ws += (zH[a] + ha) * wa; ww += wa; }
    if (hb > 0.02) { ws += (zH[b] + hb) * wb; ww += wb; }
    if (hc > 0.02) { ws += (zH[c] + hc) * wc; ww += wc; }
    if (hd > 0.02) { ws += (zH[d] + hd) * wd; ww += wd; }
    if (!ww) return hbil;
    const df = ws / ww - zf[py * W + px];
    const t = hbil <= 0.1 ? 0 : hbil >= 0.3 ? 1 : (hbil - 0.1) / 0.2;
    return (1 - t) * hbil + t * (df > 0 ? df : 0);
  }

  /** Max flood depth around each building footprint (downscaled to fine terrain) → exposure band. */
  function buildingExposure(B, maxH, N, perm, dsc) {
    const depth = new Float32Array(B.count), band = new Uint8Array(B.count);
    const counts = [0, 0, 0, 0];
    const byType = BTYPES.map(() => [0, 0, 0, 0]);
    for (let b = 0; b < B.count; b++) {
      // sample centroid + inset bbox corners; the median avoids street flow paths grazing a corner
      const ix = (B.bx1[b] - B.bx0[b]) * 0.15, iy = (B.by1[b] - B.by0[b]) * 0.15;
      const pts = [[B.cx[b], B.cy[b]], [B.bx0[b] + ix, B.by0[b] + iy], [B.bx1[b] - ix, B.by0[b] + iy], [B.bx0[b] + ix, B.by1[b] - iy], [B.bx1[b] - ix, B.by1[b] - iy]];
      const vals = [];
      for (const [x, y] of pts) {
        const xi = x | 0, yi = y | 0;
        if (xi < 0 || yi < 0 || xi >= N || yi >= N) continue;
        const i = yi * N + xi;
        if (perm && perm[i]) continue; // permanent water (sea / lakes) is not flood exposure
        vals.push(dsc ? depthAt(maxH, dsc.zH, perm, dsc.zf, N, dsc.W, dsc.f, x, y) : maxH[i]);
      }
      vals.sort((a, c) => c - a);
      const d = vals.length ? vals[(vals.length - 1) >> 1] : 0; // median of footprint samples
      depth[b] = d;
      const k = d >= BANDS[3].min ? 3 : d >= BANDS[2].min ? 2 : d >= BANDS[1].min ? 1 : 0;
      band[b] = k;
      if (B.type[b] !== 6) { counts[k]++; byType[B.type[b]][k]++; }
    }
    return { depth, band, counts, byType };
  }

  function summariseResults(S, N, dx, perm) {
    const ca = dx * dx, hz = [0, 0, 0, 0, 0, 0, 0];
    let a05 = 0, a10 = 0, a30 = 0, a100 = 0, maxDepth = 0, maxDepthCell = -1, fastCells = 0, deepCells = 0, edgeWet = 0;
    const hzArr = new Uint8Array(N * N);
    for (let i = 0; i < N * N; i++) {
      if (perm[i]) continue;
      const d = S.maxH[i];
      if (d > 0.05) a05++;
      if (d > 0.1) a10++;
      if (d > 0.3) a30++;
      if (d > 1.0) a100++;
      if (d > maxDepth) { maxDepth = d; maxDepthCell = i; }
      if (S.maxV[i] > 6) fastCells++;
      if (d > 5) deepCells++;
      const c = hazardClass(d, S.maxDV[i]);
      hzArr[i] = c; hz[c]++;
      const x = i % N, y = (i / N) | 0;
      if ((x === 0 || y === 0 || x === N - 1 || y === N - 1) && d > 0.3) edgeWet++;
    }
    const km2 = (n) => (n * ca) / 1e6;
    // time of peak flooded area
    let peak = S.series[0];
    for (const s of S.series) if (s.a10 > peak.a10) peak = s;
    return {
      areaKm2: { d05: km2(a05), d10: km2(a10), d30: km2(a30), d100: km2(a100) },
      hazardKm2: hz.map(km2),
      hazard: hzArr,
      maxDepth, maxDepthCell, fastCells, deepCells, edgeWet,
      peakTime: peak.t, peakArea: peak.a10,
    };
  }

  return {
    G, geo, makeGridTransform,
    decodeTerrarium, downsampleMean, downsampleMasked, cleanTerrain, fillVoids, tidalWater, coastSea, seaMask, detectWaterBodies, hillshade,
    priorityFlood, d8Receivers, accumulate, hydroCondition, catchments, boundaryInflows,
    quadtreePlan, decodeBuildings, buildingFraction,
    _setExactFriction: (v) => { exactFriction = !!v; }, THETA,
    packFrame, autoStop, initialWaterLevel, TP108, HIRDS_CC, ccPctPerDegree, tp108Storm, nestedStorm, maxBurst, scsRunoff,
    Solver, hazardClass, depthAt, buildingExposure, summariseResults, fillRing, rasterizeBenchmark, contingency, BANDS, BTYPES, _passes: { momentumPass, continuityPass, pow73 },
  };
});
