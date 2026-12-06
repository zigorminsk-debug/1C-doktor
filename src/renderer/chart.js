'use strict';
/* Лёгкие графики на canvas без внешних зависимостей */
(function () {
  function setupCanvas(canvas) {
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth || canvas.parentElement.clientWidth || 600;
    // Высоту в CSS-пикселях запоминаем один раз: присваивание canvas.height ниже меняет и атрибут height,
    // и при масштабе экрана Windows больше 100% график рос бы при каждой перерисовке (белый прямоугольник).
    if (!canvas.dataset.cssHeight) canvas.dataset.cssHeight = String(Number(canvas.getAttribute('height')) || 200);
    const h = Math.min(Number(canvas.dataset.cssHeight) || 200, 1000);
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      canvas.style.height = h + 'px';
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx, w, h };
  }

  function fmtSec(ms) {
    const s = ms / 1000;
    return (s < 10 && s % 1 ? s.toFixed(1).replace('.', ',') : Math.round(s)) + ' с';
  }

  class LineChart {
    constructor(canvas, opts) {
      this.canvas = canvas;
      this.o = Object.assign({ series: [], minWindowMs: 30000, origin: null, pad: { l: 38, r: 12, t: 10, b: 22 } }, opts || {});
      this.points = [];
      this.markers = [];
      this.origin = this.o.origin;
      if (window.ResizeObserver) new ResizeObserver(() => this.draw()).observe(canvas);
    }
    reset() { this.points = []; this.markers = []; this.origin = null; this.draw(); }
    setOrigin(t) { this.origin = t; this.draw(); }
    setData(points) { this.points = points.slice(); this.draw(); }
    add(p) { this.points.push(p); if (this.points.length > 1800) this.points.shift(); this.draw(); }
    addMarker(m) { this.markers.push(m); this.draw(); }
    setMarkers(ms) { this.markers = ms.slice(); this.draw(); }

    draw() {
      const { ctx, w, h } = setupCanvas(this.canvas);
      const { l, r, t, b } = this.o.pad;
      const pw = w - l - r, ph = h - t - b;
      ctx.clearRect(0, 0, w, h);
      const pts = this.points;
      let yMax = this.o.yMin || 100;
      for (const p of pts) for (const s of this.o.series) if (p[s.key] > yMax) yMax = p[s.key];
      const yStep = this.o.yStep || 50;
      yMax = this.o.yFixed || Math.ceil(yMax / yStep) * yStep;
      const yFmt = this.o.yFmt || ((v) => Math.round(v) + '%');
      const t0 = pts.length ? pts[0].t : Date.now();
      const tEnd = pts.length ? pts[pts.length - 1].t : t0;
      const span = Math.max(this.o.minWindowMs, tEnd - t0);
      const origin = this.origin || t0;
      const X = (tt) => l + ((tt - t0) / span) * pw;
      const Y = (v) => t + ph - (Math.min(v, yMax) / yMax) * ph;

      // grid
      ctx.font = '11px Segoe UI, sans-serif';
      ctx.fillStyle = '#6f7891';
      ctx.strokeStyle = 'rgba(80,92,120,.25)';
      ctx.lineWidth = 1;
      for (let i = 0; i <= 4; i++) {
        const v = (yMax / 4) * i;
        const y = Y(v);
        ctx.beginPath(); ctx.moveTo(l, y + 0.5); ctx.lineTo(w - r, y + 0.5); ctx.stroke();
        ctx.textAlign = 'right';
        ctx.fillText(yFmt(v), l - 6, y + 4);
      }
      // time ticks
      ctx.textAlign = 'center';
      if (this.o.clock) {
        // ось времени суток: подписи ЧЧ:ММ или ДД.ММ
        const H = 3600000;
        const steps = [5 * 60000, 15 * 60000, 30 * 60000, H, 2 * H, 3 * H, 6 * H, 12 * H, 24 * H, 48 * H, 96 * H];
        const stepMs = steps.find((st) => span / st <= Math.max(3, pw / 80)) || 168 * H;
        const tz = new Date().getTimezoneOffset() * 60000;
        for (let tt = Math.ceil((t0 - tz) / stepMs) * stepMs + tz; tt <= t0 + span; tt += stepMs) {
          const x = X(tt);
          if (x < l - 1) continue;
          const d = new Date(tt);
          const lbl = stepMs >= 24 * H ? d.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' }) : d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
          ctx.fillText(lbl, x, h - 6);
        }
      } else {
        const stepMs = span > 240000 ? 60000 : span > 90000 ? 20000 : span > 40000 ? 10000 : 5000;
        const firstTick = Math.ceil((t0 - origin) / stepMs) * stepMs;
        for (let rel = firstTick; origin + rel <= t0 + span; rel += stepMs) {
          const x = X(origin + rel);
          if (x < l - 1) continue;
          ctx.fillText((rel >= 0 ? '' : '−') + Math.abs(Math.round(rel / 1000)) + ' с', x, h - 6);
        }
      }
      // markers (подписи близких маркеров разносятся по высоте)
      let lastX = -1e9, row = 0;
      const sorted = this.markers.slice().sort((a, b) => a.t - b.t);
      for (const m of sorted) {
        const x = X(m.t);
        if (x < l || x > w - r) continue;
        row = x - lastX < 70 ? row + 1 : 0;
        lastX = x;
        ctx.strokeStyle = m.color || '#ffcd1c';
        ctx.setLineDash([4, 4]);
        ctx.beginPath(); ctx.moveTo(x + 0.5, t); ctx.lineTo(x + 0.5, t + ph); ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = m.color || '#ffcd1c';
        ctx.textAlign = x > w - 90 ? 'right' : 'left';
        ctx.fillText(m.label, x + (x > w - 90 ? -4 : 4), t + 11 + row * 13);
      }
      if (pts.length < 2) return;
      // series
      for (const s of this.o.series) {
        ctx.beginPath();
        const gap = this.o.gapMs || Infinity;
        pts.forEach((p, i) => {
          const x = X(p.t), y = Y(p[s.key] || 0);
          if (i === 0 || p.t - pts[i - 1].t > gap) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        });
        ctx.strokeStyle = s.color;
        ctx.lineWidth = s.width || 2;
        ctx.lineJoin = 'round';
        ctx.stroke();
        if (s.fill) {
          ctx.lineTo(X(pts[pts.length - 1].t), t + ph);
          ctx.lineTo(X(pts[0].t), t + ph);
          ctx.closePath();
          const g = ctx.createLinearGradient(0, t, 0, t + ph);
          g.addColorStop(0, s.fill);
          g.addColorStop(1, 'rgba(0,0,0,0)');
          ctx.fillStyle = g;
          ctx.fill();
        }
      }
    }
  }

  class BarChart {
    constructor(canvas) {
      this.canvas = canvas;
      this.items = [];
      if (window.ResizeObserver) new ResizeObserver(() => this.draw()).observe(canvas);
    }
    setData(items) { this.items = items; this.draw(); }
    draw() {
      const { ctx, w, h } = setupCanvas(this.canvas);
      ctx.clearRect(0, 0, w, h);
      const items = this.items;
      const l = 44, r = 10, t = 14, b = 34;
      const pw = w - l - r, ph = h - t - b;
      ctx.font = '11px Segoe UI, sans-serif';
      if (!items.length) {
        ctx.fillStyle = '#6f7891'; ctx.textAlign = 'center';
        ctx.fillText('Нет замеров запуска', w / 2, h / 2);
        return;
      }
      const maxV = Math.max(...items.map((i) => i.value), 5000) * 1.1;
      const step = [1000, 2000, 5000, 10000, 15000, 30000, 60000, 120000].find((st) => maxV / st <= 5) || 300000;
      const ticks = Math.ceil(maxV / step);
      const top = ticks * step;
      ctx.strokeStyle = 'rgba(80,92,120,.25)'; ctx.fillStyle = '#6f7891';
      for (let i = 0; i <= ticks; i++) {
        const v = step * i, y = t + ph - (v / top) * ph;
        ctx.beginPath(); ctx.moveTo(l, y + 0.5); ctx.lineTo(w - r, y + 0.5); ctx.stroke();
        ctx.textAlign = 'right'; ctx.fillText(fmtSec(v), l - 6, y + 4);
      }
      const bw = Math.min(46, pw / items.length * 0.6);
      items.forEach((it, i) => {
        const cx = l + (pw / items.length) * (i + 0.5);
        const bh = (it.value / top) * ph;
        ctx.fillStyle = it.color;
        const x = cx - bw / 2, y = t + ph - bh;
        ctx.beginPath();
        if (ctx.roundRect) ctx.roundRect(x, y, bw, bh, 5); else ctx.rect(x, y, bw, bh);
        ctx.fill();
        ctx.fillStyle = '#c8cede'; ctx.textAlign = 'center';
        ctx.fillText(fmtSec(it.value), cx, y - 4);
        ctx.fillStyle = '#6f7891';
        ctx.fillText(it.label, cx, h - 18);
        if (it.sub) ctx.fillText(it.sub, cx, h - 5);
      });
    }
  }

  window.Charts = { LineChart, BarChart };
})();
