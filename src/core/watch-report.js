'use strict';
const { developerFooterHtml } = require('./format');
/** Автономный HTML-отчёт фонового наблюдения за период */

function esc(s) {
  return String(s === undefined || s === null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const SEV = { critical: '#e5484d', warning: '#f5a524', info: '#3e8ef7', ok: '#30a46c' };
const fmtSec = (s) => (s >= 60 ? `${Math.floor(s / 60)} мин ${Math.round(s % 60)} с` : `${Math.round(s)} с`);
const dayRu = (k) => { const [y, m, d] = k.split('-'); return `${d}.${m}.${y}`; };

function lineSvg(series, key, color, opts) {
  const o = Object.assign({ h: 90, w: 900, max: null }, opts || {});
  const pts0 = (series || []).filter((p) => p[key] !== null && p[key] !== undefined);
  if (pts0.length < 2) return '<div class="muted">Недостаточно данных</div>';
  const maxV = o.max || Math.max(1, ...pts0.map((p) => p[key])) * 1.1;
  const t0 = series[0].t, t1 = series[series.length - 1].t;
  const pts = pts0.map((p) => `${(((p.t - t0) / Math.max(1, t1 - t0)) * o.w).toFixed(1)},${(o.h - (Math.min(p[key], maxV) / maxV) * o.h).toFixed(1)}`).join(' ');
  return `<svg viewBox="0 0 ${o.w} ${o.h}" width="100%" height="${o.h}" preserveAspectRatio="none"><polyline fill="none" stroke="${color}" stroke-width="1.4" points="${pts}"/></svg>
<div class="axis"><span>${esc(new Date(t0).toLocaleString('ru-RU'))}</span><span>макс. ${esc(Math.round(Math.max(...pts0.map((p) => p[key]))))}${esc(o.unit || '')}</span><span>${esc(new Date(t1).toLocaleString('ru-RU'))}</span></div>`;
}

function buildWatchReport(rep, appVersion) {
  const t = rep.totals || {};
  const from = rep.from ? new Date(rep.from).toLocaleString('ru-RU') : '—';
  const to = rep.to ? new Date(rep.to).toLocaleString('ru-RU') : '—';
  const hours = (rep.hours || []).filter((h) => h.cpu !== null || h.events);
  const maxHourEv = Math.max(1, ...hours.map((h) => h.events + h.hungSec / 10));
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>Наблюдение 1С-Доктор — ${esc(from)} … ${esc(to)}</title>
<style>
body{font-family:Segoe UI,Arial,sans-serif;margin:0;background:#f4f6fb;color:#1c2333}
.wrap{max-width:980px;margin:0 auto;padding:32px}h1{margin:0 0 4px;font-size:26px}
h2{margin:28px 0 12px;font-size:19px;border-bottom:2px solid #e3e7f0;padding-bottom:6px}
.muted{color:#6b7385}.card{background:#fff;border-radius:12px;padding:16px 20px;box-shadow:0 1px 3px rgba(0,0,0,.06);margin-bottom:12px}
.kpis{display:flex;gap:12px;flex-wrap:wrap}.kpi{flex:1;min-width:140px}.kpi b{display:block;font-size:24px;margin-top:4px}
table{width:100%;border-collapse:collapse;font-size:14px}th,td{padding:6px 8px;border-bottom:1px solid #eef1f6;text-align:left;vertical-align:top}th{color:#6b7385;font-weight:600}
.adv{border-left:4px solid;padding:10px 14px;margin:8px 0;background:#fff;border-radius:8px}
.axis{display:flex;justify-content:space-between;font-size:12px;color:#6b7385}
.hours{display:flex;gap:3px;align-items:flex-end;height:80px}.hours div{flex:1;background:#3e8ef7;border-radius:3px 3px 0 0;min-height:2px}
.hl{display:flex;gap:3px;font-size:11px;color:#6b7385}.hl span{flex:1;text-align:center}
</style></head><body><div class="wrap">
<h1>Наблюдение за работой 1С</h1>
<div class="muted">${esc(from)} — ${esc(to)} · версия программы ${esc(appVersion || '')}</div>
<div class="card kpis" style="margin-top:20px">
  <div class="kpi"><span class="muted">Наблюдение</span><b>${Math.round((t.minutes || 0) / 60 * 10) / 10} ч</b><span class="muted">1С работала ${Math.round((t.onecMinutes || 0) / 60 * 10) / 10} ч</span></div>
  <div class="kpi"><span class="muted">Зависаний 1С</span><b>${t.freezes || 0}</b><span class="muted">суммарно ${fmtSec(t.hungSec || 0)}</span></div>
  <div class="kpi"><span class="muted">Память 1С (макс.)</span><b>${t.onecMaxMB || 0} МБ</b></div>
  <div class="kpi"><span class="muted">CPU в среднем</span><b>${t.cpuAvg !== null && t.cpuAvg !== undefined ? Math.round(t.cpuAvg) + '%' : '—'}</b></div>
  <div class="kpi"><span class="muted">Задержка до сервера</span><b>${t.latAvg !== null && t.latAvg !== undefined ? t.latAvg + ' мс' : '—'}</b></div>
</div>
<h2>Выводы</h2>
${(rep.advice || []).map((a) => `<div class="adv" style="border-color:${SEV[a.severity] || '#999'}">${esc(a.text)}</div>`).join('') || '<div class="muted">Нет данных</div>'}
<h2>Графики</h2>
<div class="card"><b>Загрузка процессора, %</b>${lineSvg(rep.series, 'cpu', '#3e8ef7', { max: 100, unit: '%' })}</div>
<div class="card"><b>Загрузка диска, %</b>${lineSvg(rep.series, 'disk', '#f5a524', { max: 100, unit: '%' })}</div>
<div class="card"><b>Память клиентов 1С, МБ</b>${lineSvg(rep.series, 'memMB', '#30a46c', { unit: ' МБ' })}</div>
${(rep.series || []).some((p) => p.latMs !== null && p.latMs !== undefined) ? `<div class="card"><b>Задержка до сервера 1С, мс</b>${lineSvg(rep.series, 'latMs', '#8e4ec6', { unit: ' мс' })}</div>` : ''}
<h2>Когда тормозит: события и зависания по часам</h2>
<div class="card"><div class="hours">${Array.from({ length: 24 }, (_, h) => { const x = (rep.hours || [])[h] || {}; const v = (x.events || 0) + (x.hungSec || 0) / 10; return `<div title="${h}:00 — событий: ${x.events || 0}, зависаний: ${x.hungSec || 0} с" style="height:${Math.round(v / maxHourEv * 100)}%"></div>`; }).join('')}</div>
<div class="hl">${Array.from({ length: 24 }, (_, h) => `<span>${h}</span>`).join('')}</div></div>
<h2>По дням</h2>
<div class="card"><table><thead><tr><th>День</th><th>Наблюдение</th><th>CPU сред./95%</th><th>Диск сред./95%</th><th>Память 1С макс.</th><th>Зависания</th><th>События</th></tr></thead><tbody>
${(rep.days || []).map((d) => `<tr><td>${esc(dayRu(d.day))}</td><td>${Math.round(d.minutes / 6) / 10} ч</td><td>${d.cpuAvg ?? '—'} / ${d.cpuP95 ?? '—'}%</td><td>${d.diskAvg ?? '—'} / ${d.diskP95 ?? '—'}%</td><td>${d.onecMaxMB} МБ</td><td>${fmtSec(d.hungSec)}</td><td>${esc(Object.entries(d.events).map(([k, v]) => `${k}: ${v}`).join(', ') || '—')}</td></tr>`).join('')}
</tbody></table></div>
<h2>События (${(rep.events || []).length})</h2>
<div class="card"><table><thead><tr><th>Время</th><th>Событие</th><th>Подробности</th></tr></thead><tbody>
${(rep.events || []).slice().reverse().map((e) => `<tr><td>${esc(new Date(e.t).toLocaleString('ru-RU'))}</td><td>${esc(e.title || e.type)}</td><td>${esc(e.text || '')}</td></tr>`).join('') || '<tr><td colspan="3" class="muted">Событий нет</td></tr>'}
</tbody></table></div>
<p class="muted">Сокращения событий: freeze — зависание, mem32 — предел памяти 32-битного клиента, memgrowth — рост памяти, cpu/disk — длительная высокая нагрузка, lowmem — нехватка памяти, latency/netfail — сеть до сервера.</p>
${developerFooterHtml()}
</div></body></html>`;
}

module.exports = { buildWatchReport };
