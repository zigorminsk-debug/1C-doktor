'use strict';
/**
 * Сводный отчёт по нескольким компьютерам: импорт JSON-выгрузок 1С-Доктора
 * (результат проверки/замера, проверка сервера или пакет «этот компьютер»), сравнение и HTML-отчёт.
 */
const { fmtBytes, fmtMs, developerFooterHtml } = require('./format');
const { CSS, esc } = require('./server-report');

const EXPORT_KIND = '1c-doktor-export';
const PROBLEM = new Set(['critical', 'warning']);

/** Пакет для переноса на другой компьютер: последний результат + проверка сервера */
function makeExport(result, server, appVersion) {
  const computer = (result && result.discover && result.discover.computer) || (server && server.computer) || '';
  return { kind: EXPORT_KIND, version: 1, appVersion: appVersion || '', exportedAt: Date.now(), computer, result: result || null, server: server || null };
}

/** Разбор загруженного файла: возвращает список «сырых» результатов */
function unpack(obj) {
  if (!obj || typeof obj !== 'object') return [];
  if (obj.kind === EXPORT_KIND) return [obj.result, obj.server].filter(Boolean);
  if (Array.isArray(obj)) return obj.flatMap(unpack);
  if (obj.analysis && (obj.mode === 'server' || obj.discover || obj.context)) return [obj];
  return [];
}

function normId(id) { return String(id || '').split('.').slice(0, 2).join('.'); }

function clientRow(r) {
  const d = r.discover || {};
  const c = r.collect || {};
  const a = r.analysis || {};
  const m = r.measurement || null;
  const sys = (c.disks || []).find((x) => x.letter === (c.systemDrive || 'C')) || null;
  const os = c.os || {};
  const problems = (a.findings || []).filter((f) => PROBLEM.has(f.severity));
  return {
    kind: 'client',
    key: `${d.computer || '?'}|${r.id}`,
    computer: d.computer || '—',
    user: d.user || '',
    date: r.finishedAt || 0,
    appVersion: r.appVersion || '',
    os: os.caption || '',
    cpu: (c.cpu && c.cpu.name) || '',
    cores: c.cpu ? c.cpu.logical : null,
    ramMB: os.totalMemMB || null,
    freeMB: os.freeMemMB || null,
    sysDisk: sys ? `${sys.media || ''}${sys.bus ? ' ' + sys.bus : ''}`.trim() : '',
    power: (c.power && c.power.name) || '',
    virtual: !!os.isVirtual,
    base: r.context && r.context.base ? r.context.base.name : '',
    baseKey: r.context && r.context.base ? r.context.base.key || r.context.base.name : '',
    platform: r.context && r.context.install ? `${r.context.install.version} ${r.context.install.arch || ''}`.trim() : '',
    client: r.context ? r.context.client : '',
    mode: r.mode || 'check',
    cleanMs: m ? m.cleanMs : null,
    firstWindowMs: m ? m.firstWindowMs : null,
    score: a.score,
    grade: a.grade,
    counts: a.counts || {},
    problems: problems.map((f) => ({ id: f.id, nid: normId(f.id), title: f.title, severity: f.severity, impact: f.impact, category: (a.categories || {})[f.category] || f.category })),
  };
}

function serverRow(r) {
  const a = r.analysis || {};
  const s = a.summary || {};
  const problems = (a.findings || []).filter((f) => PROBLEM.has(f.severity));
  return {
    kind: 'server',
    key: `${s.computer || r.computer || '?'}|server|${r.finishedAt}`,
    computer: s.computer || r.computer || '—',
    date: r.finishedAt || 0,
    appVersion: r.appVersion || '',
    roles: s.roles || [],
    ramMB: s.memory ? s.memory.totalMB : null,
    processes: (s.processes || []).length,
    sessions: s.sessions ? s.sessions.total : null,
    databases: (s.databases || []).length,
    score: a.score,
    grade: a.grade,
    counts: a.counts || {},
    problems: problems.map((f) => ({ id: f.id, nid: normId(f.id), title: f.title, severity: f.severity, impact: f.impact, category: (a.categories || {})[f.category] || f.category })),
  };
}

/**
 * @param {object[]} files  распарсенные JSON-файлы (любой из поддерживаемых форматов)
 */
function summarizeFleet(files) {
  const rows = [];
  const seen = new Set();
  let skipped = 0;
  for (const f of files || []) {
    const list = unpack(f);
    if (!list.length) { skipped++; continue; }
    for (const r of list) {
      const row = r.mode === 'server' ? serverRow(r) : clientRow(r);
      if (seen.has(row.key)) continue;
      seen.add(row.key);
      rows.push(row);
    }
  }
  // по каждому компьютеру — только самая свежая клиентская проверка (остальные — в истории)
  const latest = new Map();
  for (const r of rows.filter((x) => x.kind === 'client')) {
    const prev = latest.get(r.computer);
    if (!prev || r.date > prev.date) latest.set(r.computer, r);
  }
  const clients = [...latest.values()].sort((a, b) => (a.score ?? 0) - (b.score ?? 0));
  const servers = rows.filter((x) => x.kind === 'server').sort((a, b) => b.date - a.date);
  const serverLatest = [];
  const sSeen = new Set();
  for (const s of servers) { if (!sSeen.has(s.computer)) { sSeen.add(s.computer); serverLatest.push(s); } }

  // общие проблемы
  const common = new Map();
  for (const r of clients) {
    const ids = new Set();
    for (const p of r.problems) {
      if (ids.has(p.nid)) continue;
      ids.add(p.nid);
      const e = common.get(p.nid) || { id: p.nid, title: p.title, severity: p.severity, category: p.category, computers: [] };
      if (p.severity === 'critical') e.severity = 'critical';
      e.computers.push(r.computer);
      common.set(p.nid, e);
    }
  }
  const commonProblems = [...common.values()].sort((a, b) => b.computers.length - a.computers.length || (a.severity === 'critical' ? -1 : 1));

  // одна база на разных компьютерах — сравнение времени запуска
  const byBase = new Map();
  for (const r of rows.filter((x) => x.kind === 'client' && x.cleanMs)) {
    const k = r.base || r.baseKey;
    if (!k) continue;
    const cur = byBase.get(k) || new Map();
    const prev = cur.get(r.computer);
    if (!prev || r.date > prev.date) cur.set(r.computer, r);
    byBase.set(k, cur);
  }
  const baseCompare = [];
  for (const [base, m] of byBase) {
    const list = [...m.values()].sort((a, b) => a.cleanMs - b.cleanMs);
    if (list.length < 2) continue;
    const best = list[0], worst = list[list.length - 1];
    baseCompare.push({ base, runs: list.map((r) => ({ computer: r.computer, cleanMs: r.cleanMs, platform: r.platform, sysDisk: r.sysDisk, client: r.client })), ratio: best.cleanMs ? worst.cleanMs / best.cleanMs : null });
  }
  baseCompare.sort((a, b) => (b.ratio || 0) - (a.ratio || 0));

  const scores = clients.map((r) => r.score).filter((x) => typeof x === 'number');
  const launches = clients.map((r) => r.cleanMs).filter((x) => typeof x === 'number');
  const median = (arr) => { if (!arr.length) return null; const s = [...arr].sort((a, b) => a - b); const h = s.length >> 1; return s.length % 2 ? s[h] : Math.round((s[h - 1] + s[h]) / 2); };
  const platforms = [...new Set(clients.map((r) => (r.platform || '').split(' ')[0]).filter(Boolean))];

  const insights = [];
  if (platforms.length > 1) insights.push({ severity: 'warning', text: `На компьютерах разные версии платформы: ${platforms.join(', ')}. Клиенты с версией, отличной от сервера, не подключатся или будут обновляться при входе.` });
  const hdd = clients.filter((r) => /HDD/i.test(r.sysDisk));
  if (hdd.length) insights.push({ severity: 'warning', text: `Системный диск HDD: ${hdd.map((r) => r.computer).join(', ')} — замена на SSD даст наибольший прирост.` });
  const lowRam = clients.filter((r) => r.ramMB && r.ramMB < 7800);
  if (lowRam.length) insights.push({ severity: 'warning', text: `Менее 8 ГБ ОЗУ: ${lowRam.map((r) => `${r.computer} (${fmtBytes(r.ramMB * 1048576)})`).join(', ')}.` });
  const md = median(launches);
  if (md) {
    const slow = clients.filter((r) => r.cleanMs && r.cleanMs > md * 1.6 && r.cleanMs - md > 5000);
    if (slow.length) insights.push({ severity: 'info', text: `Запуск заметно дольше медианы (${fmtMs(md)}): ${slow.map((r) => `${r.computer} — ${fmtMs(r.cleanMs)}`).join(', ')}.` });
  }
  for (const b of baseCompare.slice(0, 3)) {
    if (b.ratio && b.ratio >= 1.5) {
      const best = b.runs[0], worst = b.runs[b.runs.length - 1];
      insights.push({ severity: 'info', text: `База «${b.base}»: на ${worst.computer} запуск ${fmtMs(worst.cleanMs)}, на ${best.computer} — ${fmtMs(best.cleanMs)} (в ${b.ratio.toFixed(1).replace('.', ',')} раза быстрее). Сравните их параметры.` });
    }
  }
  const wide = commonProblems.filter((p) => p.computers.length >= Math.max(2, Math.ceil(clients.length * 0.5)));
  if (wide.length) insights.push({ severity: 'info', text: `Проблемы, которые есть на большинстве компьютеров (удобно решать централизованно, групповой политикой): ${wide.slice(0, 4).map((p) => p.title).join('; ')}.` });

  return {
    generatedAt: Date.now(),
    clients,
    servers: serverLatest,
    totalFiles: (files || []).length,
    skipped,
    stats: {
      computers: clients.length,
      servers: serverLatest.length,
      avgScore: scores.length ? Math.round(scores.reduce((s, x) => s + x, 0) / scores.length) : null,
      minScore: scores.length ? Math.min(...scores) : null,
      medianLaunchMs: md,
      maxLaunchMs: launches.length ? Math.max(...launches) : null,
      problems: clients.reduce((s, r) => s + (r.counts.critical || 0) + (r.counts.warning || 0), 0),
      platforms,
    },
    commonProblems,
    baseCompare,
    insights,
  };
}

const SEVC = { critical: '#e5484d', warning: '#f5a524', info: '#3e8ef7', ok: '#30a46c' };
function scoreColor(s) { return s >= 85 ? '#30a46c' : s >= 70 ? '#7cb342' : s >= 50 ? '#f5a524' : '#e5484d'; }

function buildFleetReport(sum, appVersion) {
  const st = sum.stats || {};
  const date = new Date(sum.generatedAt || Date.now()).toLocaleString('ru-RU');
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>Сводный отчёт 1С-Доктор — ${esc(date)}</title>
<style>${CSS}
.pill{display:inline-block;min-width:34px;text-align:center;padding:2px 8px;border-radius:10px;color:#fff;font-weight:700}
.ins{border-left:4px solid;padding:10px 14px;margin:6px 0;background:#fff;border-radius:8px}
.small{font-size:12px}</style></head><body><div class="wrap">
<h1>Сводный отчёт по компьютерам</h1>
<div class="muted">${esc(date)} · файлов: ${esc(sum.totalFiles)}${sum.skipped ? `, не распознано: ${esc(sum.skipped)}` : ''} · 1С-Доктор ${esc(appVersion || '')}</div>
<div class="card kpis" style="margin-top:20px">
  <div class="kpi"><span class="muted">Компьютеров</span><b>${esc(st.computers)}</b><span class="muted">${st.servers ? `и серверов: ${esc(st.servers)}` : ''}</span></div>
  <div class="kpi"><span class="muted">Средняя оценка</span><b>${esc(st.avgScore ?? '—')}</b><span class="muted">${st.minScore !== null && st.minScore !== undefined ? `минимальная ${esc(st.minScore)}` : ''}</span></div>
  <div class="kpi"><span class="muted">Запуск 1С (медиана)</span><b>${esc(fmtMs(st.medianLaunchMs))}</b><span class="muted">${st.maxLaunchMs ? `максимум ${esc(fmtMs(st.maxLaunchMs))}` : ''}</span></div>
  <div class="kpi"><span class="muted">Проблем всего</span><b>${esc(st.problems)}</b><span class="muted">критичных и предупреждений</span></div>
</div>
${(sum.insights || []).length ? `<h2>Главное</h2>${sum.insights.map((i) => `<div class="ins" style="border-color:${SEVC[i.severity]}">${esc(i.text)}</div>`).join('')}` : ''}
<h2>Компьютеры</h2>
<div class="card"><table><tr><th>Компьютер</th><th class="num">Оценка</th><th class="num">Запуск</th><th>База / платформа</th><th>Железо</th><th class="num">Проблем</th><th>Дата</th></tr>
${(sum.clients || []).map((r) => `<tr><td><b>${esc(r.computer)}</b><br><span class="muted small">${esc(r.os)}</span></td>
<td class="num"><span class="pill" style="background:${scoreColor(r.score)}">${esc(r.score)}</span></td>
<td class="num">${r.cleanMs ? esc(fmtMs(r.cleanMs)) : '<span class="muted">без запуска</span>'}</td>
<td>${esc(r.base || '—')}<br><span class="muted small">${esc(r.platform)} ${r.client === 'thick' ? 'толстый' : r.client ? 'тонкий' : ''}</span></td>
<td class="small">${esc(r.cpu)}${r.cores ? ` · ${esc(r.cores)} потоков` : ''}<br>${r.ramMB ? esc(fmtBytes(r.ramMB * 1048576)) + ' ОЗУ · ' : ''}диск ${esc(r.sysDisk || '—')}${r.virtual ? ' · ВМ' : ''}</td>
<td class="num">${esc((r.counts.critical || 0) + (r.counts.warning || 0))}</td>
<td class="small">${esc(new Date(r.date).toLocaleDateString('ru-RU'))}</td></tr>`).join('')}
</table></div>
${(sum.servers || []).length ? `<h2>Серверы</h2><div class="card"><table><tr><th>Сервер</th><th class="num">Оценка</th><th>Роли</th><th class="num">Процессов</th><th class="num">Сеансов</th><th class="num">Баз</th><th class="num">Проблем</th></tr>
${sum.servers.map((s) => `<tr><td><b>${esc(s.computer)}</b></td><td class="num"><span class="pill" style="background:${scoreColor(s.score)}">${esc(s.score)}</span></td><td>${esc(s.roles.join(', '))}</td>
<td class="num">${esc(s.processes)}</td><td class="num">${esc(s.sessions ?? '—')}</td><td class="num">${esc(s.databases)}</td><td class="num">${esc((s.counts.critical || 0) + (s.counts.warning || 0))}</td></tr>`).join('')}
</table>${sum.servers.map((s) => s.problems.length ? `<div style="margin-top:10px"><b>${esc(s.computer)}:</b> ${s.problems.slice(0, 6).map((p) => `<div class="small" style="margin:3px 0"><span style="color:${SEVC[p.severity]}">●</span> ${esc(p.title)}</div>`).join('')}</div>` : '').join('')}</div>` : ''}
${(sum.baseCompare || []).length ? `<h2>Одна база — разные компьютеры</h2>${sum.baseCompare.map((b) => `<div class="card"><b>${esc(b.base)}</b><table>${b.runs.map((x) => `<tr><td>${esc(x.computer)}</td><td class="num">${esc(fmtMs(x.cleanMs))}</td><td class="small">${esc(x.platform)} · диск ${esc(x.sysDisk || '—')}</td></tr>`).join('')}</table></div>`).join('')}` : ''}
${(sum.commonProblems || []).length ? `<h2>Проблемы по частоте</h2><div class="card"><table><tr><th>Проблема</th><th>Раздел</th><th class="num">Компьютеров</th><th>Где</th></tr>
${sum.commonProblems.map((p) => `<tr><td><span style="color:${SEVC[p.severity]}">●</span> ${esc(p.title)}</td><td class="small">${esc(p.category)}</td><td class="num">${esc(p.computers.length)}</td><td class="small">${esc(p.computers.join(', '))}</td></tr>`).join('')}
</table></div>` : ''}
${(sum.clients || []).map((r) => r.problems.length ? `<h2>${esc(r.computer)} — проблемы</h2>${r.problems.map((p) => `<div class="f" style="border-color:${SEVC[p.severity]}"><div class="t">${esc(p.title)}</div><div class="det">${esc(p.category)}</div></div>`).join('')}` : '').join('')}
${developerFooterHtml()}
</div></body></html>`;
}

module.exports = { summarizeFleet, buildFleetReport, makeExport, unpack, EXPORT_KIND };
