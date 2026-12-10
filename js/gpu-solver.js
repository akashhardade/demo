/*
 * WebGL2 implementation of the engine's local-inertial solver (same equations, limiter, losses and boundaries as
 * FloodEngine.Solver, in float32 on the GPU). Lets the browser run 15 m and 7.7 m grids and full 24-h design storms.
 *
 * Passes per time step:  momentum (face fluxes) → positivity limiter factor → continuity (MRT: state, scaled fluxes,
 * volume accumulators, maxima).  hmax for the CFL time step comes from a max-reduction read back every few steps.
 */
(function (root) {
  'use strict';
  const E = root.FloodEngine;
  const G = 9.81;

  const VS = `#version 300 es
void main() { vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2)); gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0); }`;

  const HEAD = `#version 300 es
precision highp float; precision highp int; precision highp sampler2D;
uniform int uN;
#define T(s, x, y) texelFetch(s, ivec2(x, y), 0)
`;

  // momentum on east (x+1) and south (y+1) faces of each cell → (qx, qy, hfx, hfy)
  const FS_MOM = HEAD + `
uniform sampler2D uState, uFlux, uS0, uS1;
uniform float uGdt, uInvdx;
out vec4 o;
const float TH = 1.0, TW = 0.0; // q-centred blending (de Almeida et al. 2012) off, as in the CPU solver
float face(float hi, float zi, float ni, bool si, float hj, float zj, float nj, bool sj, float qo, float q0, out float hfo) {
  hfo = 0.0;
  const float EPS = 2e-3;
  if ((si && sj) || (hi <= EPS && hj <= EPS)) return 0.0;
  float ei = zi + hi, ej = zj + hj, hf = max(ei, ej) - max(zi, zj);
  if (hf <= EPS) return 0.0;
  hfo = hf;
  float nn = 0.5 * (ni + nj);
  float C = q0 - uGdt * hf * (ej - ei) * uInvdx, B = uGdt * nn * nn / pow(hf, 7.0 / 3.0);
  float q = 2.0 * C / (1.0 + sqrt(1.0 + 4.0 * B * abs(C))); // implicit friction, as in the CPU solver
  float ql = hf * sqrt(9.81 * hf);
  return clamp(q, -ql, ql);
}
void main() {
  int x = int(gl_FragCoord.x), y = int(gl_FragCoord.y);
  vec4 st = T(uState, x, y), s0 = T(uS0, x, y), s1 = T(uS1, x, y), fl = T(uFlux, x, y);
  float hi = st.r, zi = s0.r, ni = s0.g; bool si = s1.r > 0.5;
  float qx = 0.0, qy = 0.0, hfx = 0.0, hfy = 0.0;
  if (x < uN - 1) {
    float q0 = (x > 0 && x < uN - 2) ? TH * fl.r + TW * (T(uFlux, x - 1, y).r + T(uFlux, x + 1, y).r) : fl.r;
    vec4 sj = T(uState, x + 1, y), z0 = T(uS0, x + 1, y), z1 = T(uS1, x + 1, y); qx = face(hi, zi, ni, si, sj.r, z0.r, z0.g, z1.r > 0.5, fl.r, q0, hfx);
  }
  if (y < uN - 1) {
    float q0 = (y > 0 && y < uN - 2) ? TH * fl.g + TW * (T(uFlux, x, y - 1).g + T(uFlux, x, y + 1).g) : fl.g;
    vec4 sj = T(uState, x, y + 1), z0 = T(uS0, x, y + 1), z1 = T(uS1, x, y + 1); qy = face(hi, zi, ni, si, sj.r, z0.r, z0.g, z1.r > 0.5, fl.g, q0, hfy);
  }
  o = vec4(qx, qy, hfx, hfy);
}`;

  // positivity limiter: outgoing volume cannot exceed available volume
  const FS_SCALE = HEAD + `
uniform sampler2D uRaw, uState, uS1;
uniform float uDtdx;
out vec4 o;
void main() {
  int x = int(gl_FragCoord.x), y = int(gl_FragCoord.y);
  if (T(uS1, x, y).r > 0.5) { o = vec4(1.0); return; }
  vec4 r = T(uRaw, x, y);
  float out_ = 0.0;
  if (x < uN - 1 && r.r > 0.0) out_ += r.r;
  if (x > 0) { float q = T(uRaw, x - 1, y).r; if (q < 0.0) out_ -= q; }
  if (y < uN - 1 && r.g > 0.0) out_ += r.g;
  if (y > 0) { float q = T(uRaw, x, y - 1).g; if (q < 0.0) out_ -= q; }
  float need = out_ * uDtdx, h = T(uState, x, y).r;
  o = vec4(need <= h ? 1.0 : h / need, 0.0, 0.0, 0.0);
}`;

  // continuity + rain excess + network sink + boundary outfall + maxima; MRT outputs
  const FS_CONT = HEAD + `
uniform sampler2D uRaw, uScale, uState, uAcc, uMax, uS0, uS1;
uniform float uDtdx, uDP, uDQp, uDQi, uDt, uT;
layout(location = 0) out vec4 oState;
layout(location = 1) out vec4 oFlux;
layout(location = 2) out vec4 oAcc;
layout(location = 3) out vec4 oMax;
float sc(int x, int y) { return T(uScale, x, y).r; }
void main() {
  int x = int(gl_FragCoord.x), y = int(gl_FragCoord.y);
  vec4 raw = T(uRaw, x, y), st = T(uState, x, y), acc = T(uAcc, x, y), mx = T(uMax, x, y), s0 = T(uS0, x, y), s1 = T(uS1, x, y);
  float qe = 0.0, qs = 0.0, qw = 0.0, qn = 0.0, fe = 0.0, fs = 0.0, fw = 0.0, fn = 0.0;
  float si = sc(x, y);
  if (x < uN - 1) { float q = raw.r; qe = q > 0.0 ? q * si : q * sc(x + 1, y); fe = raw.b; }
  if (y < uN - 1) { float q = raw.g; qs = q > 0.0 ? q * si : q * sc(x, y + 1); fs = raw.a; }
  if (x > 0) { vec4 rw = T(uRaw, x - 1, y); float q = rw.r; qw = q > 0.0 ? q * sc(x - 1, y) : q * si; fw = rw.b; }
  if (y > 0) { vec4 rn = T(uRaw, x, y - 1); float q = rn.g; qn = q > 0.0 ? q * sc(x, y - 1) : q * si; fn = rn.a; }
  oFlux = vec4(qe, qs, fe, fs);
  float netIn = (qw - qe + qn - qs) * uDtdx;
  if (s1.r > 0.5) { oState = st; oAcc = vec4(acc.rgb, acc.a + netIn); oMax = mx; return; }
  float hn = st.r + netIn;
  float ip = s0.b, avail = ip * uDQi + (1.0 - ip) * uDQp;
  hn += avail;
  float d = s0.a * uDt;
  d = min(d, max(hn, 0.0));
  hn -= d;
  float e = 0.0;
  if (s1.g > 0.0 && hn > 2e-3) { e = min(0.5 * hn, pow(hn, 5.0 / 3.0) * sqrt(s1.g) / s0.g * uDtdx); hn -= e; }
  float clampV = st.g;
  if (hn < 0.0) { clampV -= hn; hn = 0.0; }
  oState = vec4(hn, clampV, 0.0, 0.0);
  oAcc = vec4(acc.r + avail, acc.g + d, acc.b + e, acc.a);
  vec4 m = mx;
  if (hn > m.r) { m.r = hn; m.a = uT; }
  if (hn > 0.05) {
    float ux = 0.5 * ((fe > 0.0 ? qe / fe : 0.0) + (fw > 0.0 ? qw / fw : 0.0));
    float uy = 0.5 * ((fs > 0.0 ? qs / fs : 0.0) + (fn > 0.0 ? qn / fn : 0.0));
    float v = sqrt(ux * ux + uy * uy);
    m.g = max(m.g, v); m.b = max(m.b, v * hn);
  }
  oMax = m;
}`;

  // max of land depth over 8×8 blocks (first level reads state + sea mask; NaN → huge)
  const FS_RED0 = HEAD + `
uniform sampler2D uState, uS1;
out vec4 o;
void main() {
  int x = int(gl_FragCoord.x) * 8, y = int(gl_FragCoord.y) * 8;
  float m = 0.0;
  for (int j = 0; j < 8; j++) for (int i = 0; i < 8; i++) {
    int xx = x + i, yy = y + j;
    if (xx >= uN || yy >= uN) continue;
    if (T(uS1, xx, yy).r > 0.5) continue;
    float h = T(uState, xx, yy).r;
    if (isnan(h) || isinf(h)) h = 1e30;
    m = max(m, h);
  }
  o = vec4(m, 0.0, 0.0, 0.0);
}`;
  const FS_RED = HEAD + `
uniform sampler2D uSrc;
uniform int uSrcN;
out vec4 o;
void main() {
  int x = int(gl_FragCoord.x) * 8, y = int(gl_FragCoord.y) * 8;
  float m = 0.0;
  for (int j = 0; j < 8; j++) for (int i = 0; i < 8; i++) { int xx = x + i, yy = y + j; if (xx < uSrcN && yy < uSrcN) m = max(m, T(uSrc, xx, yy).r); }
  o = vec4(m, 0.0, 0.0, 0.0);
}`;

  function createGL() {
    const c = document.createElement('canvas');
    c.width = 1; c.height = 1;
    const gl = c.getContext('webgl2', { antialias: false, depth: false, stencil: false, preserveDrawingBuffer: false, powerPreference: 'high-performance' });
    if (!gl) return null;
    if (!gl.getExtension('EXT_color_buffer_float')) return null;
    return gl;
  }

  let support = null;
  function supported() {
    if (support !== null) return support;
    try { const gl = createGL(); support = !!gl; if (gl) gl.getExtension('WEBGL_lose_context')?.loseContext(); } catch (e) { support = false; }
    return support;
  }

  class GPUSolver {
    constructor(o) {
      Object.assign(this, { alpha: 0.7, dtMax: 10, frameEvery: 900, seriesEvery: 600, drain: null, perm: null, imp: null, loss: { cnP: 74, iaP: 5, cnI: 98, iaI: 0 }, reduceEvery: 16, hmaxPad: [1.1, 0.02] }, o);
      const gl = (this.gl = createGL());
      if (!gl) throw new Error('WebGL2 with float render targets is not available');
      const N = this.N, NN = N * N;
      this.cellArea = this.dx * this.dx;
      this.stormEnd = this.hyeto.length * this.blockSec;
      this.cum = new Float64Array(this.hyeto.length + 1);
      for (let k = 0; k < this.hyeto.length; k++) this.cum[k + 1] = this.cum[k] + this.hyeto[k];
      this.Pt = 0; this.t = 0; this.steps = 0; this.hmax = 0; this.nanHit = false; this.lastDt = 0;
      this.frames = []; this.frameTimes = []; this.series = [];
      this.nextFrame = 0; this.nextSeries = 0;
      this.h = new Float32Array(NN);
      // static fields
      const s0 = new Float32Array(NN * 4), s1 = new Float32Array(NN * 4), st = new Float32Array(NN * 4);
      const imp = this.imp || new Float32Array(NN), drain = this.drain || new Float32Array(NN);
      for (let y = 0; y < N; y++)
        for (let x = 0; x < N; x++) {
          const i = y * N + x;
          s0[i * 4] = this.z[i]; s0[i * 4 + 1] = this.manning[i]; s0[i * 4 + 2] = imp[i]; s0[i * 4 + 3] = drain[i];
          const sea = this.sea[i] ? 1 : 0;
          s1[i * 4] = sea;
          if (!sea && (x === 0 || y === 0 || x === N - 1 || y === N - 1)) {
            const ii = (x === 0 ? i + 1 : x === N - 1 ? i - 1 : i) + (y === 0 ? N : y === N - 1 ? -N : 0);
            s1[i * 4 + 1] = Math.min(0.1, Math.max(0.002, (this.z[ii] - this.z[i]) / this.dx));
          }
          if (sea) { st[i * 4] = Math.max(0, this.tide - this.z[i]); this.h[i] = st[i * 4]; }
          else if (this.h0 && this.h0[i] > 0) { st[i * 4] = this.h0[i]; this.h[i] = this.h0[i]; }
        }
      this.V0 = 0;
      for (let i = 0; i < NN; i++) if (!this.sea[i]) this.V0 += this.h[i];
      this.V0 *= this.cellArea;
      this.T = {
        s0: this._tex(N, s0), s1: this._tex(N, s1),
        state: [this._tex(N, st), this._tex(N, null)], flux: [this._tex(N, null), this._tex(N, null)],
        acc: [this._tex(N, null), this._tex(N, null)], max: [this._tex(N, null), this._tex(N, null)],
        raw: this._tex(N, null), scale: this._tex(N, null),
      };
      // reduction pyramid
      this.red = [];
      let n = N;
      do { n = Math.ceil(n / 8); this.red.push({ n, tex: this._tex(n, null) }); } while (n > 8);
      this.P = {
        mom: this._prog(FS_MOM), scale: this._prog(FS_SCALE), cont: this._prog(FS_CONT), red0: this._prog(FS_RED0), red: this._prog(FS_RED),
      };
      this.F = {
        raw: this._fbo([this.T.raw]), scale: this._fbo([this.T.scale]),
        cont: [this._fbo([this.T.state[1], this.T.flux[1], this.T.acc[1], this.T.max[1]]), this._fbo([this.T.state[0], this.T.flux[0], this.T.acc[0], this.T.max[0]])],
        red: this.red.map((r) => this._fbo([r.tex])),
      };
      this.cur = 0;
      this.vao = gl.createVertexArray();
      gl.bindVertexArray(this.vao);
      this.readBuf = new Float32Array(NN * 4);
      this._recordFrame();
      this._recordSeries();
    }
    _tex(n, data) {
      const gl = this.gl, t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, n, n, 0, gl.RGBA, gl.FLOAT, data || new Float32Array(n * n * 4));
      return t;
    }
    _fbo(texs) {
      const gl = this.gl, f = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, f);
      texs.forEach((t, k) => gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + k, gl.TEXTURE_2D, t, 0));
      gl.drawBuffers(texs.map((_, k) => gl.COLOR_ATTACHMENT0 + k));
      const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
      if (status !== gl.FRAMEBUFFER_COMPLETE) throw new Error(`Framebuffer incomplete (${status})`);
      return f;
    }
    _prog(fs) {
      const gl = this.gl;
      const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; };
      const p = gl.createProgram();
      gl.attachShader(p, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs));
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
      const u = {}, n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
      for (let k = 0; k < n; k++) { const info = gl.getActiveUniform(p, k); u[info.name] = gl.getUniformLocation(p, info.name); }
      return { p, u };
    }
    _use(prog, fbo, size, textures, uniforms) {
      const gl = this.gl;
      gl.useProgram(prog.p);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.viewport(0, 0, size, size);
      let unit = 0;
      for (const [name, tex] of Object.entries(textures)) {
        if (!prog.u[name]) continue;
        gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, tex); gl.uniform1i(prog.u[name], unit); unit++;
      }
      for (const [name, v] of Object.entries(uniforms)) {
        const loc = prog.u[name];
        if (!loc) continue;
        if (name === 'uN' || name === 'uSrcN') gl.uniform1i(loc, v); else gl.uniform1f(loc, v);
      }
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    cumRain(t) {
      const k = Math.floor(t / this.blockSec), nb = this.hyeto.length;
      if (k >= nb) return this.cum[nb];
      return this.cum[k] + (this.hyeto[k] * (t - k * this.blockSec)) / this.blockSec;
    }
    rainRate(t) {
      const k = Math.floor(t / this.blockSec);
      return k < this.hyeto.length ? this.hyeto[k] / 1000 / this.blockSec : 0;
    }
    get done() { return this.t >= this.tEnd - 1e-6 || this.nanHit; }
    step() {
      const N = this.N, T = this.T, c = this.cur;
      let dt = this.hmax > 0.01 ? (this.alpha * this.dx) / Math.sqrt(G * this.hmax) : this.dtMax;
      if (dt > this.dtMax) dt = this.dtMax;
      if (this.t + dt > this.tEnd) dt = this.tEnd - this.t;
      const tNow = this.t + dt, L = this.loss, P0 = this.Pt, P1 = this.cumRain(tNow);
      const dP = (P1 - P0) / 1000, dQp = (E.scsRunoff(P1, L.cnP, L.iaP) - E.scsRunoff(P0, L.cnP, L.iaP)) / 1000, dQi = (E.scsRunoff(P1, L.cnI, L.iaI) - E.scsRunoff(P0, L.cnI, L.iaI)) / 1000;
      this.Pt = P1;
      this._gross = (this._gross || 0) + dP;
      this._use(this.P.mom, this.F.raw, N, { uState: T.state[c], uFlux: T.flux[c], uS0: T.s0, uS1: T.s1 }, { uN: N, uGdt: G * dt, uInvdx: 1 / this.dx });
      this._use(this.P.scale, this.F.scale, N, { uRaw: T.raw, uState: T.state[c], uS1: T.s1 }, { uN: N, uDtdx: dt / this.dx });
      this._use(this.P.cont, this.F.cont[c], N, { uRaw: T.raw, uScale: T.scale, uState: T.state[c], uAcc: T.acc[c], uMax: T.max[c], uS0: T.s0, uS1: T.s1 },
        { uN: N, uDtdx: dt / this.dx, uDP: dP, uDQp: dQp, uDQi: dQi, uDt: dt, uT: tNow });
      this.cur = 1 - c;
      this.t = tNow; this.steps++; this.lastDt = dt;
      if (this.steps % this.reduceEvery === 0 || this.done) this._reduce();
      if (this.t >= this.nextSeries - 1e-6 || this.done) this._recordSeries();
      if (this.t >= this.nextFrame - 1e-6 || this.done) this._recordFrame();
      return dt;
    }
    /** CFL: max land depth via an 8×8 reduction pyramid; padded so depths growing between reads stay stable. */
    _reduce() {
      const T = this.T, gl = this.gl;
      let src = null, srcN = this.N;
      this.red.forEach((r, k) => {
        if (k === 0) this._use(this.P.red0, this.F.red[0], r.n, { uState: T.state[this.cur], uS1: T.s1 }, { uN: this.N });
        else this._use(this.P.red, this.F.red[k], r.n, { uSrc: src }, { uN: r.n, uSrcN: srcN });
        src = r.tex; srcN = r.n;
      });
      const last = this.red[this.red.length - 1], buf = new Float32Array(last.n * last.n * 4);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.F.red[this.red.length - 1]);
      gl.readPixels(0, 0, last.n, last.n, gl.RGBA, gl.FLOAT, buf);
      let m = 0;
      for (let k = 0; k < buf.length; k += 4) m = Math.max(m, buf[k]);
      if (!(m < 1e6)) this.nanHit = true;
      this.hmax = m * this.hmaxPad[0] + this.hmaxPad[1];
      this.hmaxRaw = m;
    }
    _read(tex, out) {
      const gl = this.gl, f = this._readFbo || (this._readFbo = gl.createFramebuffer());
      gl.bindFramebuffer(gl.FRAMEBUFFER, f);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      gl.readPixels(0, 0, this.N, this.N, gl.RGBA, gl.FLOAT, out);
      return out;
    }
    /** Copy channel ch (0–3) of a texture into a Float32Array. */
    readChannel(tex, ch, out) {
      const buf = this._read(tex, this.readBuf), NN = this.N * this.N, o = out || new Float32Array(NN);
      for (let i = 0; i < NN; i++) o[i] = buf[i * 4 + ch];
      return o;
    }
    syncDepth() { return this.readChannel(this.T.state[this.cur], 0, this.h); }
    _recordSeries() {
      const h = this.syncDepth(), sea = this.sea, perm = this.perm;
      let a10 = 0, a30 = 0, v = 0;
      for (let i = 0; i < h.length; i++) if (!sea[i]) { v += h[i]; if (!(perm && perm[i])) { if (h[i] > 0.1) a10++; if (h[i] > 0.3) a30++; } }
      this.series.push({ t: this.t, rain: this.rainRate(Math.max(0, this.t - 1)) * 3.6e6, a10: (a10 * this.cellArea) / 1e6, a30: (a30 * this.cellArea) / 1e6, storage: v * this.cellArea });
      E.autoStop(this, h);
      this.nextSeries += this.seriesEvery;
    }
    _recordFrame() {
      const h = this.syncDepth(), f = E.packFrame(h, this.sea, this.N, this.frameDown || 1);
      this.frames.push(f); this.frameTimes.push(this.t);
      this.nextFrame += this.frameEvery;
    }
    frameDepth(k) { return E.Solver.prototype.frameDepth.call(this, k); }
    landStorage() { let v = 0; const h = this.h, sea = this.sea; for (let i = 0; i < h.length; i++) if (!sea[i]) v += h[i]; return v * this.cellArea; }
    /** Read results back into CPU arrays (maxima, depth, accumulated volumes) and release the GPU. */
    finish() {
      const NN = this.N * this.N, T = this.T, c = this.cur;
      this.syncDepth();
      const mx = this._read(T.max[c], new Float32Array(NN * 4));
      this.maxH = new Float32Array(NN); this.maxV = new Float32Array(NN); this.maxDV = new Float32Array(NN); this.tPeak = new Float32Array(NN);
      for (let i = 0; i < NN; i++) { this.maxH[i] = mx[i * 4]; this.maxV[i] = mx[i * 4 + 1]; this.maxDV[i] = mx[i * 4 + 2]; this.tPeak[i] = mx[i * 4 + 3]; }
      const acc = this._read(T.acc[c], new Float32Array(NN * 4)), st = this._read(T.state[c], new Float32Array(NN * 4));
      let rain = 0, net = 0, edge = 0, sea = 0, clamp = 0, land = 0;
      for (let i = 0; i < NN; i++) {
        rain += acc[i * 4]; net += acc[i * 4 + 1]; edge += acc[i * 4 + 2]; sea += acc[i * 4 + 3]; clamp += st[i * 4 + 1];
        if (!this.sea[i]) land++;
      }
      const ca = this.cellArea, gross = this._gross * land * ca;
      this.vol = { rain: rain * ca, gross, loss: gross - rain * ca, edgeOut: edge * ca, toSea: sea * ca, network: net * ca, clamp: clamp * ca };
      this.release();
      return this;
    }
    massBalance() { return E.Solver.prototype.massBalance.call(this); }
    release() {
      const gl = this.gl;
      if (!gl) return;
      gl.getExtension('WEBGL_lose_context')?.loseContext();
      this.gl = null;
    }
  }

  root.GPUSolver = GPUSolver;
  root.GPUSolver.supported = supported;
})(typeof self !== 'undefined' ? self : this);
