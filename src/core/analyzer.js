'use strict';
/**
 * Анализатор: по собранным данным формирует список проблем, рекомендаций и
 * автоматических исправлений, а также итоговую оценку скорости запуска 1С.
 */
const { parseKeyValue, parseLogcfg, parseNethasp, compareVersions } = require('./parsers');
const { fmtBytes, fmtMs, fmtMB } = require('./format');
const { analyzeExtra } = require('./checks-extra');
const { analyzeTuning } = require('./checks-tuning');
const { normalizeCollect, hypervisorOf, mediaText, latencyText, steps } = require('./storage');
const { analyzeVm, vmSlowStorageRecommendation } = require('./checks-vm');

const GB = 1024 ** 3;
const MB = 1024 ** 2;
const HIGH_PERF = ['8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c', 'e9a42b02-d5df-448d-aa00-03f14749eb61'];
const OVERLAY_BEST = 'ded574b5-45a0-4f42-8737-46345c09c238';
const MIN_RECOMMENDED_PLATFORM = '8.3.22';
const ONEC_PROCESSES = ['1cv8.exe', '1cv8c.exe', '1cv8s.exe', '1cestart.exe'];

const CATEGORIES = {
  launch: 'Замер запуска',
  system: 'Система',
  disk: 'Диски',
  antivirus: 'Антивирус',
  platform: 'Платформа 1С',
  license: 'Лицензирование',
  cache: 'Кэш и временные файлы',
  infobase: 'Информационная база',
  network: 'Сеть',
};

const PENALTY = {
  critical: { high: 0.16, medium: 0.12, low: 0.08 },
  warning: { high: 0.08, medium: 0.05, low: 0.03 },
  info: { high: 0.02, medium: 0.015, low: 0.01 },
  ok: { high: 0, medium: 0, low: 0 },
};
const SEVERITY_ORDER = { critical: 0, warning: 1, info: 2, ok: 3 };
const IMPACT_ORDER = { high: 0, medium: 1, low: 2 };

function lower(s) { return String(s || '').toLowerCase(); }
function trimSlash(p) { return String(p || '').replace(/[\\/]+$/, ''); }

function expandEnv(p, paths) {
  const map = {
    appdata: paths.appData, localappdata: paths.localAppData, programdata: paths.programData,
    temp: paths.temp, tmp: paths.temp, programfiles: 'C:\\Program Files', 'programfiles(x86)': 'C:\\Program Files (x86)',
    systemdrive: 'C:', userprofile: paths.appData ? paths.appData.replace(/\\AppData\\Roaming$/i, '') : undefined,
  };
  return String(p || '').replace(/%([^%]+)%/g, (all, name) => map[lower(name)] || all);
}

/** Буква диска / сеть по пути */
function diskForPath(p, disks) {
  const s = String(p || '');
  if (/^\\\\/.test(s)) return { letter: null, type: 'network', remote: s.split('\\').slice(0, 4).join('\\') };
  const m = /^([A-Za-z]):/.exec(s);
  if (!m) return null;
  const L = m[1].toUpperCase();
  return (disks || []).find((x) => x.letter && x.letter.toUpperCase() === L) || { letter: L, media: 'Unspecified' };
}

function placeDiskText(pl) {
  const dk = pl.disk;
  if (!dk) return 'диск не определён';
  if (dk.type === 'network') return 'сетевой диск' + (dk.letter ? ` ${dk.letter}:` : '');
  return `диск ${dk.letter}: ${mediaText(dk)}`;
}

/** Список мест, важных для скорости запуска: Windows, платформа, кэш, настройки, TEMP */
function onecPlaces(c, d, selInstall, sysLetter) {
  const loc = c.locations || {};
  const out = [];
  const realOf = (path, list) => {
    const hit = (list || []).find((x) => x && lower(trimSlash(x.path)) === lower(trimSlash(path)));
    return (hit && hit.real) || path;
  };
  out.push({ key: 'windows', label: 'Windows', path: `${sysLetter}:\\Windows`, real: `${sysLetter}:\\Windows` });
  const installs = (d && d.installs) || [];
  const inst = selInstall || installs.slice().sort((a, b) => compareVersions(b.version, a.version))[0];
  if (inst && inst.path) out.push({ key: 'platform', label: 'Платформа 1С', path: inst.path, real: realOf(inst.path, loc.platform) });
  const caches = c.caches || [];
  const local = caches.find((x) => /\\local\\1c\\1cv8$/i.test(trimSlash(x.root)));
  const roaming = caches.find((x) => /\\roaming\\1c\\1cv8$/i.test(trimSlash(x.root)));
  const viaLoc = (entry, key) => {
    if (entry) return { path: entry.root, real: entry.real || entry.root };
    if (loc[key] && loc[key].path) return { path: loc[key].path + '\\1C\\1cv8', real: (loc[key].real || loc[key].path) + '\\1C\\1cv8' };
    return null;
  };
  const lc = viaLoc(local, 'localAppData');
  if (lc) out.push(Object.assign({ key: 'cache', label: 'Кэш конфигураций 1С' }, lc));
  const rc = viaLoc(roaming, 'appData');
  if (rc) out.push(Object.assign({ key: 'settings', label: 'Настройки и кэш пользователя 1С' }, rc));
  const tp = (c.temp && c.temp.path) ? { path: c.temp.path, real: c.temp.real || c.temp.path } : (loc.temp && loc.temp.path ? { path: loc.temp.path, real: loc.temp.real || loc.temp.path } : null);
  if (tp) out.push(Object.assign({ key: 'temp', label: 'Временные файлы (TEMP)' }, tp));
  return out;
}

/** Совет, что и как перенести на SSD */
function moveAdvice(hdd, ssdDisk) {
  const where = ssdDisk ? `на SSD-диск ${ssdDisk.letter}:` : 'на SSD';
  const tips = [];
  if (hdd.some((pl) => pl.key === 'platform')) tips.push(`переустановите платформу 1С ${where} (в установщике укажите папку, например ${ssdDisk ? ssdDisk.letter : 'D'}:\\1cv8)`);
  if (hdd.some((pl) => pl.key === 'cache' || pl.key === 'settings')) tips.push(`перенесите ${where} профиль пользователя (в нём находится кэш 1С)`);
  if (hdd.some((pl) => pl.key === 'temp')) tips.push(`перенесите ${where} папку TEMP (переменные среды TEMP и TMP)`);
  return (tips.length ? tips.join('; ') : `перенесите эти папки ${where}`) + '.';
}

/** Назначение сетевого порта, к которому обращалась 1С */
const PORT_ROLES = [
  [[1540, 1541], 'сервер 1С'], [[1545], 'сервер администрирования 1С (RAS)'], [{ from: 1560, to: 1691 }, 'рабочий процесс сервера 1С'],
  [[475], 'менеджер лицензий HASP (аппаратный ключ)'], [[80, 8080], 'веб-сервер (HTTP)'], [[443], 'веб-сервер / интернет (HTTPS)'],
  [[445, 139], 'общая папка (SMB)'], [[1433], 'Microsoft SQL Server'], [[5432], 'PostgreSQL'],
  [[389, 636, 3268], 'контроллер домена (LDAP)'], [[88], 'контроллер домена (Kerberos)'], [[53], 'DNS'], [[3128, 8888], 'прокси-сервер'],
];
function portRole(port) {
  for (const [r, name] of PORT_ROLES) {
    if (Array.isArray(r) ? r.includes(port) : port >= r.from && port <= r.to) return name;
  }
  return null;
}
function isLoopback(a) { return /^(127\.|::1$|::ffff:127\.)/.test(String(a || '')); }

/** Подробный разбор запуска: зависания окна, диалоги, сетевые соединения, частота CPU, серия замеров */
function analyzeLaunchDeep(m, st, c, selBase, add, param) {
  const secs = (ms) => fmtMs(ms);
  // ---- зависания окна
  if (m.hungMs >= 3000) {
    const periods = (m.hungPeriods || []).filter((h) => h.ms >= 1000).slice(0, 6)
      .map((h) => `с ${secs(h.rel)} — ${secs(h.ms)}${h.title ? ` («${h.title}»)` : ''}`).join('; ');
    add({ id: 'launch.hung', category: 'launch', severity: m.hungMs >= 10000 ? 'warning' : 'info', impact: m.hungMs >= 10000 ? 'high' : 'medium',
      title: `Окно 1С «не отвечало» ${secs(m.hungMs)} во время запуска`,
      details: `Интерфейс 1С был заблокирован длительной операцией${periods ? ': ' + periods : ''}. Обычно это ожидание ответа сервера, лицензии или сетевого ресурса либо тяжёлый код конфигурации при старте (обработчики «ПриНачалеРаботыСистемы»).`,
      recommendation: 'Сопоставьте время зависания с разделом «Сеть при запуске» ниже. Если сеть ни при чём — включите в замере технологический журнал, чтобы увидеть медленные вызовы.' });
  }
  if (m.hungMs > 0) param('Замер запуска', 'Окно «не отвечало»', secs(m.hungMs));

  // ---- окна и диалоги
  const wins = m.windows || [];
  if (wins.length) {
    param('Замер запуска', 'Окна 1С во время запуска', wins.slice(0, 12).map((w) => `«${w.title}» (с ${secs(w.firstRel)})`).join('; '));
    const special = [
      { re: /лиценз|license|ключ защиты|hasp/i, id: 'launch.dlg_license', title: 'Во время запуска появлялось окно о лицензии', rec: 'Проверьте доступность лицензий: сервер лицензий, ключ защиты или программную лицензию. Пока окно открыто, 1С ждёт и замер увеличивается.' },
      { re: /обновлени|update|реструктур/i, id: 'launch.dlg_update', title: 'Во время запуска выполнялось обновление', rec: 'Дождитесь завершения обновления конфигурации, информационной базы или платформы и повторите замер — это разовая задержка.' },
      { re: /ошибк|error|исключени|exception|не удалось|failed/i, id: 'launch.dlg_error', title: 'Во время запуска появлялось сообщение об ошибке', rec: 'Прочитайте текст ошибки при ручном запуске базы. Ошибки при старте часто вызывают повторные попытки и задержки.' },
    ];
    for (const sp of special) {
      const hit = wins.filter((w) => sp.re.test(w.title));
      if (hit.length) {
        add({ id: sp.id, category: 'launch', severity: 'warning', impact: 'medium', title: sp.title,
          details: hit.slice(0, 4).map((w) => `«${w.title}» — с ${secs(w.firstRel)}, видно ${secs(Math.max(0, w.lastRel - w.firstRel) + 1000)}`).join('; '),
          recommendation: sp.rec });
      }
    }
  }

  // ---- сетевые соединения процесса 1С
  const eps = (m.endpoints || []).filter((e) => !isLoopback(e.ra) || e.synMs > 0);
  if (m.endpoints) {
    const baseInfo = selBase && (c.bases || []).find((b) => (b.id && b.id === selBase.id) || (b.name && b.name === selBase.name));
    const baseAddrs = new Set(((baseInfo && baseInfo.addresses) || []).map(String));
    const label = (e) => {
      const role = portRole(e.rp);
      const own = baseAddrs.has(String(e.ra)) ? 'сервер выбранной базы' : null;
      return [own, role].filter(Boolean).join(', ') || 'порт ' + e.rp;
    };
    const fmtEp = (e) => `${e.ra}:${e.rp} — ${label(e)}`;
    param('Сеть при запуске', 'Соединений клиента 1С', String(eps.length));
    for (const e of eps.slice().sort((a, b) => a.firstRel - b.firstRel).slice(0, 15)) {
      const est = e.states.includes('Established');
      param('Сеть при запуске', fmtEp(e), `с ${secs(e.firstRel)}${e.synMs ? `, ожидание ответа ${secs(e.synMs)}` : ''}${est ? '' : ', соединение не установлено'}`);
    }
    const failed = eps.filter((e) => e.synMs >= 1500 && !e.states.includes('Established'));
    const slow = eps.filter((e) => e.synMs >= 1500 && e.states.includes('Established'));
    if (failed.length) {
      const total = failed.reduce((a, e) => a + e.synMs, 0);
      const hasp = failed.some((e) => e.rp === 475);
      add({ id: 'launch.conn_fail', category: 'launch', severity: 'warning', impact: 'high',
        title: `1С пыталась подключиться к недоступным адресам (ожидание ${secs(total)})`,
        details: failed.slice(0, 6).map((e) => `${fmtEp(e)}: нет ответа ${secs(e.synMs)}`).join('; ') + '. Каждая такая попытка задерживает запуск на время ожидания (обычно 2–21 с).',
        recommendation: hasp
          ? 'Если аппаратные ключи не используются — отключите их поиск (см. раздел «Лицензирование»); иначе укажите в nethasp.ini точный адрес сервера ключей.'
          : 'Проверьте, нужен ли этот адрес: удалите из списка баз устаревшие серверы, исправьте адрес сервера лицензий или веб-сервера, проверьте брандмауэр.' });
    }
    if (slow.length) {
      add({ id: 'launch.conn_slow', category: 'launch', severity: 'info', impact: 'medium',
        title: 'Медленная установка сетевых соединений при запуске',
        details: slow.slice(0, 6).map((e) => `${fmtEp(e)}: соединение установлено через ${secs(e.synMs)}`).join('; '),
        recommendation: 'Проверьте качество сети до этих адресов (потери пакетов, брандмауэр, VPN).' });
    }
  }

  // ---- частота процессора во время запуска
  if (st.cpuPerf && st.cpuPerf.samples >= 3) {
    param('Замер запуска', 'Производительность CPU (сред./мин., % от номинала)', `${st.cpuPerf.avg}% / ${st.cpuPerf.min}%`);
    if (st.cpuPerf.avg < 75) {
      const battery = c.power && c.power.onBattery;
      add({ id: 'launch.cpu_throttled', category: 'launch', severity: 'warning', impact: 'high',
        title: `Процессор работал на пониженной частоте во время запуска (${st.cpuPerf.avg}% от номинала)`,
        details: 'Во время запуска 1С процессор снижал частоту: экономичный план электропитания, перегрев или ограничение питания.' + (battery ? ' Ноутбук работал от батареи.' : ''),
        recommendation: c.os && c.os.isVirtual
          ? 'Включите план «Высокая производительность» в Windows этой ВМ и на хосте виртуализации, проверьте, что у ВМ нет ограничения процессора (Limit/«Резерв» в настройках ВМ) и что хост не перегружен другими ВМ.'
          : 'Включите план «Высокая производительность»' + (battery ? ', подключите зарядное устройство' : '') + ', проверьте охлаждение (пыль, термопаста) и настройки BIOS.' });
    }
  }

  // ---- серия замеров
  const runs = (m.runs || []).filter((r) => r.cleanMs !== null && r.cleanMs !== undefined && ['ready', 'manual', 'timeout'].includes(r.status));
  if (m.runs && m.runs.length > 1) {
    param('Замер запуска', 'Серия запусков', m.runs.map((r) => `${r.n}: ${r.cleanMs !== null && r.cleanMs !== undefined ? secs(r.cleanMs) : r.status}`).join('; ') + (m.runIndex ? ` (в результате — запуск ${m.runIndex}, медиана)` : ''));
  }
  if (runs.length >= 2) {
    const cold = runs[0];
    const warm = runs.slice(1).map((r) => r.cleanMs).sort((a, b) => a - b);
    const warmMed = warm[Math.floor((warm.length - 1) / 2)];
    param('Замер запуска', m.cleanStart ? 'Без кэша / с кэшем' : 'Холодный / тёплый запуск', `${secs(cold.cleanMs)} / ${secs(warmMed)}`);
    if (m.cleanStart) {
      const diff = cold.cleanMs - warmMed;
      if (diff >= 3000) {
        add({ id: 'launch.cache_rebuild', category: 'cache', severity: 'info', impact: diff >= 10000 ? 'high' : 'medium',
          title: `Без кэша конфигурации 1С запускается на ${secs(diff)} дольше`,
          details: `Первый запуск выполнен с очисткой кэша (/ClearCache): ${secs(cold.cleanMs)}, повторные с кэшем: ${secs(warmMed)}. Столько же пользователь ждёт каждый раз, когда кэш теряется: после очистки профиля, программ-«чистильщиков», при перемещаемом профиле или новом рабочем месте.`,
          recommendation: 'Не очищайте кэш 1С без необходимости (исключите %LOCALAPPDATA%\\1C и %APPDATA%\\1C из программ очистки и перемещаемого профиля), держите его на SSD. Если разница большая и в серверной базе — проверьте скорость сети до сервера: кэш загружается с сервера.' });
      } else {
        add({ id: 'launch.cache_ok', category: 'cache', severity: 'ok', title: `Кэш конфигурации почти не влияет на запуск (${secs(Math.max(0, diff))})` });
      }
    } else if (cold.cleanMs - warmMed >= 4000 && cold.cleanMs >= warmMed * 1.5) {
      add({ id: 'launch.cold_slow', category: 'launch', severity: 'warning', impact: 'medium',
        title: `Первый запуск на ${secs(cold.cleanMs - warmMed)} дольше повторных`,
        details: `Холодный запуск: ${secs(cold.cleanMs)}, повторные: ${secs(warmMed)}. При первом запуске файлы платформы и кэша читаются с диска и проверяются антивирусом, при повторных — берутся из памяти Windows. Большая разница указывает на медленный диск или проверку файлов антивирусом.`,
        recommendation: 'Перенесите платформу, кэш 1С и TEMP на SSD и добавьте каталоги 1С в исключения антивируса.' });
    } else if (warmMed > 15000 && cold.cleanMs < warmMed * 1.3) {
      add({ id: 'launch.warm_slow', category: 'launch', severity: 'info', impact: 'medium',
        title: `Повторные запуски почти так же медленны (${secs(warmMed)})`,
        details: 'Повторный запуск берёт файлы из памяти Windows, поэтому диск здесь не главная причина. Время уходит на процессор, сеть, сервер 1С, лицензии или код конфигурации при старте.',
        recommendation: 'Смотрите разделы «Сеть при запуске», «Лицензирование» и нагрузку на процессор; для точного ответа включите технологический журнал в замере.' });
    }
    if (warm.length >= 2) {
      const spread = warm[warm.length - 1] - warm[0];
      if (spread >= 3000 && spread / warmMed > 0.4) {
        add({ id: 'launch.unstable', category: 'launch', severity: 'info', impact: 'low',
          title: `Время запуска нестабильно: разброс ${secs(spread)}`,
          details: `Повторные запуски: ${warm.map(secs).join(', ')}. Нестабильность обычно вызывает фоновая нагрузка (обновления, антивирус, резервное копирование) или нестабильная сеть до сервера.`,
          recommendation: 'Повторите замер в спокойное время и посмотрите раздел «Сторонние процессы».' });
      }
    }
  }
}

/** Выводы по технологическому журналу, записанному во время замера */
function analyzeTechlog(m, add, param) {
  const tl = m.techlog;
  if (!tl) return;
  const G = 'Технологический журнал';
  if (tl.status === 'skipped_exists') { param(G, 'Состояние', 'не включался: журнал уже настроен для этой платформы'); return; }
  if (tl.status === 'unsupported') return;
  if (tl.status === 'failed' || !tl.summary) {
    add({ id: 'tl.failed', category: 'launch', severity: 'info', title: 'Технологический журнал не удалось включить',
      details: tl.error || '', recommendation: 'Запустите 1С-Доктор от имени администратора или подтвердите запрос контроля учётных записей.' });
    return;
  }
  const x = tl.summary;
  param(G, 'Записей', `${x.records} в ${x.files} файлах`);
  for (const [ev, v] of Object.entries(x.byEvent || {}).sort((a, b) => b[1].totalMs - a[1].totalMs).slice(0, 10)) param(G, `Событие ${ev}`, `${v.count} шт., суммарно ${fmtMs(v.totalMs)}, максимум ${fmtMs(v.maxMs)}`);
  if (!x.records) {
    add({ id: 'tl.empty', category: 'launch', severity: 'info', title: 'Технологический журнал не записал событий',
      details: 'Платформа не прочитала временную настройку журнала (например, используется другой каталог конфигурационных файлов в conf.cfg) или за время запуска не было медленных операций и ошибок.' });
    return;
  }
  const lic = x.license || {};
  const licBad = (lic.texts || []).some((t) => /не обнаружен|не найден|not found|ошибк|error/i.test(t));
  if (lic.maxMs >= 1000 || licBad) {
    add({ id: 'tl.license', category: 'license', severity: lic.maxMs >= 3000 ? 'warning' : 'info', impact: lic.maxMs >= 3000 ? 'high' : 'medium',
      title: `Получение лицензии при запуске: ${fmtMs(lic.totalMs)}`,
      details: (lic.texts || []).slice(0, 3).join('; ') || 'Платформа долго искала лицензию.',
      recommendation: 'Если используются программные лицензии — отключите поиск аппаратных ключей (UseHwLicenses=0); если сервер лицензий — укажите его адрес явно (nethasp.ini) и проверьте доступность.' });
  }
  const sc = x.serverCalls || {};
  if (sc.totalMs >= 2000) {
    const share = m.cleanMs ? sc.totalMs / m.cleanMs : 0;
    add({ id: 'tl.server_calls', category: 'launch', severity: share >= 0.3 ? 'warning' : 'info', impact: share >= 0.3 ? 'high' : 'medium',
      title: `Вызовы сервера при запуске: ${sc.count} шт., суммарно ${fmtMs(sc.totalMs)}${share ? ` (${Math.round(share * 100)}% времени запуска)` : ''}`,
      details: 'Самые долгие: ' + (x.slowCalls || []).slice(0, 5).map((c) => `${fmtMs(c.ms)} — ${c.where || c.event}`).join('; '),
      recommendation: 'Долгие вызовы выполняет код конфигурации при старте (обработчики «ПриНачалеРаботыСистемы», формы начальной страницы, обновление). Уберите тяжёлые формы с начальной страницы; если долгие вызовы в типовых модулях — проверьте производительность сервера 1С и СУБД или передайте список разработчику.' });
  }
  if (x.dbMs >= 2000) {
    add({ id: 'tl.slow_queries', category: 'launch', severity: 'warning', impact: 'medium',
      title: `Медленные запросы к базе при запуске: суммарно ${fmtMs(x.dbMs)}`,
      details: (x.slowQueries || []).slice(0, 4).map((q) => `${fmtMs(q.ms)} — ${q.where || q.event}${q.sql ? ': ' + q.sql : ''}`).join('; '),
      recommendation: 'Для файловой базы: тестирование и исправление (сжатие таблиц), перенос базы на SSD. Для серверной: обновление статистики и индексов в СУБД. Уберите со стартовой страницы списки с тяжёлыми отборами и сортировками.' });
  }
  if (x.exceptionCount) {
    add({ id: 'tl.exceptions', category: 'launch', severity: x.exceptionCount >= 5 ? 'warning' : 'info', impact: 'medium',
      title: `Ошибки (исключения) во время запуска: ${x.exceptionCount}`,
      details: (x.exceptions || []).slice(0, 5).map((e) => `${e.count > 1 ? e.count + '× ' : ''}${e.descr}`).join('; '),
      recommendation: 'Ошибки при старте часто сопровождаются повторными попытками и ожиданием (подключение к интернет-сервисам, недоступные пути, права). Устраните причины или отключите неиспользуемые интеграции.' });
  }
  if ((x.http || {}).totalMs >= 3000) {
    add({ id: 'tl.http', category: 'launch', severity: 'info', impact: 'medium', title: `HTTP-запросы во время запуска: ${fmtMs(x.http.totalMs)}`,
      details: `Запросов: ${x.http.count}.`, recommendation: 'Проверьте скорость веб-сервера публикации и прокси.' });
  }
}

/** Покрыт ли путь исключениями антивируса (префикс, поддержка * и %VAR%) */
function isPathExcluded(path, exclusions, paths) {
  const p = lower(trimSlash(path));
  for (const raw of exclusions || []) {
    const e = lower(trimSlash(expandEnv(raw, paths || {})));
    if (!e) continue;
    if (e.includes('*') || e.includes('?')) {
      const re = new RegExp('^' + e.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '(\\\\.*)?$');
      if (re.test(p)) return true;
      continue;
    }
    if (p === e || p.startsWith(e + '\\')) return true;
  }
  return false;
}

function isProcessExcluded(name, exclusions) {
  const n = lower(name);
  return (exclusions || []).some((e) => {
    const x = lower(e);
    return x === n || x.endsWith('\\' + n);
  });
}

function cfgValue(fileObj, key) {
  if (!fileObj || !fileObj.text) return undefined;
  const kv = parseKeyValue(fileObj.text);
  const v = kv[lower(key)];
  return Array.isArray(v) ? v[v.length - 1] : v;
}

function needsAdminForPath(p, paths) {
  const lp = lower(p);
  if (paths.appData && lp.startsWith(lower(paths.appData))) return false;
  if (paths.localAppData && lp.startsWith(lower(paths.localAppData))) return false;
  return true;
}

function analyze(input) {
  const d = input.discover || {};
  const c = input.collect || {};
  normalizeCollect(c);
  const isVm = !!(c.os && c.os.isVirtual);
  const hv = isVm ? hypervisorOf(c) : '';
  const m = input.measurement || null;
  const ctx = input.context || {};
  const bases = input.bases || [];
  const paths = d.paths || {};
  const installs = d.installs || [];
  const findings = [];
  const params = [];

  const add = (f) => findings.push(Object.assign({ severity: 'info', impact: 'low', fix: null, details: '', recommendation: '' }, f));
  const param = (group, name, value) => { if (value !== undefined && value !== null && value !== '') params.push({ group, name, value: String(value) }); };

  const selBase = ctx.base || null;
  const selInstall = ctx.install || null;
  const remote = selBase && (selBase.type !== 'file' || /^\\\\/.test(selBase.path || ''));

  // ======================== ЗАМЕР ЗАПУСКА ========================
  if (m) {
    const st = m.stats || {};
    param('Замер запуска', 'Результат', m.status);
    param('Замер запуска', 'Время до процесса', fmtMs(m.firstProcessMs));
    param('Замер запуска', 'Время до первого окна', fmtMs(m.firstWindowMs));
    param('Замер запуска', 'Время до готовности', fmtMs(m.readyMs));
    param('Замер запуска', 'Ожидание ввода пользователя', fmtMs(m.userWaitMs));
    param('Замер запуска', 'Чистое время запуска', fmtMs(m.cleanMs));
    if (st.cpu) param('Замер запуска', 'CPU системы (сред./макс.)', `${st.cpu.avg}% / ${st.cpu.max}%`);
    if (st.disk) param('Замер запуска', 'Загрузка диска (сред./макс.)', `${st.disk.busyAvg}% / ${st.disk.busyMax}%`);
    if (st.onec) {
      param('Замер запуска', 'CPU клиента 1С (сред./пик, % ядра)', `${st.onec.cpuCoreAvg}% / ${st.onec.cpuCorePeak}%`);
      param('Замер запуска', 'Пиковая память клиента 1С', fmtBytes(st.onec.peakWsBytes));
      param('Замер запуска', 'Прочитано клиентом 1С', fmtBytes(st.onec.ioReadBytes));
    }
    if (st.net) param('Замер запуска', 'Принято по сети', fmtBytes(st.net.rxBytes));
    if (st.mem) param('Замер запуска', 'Минимум свободной памяти', fmtMB(st.mem.freeMinMB));

    if (m.status === 'not_started') {
      add({ id: 'launch.not_started', category: 'launch', severity: 'critical', impact: 'high',
        title: 'Клиент 1С не запустился',
        details: 'Процесс 1С не появился в течение 30 секунд после команды запуска.',
        recommendation: 'Проверьте путь к платформе и доступность информационной базы. Попробуйте запустить базу вручную и посмотрите сообщение об ошибке.' });
    } else if (m.status === 'exited') {
      add({ id: 'launch.exited', category: 'launch', severity: 'critical', impact: 'high',
        title: 'Клиент 1С завершился во время запуска',
        details: 'Процесс 1С закрылся до того, как был готов к работе (ошибка подключения, блокировка базы, лицензия или закрытие окна пользователем).',
        recommendation: 'Запустите базу вручную и проверьте сообщение об ошибке. Для файловой базы убедитесь, что она не открыта монопольно (Конфигуратор).' });
    } else if (m.status === 'timeout') {
      add({ id: 'launch.timeout', category: 'launch', severity: 'critical', impact: 'high',
        title: `Запуск не завершился за ${fmtMs(m.readyMs)}`,
        details: 'Клиент 1С продолжал активную работу до истечения времени ожидания.',
        recommendation: 'Проверьте, не выполняется ли обновление конфигурации/базы при запуске, и устраните проблемы ниже.' });
    }

    if (m.cleanMs !== null && m.cleanMs !== undefined && ['ready', 'manual', 'timeout'].includes(m.status)) {
      const s = m.cleanMs / 1000;
      const base = { id: 'launch.time', category: 'launch', value: m.cleanMs };
      if (s <= 8) add(Object.assign(base, { severity: 'ok', title: `Быстрый запуск: ${fmtMs(m.cleanMs)}`, details: 'Время от команды запуска до готовности клиента к работе в норме.' }));
      else if (s <= 20) add(Object.assign(base, { severity: 'info', impact: 'low', title: `Время запуска: ${fmtMs(m.cleanMs)}`, details: 'Приемлемое время запуска, но его можно сократить.' }));
      else if (s <= 45) add(Object.assign(base, { severity: 'warning', impact: 'high', title: `Медленный запуск: ${fmtMs(m.cleanMs)}`, details: 'Время запуска заметно выше нормы (до 10–15 с для типовых конфигураций).', recommendation: 'Примените рекомендации ниже и повторите замер.' }));
      else add(Object.assign(base, { severity: 'critical', impact: 'high', title: `Очень медленный запуск: ${fmtMs(m.cleanMs)}`, details: 'Время запуска многократно превышает норму.', recommendation: 'Примените рекомендации ниже и повторите замер.' }));
    }

    if (m.firstWindowMs > 8000) {
      add({ id: 'launch.platform_start', category: 'launch', severity: 'warning', impact: 'high',
        title: `Долгий старт платформы: окно появилось через ${fmtMs(m.firstWindowMs)}`,
        details: 'На этом этапе загружаются библиотеки платформы и выполняется поиск лицензии. Типичные причины: проверка файлов антивирусом, медленный диск (HDD), поиск аппаратного ключа защиты в сети, платформа или база в сетевой папке.',
        recommendation: 'Добавьте каталоги 1С в исключения антивируса, отключите поиск аппаратных ключей (если используются программные лицензии), используйте SSD.' });
    }
    if (m.readyMs && m.firstWindowMs !== null) {
      const loadMs = m.readyMs - m.firstWindowMs - (m.userWaitMs || 0);
      if (loadMs > 15000) {
        add({ id: 'launch.config_load', category: 'launch', severity: 'warning', impact: 'high',
          title: `Долгая загрузка конфигурации: ${fmtMs(loadMs)}`,
          details: 'Время от появления окна до готовности к работе. Здесь загружается конфигурация (из кэша или из базы), выполняются обработчики «ПриНачалеРаботыСистемы», открываются формы начальной страницы.',
          recommendation: 'Очистите кэш клиента, проверьте настройки начальной страницы (уберите тяжёлые отчёты/списки), отключите лишние формы при старте. Если идёт обновление конфигурации — дождитесь его окончания и повторите замер.' });
      }
    }
    if (m.userWaitMs > 0) {
      add({ id: 'launch.user_wait', category: 'launch', severity: 'info',
        title: `Время ввода пароля (${fmtMs(m.userWaitMs)}) исключено из результата`,
        details: 'Чтобы замер был точнее, укажите пользователя и пароль в параметрах запуска.' });
    }
    if (st.cpu && st.cpu.avg > 85) {
      add({ id: 'launch.cpu_bottleneck', category: 'launch', severity: 'warning', impact: 'high',
        title: `Процессор загружен на ${st.cpu.avg}% во время запуска`,
        details: 'Процессор был узким местом во время старта 1С.',
        recommendation: 'Закройте ресурсоёмкие программы, проверьте план электропитания и автозагрузку. При постоянной нехватке — модернизация ПК.' });
    }
    const heavy = (st.topOthers || []).filter((o) => o.avg >= 8 && !o.av);
    if (heavy.length) {
      add({ id: 'launch.neighbors', category: 'launch', severity: heavy.some((o) => o.avg >= 20) ? 'warning' : 'info', impact: 'medium',
        title: 'Сторонние процессы нагружали процессор во время запуска',
        details: heavy.map((o) => `${o.name}: в среднем ${o.avg}% (пик ${o.peak}%)`).join('; '),
        recommendation: 'Закройте или перенесите на другое время эти программы (обновления, резервное копирование, индексирование).' });
    }
    if (st.antivirusCpuAvg >= 8) {
      const avs = (st.topOthers || []).filter((o) => o.av).map((o) => `${o.name} (${o.avg}%)`).join(', ');
      add({ id: 'launch.av_activity', category: 'launch', severity: st.antivirusCpuAvg >= 20 ? 'critical' : 'warning', impact: 'high',
        title: `Антивирус активно проверял файлы во время запуска (${st.antivirusCpuAvg}% CPU)`,
        details: `Процессы антивируса: ${avs || 'обнаружены'}. Антивирус проверяет каждую загружаемую библиотеку платформы и файлы кэша.`,
        recommendation: 'Добавьте каталоги платформы, кэша и информационных баз, а также процессы 1cv8.exe/1cv8c.exe в исключения антивируса (см. раздел «Антивирус»).' });
    }
    if (st.disk && (st.disk.busyAvg > 70 || st.disk.queueAvg > 2)) {
      add({ id: 'launch.disk_bottleneck', category: 'launch', severity: 'warning', impact: 'high',
        title: `Диск перегружен во время запуска (занят в среднем ${st.disk.busyAvg}%, очередь ${st.disk.queueAvg})`,
        details: 'Диск не успевал обслуживать запросы — это напрямую замедляет загрузку платформы и конфигурации.',
        recommendation: 'Используйте SSD для системы, платформы, кэша 1С и файловых баз; проверьте, не идёт ли в фоне резервное копирование или индексирование.' });
    }
    if (st.mem && st.mem.freeMinMB && st.mem.freeMinMB < 600) {
      add({ id: 'launch.low_memory', category: 'launch', severity: 'warning', impact: 'high',
        title: `Во время запуска свободной памяти оставалось ${fmtMB(st.mem.freeMinMB)}`,
        details: 'При нехватке памяти система активно использует файл подкачки.',
        recommendation: 'Закройте лишние программы или увеличьте объём оперативной памяти.' });
    }
    if (remote && st.net && st.net.rxBytes > 50 * MB) {
      add({ id: 'launch.net_download', category: 'launch', severity: 'info', impact: 'medium',
        title: `За время запуска по сети получено ${fmtBytes(st.net.rxBytes)}`,
        details: 'Большой объём трафика при запуске означает, что конфигурация загружалась с сервера (первый запуск, очищенный или неактуальный кэш, обновление конфигурации).',
        recommendation: 'Повторите замер: второй запуск должен использовать локальный кэш и пройти быстрее. Если объём не уменьшается — проверьте, не очищается ли кэш (перемещаемый профиль, политики очистки).' });
    }
    if (m.monitor === 'basic') {
      add({ id: 'launch.basic_monitor', category: 'launch', severity: 'info',
        title: 'Замер выполнен в упрощённом режиме мониторинга',
        details: 'Основной монитор (PowerShell/WMI) не запустился, поэтому данные о нагрузке на диск, сеть и активности антивируса во время запуска недоступны. Время этапов запуска измерено корректно.',
        recommendation: 'Проверьте, не блокирует ли антивирус или политика безопасности запуск PowerShell; при повреждённом WMI выполните от администратора: winmgmt /verifyrepository и lodctr /R.' });
    } else if (m.perfSource === 'proc') {
      add({ id: 'launch.no_wmi_perf', category: 'launch', severity: 'info',
        title: 'Счётчики производительности Windows не ответили во время замера',
        details: 'Загрузка процессора оценивалась по процессам; данных о диске и сети нет. Обычно это означает очень медленный или повреждённый WMI.',
        recommendation: 'Выполните от администратора: lodctr /R и winmgmt /resyncperf, затем перезагрузите компьютер и повторите замер.' });
    }
    if (ctx.preRunning && ctx.preRunning.length) {
      add({ id: 'launch.pre_running', category: 'launch', severity: 'info',
        title: 'Во время замера уже были запущены другие сеансы 1С',
        details: 'Часть библиотек платформы была загружена в память заранее, поэтому «холодный» запуск может быть медленнее измеренного.' });
    }

    analyzeLaunchDeep(m, st, c, selBase, add, param);
    analyzeTechlog(m, add, param);
  }

  // ======================== СИСТЕМА ========================
  const os = c.os || null;
  if (os) {
    param('Система', 'ОС', `${os.caption || ''} (сборка ${os.build || '?'}, ${os.arch || ''})`);
    param('Система', 'Компьютер', [os.manufacturer, os.model].filter(Boolean).join(' '));
    param('Система', 'Оперативная память', `${fmtMB(os.totalMemMB)} (свободно ${fmtMB(os.freeMemMB)})`);
    param('Система', 'Время работы без перезагрузки', `${os.uptimeHours} ч`);
    if (os.totalMemMB < 4096) {
      add({ id: 'system.ram_low', category: 'system', severity: 'critical', impact: 'high', title: `Мало оперативной памяти: ${fmtMB(os.totalMemMB)}`,
        details: 'Для современных конфигураций 1С (БП 3.0, ЗУП 3, УТ 11, ERP) рекомендуется не менее 8 ГБ.', recommendation: 'Увеличьте объём оперативной памяти до 8–16 ГБ.' });
    } else if (os.totalMemMB < 7800) {
      add({ id: 'system.ram_low', category: 'system', severity: 'warning', impact: 'medium', title: `Оперативной памяти ${fmtMB(os.totalMemMB)} — ниже рекомендуемого`,
        details: 'Для комфортной работы 1С вместе с браузером и офисными программами рекомендуется 8–16 ГБ.', recommendation: 'Рассмотрите увеличение памяти до 16 ГБ.' });
    } else {
      add({ id: 'system.ram_ok', category: 'system', severity: 'ok', title: `Оперативной памяти достаточно: ${fmtMB(os.totalMemMB)}` });
    }
    if (os.freeMemMB < 1024) {
      const top = (c.topMemory || []).slice(0, 5).map((p) => `${p.name} (${fmtMB(p.wsMB)})`).join(', ');
      add({ id: 'system.ram_free', category: 'system', severity: 'warning', impact: 'medium', title: `Свободно всего ${fmtMB(os.freeMemMB)} оперативной памяти`,
        details: top ? `Больше всего памяти занимают: ${top}.` : '', recommendation: 'Закройте неиспользуемые программы и вкладки браузера перед работой в 1С.' });
    }
    if (os.commitLimitMB && os.commitFreeMB !== undefined) {
      const used = 1 - os.commitFreeMB / os.commitLimitMB;
      if (used > 0.9) add({ id: 'system.commit', category: 'system', severity: 'warning', impact: 'medium', title: `Виртуальная память исчерпана на ${Math.round(used * 100)}%`,
        recommendation: 'Включите автоматический размер файла подкачки или увеличьте его, закройте лишние программы.' });
    }
    if (os.uptimeHours > 24 * 7) {
      add({ id: 'system.uptime', category: 'system', severity: 'info', impact: 'low', title: `Компьютер не перезагружался ${Math.round(os.uptimeHours / 24)} дн.`,
        details: 'Длительная работа без перезагрузки приводит к фрагментации памяти и накоплению «зависших» процессов.', recommendation: 'Перезагрузите компьютер.' });
    }
    const build = parseInt(os.build, 10);
    if (build && build < 10240) {
      add({ id: 'system.os_old', category: 'system', severity: 'warning', impact: 'medium', title: 'Устаревшая версия Windows',
        details: `${os.caption}. Новые версии платформы 1С оптимизированы под Windows 10/11 и могут не поддерживать старые ОС.`, recommendation: 'Обновите операционную систему до Windows 10/11.' });
    }
    if (Array.isArray(c.pagefile) && c.pagefile.length === 0 && !os.autoPagefile && os.totalMemMB < 16384) {
      add({ id: 'system.pagefile', category: 'system', severity: 'warning', impact: 'medium', title: 'Файл подкачки отключён',
        details: 'При нехватке оперативной памяти 1С может завершаться с ошибкой или работать медленно.', recommendation: 'Включите автоматический выбор размера файла подкачки (Система → Дополнительные параметры → Быстродействие → Виртуальная память).' });
    }
    if (c.startupItems > 20) {
      add({ id: 'system.startup', category: 'system', severity: 'info', title: `Много программ в автозагрузке: ${c.startupItems}`,
        recommendation: 'Отключите ненужные программы в Диспетчере задач → Автозагрузка.' });
    }
  }
  const cpu = c.cpu || null;
  if (cpu) {
    param('Система', 'Процессор', `${cpu.name} (${cpu.cores} ядер / ${cpu.logical} потоков, ${cpu.maxClockMHz} МГц)`);
    if (cpu.logical && cpu.logical < 4) {
      add({ id: 'system.cpu_cores', category: 'system', severity: 'warning', impact: 'medium', title: `Слабый процессор: ${cpu.logical} потока(ов)`,
        details: cpu.name, recommendation: 'Для работы 1С вместе с другими программами рекомендуется процессор не менее чем с 4 потоками.' });
    }
    const perf = cpu.performancePercent;
    if (perf && perf < 60) {
      add({ id: 'system.cpu_throttle', category: 'system', severity: 'info', impact: 'medium', title: `Процессор работает на ${perf}% от номинальной частоты`,
        details: isVm ? 'В виртуальной машине это значит, что хост снижает частоту (экономичный режим электропитания хоста) или ограничивает процессор ВМ.' : 'Частота снижена режимом энергосбережения или перегревом.',
        recommendation: isVm ? 'Включите «Высокую производительность» в Windows ВМ и на хосте (в BIOS хоста — режим Performance), снимите ограничение процессора в настройках ВМ.' : 'Включите план электропитания «Высокая производительность», проверьте систему охлаждения.' });
    }
  }

  // электропитание
  const pw = c.power || null;
  if (pw && pw.guid) {
    param('Система', 'План электропитания', `${pw.name || ''} ${pw.guid}`.trim());
    const isHigh = HIGH_PERF.includes(pw.guid) || pw.overlay === OVERLAY_BEST;
    if (!isHigh) {
      add({ id: 'system.power', category: 'system', severity: 'warning', impact: 'medium',
        title: `План электропитания «${pw.name || pw.guid}» — не максимальная производительность`,
        details: 'В сбалансированном и экономичном режимах процессор снижает частоту, что замедляет загрузку и работу 1С (особенно толстого клиента).' + (pw.onBattery ? ' Ноутбук сейчас работает от батареи.' : ''),
        recommendation: 'Включите план «Высокая производительность».',
        fix: { action: 'power_high', params: {}, admin: false, label: 'Включить «Высокую производительность»' } });
    } else {
      add({ id: 'system.power_ok', category: 'system', severity: 'ok', title: 'Включён режим высокой производительности' });
    }
  }

  // ======================== ДИСКИ ========================
  const disks = c.disks || [];
  const sysLetter = (c.systemDrive || 'C').toUpperCase();
  const sysDisk = disks.find((x) => x.letter && x.letter.toUpperCase() === sysLetter);
  for (const dk of disks) {
    if (dk.type === 'local' || dk.type === 'network') {
      const lat = dk.type === 'network' ? '' : latencyText(dk);
      param('Диски', `Диск ${dk.letter}:`, `${dk.type === 'network' ? 'сетевой ' + (dk.remote || '') : mediaText(dk) + (dk.bus ? ' / ' + dk.bus : '') + (dk.model ? ' / ' + dk.model : '') + (lat ? ` (${lat})` : '')}, свободно ${dk.freeGB} из ${dk.sizeGB} ГБ`);
    }
  }
  // Где физически лежат файлы, от которых зависит скорость запуска 1С
  // (с учётом перенесённых профилей, ссылок и перенаправленных папок).
  const places = onecPlaces(c, d, selInstall, sysLetter);
  for (const pl of places) {
    const dk = diskForPath(pl.real, disks);
    pl.disk = dk;
    pl.media = dk ? (dk.type === 'network' ? 'network' : dk.media || 'Unspecified') : 'Unspecified';
    const moved = pl.path && pl.real && lower(pl.path).slice(0, 2) !== lower(pl.real).slice(0, 2) ? ` (ссылка из ${pl.path})` : '';
    param('Диски', `Расположение: ${pl.label}`, `${pl.real}${moved} — ${placeDiskText(pl)}`);
  }
  const onec = places.filter((pl) => pl.key !== 'windows');
  const onecHdd = onec.filter((pl) => pl.media === 'HDD');
  const onecFast = onec.filter((pl) => pl.media === 'SSD');
  const ssdDisk = disks.find((x) => x.type === 'local' && x.media === 'SSD' && x.letter);
  const listPlaces = (arr) => arr.map((pl) => `${pl.label} — ${pl.real} (${placeDiskText(pl)})`).join('; ');
  const lat = (dk) => (latencyText(dk) ? ` Замер: ${latencyText(dk)}.` : '');
  if (sysDisk) {
    if (sysDisk.media === 'HDD' && sysDisk.virtual) {
      const parts = [`Виртуальный диск ${sysLetter}: отвечает со скоростью жёсткого диска.${lat(sysDisk)} У SSD задержка чтения 0,05–0,5 мс, у SSD через гипервизор — до 1 мс, у HDD — 6–15 мс. Значит, файл виртуального диска лежит на HDD (или RAID из HDD) либо хранилище хоста перегружено другими ВМ.`];
      if (onecHdd.length) parts.push(`На этом же медленном хранилище: ${listPlaces(onecHdd)}.`);
      if (onecFast.length) parts.push(`На быстром диске: ${listPlaces(onecFast)}.`);
      add({ id: 'disk.system_slow_vm', category: 'disk', severity: 'warning', impact: onecHdd.length ? 'high' : 'medium', title: `Системный диск ${sysLetter}: виртуальной машины работает медленно, как HDD`,
        details: parts.join(' '),
        recommendation: (ssdDisk && onecHdd.length ? `Быстро: ${moveAdvice(onecHdd, ssdDisk)}\nПравильно — перенести виртуальный диск на SSD хоста. ` : '') + vmSlowStorageRecommendation(hv) });
    } else if (sysDisk.media === 'HDD') {
      const parts = ['С системного диска при каждом запуске 1С читаются файлы Windows и системные библиотеки.' + lat(sysDisk)];
      if (onecHdd.length) parts.push(`На жёстком диске также находятся: ${listPlaces(onecHdd)}.`);
      if (onecFast.length) parts.push(`Уже на SSD: ${listPlaces(onecFast)}.`);
      parts.push('Запуск 1С с HDD обычно в 3–5 раз медленнее, чем с SSD.');
      add({ id: 'disk.system_hdd', category: 'disk', severity: 'warning', impact: onecHdd.length ? 'high' : 'medium', title: `Системный диск ${sysLetter}: — HDD (жёсткий диск)${sysDisk.mediaSource === 'probe' ? ', определено по скорости' : ''}`,
        details: parts.join(' '),
        recommendation: onecHdd.length
          ? `Установите SSD для системы и программ. Если это невозможно — ${moveAdvice(onecHdd, ssdDisk)}`
          : 'Файлы 1С уже вынесены на SSD — это правильно. Для дальнейшего ускорения перенесите на SSD систему (Windows).' });
    } else if (sysDisk.media === 'SSD') {
      add({ id: 'disk.system_ssd', category: 'disk', severity: 'ok', title: `Системный диск ${sysLetter}: — ${mediaText(sysDisk)}${latencyText(sysDisk) ? ` (${latencyText(sysDisk)})` : ''}` });
      if (sysDisk.slowSsd) {
        add({ id: 'disk.ssd_slow', category: 'disk', severity: 'warning', impact: 'medium', title: `SSD ${sysLetter}: отвечает медленно${sysDisk.probe && sysDisk.probe.read ? ` (чтение ${latencyText(sysDisk)})` : ''}`,
          details: `${sysDisk.model ? sysDisk.model + '. ' : ''}Для SSD нормальная задержка случайного чтения 0,05–0,5 мс. Частые причины: диск заполнен больше чем на 85%, перегрев, износ, дешёвая память без собственного кэша, старая прошивка, режим IDE вместо AHCI в BIOS.`,
          recommendation: steps([
            'Освободите на диске не меньше 15–20% места.',
            'Проверьте износ и температуру бесплатной программой CrystalDiskInfo (crystalmark.info): «Техсостояние» должно быть «Хорошо», температура — ниже 60 °C.',
            'Обновите прошивку SSD утилитой производителя (Samsung Magician, Crucial Storage Executive, Kingston SSD Manager, WD Dashboard).',
            'В BIOS/UEFI режим контроллера SATA должен быть AHCI (или NVMe), а не IDE/Legacy.',
            'Если после этого задержка не ниже 1 мс — замените накопитель.',
          ]) });
      }
    } else if (sysDisk.virtual && sysDisk.speed === 'medium') {
      add({ id: 'disk.system_vm_medium', category: 'disk', severity: 'info', impact: 'medium', title: `Системный диск ${sysLetter}: виртуальной машины — средняя скорость, медленнее локального SSD`,
        details: `${lat(sysDisk).trim()} Это быстрее HDD, но медленнее SSD (меньше 1 мс). Так бывает при сетевом хранилище (iSCSI, NFS, SMB, облачные диски Azure/AWS уровня «Стандартный»), «тонких» дисках, работе поверх снимков (контрольных точек) или перегрузке хоста другими ВМ.`,
        recommendation: vmSlowStorageRecommendation(hv) });
    }
  }
  const onecHddOther = sysDisk && sysDisk.media === 'HDD' ? [] : onecHdd;
  if (onecHddOther.length) {
    const letters = [...new Set(onecHddOther.map((pl) => pl.disk && pl.disk.letter).filter(Boolean))].map((l) => l + ':').join(', ');
    const virt = onecHddOther.some((pl) => pl.disk && pl.disk.virtual);
    if (virt) {
      add({ id: 'disk.onec_slow_vm', category: 'disk', severity: 'warning', impact: 'high', title: `Файлы 1С находятся на медленном виртуальном диске ${letters}`,
        details: `По замеру диск отвечает со скоростью HDD: ${listPlaces(onecHddOther)}.${onecHddOther[0].disk ? lat(onecHddOther[0].disk) : ''} 1С при запуске читает и записывает тысячи мелких файлов.`,
        recommendation: (ssdDisk ? `Быстро: ${moveAdvice(onecHddOther, ssdDisk)}\nПравильно — перенести виртуальный диск на SSD хоста. ` : '') + vmSlowStorageRecommendation(hv) });
    } else {
      add({ id: 'disk.onec_hdd', category: 'disk', severity: 'warning', impact: 'high', title: `Файлы 1С находятся на жёстком диске (HDD) ${letters}`,
        details: `На медленном механическом диске: ${listPlaces(onecHddOther)}. 1С при запуске читает и записывает тысячи мелких файлов — на HDD это в разы медленнее, чем на SSD.`,
        recommendation: moveAdvice(onecHddOther, ssdDisk) });
    }
  }
  const onecNet = onec.filter((pl) => pl.media === 'network' && pl.key !== 'platform');
  if (onecNet.length) {
    add({ id: 'disk.onec_network', category: 'disk', severity: 'warning', impact: 'medium', title: 'Папки 1С пользователя находятся на сетевом диске',
      details: `Перенаправленные папки или перемещаемый профиль: ${listPlaces(onecNet)}. Каждое обращение 1С к кэшу и настройкам идёт по сети.`,
      recommendation: 'Исключите %APPDATA%\\1C из перенаправления папок или перемещаемого профиля.' });
  }
  if (sysDisk) {
    const freePct = sysDisk.sizeGB ? sysDisk.freeGB / sysDisk.sizeGB : 1;
    if (sysDisk.freeGB < 5 || freePct < 0.08) {
      add({ id: 'disk.system_free', category: 'disk', severity: 'warning', impact: 'medium', title: `Мало места на системном диске: ${sysDisk.freeGB} ГБ`,
        details: 'При заполнении диска замедляется работа файловой системы и кэша 1С.', recommendation: 'Освободите место: очистите временные файлы, кэш 1С, удалите старые версии платформы.' });
    }
    if (sysDisk.health && /unhealthy|warning/i.test(sysDisk.health)) {
      add({ id: 'disk.health', category: 'disk', severity: 'critical', impact: 'high', title: `Состояние системного диска: ${sysDisk.health}`,
        recommendation: 'Срочно сделайте резервную копию данных и замените диск.' });
    }
  }

  // ======================== ВИРТУАЛЬНАЯ МАШИНА ========================
  if (isVm) {
    analyzeVm({ hv, vm: c.vm, cpuName: cpu && cpu.name, totalMemMB: os && os.totalMemMB, disks, server: false, category: 'system', group: 'Система', add, param });
  }

  // ======================== АНТИВИРУС ========================
  const av = c.antivirus || null;
  const localFileBases = bases.filter((b) => b.type === 'file' && b.path && !/^\\\\/.test(b.path));
  if (selBase && selBase.type === 'file' && selBase.path && !localFileBases.find((b) => lower(b.path) === lower(selBase.path))) localFileBases.push(selBase);
  const neededPaths = [];
  const pushPath = (p) => { if (p && !neededPaths.find((x) => lower(x) === lower(p))) neededPaths.push(trimSlash(p)); };
  for (const r of d.roots || []) pushPath(r.path);
  for (const i of installs) if (!(d.roots || []).find((r) => lower(i.path).startsWith(lower(r.path)))) pushPath(i.path);
  if (paths.appData) pushPath(paths.appData + '\\1C\\1cv8');
  if (paths.localAppData) pushPath(paths.localAppData + '\\1C\\1cv8');
  for (const b of localFileBases) pushPath(b.path);
  if (selBase && selBase.type === 'file' && /^\\\\/.test(selBase.path || '')) pushPath(selBase.path);

  if (av) {
    const def = av.defender;
    const third = (av.products || []).filter((p) => p.enabled && !/defender|защитник/i.test(p.name || ''));
    if (def) param('Антивирус', 'Защитник Windows (реальное время)', def.realtime ? 'включён' : 'выключен');
    for (const p of av.products || []) param('Антивирус', p.name, p.enabled ? 'активен' : 'неактивен');
    if (def && def.realtime) {
      if (def.exclusionsReadable) {
        const missingPaths = neededPaths.filter((p) => !isPathExcluded(p, def.exclusionPath, paths));
        const missingProcs = ONEC_PROCESSES.filter((p) => !isProcessExcluded(p, def.exclusionProcess));
        param('Антивирус', 'Исключения Защитника (пути)', (def.exclusionPath || []).length);
        if (missingPaths.length || missingProcs.length) {
          add({ id: 'av.defender_exclusions', category: 'antivirus', severity: 'warning', impact: 'high',
            title: 'Каталоги и процессы 1С не добавлены в исключения Защитника Windows',
            details: 'Не исключены: ' + [...missingPaths, ...missingProcs].join('; '),
            recommendation: 'Добавьте каталоги платформы, кэша 1С, файловых баз и процессы 1С в исключения. Это одна из самых эффективных мер ускорения запуска.',
            fix: { action: 'defender_exclusions', params: { paths: missingPaths, processes: missingProcs }, admin: true, label: 'Добавить исключения' } });
        } else {
          add({ id: 'av.defender_ok', category: 'antivirus', severity: 'ok', title: 'Каталоги 1С добавлены в исключения Защитника Windows' });
        }
      } else {
        add({ id: 'av.defender_exclusions', category: 'antivirus', severity: 'warning', impact: 'high',
          title: 'Защитник Windows проверяет файлы 1С (исключения не удалось прочитать без прав администратора)',
          details: 'Рекомендуемые исключения: ' + [...neededPaths, ...ONEC_PROCESSES].join('; '),
          recommendation: 'Добавьте каталоги платформы, кэша 1С, файловых баз и процессы 1С в исключения Защитника.',
          fix: { action: 'defender_exclusions', params: { paths: neededPaths, processes: ONEC_PROCESSES }, admin: true, label: 'Добавить исключения' } });
      }
    }
    if (third.length) {
      add({ id: 'av.third_party', category: 'antivirus', severity: 'warning', impact: 'high',
        title: `Установлен сторонний антивирус: ${third.map((p) => p.name).join(', ')}`,
        details: 'Добавьте в исключения (доверенная зона / исключения сканирования) следующие объекты: ' + [...neededPaths, ...ONEC_PROCESSES].join('; '),
        recommendation: 'Откройте настройки антивируса и добавьте перечисленные каталоги и процессы в исключения. Автоматически это сделать нельзя.' });
    }
  }

  // ======================== ПЛАТФОРМА ========================
  if (!installs.length) {
    add({ id: 'platform.none', category: 'platform', severity: 'critical', impact: 'high', title: 'Платформа 1С:Предприятие 8 не найдена',
      recommendation: 'Установите платформу 1С:Предприятие 8.3 или укажите путь вручную.' });
  } else {
    param('Платформа 1С', 'Установленные версии', installs.map((i) => `${i.version} (${i.arch})`).join(', '));
    if (selInstall) param('Платформа 1С', 'Выбранная версия', `${selInstall.version} ${selInstall.arch} — ${ctx.client === 'thick' ? 'толстый клиент' : 'тонкий клиент'}`);
    const newest = installs.slice().sort((a, b) => compareVersions(b.version, a.version))[0];
    const check = selInstall || newest;
    if (compareVersions(check.version, MIN_RECOMMENDED_PLATFORM) < 0) {
      add({ id: 'platform.old', category: 'platform', severity: 'warning', impact: 'medium', title: `Устаревшая версия платформы: ${check.version}`,
        details: 'В новых версиях платформы 8.3 существенно оптимизированы запуск клиента, работа кэша и сетевой обмен.',
        recommendation: `Обновите платформу до актуальной версии (не ниже ${MIN_RECOMMENDED_PLATFORM}), поддерживаемой вашей конфигурацией.` });
    }
    if (d.is64BitOS && check.arch === 'x86') {
      const has64 = installs.some((i) => i.arch === 'x64');
      add({ id: 'platform.x86', category: 'platform', severity: 'info', impact: 'medium', title: 'Используется 32-битная версия клиента 1С',
        details: '32-битный клиент ограничен ~2–4 ГБ памяти и медленнее работает с большими конфигурациями.',
        recommendation: has64 ? 'Выберите 64-битную версию платформы для запуска (в списке баз: «Разрядность» = 64 (x86_64)).' : 'Установите 64-битную версию платформы.' });
    }
    if (installs.length > 6) {
      add({ id: 'platform.many', category: 'platform', severity: 'info', title: `Установлено ${installs.length} версий платформы`,
        recommendation: 'Удалите неиспользуемые версии через «Программы и компоненты» — это освободит место и упростит выбор версии 1CEStart.' });
    }
    if (ctx.client === 'thick' && selBase) {
      add({ id: 'platform.thick', category: 'platform', severity: 'info', impact: 'medium', title: 'Запуск выполняется в толстом клиенте',
        details: 'Толстый клиент загружает и компилирует всю конфигурацию на стороне клиента.',
        recommendation: 'Если конфигурация работает на управляемых формах (БП 3.0, ЗУП 3, УТ 11, ERP и др.) — используйте тонкий клиент: он запускается быстрее и потребляет меньше памяти.' });
    }
  }

  // технологический журнал
  const tlFiles = [];
  for (const f of d.logcfg || []) {
    const parsed = parseLogcfg(f.text || '');
    if (parsed.enabled) tlFiles.push({ file: f.path, parsed });
  }
  if (tlFiles.length) {
    const dirs = c.techLogDirs || [];
    const total = dirs.reduce((a, x) => a + (x.bytes || 0), 0);
    add({ id: 'platform.techlog', category: 'platform', severity: total > GB ? 'critical' : 'warning', impact: 'high',
      title: 'Включён технологический журнал 1С',
      details: `Файлы настроек: ${tlFiles.map((x) => x.file).join('; ')}. Технологический журнал пишет на диск каждое событие платформы и сильно замедляет работу.` + (total ? ` Объём журналов: ${fmtBytes(total)}.` : ''),
      recommendation: 'Если журнал не нужен для расследования проблем — отключите его (файл logcfg.xml будет переименован, его можно вернуть).',
      fix: { action: 'disable_techlog', params: { files: tlFiles.map((x) => x.file) }, admin: tlFiles.some((x) => needsAdminForPath(x.file, paths)), label: 'Отключить техжурнал', needs1CClosed: false } });
    param('Платформа 1С', 'Технологический журнал', 'включён');
  } else {
    add({ id: 'platform.techlog_ok', category: 'platform', severity: 'ok', title: 'Технологический журнал отключён' });
    param('Платформа 1С', 'Технологический журнал', 'отключён');
  }

  // 1CEStart: общие списки баз
  for (const l of d.infobaseLists || []) {
    if (l.kind === 'common' && l.missing) {
      add({ id: 'platform.common_list_missing', category: 'platform', severity: 'warning', impact: 'high', title: 'Недоступен общий список информационных баз',
        details: `Файл ${l.path} указан в 1cestart.cfg (CommonInfoBases), но недоступен. Окно запуска 1С ждёт таймаут при каждом открытии.`,
        recommendation: 'Восстановите доступ к файлу или удалите строку CommonInfoBases из 1cestart.cfg.' });
    }
  }
  param('Платформа 1С', 'Информационных баз в списке', bases.length);

  // ======================== ЛИЦЕНЗИРОВАНИЕ ========================
  const lic = d.licenses || {};
  const instsForLic = selInstall ? [selInstall] : installs;
  if (installs.length) {
    const hwOff = instsForLic.every((i) => {
      const root = (d.roots || []).find((r) => lower(r.path) === lower(i.root));
      const v = cfgValue(i.confCfg, 'UseHwLicenses');
      const vr = root ? cfgValue(root.confCfg, 'UseHwLicenses') : undefined;
      return v === '0' || (v === undefined && vr === '0');
    });
    const nethasp = selInstall && selInstall.nethasp ? parseNethasp(selInstall.nethasp.text || '') : null;
    param('Лицензирование', 'Программные лицензии (*.lic)', (lic.softwareFiles || []).length);
    param('Лицензирование', 'Драйвер HASP (hasplms)', lic.hasplmsInstalled ? (lic.hasplmsRunning ? 'установлен, запущен' : 'установлен, остановлен') : 'не установлен');
    param('Лицензирование', 'Поиск аппаратных ключей (UseHwLicenses)', hwOff ? 'отключён' : 'включён');
    if (!hwOff) {
      const confFiles = installs.map((i) => i.bin + '\\conf\\conf.cfg');
      const fix = { action: 'set_conf', params: { files: confFiles, key: 'UseHwLicenses', value: '0' }, admin: confFiles.some((f) => needsAdminForPath(f, paths)),
        label: 'Отключить поиск ключей', confirm: 'Отключать поиск аппаратных ключей можно только если вы используете ПРОГРАММНЫЕ лицензии (или лицензии сервера 1С). Если у вас USB-ключ HASP — не применяйте это исправление. Продолжить?' };
      if ((lic.softwareFiles || []).length && !lic.hasplmsInstalled) {
        add({ id: 'license.hw_search', category: 'license', severity: 'warning', impact: 'high', title: 'Платформа ищет аппаратные ключи защиты, хотя используются программные лицензии',
          details: `Найдено программных лицензий: ${(lic.softwareFiles || []).length}, драйвер HASP не установлен. При каждом запуске платформа опрашивает локальные и сетевые ключи HASP — это может добавлять от нескольких секунд до минуты.`,
          recommendation: 'Установите параметр UseHwLicenses=0 в conf.cfg платформы.', fix });
      } else if (!lic.hasplmsInstalled) {
        add({ id: 'license.hw_search', category: 'license', severity: 'info', impact: 'medium', title: 'Включён поиск аппаратных ключей защиты HASP',
          details: 'Драйвер HASP не установлен. Если вы используете программные лицензии или лицензии сервера 1С, поиск ключей лишь замедляет запуск.',
          recommendation: 'Если аппаратные ключи не используются — установите UseHwLicenses=0 в conf.cfg.', fix });
      } else {
        add({ id: 'license.hasp', category: 'license', severity: 'info', title: 'Используется драйвер аппаратных ключей HASP',
          details: 'Убедитесь, что в nethasp.ini указан адрес сервера ключей (NH_SERVER_ADDR) и отключён широковещательный поиск (NH_USE_BROADCAST=Disabled).' });
      }
    } else {
      add({ id: 'license.hw_off', category: 'license', severity: 'ok', title: 'Поиск аппаратных ключей отключён (UseHwLicenses=0)' });
    }
    if (nethasp && !hwOff) {
      if (!nethasp.serverAddr) {
        add({ id: 'license.nethasp_addr', category: 'license', severity: 'warning', impact: 'high', title: 'nethasp.ini: не указан адрес сервера ключей',
          details: `Файл ${selInstall.nethasp.path}. Без NH_SERVER_ADDR платформа ищет сетевой ключ широковещательными запросами — это может занимать 10–60 секунд.`,
          recommendation: 'В секции [NH_TCPIP] укажите NH_SERVER_ADDR = <IP сервера ключей> и NH_USE_BROADCAST = Disabled.' });
      } else if (!nethasp.broadcastDisabled) {
        add({ id: 'license.nethasp_bcast', category: 'license', severity: 'info', impact: 'medium', title: 'nethasp.ini: широковещательный поиск ключей не отключён',
          recommendation: 'Добавьте NH_USE_BROADCAST = Disabled в секцию [NH_TCPIP].' });
      }
    }
  }

  // ======================== КЭШ ========================
  const caches = c.caches || [];
  const allDirs = [];
  for (const cr of caches) for (const x of cr.dirs || []) allDirs.push(x);
  const totalCache = allDirs.reduce((a, x) => a + (x.bytes || 0), 0);
  param('Кэш 1С', 'Каталоги кэша', caches.map((x) => x.root).join('; '));
  param('Кэш 1С', 'Общий объём кэша', `${fmtBytes(totalCache)} (${allDirs.length} каталог(ов))`);
  if (caches.length) {
    const known = new Set(bases.map((b) => b.id).filter(Boolean));
    const orphans = allDirs.filter((x) => known.size && !known.has(x.id));
    const orphanBytes = orphans.reduce((a, x) => a + (x.bytes || 0), 0);
    const selDirs = selBase && selBase.id ? allDirs.filter((x) => x.id === selBase.id) : [];
    const selBytes = selDirs.reduce((a, x) => a + (x.bytes || 0), 0);
    if (selBase && selBase.id) param('Кэш 1С', 'Кэш выбранной базы', fmtBytes(selBytes));

    if (totalCache > 3 * GB) {
      add({ id: 'cache.total', category: 'cache', severity: 'warning', impact: 'medium', title: `Кэш 1С занимает ${fmtBytes(totalCache)}`,
        details: 'Разросшийся или повреждённый кэш замедляет запуск и может вызывать ошибки. Первый запуск после очистки будет дольше — конфигурация загрузится заново.',
        recommendation: 'Очистите кэш 1С (закройте все окна 1С перед очисткой).',
        fix: { action: 'clear_cache', params: {}, admin: false, needs1CClosed: true, label: 'Очистить весь кэш' } });
    } else if (selBytes > 1.5 * GB) {
      add({ id: 'cache.base', category: 'cache', severity: 'warning', impact: 'medium', title: `Кэш выбранной базы занимает ${fmtBytes(selBytes)}`,
        recommendation: 'Очистите кэш этой базы.', fix: { action: 'clear_cache', params: { ids: [selBase.id] }, admin: false, needs1CClosed: true, label: 'Очистить кэш базы' } });
    }
    if (orphans.length && orphanBytes > 30 * MB) {
      add({ id: 'cache.orphans', category: 'cache', severity: 'info', impact: 'low', title: `Найдено ${orphans.length} каталог(ов) кэша удалённых баз (${fmtBytes(orphanBytes)})`,
        details: 'Эти каталоги относятся к базам, которых больше нет в списке. Они только занимают место.',
        recommendation: 'Удалите кэш отсутствующих баз.',
        fix: { action: 'clear_cache', params: { ids: orphans.map((x) => x.id) }, admin: false, needs1CClosed: true, label: 'Удалить лишний кэш' } });
    }
    if (totalCache <= 3 * GB && !(selBytes > 1.5 * GB)) add({ id: 'cache.ok', category: 'cache', severity: 'ok', title: `Размер кэша 1С в норме (${fmtBytes(totalCache)})` });
  }
  const tmp = c.temp || null;
  if (tmp && tmp.exists !== false) {
    param('Кэш 1С', 'Временная папка TEMP', `${fmtBytes(tmp.bytes)}, ${tmp.files} файлов`);
    if (tmp.bytes > 2 * GB || tmp.files > 60000) {
      add({ id: 'cache.temp', category: 'cache', severity: 'warning', impact: 'medium', title: `Временная папка переполнена: ${fmtBytes(tmp.bytes)}, ${tmp.files} файлов`,
        details: '1С активно использует %TEMP% при запуске и работе; большое количество файлов замедляет операции с ним.',
        recommendation: 'Удалите временные файлы старше суток.', fix: { action: 'clean_temp', params: { olderThanHours: 24 }, admin: false, label: 'Очистить TEMP' } });
    } else if (tmp.bytes > 500 * MB) {
      add({ id: 'cache.temp', category: 'cache', severity: 'info', title: `Временная папка занимает ${fmtBytes(tmp.bytes)}`,
        recommendation: 'Удалите временные файлы старше суток.', fix: { action: 'clean_temp', params: { olderThanHours: 24 }, admin: false, label: 'Очистить TEMP' } });
    }
  }

  // ======================== ИНФОРМАЦИОННАЯ БАЗА ========================
  const cbases = c.bases || [];
  const info = selBase ? cbases.find((b) => (selBase.id && b.id === selBase.id) || (b.name === selBase.name && b.type === selBase.type)) : null;
  const adapters = ((c.network || {}).adapters || []).filter((a) => !a.virtual);
  const wired = adapters.filter((a) => !a.wireless);
  const wifi = adapters.filter((a) => a.wireless);
  for (const a of adapters) param('Сеть', a.name, `${a.desc}, ${a.speedBps ? Math.round(a.speedBps / 1e6) + ' Мбит/с' : '?'}${a.wireless ? ' (Wi-Fi)' : ''}`);

  if (selBase) {
    param('Информационная база', 'Имя', selBase.name);
    param('Информационная база', 'Тип', { file: 'файловая', server: 'клиент-серверная', web: 'веб-публикация' }[selBase.type] || selBase.type);
    param('Информационная база', 'Подключение', selBase.type === 'file' ? selBase.path : selBase.type === 'server' ? `${selBase.server}\\${selBase.ref}` : selBase.url);
  }
  if (info && info.type === 'file') {
    if (!info.exists) {
      add({ id: 'ib.missing', category: 'infobase', severity: 'critical', impact: 'high', title: 'Каталог информационной базы недоступен', details: info.path,
        recommendation: 'Проверьте путь к базе и доступ к сетевой папке.' });
    } else {
      if (info.cdSize) param('Информационная база', 'Размер файла 1Cv8.1CD', fmtBytes(info.cdSize));
      if (info.log && info.log.exists) param('Информационная база', 'Журнал регистрации', `${fmtBytes(info.log.bytes)}, ${info.log.files} файлов`);
      const network = info.unc || (info.drive && info.drive.type === 'network');
      if (network) {
        add({ id: 'ib.network_share', category: 'infobase', severity: 'warning', impact: 'high', title: 'Файловая база открывается из сетевой папки',
          details: 'Файловый режим по сети (SMB) — самый медленный вариант работы: каждое обращение к данным передаётся по сети с блокировками.' + (info.listMs ? ` Время чтения каталога: ${fmtMs(info.listMs)}.` : ''),
          recommendation: 'Для одного пользователя — перенесите базу на локальный SSD. Для нескольких — опубликуйте базу на веб-сервере или перейдите на клиент-серверный вариант (сервер 1С + PostgreSQL/MS SQL).' });
        if (wifi.length && !wired.length) {
          add({ id: 'net.wifi_file', category: 'network', severity: 'critical', impact: 'high', title: 'Файловая база по сети через Wi-Fi',
            details: 'Работа с файловой базой через беспроводную сеть очень медленная и грозит повреждением базы при обрывах связи.', recommendation: 'Подключите компьютер кабелем (1 Гбит/с).' });
        }
      } else if (info.drive && info.drive.media === 'HDD' && info.drive.virtual) {
        add({ id: 'ib.slow_vm', category: 'infobase', severity: 'warning', impact: 'high', title: `База находится на медленном виртуальном диске ${info.letter}: (скорость HDD)`,
          details: `Файловая СУБД 1С выполняет множество случайных операций чтения и записи.${latencyText(info.drive) ? ` Замер диска: ${latencyText(info.drive)} (у SSD — меньше 1 мс).` : ''}`,
          recommendation: vmSlowStorageRecommendation(hv, { db: true }) });
      } else if (info.drive && info.drive.media === 'HDD') {
        add({ id: 'ib.hdd', category: 'infobase', severity: 'warning', impact: 'high', title: `База находится на жёстком диске (HDD) ${info.letter}:`,
          details: 'Файловая СУБД 1С выполняет множество случайных операций чтения — на HDD это в разы медленнее, чем на SSD.' + (latencyText(info.drive) ? ` Замер: ${latencyText(info.drive)}.` : ''), recommendation: 'Перенесите каталог базы на SSD: скопируйте папку базы (когда в ней никто не работает) и в списке баз 1С измените путь («Изменить» → «Каталог информационной базы»).' });
      } else if (info.drive && info.drive.media === 'SSD') {
        add({ id: 'ib.ssd', category: 'infobase', severity: 'ok', title: `База расположена на ${info.drive.virtual ? 'быстром виртуальном диске' : 'SSD'} (${info.letter}:)${latencyText(info.drive) ? ` — ${latencyText(info.drive)}` : ''}` });
      }
      if (info.cdSize > 10 * GB) {
        add({ id: 'ib.size', category: 'infobase', severity: 'warning', impact: 'medium', title: `Большой размер файловой базы: ${fmtBytes(info.cdSize)}`,
          details: 'Файловый вариант рассчитан на небольшие базы. При большом объёме растёт время запуска и блокировок.',
          recommendation: 'Выполните «Тестирование и исправление» со сжатием таблиц (Конфигуратор → Администрирование) и рассмотрите переход на клиент-серверный вариант.' });
      } else if (info.cdSize > 3 * GB) {
        add({ id: 'ib.size', category: 'infobase', severity: 'info', impact: 'low', title: `Размер файловой базы: ${fmtBytes(info.cdSize)}`,
          recommendation: 'Периодически выполняйте «Тестирование и исправление» со сжатием таблиц — это уменьшает файл и ускоряет работу.' });
      }
      if (info.log && info.log.bytes > GB) {
        add({ id: 'ib.eventlog', category: 'infobase', severity: 'warning', impact: 'medium', title: `Журнал регистрации базы занимает ${fmtBytes(info.log.bytes)}`,
          details: 'Большой журнал регистрации (1Cv8Log) замедляет запись событий, в том числе при запуске.',
          recommendation: 'Сократите журнал регистрации: Конфигуратор → Администрирование → Журнал регистрации → Сократить, или настройте разделение журнала по периодам.' });
      }
      if (info.drive && info.drive.sizeGB && info.drive.freeGB / info.drive.sizeGB < 0.1) {
        add({ id: 'ib.disk_free', category: 'infobase', severity: 'warning', impact: 'medium', title: `Мало свободного места на диске с базой: ${info.drive.freeGB} ГБ`,
          recommendation: 'Освободите место на диске — файловой базе нужен запас для временных файлов и роста.' });
      }
    }
  } else if (info && info.type === 'server') {
    param('Сеть', 'Сервер 1С', `${info.host}:${info.port}`);
    if (info.dnsMs !== undefined) param('Сеть', 'Разрешение имени (DNS)', fmtMs(info.dnsMs));
    if (info.ping) param('Сеть', 'Ping до сервера', info.ping.avg !== undefined ? `${info.ping.avg} мс, потери ${info.ping.lost}/${info.ping.sent}` : `нет ответа (${info.ping.lost}/${info.ping.sent})`);
    const tcpOk = (info.tcp || []).filter((x) => x.ok);
    if (tcpOk.length) param('Сеть', `TCP-подключение к порту ${info.port}`, fmtMs(tcpOk.reduce((a, x) => a + x.ms, 0) / tcpOk.length));
    if (info.dnsError) {
      add({ id: 'net.dns_fail', category: 'network', severity: 'critical', impact: 'high', title: `Не удаётся разрешить имя сервера «${info.host}»`, details: info.dnsError,
        recommendation: 'Проверьте DNS или добавьте запись о сервере в файл hosts (C:\\Windows\\System32\\drivers\\etc\\hosts).' });
    } else if (info.dnsMs > 300) {
      add({ id: 'net.dns_slow', category: 'network', severity: 'warning', impact: 'medium', title: `Медленное разрешение имени сервера: ${fmtMs(info.dnsMs)}`,
        details: 'Платформа многократно обращается к серверу по имени при подключении.', recommendation: `Добавьте строку «<IP> ${info.host}» в файл hosts или исправьте настройки DNS.` });
    }
    if (!info.dnsError && !tcpOk.length) {
      add({ id: 'net.tcp_fail', category: 'network', severity: 'critical', impact: 'high', title: `Нет TCP-соединения с сервером 1С ${info.host}:${info.port}`,
        recommendation: 'Проверьте, запущен ли агент сервера 1С и открыт ли порт в брандмауэре (1540, 1541, 1560–1591).' });
    } else if (tcpOk.length) {
      const tcpAvg = tcpOk.reduce((a, x) => a + x.ms, 0) / tcpOk.length;
      if (tcpAvg > 50) add({ id: 'net.tcp_slow', category: 'network', severity: 'warning', impact: 'high', title: `Медленное соединение с сервером 1С: ${fmtMs(tcpAvg)}`,
        recommendation: 'Для работы по медленным каналам используйте веб-публикацию или удалённый рабочий стол (RDP).' });
    }
    if (info.ping && info.ping.avg !== undefined) {
      if (info.ping.avg > 20) add({ id: 'net.latency', category: 'network', severity: 'warning', impact: 'high', title: `Высокая задержка до сервера: ${info.ping.avg} мс`,
        details: 'Клиент-серверный обмен 1С очень чувствителен к задержкам: при запуске выполняются тысячи обращений к серверу.',
        recommendation: 'Для удалённых офисов используйте RDP/терминальный доступ или веб-клиент. В локальной сети задержка должна быть < 1–2 мс.' });
      else if (info.ping.avg > 5) add({ id: 'net.latency', category: 'network', severity: 'info', impact: 'medium', title: `Задержка до сервера ${info.ping.avg} мс`,
        recommendation: 'В локальной сети задержка должна быть < 1–2 мс. Проверьте сетевое оборудование и подключение.' });
      else add({ id: 'net.latency_ok', category: 'network', severity: 'ok', title: `Задержка до сервера в норме (${info.ping.avg} мс)` });
      if (info.ping.lost > 0) add({ id: 'net.loss', category: 'network', severity: 'warning', impact: 'high', title: `Потери пакетов до сервера: ${info.ping.lost} из ${info.ping.sent}`,
        recommendation: 'Проверьте кабель, коммутатор и сетевую карту.' });
    }
    if (!info.isLocal && wifi.length && !wired.length) {
      add({ id: 'net.wifi', category: 'network', severity: 'warning', impact: 'high', title: 'Подключение к серверу 1С через Wi-Fi',
        recommendation: 'Подключите компьютер к сети кабелем — Wi-Fi даёт нестабильную задержку и потери пакетов.' });
    }
    if (!info.isLocal && wired.length && wired.every((a) => a.speedBps && a.speedBps < 1e9)) {
      add({ id: 'net.speed', category: 'network', severity: 'info', impact: 'medium', title: `Скорость сетевого подключения ${Math.round(wired[0].speedBps / 1e6)} Мбит/с`,
        recommendation: 'Для работы с 1С рекомендуется подключение 1 Гбит/с.' });
    }
  } else if (info && info.type === 'web') {
    const ok = (info.tcp || []).some((x) => x.ok);
    if (!ok) add({ id: 'net.web_fail', category: 'network', severity: 'critical', impact: 'high', title: `Веб-сервер ${info.host} недоступен`, recommendation: 'Проверьте адрес публикации и доступность веб-сервера.' });
  }

  // прочие файловые базы — сводка
  for (const b of cbases) {
    if (info && b === info) continue;
    if (b.type === 'file' && b.exists && b.cdSize) param('Другие базы', b.name, `${fmtBytes(b.cdSize)} — ${b.path}`);
  }

  // ======================== ДОПОЛНИТЕЛЬНЫЕ ПРОВЕРКИ ========================
  analyzeExtra({ c, d, selBase, selInstall, bases, add, param });
  analyzeTuning({ c, d, selBase, bases, add, param });

  // ======================== ИТОГ ========================
  findings.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || IMPACT_ORDER[a.impact] - IMPACT_ORDER[b.impact]);
  // каждая проблема «съедает» долю оставшейся оценки — много мелких проблем не обнуляют результат
  let score = 100;
  for (const f of findings) score *= 1 - (((PENALTY[f.severity] || {})[f.impact || 'low']) || 0);
  if (m && m.cleanMs) score *= Math.max(0.6, 1 - Math.max(0, m.cleanMs / 1000 - 10) * 0.012);
  score = Math.max(0, Math.min(100, Math.round(score)));
  const grade = score >= 85 ? 'Отлично' : score >= 70 ? 'Хорошо' : score >= 50 ? 'Средне' : 'Плохо';
  const counts = { critical: 0, warning: 0, info: 0, ok: 0 };
  for (const f of findings) counts[f.severity]++;
  const fixable = findings.filter((f) => f.fix && f.severity !== 'ok');
  return { score, grade, counts, findings, params, fixableCount: fixable.length, categories: CATEGORIES };
}

module.exports = { analyze, isPathExcluded, isProcessExcluded, CATEGORIES };
