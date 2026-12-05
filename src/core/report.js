'use strict';
/** Генерация автономного HTML-отчёта по результатам диагностики */
const { fmtMs, developerFooterHtml } = require('./format');

function esc(s) {
  return String(s === undefined || s === null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const SEV = {
  critical: { label: 'Критично', color: '#e5484d' },
  warning: { label: 'Внимание', color: '#f5a524' },
  info: { label: 'Совет', color: '#3e8ef7' },
  ok: { label: 'В норме', color: '#30a46c' },
};

function sparkline(series, key, color, h = 60, w = 720) {
  if (!series || series.length < 2) return '';
  const vals = series.map((p) => p[key] || 0);
  const maxV = Math.max(100, ...vals);
  const t0 = series[0].t, t1 = series[series.length - 1].t;
  const pts = series.map((p, i) => {
    const x = ((p.t - t0) / Math.max(1, t1 - t0)) * w;
    const y = h - (vals[i] / maxV) * h;
    return x.toFixed(1) + ',' + y.toFixed(1);
  }).join(' ');
  return `<svg viewBox="0 0 ${w} ${h}" width="100%" height="${h}" preserveAspectRatio="none"><polyline fill="none" stroke="${color}" stroke-width="1.5" points="${pts}"/></svg>`;
}

function buildReport(r, appVersion) {
  const a = r.analysis || {};
  const m = r.measurement;
  const cats = a.categories || {};
  const groups = {};
  for (const f of a.findings || []) (groups[f.category] = groups[f.category] || []).push(f);
  const paramGroups = {};
  for (const p of a.params || []) (paramGroups[p.group] = paramGroups[p.group] || []).push(p);
  const date = new Date(r.finishedAt || Date.now()).toLocaleString('ru-RU');

  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>Отчёт 1С-Доктор — ${esc(date)}</title>
<style>
body{font-family:Segoe UI,Arial,sans-serif;margin:0;background:#f4f6fb;color:#1c2333}
.wrap{max-width:980px;margin:0 auto;padding:32px}
h1{margin:0 0 4px;font-size:26px} h2{margin:32px 0 12px;font-size:19px;border-bottom:2px solid #e3e7f0;padding-bottom:6px}
.muted{color:#6b7385}.card{background:#fff;border-radius:12px;padding:18px 22px;box-shadow:0 1px 3px rgba(0,0,0,.06);margin-bottom:12px}
.kpis{display:flex;gap:12px;flex-wrap:wrap}.kpi{flex:1;min-width:150px}.kpi b{display:block;font-size:24px;margin-top:4px}
.f{border-left:4px solid;padding:12px 16px;margin:8px 0;background:#fff;border-radius:8px}
.f .t{font-weight:600}.badge{display:inline-block;font-size:11px;padding:2px 8px;border-radius:10px;color:#fff;margin-right:8px;vertical-align:middle}
.rec{margin-top:6px;color:#244;white-space:pre-line}.det{margin-top:4px;color:#505a6e;font-size:14px;word-break:break-word}
table{width:100%;border-collapse:collapse;font-size:14px}td{padding:6px 8px;border-bottom:1px solid #eef1f6;vertical-align:top}td:first-child{color:#6b7385;width:40%}
.score{font-size:48px;font-weight:700}
</style></head><body><div class="wrap">
<h1>Отчёт 1С-Доктор</h1>
<div class="muted">${esc(date)} · ${esc((r.discover || {}).computer || '')} · версия программы ${esc(appVersion || '')}</div>
<div class="card kpis" style="margin-top:20px">
  <div class="kpi"><span class="muted">Оценка</span><b class="score">${esc(a.score)}</b><span>${esc(a.grade)}</span></div>
  ${m ? `<div class="kpi"><span class="muted">Время запуска</span><b>${esc(fmtMs(m.cleanMs))}</b><span class="muted">до окна: ${esc(fmtMs(m.firstWindowMs))}</span></div>` : ''}
  <div class="kpi"><span class="muted">Проблем</span><b>${(a.counts || {}).critical || 0} / ${(a.counts || {}).warning || 0}</b><span class="muted">критичных / предупреждений</span></div>
  <div class="kpi"><span class="muted">База</span><b style="font-size:16px">${esc(r.context && r.context.base ? r.context.base.name : '—')}</b></div>
</div>
${m && m.series && m.series.length > 1 ? `<div class="card"><div class="muted">CPU системы (синий), клиент 1С (зелёный), диск (оранжевый)</div>${sparkline(m.series, 'cpu', '#3e8ef7')}${sparkline(m.series, 'c1', '#30a46c')}${sparkline(m.series, 'disk', '#f5a524')}</div>` : ''}
${Object.keys(groups).map((k) => `<h2>${esc(cats[k] || k)}</h2>` + groups[k].map((f) => `<div class="f" style="border-color:${SEV[f.severity].color}">
<div class="t"><span class="badge" style="background:${SEV[f.severity].color}">${SEV[f.severity].label}</span>${esc(f.title)}</div>
${f.details ? `<div class="det">${esc(f.details)}</div>` : ''}${f.recommendation ? `<div class="rec">➜ ${esc(f.recommendation)}</div>` : ''}</div>`).join('')).join('')}
<h2>Собранные параметры</h2>
${Object.keys(paramGroups).map((g) => `<div class="card"><div style="font-weight:600;margin-bottom:6px">${esc(g)}</div><table>${paramGroups[g].map((p) => `<tr><td>${esc(p.name)}</td><td>${esc(p.value)}</td></tr>`).join('')}</table></div>`).join('')}
${r.fixes && r.fixes.length ? `<h2>Применённые исправления</h2><div class="card"><table>${r.fixes.map((x) => `<tr><td>${esc(x.label || x.action)}</td><td>${x.ok ? 'выполнено' : 'ошибка: ' + esc(x.error)}</td></tr>`).join('')}</table></div>` : ''}
${developerFooterHtml()}
</div></body></html>`;
}

module.exports = { buildReport };
