/* Minimal SVG time-series charts (bars / line) with hover tooltip, crosshair and a playback cursor. */
(function (root) {
  'use strict';

  const fmtT = (sec) => {
    const m = Math.round(sec / 60);
    return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`;
  };
  const niceMax = (v) => {
    if (v <= 0) return 1;
    const p = 10 ** Math.floor(Math.log10(v)), n = v / p;
    return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * p;
  };

  /**
   * o: { data:[{t,v}], kind:'bar'|'line', xMax, yMax?, color, title, unit, height, barSec, fmtV, cursor, label }
   * Returns { setCursor(t), update(data) }.
   */
  function timeChart(el, o) {
    el.classList.add('chart');
    const H = o.height || 86, m = { l: 34, r: 10, t: 8, b: 18 };
    const fmtV = o.fmtV || ((v) => v.toFixed(1));
    let data = o.data || [], cursor = o.cursor ?? null;

    function draw() {
      const W = Math.max(240, el.clientWidth || 380), iw = W - m.l - m.r, ih = H - m.t - m.b;
      const yMax = o.yMax || niceMax(Math.max(1e-6, ...data.map((d) => d.v)) * 1.05);
      const X = (t) => m.l + (t / o.xMax) * iw, Y = (v) => m.t + ih - (v / yMax) * ih;
      let marks = '';
      if (o.kind === 'bar') {
        const bw = Math.max(1, (o.barSec / o.xMax) * iw - 2);
        for (const d of data) {
          if (d.v <= 0) continue;
          const x = X(d.t) + 1, y = Y(d.v), h = m.t + ih - y, r = Math.min(2, bw / 2, h);
          marks += `<path d="M${x},${m.t + ih} V${y + r} Q${x},${y} ${x + r},${y} H${x + bw - r} Q${x + bw},${y} ${x + bw},${y + r} V${m.t + ih} Z" fill="${o.color}"/>`;
        }
      } else if (data.length) {
        const pts = data.map((d) => `${X(d.t).toFixed(1)},${Y(d.v).toFixed(1)}`).join(' ');
        marks += `<polygon points="${X(data[0].t)},${m.t + ih} ${pts} ${X(data[data.length - 1].t)},${m.t + ih}" fill="${o.color}" opacity="0.12"/>`;
        marks += `<polyline points="${pts}" fill="none" stroke="${o.color}" stroke-width="2" stroke-linejoin="round"/>`;
      }
      const ticksX = [];
      const tick = o.xMax > 12 * 3600 ? 6 * 3600 : o.xMax > 6 * 3600 ? 2 * 3600 : 3600;
      for (let t = 0; t <= o.xMax + 1; t += tick) ticksX.push(t);
      const ax = ticksX.map((t) => `<text class="ax" x="${X(t)}" y="${H - 4}" text-anchor="middle">${t / 3600}h</text>`).join('');
      const gy = [0.5, 1].map((f) => `<line class="grid" x1="${m.l}" x2="${W - m.r}" y1="${Y(yMax * f)}" y2="${Y(yMax * f)}"/><text class="ax" x="${m.l - 6}" y="${Y(yMax * f) + 3.5}" text-anchor="end">${+(yMax * f).toFixed(2)}</text>`).join('');
      const cur = cursor != null ? `<line x1="${X(cursor)}" x2="${X(cursor)}" y1="${m.t}" y2="${m.t + ih}" stroke="var(--ink)" stroke-width="1.2" stroke-dasharray="3 3"/>` : '';
      el.innerHTML = `<div class="ttl"><span>${o.title}</span><span class="muted">${o.unit}</span></div>
        <svg viewBox="0 0 ${W} ${H}" height="${H}" role="img" aria-label="${o.title}">
          ${gy}<line class="base" x1="${m.l}" x2="${W - m.r}" y1="${m.t + ih}" y2="${m.t + ih}"/>
          ${marks}${ax}${cur}
          <line class="xh" x1="0" x2="0" y1="${m.t}" y2="${m.t + ih}" stroke="var(--muted)" stroke-width="1" opacity="0"/>
          <rect x="${m.l}" y="0" width="${iw}" height="${H}" fill="transparent" class="hit"/>
        </svg><div class="tip"></div>`;
      const svg = el.querySelector('svg'), tip = el.querySelector('.tip'), xh = el.querySelector('.xh');
      const hit = el.querySelector('.hit');
      hit.addEventListener('mousemove', (ev) => {
        if (!data.length) return;
        const r = svg.getBoundingClientRect(), sx = ((ev.clientX - r.left) / r.width) * W;
        const t = ((sx - m.l) / iw) * o.xMax;
        let best = data[0];
        for (const d of data) if (Math.abs(d.t + (o.kind === 'bar' ? o.barSec / 2 : 0) - t) < Math.abs(best.t + (o.kind === 'bar' ? o.barSec / 2 : 0) - t)) best = d;
        const bx = X(best.t + (o.kind === 'bar' ? o.barSec / 2 : 0));
        xh.setAttribute('x1', bx); xh.setAttribute('x2', bx); xh.setAttribute('opacity', 1);
        tip.innerHTML = `${o.kind === 'bar' ? `${fmtT(best.t)}–${fmtT(best.t + o.barSec)}` : `T+${fmtT(best.t)}`} · <b>${fmtV(best.v)}</b> ${o.unit}`;
        tip.style.left = `${(bx / W) * 100}%`;
        tip.style.top = `${16}px`;
        tip.classList.add('on');
      });
      hit.addEventListener('mouseleave', () => { tip.classList.remove('on'); xh.setAttribute('opacity', 0); });
    }
    draw();
    return {
      setCursor(t) { cursor = t; draw(); },
      update(d) { data = d; draw(); },
    };
  }

  /** Static SVG string (for the report): same visual grammar, no interactivity. */
  function staticTimeChart(o) {
    const W = o.width || 760, H = o.height || 140, m = { l: 40, r: 12, t: 10, b: 22 };
    const iw = W - m.l - m.r, ih = H - m.t - m.b;
    const data = o.data;
    const yMax = o.yMax || niceMax(Math.max(1e-6, ...data.map((d) => d.v)) * 1.05);
    const X = (t) => m.l + (t / o.xMax) * iw, Y = (v) => m.t + ih - (v / yMax) * ih;
    let marks = '';
    if (o.kind === 'bar') {
      const bw = Math.max(1, (o.barSec / o.xMax) * iw - 2);
      for (const d of data) if (d.v > 0) marks += `<rect x="${X(d.t) + 1}" y="${Y(d.v)}" width="${bw}" height="${m.t + ih - Y(d.v)}" rx="2" fill="${o.color}"/>`;
    } else {
      const pts = data.map((d) => `${X(d.t).toFixed(1)},${Y(d.v).toFixed(1)}`).join(' ');
      marks += `<polygon points="${X(data[0].t)},${m.t + ih} ${pts} ${X(data[data.length - 1].t)},${m.t + ih}" fill="${o.color}" opacity="0.12"/><polyline points="${pts}" fill="none" stroke="${o.color}" stroke-width="2"/>`;
    }
    let ax = '';
    const tick = o.xMax > 12 * 3600 ? 3 * 3600 : 3600;
    for (let t = 0; t <= o.xMax + 1; t += tick) ax += `<text x="${X(t)}" y="${H - 5}" font-size="11" fill="#7d8794" text-anchor="middle">${t / 3600} h</text>`;
    const gy = [0.5, 1].map((f) => `<line x1="${m.l}" x2="${W - m.r}" y1="${Y(yMax * f)}" y2="${Y(yMax * f)}" stroke="#efede6"/><text x="${m.l - 6}" y="${Y(yMax * f) + 4}" font-size="11" fill="#7d8794" text-anchor="end">${+(yMax * f).toFixed(2)}</text>`).join('');
    return `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="${o.title}" style="font-family:inherit">${gy}<line x1="${m.l}" x2="${W - m.r}" y1="${m.t + ih}" y2="${m.t + ih}" stroke="#cfccc2"/>${marks}${ax}</svg>`;
  }

  root.Charts = { timeChart, staticTimeChart, fmtT, niceMax };
})(typeof self !== 'undefined' ? self : this);
