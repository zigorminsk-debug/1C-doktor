'use strict';
/** Автономный HTML-отчёт по проверке сервера 1С и СУБД */
const { fmtBytes, fmtMs, developerFooterHtml } = require('./format');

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

const CSS = `body{font-family:Segoe UI,Arial,sans-serif;margin:0;background:#f4f6fb;color:#1c2333}
.wrap{max-width:1040px;margin:0 auto;padding:32px}
h1{margin:0 0 4px;font-size:26px} h2{margin:32px 0 12px;font-size:19px;border-bottom:2px solid #e3e7f0;padding-bottom:6px}
.muted{color:#6b7385}.card{background:#fff;border-radius:12px;padding:18px 22px;box-shadow:0 1px 3px rgba(0,0,0,.06);margin-bottom:12px}
.kpis{display:flex;gap:12px;flex-wrap:wrap}.kpi{flex:1;min-width:140px}.kpi b{display:block;font-size:24px;margin-top:4px}
.f{border-left:4px solid;padding:12px 16px;margin:8px 0;background:#fff;border-radius:8px}
.f .t{font-weight:600}.badge{display:inline-block;font-size:11px;padding:2px 8px;border-radius:10px;color:#fff;margin-right:8px;vertical-align:middle}
.rec{margin-top:6px;color:#244;white-space:pre-line}.det{margin-top:4px;color:#505a6e;font-size:14px;word-break:break-word}
table{width:100%;border-collapse:collapse;font-size:14px}td,th{padding:6px 8px;border-bottom:1px solid #eef1f6;vertical-align:top;text-align:left}
th{color:#6b7385;font-weight:600;font-size:12px;text-transform:uppercase;letter-spacing:.03em}
table.kv td:first-child{color:#6b7385;width:40%}
td.num,th.num{text-align:right;white-space:nowrap}.bad{color:#d13438;font-weight:600}
.score{font-size:48px;font-weight:700}`;

function processRows(list) {
  return list.map((p) => `<tr><td>${esc(p.pid)}</td><td>${esc(p.cluster)}</td><td class="num">${esc(fmtBytes(p.memoryBytes))}</td><td class="num">${esc(p.connections)}</td>
<td class="num${p.perf !== null && p.perf < 60 ? ' bad' : ''}">${esc(p.perf === null ? '—' : p.perf)}</td><td class="num">${p.callMs === null ? '—' : esc(p.callMs.toFixed(3))}</td>
<td class="num">${p.dbMs === null ? '—' : esc(p.dbMs.toFixed(3))}</td><td class="num">${p.lockMs === null ? '—' : esc(p.lockMs.toFixed(3))}</td></tr>`).join('');
}

function dbRows(list) {
  return list.map((d) => `<tr><td>${esc(d.dbms)} ${esc(d.instance)}</td><td>${esc(d.name)}</td><td class="num">${d.dataMB !== null && d.dataMB !== undefined ? esc(fmtBytes(d.dataMB * 1048576)) : '—'}</td>
<td class="num">${d.logMB !== null && d.logMB !== undefined ? esc(fmtBytes(d.logMB * 1048576)) : '—'}</td><td>${esc(d.recovery || '')}</td>
<td class="num${d.lastFullDays === null || d.lastFullDays > 7 ? ' bad' : ''}">${d.lastFullDays === null || d.lastFullDays === undefined ? (d.dbms === 'MS SQL' ? 'нет' : '—') : esc(d.lastFullDays + ' дн.')}</td><td>${esc(d.drive || '')}${d.logDrive && d.logDrive !== d.drive ? '<br><span class="muted">журнал: ' + esc(d.logDrive) + '</span>' : ''}</td></tr>`).join('');
}

function buildServerReport(r, appVersion) {
  const a = r.analysis || {};
  const s = a.summary || {};
  const cats = a.categories || {};
  const groups = {};
  for (const f of a.findings || []) (groups[f.category] = groups[f.category] || []).push(f);
  const paramGroups = {};
  for (const p of a.params || []) (paramGroups[p.group] = paramGroups[p.group] || []).push(p);
  const date = new Date(r.finishedAt || Date.now()).toLocaleString('ru-RU');
  const sess = s.sessions;
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>Сервер 1С — отчёт 1С-Доктор — ${esc(date)}</title>
<style>${CSS}</style></head><body><div class="wrap">
<h1>Проверка сервера 1С и СУБД</h1>
<div class="muted">${esc(date)} · ${esc(s.computer || r.computer || '')} · ${esc((s.roles || []).join(', ') || 'роли не обнаружены')} · 1С-Доктор ${esc(appVersion || '')}</div>
<div class="card kpis" style="margin-top:20px">
  <div class="kpi"><span class="muted">Оценка</span><b class="score">${esc(a.score)}</b><span>${esc(a.grade)}</span></div>
  <div class="kpi"><span class="muted">Рабочих процессов</span><b>${esc((s.processes || []).length || '—')}</b><span class="muted">${esc(s.memory ? fmtBytes(s.memory.rphostBytes) : '')}</span></div>
  <div class="kpi"><span class="muted">Сеансов</span><b>${esc(sess ? sess.total : '—')}</b><span class="muted">${sess ? `пользователей: ${esc(sess.users)}` : ''}</span></div>
  <div class="kpi"><span class="muted">Баз данных</span><b>${esc((s.databases || []).length || '—')}</b></div>
  <div class="kpi"><span class="muted">Проблем</span><b>${(a.counts || {}).critical || 0} / ${(a.counts || {}).warning || 0}</b><span class="muted">критичных / предупреждений</span></div>
</div>
${(s.processes || []).length ? `<h2>Рабочие процессы</h2><div class="card"><table><tr><th>PID</th><th>Кластер</th><th class="num">Память</th><th class="num">Соединений</th><th class="num">Доступн. произв.</th><th class="num">Вызов, с</th><th class="num">СУБД, с</th><th class="num">Блокировки, с</th></tr>${processRows(s.processes)}</table></div>` : ''}
${sess && sess.long && sess.long.length ? `<h2>Долгие вызовы</h2><div class="card"><table><tr><th>Пользователь</th><th>База</th><th>Компьютер</th><th class="num">Длительность</th><th class="num">из них СУБД</th></tr>${sess.long.map((x) => `<tr><td>${esc(x.user || x.app)}</td><td>${esc(x.infobase)}</td><td>${esc(x.host)}</td><td class="num">${esc(fmtMs(x.ms))}</td><td class="num">${esc(fmtMs(x.dbms))}</td></tr>`).join('')}</table></div>` : ''}
${(s.infobases || []).length ? `<h2>Информационные базы кластера</h2><div class="card"><table><tr><th>База</th><th>Описание</th><th class="num">Сеансов</th></tr>${s.infobases.map((b) => `<tr><td>${esc(b.name)}</td><td>${esc(b.descr)}</td><td class="num">${esc(b.sessions)}</td></tr>`).join('')}</table></div>` : ''}
${(s.databases || []).length ? `<h2>Базы данных СУБД</h2><div class="card"><table><tr><th>СУБД</th><th>База</th><th class="num">Данные</th><th class="num">Журнал</th><th>Модель</th><th class="num">Полная копия</th><th>Диск</th></tr>${dbRows(s.databases)}</table></div>` : ''}
${Object.keys(cats).filter((k) => groups[k]).map((k) => `<h2>${esc(cats[k] || k)}</h2>` + groups[k].map((f) => `<div class="f" style="border-color:${SEV[f.severity].color}">
<div class="t"><span class="badge" style="background:${SEV[f.severity].color}">${SEV[f.severity].label}</span>${esc(f.title)}</div>
${f.details ? `<div class="det">${esc(f.details)}</div>` : ''}${f.recommendation ? `<div class="rec">➜ ${esc(f.recommendation)}</div>` : ''}</div>`).join('')).join('')}
<h2>Собранные параметры</h2>
${Object.keys(paramGroups).map((g) => `<div class="card"><div style="font-weight:600;margin-bottom:6px">${esc(g)}</div><table class="kv">${paramGroups[g].map((p) => `<tr><td>${esc(p.name)}</td><td>${esc(p.value)}</td></tr>`).join('')}</table></div>`).join('')}
${r.fixes && r.fixes.length ? `<h2>Применённые исправления</h2><div class="card"><table class="kv">${r.fixes.map((x) => `<tr><td>${esc(x.label || x.action)}</td><td>${x.ok ? 'выполнено' : 'ошибка: ' + esc(x.error)}</td></tr>`).join('')}</table></div>` : ''}
${developerFooterHtml()}
</div></body></html>`;
}

module.exports = { buildServerReport, CSS: CSS, esc };
