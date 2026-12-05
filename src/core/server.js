'use strict';
/**
 * Режим «Сервер 1С»: разбор вывода rac и анализ данных server.ps1
 * (службы ragent/ras, рабочие процессы rphost, srvinfo, кластер, MS SQL Server, PostgreSQL).
 */
const { fmtBytes, fmtMs } = require('./format');
const { normalizeServer, hypervisorOf, mediaText, latencyText } = require('./storage');
const { analyzeVm, vmSlowStorageRecommendation } = require('./checks-vm');

const SERVER_CATEGORIES = {
  srv_host: 'Компьютер сервера',
  srv_onec: 'Служба сервера 1С',
  srv_cluster: 'Кластер и рабочие процессы',
  srv_sessions: 'Сеансы и блокировки',
  srv_mssql: 'MS SQL Server',
  srv_pg: 'PostgreSQL',
};

const PENALTY = {
  critical: { high: 0.16, medium: 0.12, low: 0.08 },
  warning: { high: 0.08, medium: 0.05, low: 0.03 },
  info: { high: 0.02, medium: 0.015, low: 0.01 },
  ok: { high: 0, medium: 0, low: 0 },
};
const SEVERITY_ORDER = { critical: 0, warning: 1, info: 2, ok: 3 };
const IMPACT_ORDER = { high: 0, medium: 1, low: 2 };
const HIGH_PERF = ['8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c', 'e9a42b02-d5df-448d-aa00-03f14749eb61'];
const SERVER_PROCESSES = ['ragent.exe', 'rmngr.exe', 'rphost.exe', 'ras.exe'];
const GB = 1024 ** 3;
const MB = 1024 ** 2;

/** Разбор вывода rac: записи «ключ : значение», разделённые пустыми строками */
function parseRac(text) {
  const out = [];
  let cur = null;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, '');
    if (!line.trim()) { if (cur) { out.push(cur); cur = null; } continue; }
    const m = /^([A-Za-z][\w-]*)\s*:\s?(.*)$/.exec(line);
    if (!m) continue;
    if (!cur) cur = {};
    let v = m[2].trim();
    if (/^".*"$/.test(v)) v = v.slice(1, -1).replace(/""/g, '"');
    cur[m[1]] = v;
  }
  if (cur) out.push(cur);
  return out;
}

const num = (v) => { const n = Number(String(v === undefined || v === null ? '' : v).replace(',', '.')); return Number.isFinite(n) ? n : null; };
const yes = (v) => /^(yes|1|true|да)$/i.test(String(v || ''));

/** Значение параметра postgresql.conf в байтах (единица по умолчанию — страницы 8 КБ или кБ) */
function pgBytes(v, defUnit) {
  if (v === undefined || v === null || v === '') return null;
  const m = /^\s*(-?\d+(?:\.\d+)?)\s*([kKmMgGtT]?B)?\s*$/.exec(String(v));
  if (!m) return null;
  const n = Number(m[1]);
  const unit = (m[2] || '').toUpperCase();
  const mul = { KB: 1024, MB: MB, GB: GB, TB: 1024 * GB }[unit];
  if (mul) return n * mul;
  return n * (defUnit || 1);
}

function driveText(d) {
  if (!d) return '';
  const lat = latencyText(d);
  return `${d.letter}: (${mediaText(d)}${d.model ? ', ' + d.model : ''}${lat ? ', ' + lat : ''})`;
}

/** «на HDD» / «на медленном виртуальном диске» */
function slowWhere(dr) { return dr.virtual ? `медленном виртуальном диске ${dr.letter}: (скорость HDD)` : `HDD (${dr.letter}:)`; }

function daysAgo(iso, now) {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  return Math.floor((now - t) / 86400000);
}

function excluded(list, p) {
  const t = String(p || '').toLowerCase().replace(/[\\/]+$/, '');
  return (list || []).some((x) => {
    const e = String(x || '').toLowerCase().replace(/[\\/]+$/, '');
    return e && (t === e || t.startsWith(e + '\\'));
  });
}

/**
 * @param {object} data   результат server.ps1
 * @param {object} [opt]  { discover, now }
 */
function analyzeServer(data, opt) {
  const o = opt || {};
  const d = data || {};
  normalizeServer(d);
  const hv = d.machine && d.machine.isVirtual ? hypervisorOf(d) : '';
  const now = o.now || Date.parse(d.timestamp || '') || Date.now();
  const findings = [];
  const params = [];
  const add = (f) => findings.push(Object.assign({ severity: 'info', impact: 'low', fix: null, details: '', recommendation: '' }, f, { id: String(f.id).replace(/[^\w.-]+/g, '_') }));
  const param = (group, name, value) => { if (value !== undefined && value !== null && value !== '') params.push({ group, name, value: String(value) }); };

  const mach = d.machine || {};
  const services = d.services || [];
  const procs = d.processes || [];
  const agents = services.filter((s) => s.kind === 'ragent');
  const rasSvc = services.filter((s) => s.kind === 'ras');
  const mssqlSvc = services.filter((s) => s.kind === 'mssql');
  const pgSvc = services.filter((s) => s.kind === 'postgres');
  const rphost = procs.filter((p) => /^rphost$/i.test(p.name));
  const rmngr = procs.filter((p) => /^rmngr$/i.test(p.name));
  const sqlProc = procs.filter((p) => /^sqlservr$/i.test(p.name));
  const pgProc = procs.filter((p) => /^postgres$/i.test(p.name));
  const totalMem = (mach.totalMemMB || 0) * MB;
  const rac = d.rac || null;
  const racClusters = (rac && rac.clusters) || [];

  const summary = {
    computer: d.computer || '',
    roles: [],
    agents: agents.map((a) => ({ name: a.name, state: a.state, version: a.version || '', port: a.port, srvinfo: a.srvinfo || '', debug: !!a.debug })),
    processes: [],
    clusters: [],
    sessions: null,
    infobases: [],
    databases: [],
    memory: {
      totalMB: mach.totalMemMB || null,
      freeMB: mach.freeMemMB || null,
      rphostBytes: rphost.reduce((s, p) => s + (p.ws || 0), 0),
      rmngrBytes: rmngr.reduce((s, p) => s + (p.ws || 0), 0),
      sqlBytes: sqlProc.reduce((s, p) => s + (p.ws || 0), 0) + pgProc.reduce((s, p) => s + (p.priv || 0), 0),
    },
  };
  if (agents.length || rphost.length) summary.roles.push('Сервер 1С');
  if (racClusters.length && !agents.length) summary.roles.push('Удалённый кластер');
  if (mssqlSvc.length) summary.roles.push('MS SQL Server');
  if (pgSvc.length) summary.roles.push('PostgreSQL');

  // ======================== КОМПЬЮТЕР ========================
  param('Компьютер', 'Имя', d.computer);
  param('Компьютер', 'ОС', mach.caption);
  param('Компьютер', 'Процессор', mach.cpu ? `${mach.cpu} (${mach.cores} ядер / ${mach.logical} потоков)` : '');
  param('Компьютер', 'Память', mach.totalMemMB ? `${fmtBytes(totalMem)}, свободно ${fmtBytes((mach.freeMemMB || 0) * MB)}` : '');
  param('Компьютер', 'Роли', summary.roles.join(', ') || 'серверных ролей не обнаружено');
  const hasLocalRole = agents.length || mssqlSvc.length || pgSvc.length;
  if (hasLocalRole && mach.powerGuid && !HIGH_PERF.includes(mach.powerGuid)) {
    add({ id: 'srv.power', category: 'srv_host', severity: 'warning', impact: 'high', title: 'Схема электропитания сервера — не «Высокая производительность»',
      details: 'В экономичных схемах процессор снижает частоту и медленно выходит из простоя — каждый серверный вызов и запрос к СУБД выполняется дольше.',
      recommendation: 'Для серверов 1С и СУБД фирма «1С» и Microsoft рекомендуют схему «Высокая производительность»; также проверьте режим питания в BIOS/UEFI.',
      fix: { action: 'power_high', params: {}, admin: false, label: 'Включить «Высокую производительность»' } });
  }
  if (hasLocalRole && mach.totalMemMB && mach.freeMemMB !== undefined && mach.freeMemMB / mach.totalMemMB < 0.08) {
    add({ id: 'srv.mem_low', category: 'srv_host', severity: 'warning', impact: 'high', title: `Свободной памяти на сервере мало: ${fmtBytes(mach.freeMemMB * MB)} из ${fmtBytes(totalMem)}`,
      details: `Рабочие процессы 1С занимают ${fmtBytes(summary.memory.rphostBytes)}, СУБД — ${fmtBytes(summary.memory.sqlBytes)}.`,
      recommendation: 'Ограничьте память СУБД (max server memory / shared_buffers), настройте перезапуск рабочих процессов по памяти или добавьте ОЗУ.' });
  }
  if (mach.isVirtual) {
    const seen = new Map();
    const remember = (dr) => { if (dr && dr.letter && dr.type !== 'network') seen.set(String(dr.letter).toUpperCase(), dr); };
    for (const s of d.srvinfo || []) remember(s.drive);
    for (const ms of d.mssql || []) for (const db of ms.databases || []) { remember(db.dataDrive); remember(db.logDrive); }
    for (const pg of d.postgres || []) remember(pg.drive);
    analyzeVm({ hv, vm: d.vm, cpuName: mach.cpu, totalMemMB: mach.totalMemMB, disks: [...seen.values()], server: !!hasLocalRole, category: 'srv_host', group: 'Компьютер', add, param });
  }

  // ======================== СЛУЖБА СЕРВЕРА 1С ========================
  for (const a of agents) {
    param('Сервер 1С', `Служба ${a.name}`, `${a.state === 'Running' ? 'работает' : a.state}, ${a.startMode}, ${a.version || ''}, порт ${a.port}, учётная запись ${a.account || '—'}`);
    if (a.srvinfo) param('Сервер 1С', 'Каталог srvinfo', a.srvinfo);
    if (a.state !== 'Running') {
      add({ id: `srv.agent_stopped.${a.name}`, category: 'srv_onec', severity: 'critical', impact: 'high', title: `Служба сервера 1С «${a.display || a.name}» не запущена`,
        details: `Состояние: ${a.state}, тип запуска: ${a.startMode}.`, recommendation: 'Запустите службу (services.msc) и посмотрите причину остановки в журнале «Приложение».' });
    } else if (a.startMode && a.startMode !== 'Auto') {
      add({ id: `srv.agent_manual.${a.name}`, category: 'srv_onec', severity: 'info', impact: 'low', title: `Служба «${a.name}» запускается вручную`,
        recommendation: 'Установите тип запуска «Автоматически», иначе после перезагрузки сервер 1С будет недоступен.' });
    }
    if (a.debug) {
      add({ id: `srv.debug.${a.name}`, category: 'srv_onec', severity: 'warning', impact: 'medium', title: 'Сервер 1С запущен в режиме отладки (-debug)',
        details: a.path || '', recommendation: 'В рабочей базе отладка замедляет серверные вызовы. Уберите ключ -debug из параметров службы (sc config … binPath=) и перезапустите её — оставьте отладку только на тестовом сервере.' });
    }
  }
  if (agents.length > 1) {
    const vers = [...new Set(agents.map((a) => a.version).filter(Boolean))];
    add({ id: 'srv.many_agents', category: 'srv_onec', severity: 'info', impact: 'low', title: `На компьютере ${agents.length} службы сервера 1С${vers.length > 1 ? ' разных версий: ' + vers.join(', ') : ''}`,
      recommendation: 'Несколько серверов на одном компьютере делят память и процессор. Убедитесь, что порты (-port/-regport/-range) не пересекаются и неиспользуемые службы остановлены.' });
  }
  const runningAgents = agents.filter((a) => a.state === 'Running');
  if (runningAgents.length && !rphost.length) {
    add({ id: 'srv.no_rphost', category: 'srv_onec', severity: 'warning', impact: 'high', title: 'Служба сервера 1С работает, но рабочих процессов rphost нет',
      recommendation: 'Проверьте, что в кластере есть рабочий сервер с включёнными процессами, и журнал регистрации кластера; при необходимости перезапустите службу.' });
  }
  // версия клиента на этом ПК
  const clientVers = new Set(((o.discover && o.discover.installs) || []).map((i) => i.version));
  for (const a of runningAgents) {
    if (a.version && clientVers.size && !clientVers.has(a.version)) {
      add({ id: `srv.client_ver.${a.name}`, category: 'srv_onec', severity: 'info', impact: 'low', title: `Клиент версии ${a.version} на этом компьютере не установлен`,
        details: `Установлены: ${[...clientVers].join(', ')}.`, recommendation: 'Клиенты должны иметь ту же версию платформы, что и сервер, иначе подключение невозможно или клиент будет обновляться при каждом входе.' });
    }
  }

  // srvinfo
  const defender = d.defender || null;
  const exclPaths = [];
  for (const s of d.srvinfo || []) {
    const sncc = (s.clusters || []).reduce((t, c) => t + (c.snccntx || 0), 0);
    const ibs = (s.clusters || []).reduce((t, c) => t + (c.infobases || 0), 0);
    param('Сервер 1С', `srvinfo ${s.path}`, `${driveText(s.drive)}; кэш сеансов (snccntx): ${fmtBytes(sncc)}; каталогов баз: ${ibs}`);
    if (s.drive && s.drive.media === 'HDD') {
      add({ id: 'srv.srvinfo_hdd', category: 'srv_onec', severity: 'warning', impact: 'high', title: `Каталог кластера srvinfo находится на ${slowWhere(s.drive)}`,
        details: `${s.path}. В srvinfo хранятся сеансовые данные, кэш конфигураций и полнотекстовый индекс — диск с ними используется постоянно.${latencyText(s.drive) ? ` Замер диска: ${latencyText(s.drive)}.` : ''}`,
        recommendation: s.drive.virtual ? vmSlowStorageRecommendation(hv, { db: true })
          : 'Перенесите srvinfo на SSD: остановите службу, скопируйте каталог и укажите новый путь в ключе -d параметров службы.' });
    }
    if (s.drive && s.drive.freeGB !== null && s.drive.freeGB !== undefined && s.drive.freeGB < 10) {
      add({ id: 'srv.srvinfo_free', category: 'srv_onec', severity: 'warning', impact: 'high', title: `На диске ${s.drive.letter}: со srvinfo мало места: ${s.drive.freeGB} ГБ`,
        recommendation: 'При заполнении диска сервер 1С перестаёт принимать соединения. Освободите место или перенесите srvinfo.' });
    }
    if (sncc > 2 * GB) {
      add({ id: 'srv.snccntx', category: 'srv_onec', severity: 'warning', impact: 'medium', title: `Кэш сеансовых данных srvinfo разросся: ${fmtBytes(sncc)}`,
        details: 'Большие каталоги snccntx* замедляют старт сеансов и сам сервер 1С; часто это следствие аварийных остановок.',
        recommendation: 'В нерабочее время остановите службу сервера 1С, удалите каталоги snccntx* внутри reg_<порт> (остальное не трогайте) и запустите службу снова.' });
    }
    exclPaths.push(s.path);
  }

  // ======================== КЛАСТЕР (rac) ========================
  if (rac) {
    const where = `${rac.host}:${rac.port}`;
    if (!rac.reach || !rac.reach.ok) {
      if (runningAgents.length) {
        add({ id: 'srv.ras_off', category: 'srv_cluster', severity: 'info', impact: 'medium', title: `Сервер администрирования (RAS) на ${where} недоступен — параметры кластера не прочитаны`,
          details: rasSvc.length ? `Служба RAS: ${rasSvc.map((s) => s.state).join(', ')}.` : 'Служба RAS не установлена.',
          recommendation: 'Установите и запустите RAS как службу: "C:\\Program Files\\1cv8\\<версия>\\bin\\ras.exe" cluster --service --port=1545 localhost:1540 (через sc create), затем повторите проверку.' });
      }
    } else if (!rac.exe) {
      add({ id: 'srv.rac_missing', category: 'srv_cluster', severity: 'info', impact: 'low', title: 'Утилита rac.exe не найдена — параметры кластера не прочитаны',
        recommendation: 'Установите компонент «Администрирование сервера 1С:Предприятия» той же версии, что и сервер.' });
    } else if (!racClusters.length) {
      add({ id: 'srv.rac_error', category: 'srv_cluster', severity: 'info', impact: 'low', title: `Не удалось получить список кластеров с ${where}`,
        details: rac.error || '', recommendation: 'Проверьте, что версия rac совпадает с версией сервера, и что RAS подключён к нужному агенту.' });
    }
    if (rac.agentVersion) param('Кластер', 'Версия агента (rac)', rac.agentVersion);
  }
  const clusterInfo = parseRac(rac && rac.clusterList);
  let allSessions = 0;
  for (const rc of racClusters) {
    const ci = clusterInfo.find((x) => x.cluster === rc.id) || { cluster: rc.id };
    const cname = ci.name || rc.id;
    const authErr = ['processes', 'sessions', 'infobases'].map((k) => rc[k] && !rc[k].ok && rc[k].err).find(Boolean);
    const cl = { id: rc.id, name: cname, host: ci.host, port: ci.port, processes: 0, sessions: 0, infobases: 0, authError: authErr || null };
    summary.clusters.push(cl);
    param('Кластер', `«${cname}»`, `${ci.host || ''}:${ci.port || ''}; перезапуск процессов: ${num(ci['lifetime-limit']) ? ci['lifetime-limit'] + ' с' : 'выключен'}; ограничение памяти: ${num(ci['max-memory-size']) ? fmtBytes(num(ci['max-memory-size']) * 1024) : 'нет'}; уровень отказоустойчивости: ${ci['session-fault-tolerance-level'] || 0}; балансировка: ${ci['load-balancing-mode'] || '—'}`);
    if (authErr && /admin|администратор|auth|прав/i.test(authErr)) {
      add({ id: `srv.rac_auth.${rc.id}`, category: 'srv_cluster', severity: 'info', impact: 'low', title: `Кластер «${cname}» защищён паролем администратора`,
        details: authErr, recommendation: 'Укажите имя и пароль администратора кластера в поле «Администратор кластера» и повторите проверку.' });
    }
    if (ci['lifetime-limit'] !== undefined && !num(ci['lifetime-limit']) && !num(ci['max-memory-size'])) {
      add({ id: `srv.restart_off.${rc.id}`, category: 'srv_cluster', severity: 'info', impact: 'medium', title: `В кластере «${cname}» не настроен перезапуск рабочих процессов`,
        details: 'Рабочие процессы rphost со временем накапливают память, и серверные вызовы замедляются.',
        recommendation: 'В консоли кластера задайте «Интервал перезапуска» (например, 86400 с) и/или «Допустимый объём памяти» с «Интервалом превышения», чтобы процессы плавно перезапускались.' });
    }
    if (num(ci['security-level']) > 0) {
      add({ id: `srv.security.${rc.id}`, category: 'srv_cluster', severity: 'info', impact: 'low', title: `В кластере «${cname}» включено шифрование соединений (уровень ${ci['security-level']})`,
        recommendation: 'Защищённое соединение добавляет накладные расходы на каждый вызов. Если сервер в доверенной сети, уровень безопасности можно снизить до «Незащищённое».' });
    }
    if (num(ci['session-fault-tolerance-level']) > 0) {
      add({ id: `srv.ft.${rc.id}`, category: 'srv_cluster', severity: 'info', impact: 'low', title: `Уровень отказоустойчивости кластера «${cname}» — ${ci['session-fault-tolerance-level']}`,
        recommendation: 'Каждый уровень отказоустойчивости дублирует сеансовые данные между процессами и серверами. Если резервирования нет, установите 0.' });
    }

    // серверы кластера
    for (const sv of parseRac(rc.servers && rc.servers.out)) {
      param('Кластер', `Рабочий сервер ${sv.name || sv['agent-host']}`, `порты ${sv['port-range'] || '—'}; ИБ на процесс: ${sv['infobases-limit'] || '—'}; соединений на процесс: ${sv['connections-limit'] || '—'}; безопасный расход памяти процессов: ${num(sv['safe-working-processes-memory-limit']) ? fmtBytes(num(sv['safe-working-processes-memory-limit'])) : 'не задан'}; критический объём памяти: ${num(sv['critical-total-memory']) ? fmtBytes(num(sv['critical-total-memory'])) : 'не задан'}`);
    }

    // рабочие процессы
    const plist = parseRac(rc.processes && rc.processes.out);
    cl.processes = plist.length;
    for (const p of plist) {
      const call = num(p['avg-call-time']);
      const proc = {
        cluster: cname, pid: p.pid, host: p.host, port: p.port,
        running: yes(p.running), enabled: yes(p['turned-on']), use: p.use,
        memoryBytes: (num(p['memory-size']) || 0) * 1024,
        connections: num(p.connections) || 0,
        perf: num(p['available-perfomance'] !== undefined ? p['available-perfomance'] : p['available-performance']),
        callMs: call !== null ? Math.round(call * 1000) / 1000 : null,
        dbMs: num(p['avg-db-call-time']),
        lockMs: num(p['avg-lock-call-time']),
        serverMs: num(p['avg-server-call-time']),
        threads: num(p['avg-threads']),
        excessSec: num(p['memory-excess-time']) || 0,
        startedAt: p['started-at'] || '',
      };
      summary.processes.push(proc);
      if (proc.excessSec > 0) {
        add({ id: `srv.excess.${proc.pid}`, category: 'srv_cluster', severity: 'warning', impact: 'medium', title: `Рабочий процесс ${proc.pid} превышает допустимый объём памяти (${fmtBytes(proc.memoryBytes)}) уже ${proc.excessSec} с`,
          recommendation: 'Процесс будет перезапущен по истечении интервала превышения. Если это происходит часто — найдите тяжёлые операции (замер производительности, техжурнал CALL/MEM) или увеличьте лимит.' });
      }
    }
    const active = summary.processes.filter((p) => p.cluster === cname && p.running && p.callMs !== null);
    if (active.length) {
      const avg = (k) => active.reduce((s, p) => s + (p[k] || 0), 0) / active.length;
      const callAvg = avg('callMs');
      const dbAvg = avg('dbMs');
      const lockAvg = avg('lockMs');
      const perfMin = Math.min(...active.map((p) => (p.perf === null ? Infinity : p.perf)));
      param('Кластер', `Средние времена вызова «${cname}»`, `вызов ${callAvg.toFixed(3)} с; СУБД ${dbAvg.toFixed(3)} с; блокировки ${lockAvg.toFixed(3)} с; сервер ${avg('serverMs').toFixed(3)} с`);
      if (callAvg > 0.05 && dbAvg / callAvg > 0.5) {
        add({ id: `srv.db_bound.${rc.id}`, category: 'srv_cluster', severity: 'warning', impact: 'high', title: `Больше половины времени серверных вызовов — ожидание СУБД (${Math.round(dbAvg / callAvg * 100)}%)`,
          details: `Среднее время вызова ${callAvg.toFixed(3)} с, из них обращения к СУБД — ${dbAvg.toFixed(3)} с.`,
          recommendation: 'Узкое место — сервер СУБД: проверьте память и диски СУБД (ниже), обновление статистики и реиндексацию (регламентные задания), тяжёлые запросы в техжурнале (событие DBMSSQL/DBPOSTGRS).' });
      }
      if (callAvg > 0.05 && lockAvg / callAvg > 0.2) {
        add({ id: `srv.lock_bound.${rc.id}`, category: 'srv_cluster', severity: 'warning', impact: 'high', title: `Заметная доля времени уходит на ожидание блокировок (${Math.round(lockAvg / callAvg * 100)}%)`,
          recommendation: 'Пользователи мешают друг другу. Проверьте, включён ли управляемый режим блокировок, найдите конфликты в техжурнале (TLOCK, TTIMEOUT, TDEADLOCK) и разнесите тяжёлые фоновые задания на нерабочее время.' });
      }
      if (Number.isFinite(perfMin) && perfMin < 60) {
        add({ id: `srv.perf.${rc.id}`, category: 'srv_cluster', severity: 'warning', impact: 'medium', title: `Низкая доступная производительность рабочих процессов: ${perfMin}`,
          details: 'Показатель «доступная производительность» в консоли кластера ниже 60 означает, что процессы перегружены или процессор сервера занят.',
          recommendation: 'Проверьте загрузку CPU сервера, схему электропитания и число одновременных фоновых заданий; при постоянной нагрузке добавьте рабочие процессы/сервер.' });
      }
    }

    // базы
    const ibs = parseRac(rc.infobases && rc.infobases.out);
    cl.infobases = ibs.length;
    for (const ib of ibs) summary.infobases.push({ cluster: cname, id: ib.infobase, name: ib.name, descr: ib.descr || '', sessions: 0 });

    // сеансы
    const sess = parseRac(rc.sessions && rc.sessions.out);
    cl.sessions = sess.length;
    allSessions += sess.length;
    if (sess.length || (rc.sessions && rc.sessions.ok)) {
      const sm = summary.sessions || { total: 0, hibernated: 0, background: 0, blockedDbms: 0, blockedLs: 0, long: [], byApp: {}, users: 0 };
      const users = new Set();
      for (const s of sess) {
        sm.total++;
        if (yes(s.hibernate)) sm.hibernated++;
        if (/^BackgroundJob$/i.test(s['app-id'])) sm.background++;
        if (num(s['blocked-by-dbms']) > 0) sm.blockedDbms++;
        if (num(s['blocked-by-ls']) > 0) sm.blockedLs++;
        sm.byApp[s['app-id'] || '?'] = (sm.byApp[s['app-id'] || '?'] || 0) + 1;
        if (s['user-name']) users.add(s['user-name']);
        const ib = summary.infobases.find((x) => x.id === s.infobase);
        if (ib) ib.sessions++;
        const dur = num(s['duration-current']);
        if (dur !== null && dur > 60000) sm.long.push({ user: s['user-name'] || '', app: s['app-id'] || '', host: s.host || '', infobase: ib ? ib.name : s.infobase, ms: dur, dbms: num(s['duration-current-dbms']) || 0 });
      }
      sm.users += users.size;
      summary.sessions = sm;
    }
    const locks = parseRac(rc.locks && rc.locks.out);
    if (summary.sessions) summary.sessions.locks = (summary.sessions.locks || 0) + locks.length;
  }
  if (summary.sessions) {
    const sm = summary.sessions;
    sm.long.sort((a, b) => b.ms - a.ms);
    sm.long = sm.long.slice(0, 10);
    param('Сеансы', 'Всего сеансов', `${sm.total} (пользователей: ${sm.users}, фоновых заданий: ${sm.background}, спящих: ${sm.hibernated})`);
    param('Сеансы', 'По типам приложений', Object.entries(sm.byApp).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}: ${v}`).join(', '));
    if (sm.locks !== undefined) param('Сеансы', 'Управляемых блокировок', sm.locks);
    if (sm.blockedDbms || sm.blockedLs) {
      add({ id: 'srv.blocked', category: 'srv_sessions', severity: 'warning', impact: 'high', title: `Сейчас ждут блокировок сеансов: ${sm.blockedDbms + sm.blockedLs}`,
        details: `Заблокированы СУБД: ${sm.blockedDbms}, менеджером блокировок 1С: ${sm.blockedLs}.`,
        recommendation: 'В консоли кластера откройте сеансы с ненулевым «Заблокировано СУБД/УБ» и найдите сеанс-виновник; повторяющиеся ожидания разбирайте по техжурналу (TLOCK/TTIMEOUT).' });
    }
    if (sm.long.length) {
      const top = sm.long[0];
      add({ id: 'srv.long_calls', category: 'srv_sessions', severity: 'info', impact: 'medium', title: `Долгие серверные вызовы прямо сейчас: ${sm.long.length}`,
        details: sm.long.slice(0, 5).map((x) => `${x.user || x.app} (${x.infobase}, ${x.host}): ${fmtMs(x.ms)}${x.dbms ? `, из них СУБД ${fmtMs(x.dbms)}` : ''}`).join('; '),
        recommendation: top.dbms > top.ms / 2 ? 'Основное время — запросы к СУБД: проверьте план запросов и статистику.' : 'Проверьте, что делает пользователь (отчёт, проведение, обмен) и при необходимости перенесите операцию в фоновое задание на ночь.' });
    }
    if (sm.background > 15) {
      add({ id: 'srv.bg_many', category: 'srv_sessions', severity: 'info', impact: 'medium', title: `Одновременно выполняется много фоновых заданий: ${sm.background}`,
        recommendation: 'Проверьте расписание регламентных заданий во всех базах кластера: обмены, полнотекстовый индекс и обновление агрегатов лучше разнести по времени.' });
    }
  }

  // память rphost
  if (rphost.length) {
    const max = Math.max(...rphost.map((p) => p.ws || 0));
    param('Сервер 1С', 'Рабочие процессы rphost', `${rphost.length} шт., всего ${fmtBytes(summary.memory.rphostBytes)}, максимум ${fmtBytes(max)}`);
    if (rmngr.length) param('Сервер 1С', 'Менеджеры кластера rmngr', `${rmngr.length} шт., ${fmtBytes(summary.memory.rmngrBytes)}`);
    if (totalMem && summary.memory.rphostBytes + summary.memory.sqlBytes > totalMem * 0.85) {
      add({ id: 'srv.mem_split', category: 'srv_host', severity: 'warning', impact: 'high', title: 'Сервер 1С и СУБД вместе занимают почти всю память',
        details: `rphost: ${fmtBytes(summary.memory.rphostBytes)}, СУБД: ${fmtBytes(summary.memory.sqlBytes)}, всего ОЗУ: ${fmtBytes(totalMem)}.`,
        recommendation: 'Разделите память явно: ограничьте СУБД (max server memory / shared_buffers), задайте «Безопасный расход памяти рабочих процессов» и «Критический объём памяти процессов» для рабочего сервера.' });
    }
  }

  // Defender
  const dbPaths = [];
  const recNeeded = [];
  if (defender && defender.realtime && (agents.length || mssqlSvc.length || pgSvc.length)) {
    for (const ms of d.mssql || []) for (const db of ms.databases || []) {
      for (const f of [db.dataFile, db.logFile]) if (f) { const dir = String(f).replace(/\\[^\\]+$/, ''); if (!dbPaths.includes(dir)) dbPaths.push(dir); }
    }
    for (const pg of d.postgres || []) if (pg.dataDir) dbPaths.push(pg.dataDir);
    const paths = [...exclPaths, ...dbPaths].filter((p) => !excluded(defender.paths, p));
    const pnames = [...SERVER_PROCESSES, ...(mssqlSvc.length ? ['sqlservr.exe'] : []), ...(pgSvc.length ? ['postgres.exe'] : [])]
      .filter((n) => !(defender.processes || []).some((x) => String(x).toLowerCase().endsWith(n)));
    if (paths.length || pnames.length > 1) {
      recNeeded.push(...paths);
      add({ id: 'srv.defender', category: 'srv_host', severity: 'warning', impact: 'high', title: 'Антивирус Microsoft Defender проверяет файлы сервера 1С и СУБД',
        details: (paths.length ? `Без исключения: ${paths.join('; ')}. ` : '') + (pnames.length ? `Процессы без исключения: ${pnames.join(', ')}.` : ''),
        recommendation: 'Сканирование на лету файлов баз данных, журналов транзакций и srvinfo заметно замедляет и сервер 1С, и СУБД. Добавьте каталоги и процессы в исключения.',
        fix: { action: 'defender_exclusions', params: { paths, processes: pnames }, admin: true, label: 'Добавить исключения' } });
    }
  }

  // ======================== MS SQL ========================
  for (const s of mssqlSvc) {
    if (s.state !== 'Running') {
      add({ id: `sql.stopped.${s.name}`, category: 'srv_mssql', severity: s.startMode === 'Auto' ? 'critical' : 'info', impact: 'high', title: `Служба MS SQL Server «${s.name}» не запущена`,
        details: `Состояние: ${s.state}, тип запуска: ${s.startMode}.`, recommendation: s.startMode === 'Auto' ? 'Запустите службу и проверьте журнал ошибок SQL Server (ERRORLOG).' : 'Если экземпляр не используется — всё в порядке.' });
    }
  }
  for (const ms of d.mssql || []) {
    const inst = ms.instance === '.' ? 'MSSQLSERVER' : ms.instance;
    if (ms.error) {
      add({ id: `sql.connect.${inst}`, category: 'srv_mssql', severity: 'info', impact: 'low', title: `Не удалось подключиться к SQL Server ${inst} — параметры СУБД не проверены`,
        details: ms.error, recommendation: 'Запустите 1С-Доктор от имени пользователя Windows с правами sysadmin на SQL Server (или добавьте свою учётную запись в sysadmin).' });
      continue;
    }
    const cfg = ms.config || {};
    const v = ms.version || {};
    param('MS SQL Server', inst, `${v.v || ''} ${v.e || ''} ${v.l || ''}`.trim());
    const maxMem = cfg['max server memory (MB)'];
    const maxdop = cfg['max degree of parallelism'];
    param('MS SQL Server', `${inst}: max server memory`, maxMem >= 2147483647 ? 'не ограничено' : `${maxMem} МБ`);
    param('MS SQL Server', `${inst}: MAXDOP / cost threshold`, `${maxdop} / ${cfg['cost threshold for parallelism']}`);
    param('MS SQL Server', `${inst}: файлов tempdb`, ms.tempdbFiles);
    if (ms.ple !== null && ms.ple !== undefined) param('MS SQL Server', `${inst}: Page life expectancy`, `${ms.ple} с`);
    if (mach.totalMemMB) {
      const reserveMB = Math.max(4096, Math.round(mach.totalMemMB * 0.1));
      const onecMB = runningAgents.length ? Math.max(4096, Math.round((summary.memory.rphostBytes + summary.memory.rmngrBytes) / MB * 1.3)) : 0;
      const rec = Math.max(2048, Math.floor((mach.totalMemMB - reserveMB - onecMB) / 512) * 512);
      if (maxMem >= 2147483647) {
        add({ id: `sql.maxmem.${inst}`, category: 'srv_mssql', severity: runningAgents.length ? 'critical' : 'warning', impact: 'high', title: `SQL Server ${inst}: не ограничен объём памяти (max server memory)`,
          details: `SQL Server займёт почти всю ОЗУ (${fmtBytes(totalMem)})${runningAgents.length ? ', и рабочим процессам 1С на этом же сервере придётся работать с файлом подкачки' : ''}.`,
          recommendation: `Установите max server memory ≈ ${rec} МБ (ОЗУ − ${reserveMB} МБ для Windows${onecMB ? ` − ${onecMB} МБ для сервера 1С` : ''}).`,
          fix: { action: 'mssql_config', params: { instance: ms.instance, op: 'sp_configure', name: 'max server memory (MB)', value: rec }, admin: false, label: `Установить ${rec} МБ`, confirm: `SQL Server сразу применит ограничение памяти ${rec} МБ без перезапуска службы. При уменьшении лимита часть кэша будет освобождена, и первые минуты запросы могут выполняться медленнее. Продолжить?` } });
      } else if (maxMem > mach.totalMemMB * 0.95) {
        add({ id: `sql.maxmem_high.${inst}`, category: 'srv_mssql', severity: 'warning', impact: 'medium', title: `SQL Server ${inst}: max server memory (${maxMem} МБ) больше доступной памяти`,
          recommendation: `Рекомендуется ≈ ${rec} МБ.`,
          fix: { action: 'mssql_config', params: { instance: ms.instance, op: 'sp_configure', name: 'max server memory (MB)', value: rec }, admin: false, label: `Установить ${rec} МБ`, confirm: `SQL Server сразу применит ограничение памяти ${rec} МБ без перезапуска службы. При уменьшении лимита часть кэша будет освобождена, и первые минуты запросы могут выполняться медленнее. Продолжить?` } });
      }
    }
    if (maxdop !== undefined && maxdop !== 1) {
      add({ id: `sql.maxdop.${inst}`, category: 'srv_mssql', severity: 'warning', impact: 'medium', title: `SQL Server ${inst}: параллелизм запросов (MAXDOP = ${maxdop})`,
        details: 'Запросы 1С короткие и многочисленные; параллельные планы приводят к ожиданиям CXPACKET и неравномерной загрузке процессора.',
        recommendation: 'Для баз 1С рекомендуется max degree of parallelism = 1.',
        fix: { action: 'mssql_config', params: { instance: ms.instance, op: 'sp_configure', name: 'max degree of parallelism', value: 1 }, admin: false, label: 'Установить MAXDOP = 1' } });
    }
    if (ms.tempdbFiles === 1 && (mach.logical || 0) >= 4) {
      add({ id: `sql.tempdb.${inst}`, category: 'srv_mssql', severity: 'info', impact: 'medium', title: `SQL Server ${inst}: tempdb состоит из одного файла данных`,
        recommendation: `Создайте ${Math.min(8, mach.logical)} файлов tempdb одинакового размера на быстром диске — 1С активно использует временные таблицы.` });
    }
    if (ms.ple !== null && ms.ple !== undefined && ms.ple < 300) {
      add({ id: `sql.ple.${inst}`, category: 'srv_mssql', severity: 'warning', impact: 'high', title: `SQL Server ${inst}: страницы держатся в кэше всего ${ms.ple} с (Page life expectancy)`,
        recommendation: 'СУБД не хватает памяти, данные постоянно перечитываются с диска. Увеличьте ОЗУ / max server memory или найдите запросы со сканированием больших таблиц.' });
    }
    if (ms.memModel) param('MS SQL Server', `${inst}: модель памяти`, ms.memModel === 'LOCK_PAGES' ? 'Lock Pages in Memory' : ms.memModel === 'LARGE_PAGES' ? 'Large Pages' : 'обычная (страницы могут выгружаться)');
    if (ms.memModel === 'CONVENTIONAL' && maxMem < 2147483647 && (mach.totalMemMB || 0) >= 16384) {
      add({ id: `sql.lpim.${inst}`, category: 'srv_mssql', severity: 'info', impact: 'medium', title: `SQL Server ${inst}: не включена блокировка страниц в памяти (Lock Pages in Memory)`,
        details: 'Без этого права Windows при нехватке памяти (копирование больших файлов, резервное копирование, рост rphost) может вытеснить буферный кэш SQL Server в файл подкачки — запросы 1С внезапно замедляются в разы. max server memory уже ограничен, поэтому включение безопасно.',
        recommendation: `Выдайте учётной записи службы (${ms.account || 'служба SQL'}) право «Блокировка страниц в памяти» (secpol.msc → Локальные политики → Назначение прав пользователя) и перезапустите службу SQL Server в нерабочее время.` });
    }
    if (ms.ifi === 'N') {
      add({ id: `sql.ifi.${inst}`, category: 'srv_mssql', severity: 'info', impact: 'low', title: `SQL Server ${inst}: мгновенная инициализация файлов выключена`,
        recommendation: `Выдайте учётной записи службы (${ms.account || 'служба SQL'}) право «Perform volume maintenance tasks» (secpol.msc) — рост файлов данных станет мгновенным.` });
    }
    const logHdd = [];
    for (const db of ms.databases || []) {
      const lastFull = daysAgo(db.lastFull, now);
      const lastLog = daysAgo(db.lastLog, now);
      summary.databases.push({ dbms: 'MS SQL', instance: inst, name: db.name, dataMB: db.dataMB, logMB: db.logMB, recovery: db.recovery, lastFullDays: lastFull, drive: db.dataDrive ? driveText(db.dataDrive) : '', logDrive: db.logDrive ? driveText(db.logDrive) : '' });
      const key = `${inst}.${db.name}`;
      if (db.autoShrink) {
        add({ id: `sql.shrink.${key}`, category: 'srv_mssql', severity: 'warning', impact: 'medium', title: `База ${db.name}: включено автосжатие (AUTO_SHRINK)`,
          recommendation: 'Автосжатие фрагментирует индексы и постоянно нагружает диск. Выключите его.',
          fix: { action: 'mssql_config', params: { instance: ms.instance, op: 'db_option', db: db.name, option: 'AUTO_SHRINK', value: 'OFF' }, admin: false, label: 'Выключить' } });
      }
      if (db.autoClose) {
        add({ id: `sql.close.${key}`, category: 'srv_mssql', severity: 'warning', impact: 'medium', title: `База ${db.name}: включено автозакрытие (AUTO_CLOSE)`,
          recommendation: 'Каждое первое подключение после простоя заново открывает базу и сбрасывает кэш планов. Выключите.',
          fix: { action: 'mssql_config', params: { instance: ms.instance, op: 'db_option', db: db.name, option: 'AUTO_CLOSE', value: 'OFF' }, admin: false, label: 'Выключить' } });
      }
      if (db.autoStats === false) {
        add({ id: `sql.stats.${key}`, category: 'srv_mssql', severity: 'warning', impact: 'medium', title: `База ${db.name}: выключено автообновление статистики`,
          recommendation: 'Без актуальной статистики оптимизатор строит плохие планы. Включите AUTO_UPDATE_STATISTICS или настройте регламентное обновление статистики.' });
      }
      if (db.dataDrive && db.dataDrive.media === 'HDD') {
        add({ id: `sql.hdd.${key}`, category: 'srv_mssql', severity: 'warning', impact: 'high', title: `Файлы базы ${db.name} лежат на ${slowWhere(db.dataDrive)}`,
          details: (db.dataFile || '') + (latencyText(db.dataDrive) ? `. Замер диска: ${latencyText(db.dataDrive)} (у SSD — меньше 1 мс).` : ''),
          recommendation: db.dataDrive.virtual ? vmSlowStorageRecommendation(hv, { db: true })
            : 'Перенесите файлы данных и журнала транзакций на SSD/NVMe — это самый заметный способ ускорить сервер СУБД: ALTER DATABASE [база] SET OFFLINE; скопируйте .mdf/.ldf; ALTER DATABASE [база] MODIFY FILE (NAME = логическое_имя, FILENAME = \'новый путь\'); ALTER DATABASE [база] SET ONLINE.' });
      }
      if (db.logDrive && db.logDrive.media === 'HDD' && !(db.dataDrive && db.dataDrive.media === 'HDD')) logHdd.push(db);
      if (db.recovery === 'FULL' && (lastLog === null || lastLog > 1) && db.logMB > Math.max(1024, db.dataMB * 0.5)) {
        add({ id: `sql.log.${key}`, category: 'srv_mssql', severity: 'warning', impact: 'medium', title: `База ${db.name}: журнал транзакций ${fmtBytes(db.logMB * MB)} (модель FULL без резервных копий журнала)`,
          details: `Данные: ${fmtBytes(db.dataMB * MB)}. Ожидание очистки журнала: ${db.logWait || '—'}.`,
          recommendation: 'Либо настройте регулярное резервное копирование журнала транзакций, либо переключите базу в модель SIMPLE и сожмите журнал один раз.' });
      }
      if (db.logPercentGrowth) {
        add({ id: `sql.growth.${key}`, category: 'srv_mssql', severity: 'info', impact: 'low', title: `База ${db.name}: журнал растёт в процентах`,
          recommendation: 'Задайте фиксированный шаг роста (например, 512 МБ) — процентный рост на больших журналах вызывает долгие паузы.' });
      }
      if (lastFull === null || lastFull > 7) {
        add({ id: `sql.backup.${key}`, category: 'srv_mssql', severity: 'warning', impact: 'low', title: `База ${db.name}: ${lastFull === null ? 'нет полных резервных копий средствами SQL Server' : `последняя полная копия ${lastFull} дн. назад`}`,
          recommendation: 'Не влияет на скорость, но критично для сохранности: настройте план обслуживания с ежедневной полной копией (если копии делаются другими средствами — игнорируйте).' });
      }
    }
    if (logHdd.length) {
      const letters = [...new Set(logHdd.map((db) => db.logDrive.letter + ':'))].join(', ');
      const vLog = logHdd.some((db) => db.logDrive.virtual);
      add({ id: `sql.loghdd.${inst}`, category: 'srv_mssql', severity: 'warning', impact: 'medium', title: `Журналы транзакций на ${vLog ? 'медленном виртуальном диске' : 'HDD'} (${letters}): ${logHdd.map((db) => db.name).join(', ')}`,
        details: logHdd.map((db) => db.logFile).filter(Boolean).join('; ') + (latencyText(logHdd[0].logDrive) ? `. Замер диска: ${latencyText(logHdd[0].logDrive)}.` : ''),
        recommendation: 'Каждая транзакция 1С ждёт записи в журнал. ' + (vLog ? vmSlowStorageRecommendation(hv, { db: true }) : 'Перенесите файлы .ldf на SSD — проведение документов и обмены ускорятся.') });
    }
  }

  // ======================== PostgreSQL ========================
  for (const pg of d.postgres || []) {
    const name = pg.service;
    const st = pg.settings || {};
    param('PostgreSQL', name, `${pg.version || ''}; ${pg.state}; ${pg.dataDir || ''} ${pg.drive ? driveText(pg.drive) : ''}`);
    if (pg.size && pg.size.bytes) {
      param('PostgreSQL', `${name}: размер баз`, fmtBytes(pg.size.bytes));
      summary.databases.push({ dbms: 'PostgreSQL', instance: name, name: '(все базы)', dataMB: Math.round(pg.size.bytes / MB), logMB: null, recovery: '', lastFullDays: null, drive: pg.drive ? driveText(pg.drive) : '' });
    }
    if (pg.state !== 'Running') {
      const svc = pgSvc.find((x) => x.name === name) || {};
      if (svc.startMode === 'Auto') {
        add({ id: `pg.stopped.${name}`, category: 'srv_pg', severity: 'critical', impact: 'high', title: `Служба PostgreSQL «${name}» не запущена`, recommendation: 'Запустите службу и проверьте журнал в каталоге log/pg_log.' });
      } else {
        // экземпляр не используется — советы по настройке не нужны
        add({ id: `pg.stopped.${name}`, category: 'srv_pg', severity: 'info', impact: 'low', title: `PostgreSQL «${name}» установлен, но не запущен (запуск: ${svc.startMode || 'вручную'})`,
          recommendation: 'Если этот экземпляр не используется для баз 1С — всё в порядке, настройки не проверялись.' });
        continue;
      }
    }
    if (pg.error) {
      add({ id: `pg.err.${name}`, category: 'srv_pg', severity: 'info', impact: 'low', title: `PostgreSQL «${name}»: каталог данных не прочитан`, details: pg.error, recommendation: 'Запустите проверку от имени администратора.' });
      continue;
    }
    const sb = pgBytes(st.shared_buffers || '128MB', 8192);
    const wm = pgBytes(st.work_mem || '4MB', 1024);
    const ecs = pgBytes(st.effective_cache_size || '4GB', 8192);
    const mlpt = num(st.max_locks_per_transaction || 64);
    for (const k of ['shared_buffers', 'work_mem', 'effective_cache_size', 'max_connections', 'max_locks_per_transaction', 'autovacuum', 'fsync', 'synchronous_commit', 'temp_buffers', 'random_page_cost']) {
      if (st[k] !== undefined) param('PostgreSQL', `${name}: ${k}`, st[k]);
    }
    if (totalMem && sb !== null && sb < totalMem * 0.1) {
      const rec = Math.max(1, Math.round(totalMem * (runningAgents.length ? 0.15 : 0.25) / GB));
      add({ id: `pg.sb.${name}`, category: 'srv_pg', severity: 'warning', impact: 'high', title: `PostgreSQL: shared_buffers всего ${fmtBytes(sb)} при ОЗУ ${fmtBytes(totalMem)}`,
        recommendation: `Для 1С рекомендуется shared_buffers ≈ ${rec} ГБ (15–25% ОЗУ) в postgresql.conf, затем перезапуск службы.` });
    }
    if (wm !== null && wm < 32 * MB) {
      add({ id: `pg.wm.${name}`, category: 'srv_pg', severity: 'info', impact: 'medium', title: `PostgreSQL: work_mem = ${fmtBytes(wm)}`,
        recommendation: 'Запросы 1С с сортировками и соединениями выгружаются во временные файлы. Для 1С обычно ставят 32–64 МБ (с учётом max_connections).' });
    }
    if (totalMem && ecs !== null && ecs < totalMem * 0.4) {
      add({ id: `pg.ecs.${name}`, category: 'srv_pg', severity: 'info', impact: 'low', title: `PostgreSQL: effective_cache_size = ${fmtBytes(ecs)} — меньше реального кэша`,
        recommendation: `Установите ≈ ${Math.round(totalMem * 0.5 / GB)} ГБ (половина ОЗУ), чтобы планировщик чаще выбирал индексы.` });
    }
    if (mlpt !== null && mlpt < 150) {
      add({ id: `pg.locks.${name}`, category: 'srv_pg', severity: 'info', impact: 'medium', title: `PostgreSQL: max_locks_per_transaction = ${mlpt}`,
        recommendation: 'Для баз 1С рекомендуется 256 и больше — иначе возможны ошибки «out of shared memory» при реструктуризации и обменах.' });
    }
    if (/^off$/i.test(st.autovacuum || '')) {
      add({ id: `pg.autovacuum.${name}`, category: 'srv_pg', severity: 'warning', impact: 'high', title: 'PostgreSQL: автоочистка (autovacuum) выключена',
        recommendation: 'Без autovacuum таблицы «пухнут», а статистика устаревает. Включите autovacuum = on.' });
    }
    if (/^off$/i.test(st.fsync || '')) {
      add({ id: `pg.fsync.${name}`, category: 'srv_pg', severity: 'warning', impact: 'low', title: 'PostgreSQL: fsync = off — риск потери базы при сбое питания',
        recommendation: 'Для ускорения записи безопаснее synchronous_commit = off, а fsync оставить включённым.' });
    }
    if (pg.drive && pg.drive.media === 'HDD') {
      add({ id: `pg.hdd.${name}`, category: 'srv_pg', severity: 'warning', impact: 'high', title: `Каталог данных PostgreSQL на ${slowWhere(pg.drive)}`,
        details: (pg.dataDir || '') + (latencyText(pg.drive) ? `. Замер диска: ${latencyText(pg.drive)}.` : ''),
        recommendation: pg.drive.virtual ? vmSlowStorageRecommendation(hv, { db: true })
          : 'Перенесите каталог данных на SSD/NVMe: остановите службу PostgreSQL, скопируйте каталог data, в параметрах службы (ключ -D) укажите новый путь и запустите службу.' });
    }
  }

  // ======================== ничего не найдено ========================
  if (!agents.length && !mssqlSvc.length && !pgSvc.length && !racClusters.length) {
    add({ id: 'srv.none', category: 'srv_onec', severity: 'info', impact: 'low', title: 'На этом компьютере не найден сервер 1С и СУБД',
      details: rac && rac.reach && !rac.reach.ok ? `Сервер администрирования ${rac.host}:${rac.port} недоступен.` : '',
      recommendation: 'Запустите 1С-Доктор на сервере 1С/СУБД, либо укажите адрес удалённого сервера администрирования (RAS) — тогда будут проверены кластер, рабочие процессы и сеансы.' });
  }
  if (agents.length && !findings.some((f) => f.category === 'srv_onec' && f.severity !== 'ok')) {
    add({ id: 'srv.onec_ok', category: 'srv_onec', severity: 'ok', title: 'Служба сервера 1С работает, явных проблем не найдено' });
  }
  if ((d.mssql || []).length && !findings.some((f) => f.category === 'srv_mssql' && f.severity !== 'ok')) {
    add({ id: 'sql.ok', category: 'srv_mssql', severity: 'ok', title: 'Основные настройки MS SQL Server соответствуют рекомендациям для 1С' });
  }
  if ((d.postgres || []).length && !findings.some((f) => f.category === 'srv_pg' && f.severity !== 'ok')) {
    add({ id: 'pg.ok', category: 'srv_pg', severity: 'ok', title: 'Основные настройки PostgreSQL соответствуют рекомендациям для 1С' });
  }

  findings.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || IMPACT_ORDER[a.impact] - IMPACT_ORDER[b.impact]);
  let score = 100;
  for (const f of findings) score *= 1 - (((PENALTY[f.severity] || {})[f.impact || 'low']) || 0);
  score = Math.max(0, Math.min(100, Math.round(score)));
  const grade = score >= 85 ? 'Отлично' : score >= 70 ? 'Хорошо' : score >= 50 ? 'Средне' : 'Плохо';
  const counts = { critical: 0, warning: 0, info: 0, ok: 0 };
  for (const f of findings) counts[f.severity]++;
  summary.sessionsTotal = allSessions;
  summary.found = !!(agents.length || mssqlSvc.length || pgSvc.length || racClusters.length);
  return { score, grade, counts, findings, params, categories: SERVER_CATEGORIES, summary, fixableCount: findings.filter((f) => f.fix && f.severity !== 'ok').length };
}

module.exports = { analyzeServer, parseRac, pgBytes, SERVER_CATEGORIES };
