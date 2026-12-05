'use strict';
/**
 * Дополнительные проверки (v1.1): принтер, прокси/WPAD, время, сетевые папки, SMB,
 * версия сервера 1С, журналы Windows, SMART/TRIM, модули памяти, сеансы RDP,
 * контролируемый доступ к папкам, параметры базы в списке ibases.v8i.
 */
const { fmtMs, fmtMB } = require('./format');

const DISK_EVENT_TEXT = {
  7: 'повреждённый блок (bad block)', 11: 'ошибка контроллера', 51: 'ошибка при подкачке страниц', 55: 'повреждение файловой системы NTFS',
  129: 'сброс устройства (зависание диска/контроллера)', 153: 'повтор операции ввода-вывода', 157: 'диск неожиданно отключён',
};

function fmtOffset(ms) {
  const a = Math.abs(ms);
  const sign = ms > 0 ? 'отстаёт' : 'спешит';
  if (a < 60000) return `${sign} на ${(a / 1000).toFixed(1).replace('.', ',')} с`;
  return `${sign} на ${Math.round(a / 60000)} мин`;
}


/** Правило области индексирования Windows Search («file:///C:\Users\*\AppData\*») → RegExp */
function ruleRegex(url) {
  const m = /^file:\/\/\/(.+)$/i.exec(String(url || ''));
  if (!m) return null;
  let p = m[1].replace(/\//g, '\\').toLowerCase();
  if (p.endsWith('\\*')) p = p.slice(0, -2); else if (p.endsWith('*')) p = p.slice(0, -1);
  p = p.replace(/\\+$/, '');
  const re = p.split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^\\\\]+');
  return { re: new RegExp('^' + re + '(\\\\|$)'), weight: p.replace(/\*/g, '').length };
}

/** Индексируется ли каталог: побеждает самое конкретное правило, пользовательские правила важнее стандартных */
function isIndexed(path, rules) {
  const lp = String(path || '').toLowerCase().replace(/\//g, '\\').replace(/\\+$/, '');
  let best = null;
  for (const r of rules || []) {
    const rx = ruleRegex(r.url);
    if (!rx || !rx.re.test(lp)) continue;
    const w = rx.weight + (r.kind === 'WorkingSetRules' ? 0.5 : 0);
    if (!best || w > best.w) best = { w, include: !!r.include, url: r.url };
  }
  return best ? best : { include: false, url: null };
}

const SLOW_MITIGATIONS = /^(StrictHandle|SystemCall|DynamicCode|BinarySignature|ImageLoad|Payload|ChildProcess|UserShadowStack|Heap\.TerminateOnError)/;

function analyzeExtra({ c, d, selBase, selInstall, bases, add, param }) {
  const remoteFile = selBase && selBase.type === 'file' && /^\\\\/.test(selBase.path || '');
  const anyNetFile = remoteFile || (bases || []).some((b) => b.type === 'file' && /^\\\\/.test(b.path || ''));

  // ---------------- принтер по умолчанию
  const pr = c.printers;
  if (pr) {
    const df = pr.default;
    param('Система', 'Принтеров установлено', `${pr.count} (список получен за ${fmtMs(pr.listMs)})`);
    if (df) {
      param('Система', 'Принтер по умолчанию', `${df.name}${df.network ? ' (сетевой)' : ''}${df.target ? ` → ${df.target}:${df.targetPort} ${df.reach && df.reach.ok ? 'доступен' : 'НЕ доступен'}` : ''}`);
      const unreachable = df.reach && df.reach.ok === false;
      if (unreachable || df.offline) {
        add({ id: 'sys.printer_unavailable', category: 'system', severity: 'warning', impact: 'high',
          title: `Принтер по умолчанию недоступен: ${df.name}`,
          details: (df.offline ? 'Принтер переведён в автономный режим. ' : `Устройство ${df.target}:${df.targetPort} не отвечает. `) +
            '1С и Windows обращаются к принтеру по умолчанию при открытии отчётов, печатных форм и некоторых окон; если принтер недоступен, каждое обращение ждёт ответа — от нескольких до десятков секунд.',
          recommendation: 'Назначьте принтером по умолчанию доступный принтер или «Microsoft Print to PDF», удалите неиспользуемые сетевые принтеры.' });
      }
    }
    if (pr.listMs > 3000) {
      add({ id: 'sys.printers_slow', category: 'system', severity: 'info', impact: 'medium',
        title: `Список принтеров формируется ${fmtMs(pr.listMs)}`,
        details: 'Служба печати отвечает медленно — это замедляет открытие печатных форм и настроек печати в 1С.',
        recommendation: 'Удалите недоступные сетевые принтеры, перезапустите службу «Диспетчер печати», обновите драйверы принтеров.' });
    }
  }

  // ---------------- прокси и WPAD
  const px = c.proxy;
  if (px) {
    const parts = [];
    if (px.enabled) parts.push(`прокси ${px.server}`);
    if (px.autoConfigUrl) parts.push(`скрипт ${px.autoConfigUrl}`);
    if (px.autoDetect) parts.push('автоопределение (WPAD)');
    if (px.winhttp && !px.winhttp.direct) parts.push(`WinHTTP: ${px.winhttp.proxy}`);
    param('Сеть', 'Прокси-сервер', parts.length ? parts.join('; ') : 'не используется');
    if (px.enabled && px.serverReach && !px.serverReach.ok) {
      add({ id: 'net.proxy_unreachable', category: 'network', severity: 'warning', impact: 'high',
        title: `Прокси-сервер ${px.server} недоступен`,
        details: 'Веб-клиент 1С, подключение к базам по HTTP, обновления, Интернет-поддержка и проверка лицензий отправляются через прокси и ждут ответа.',
        recommendation: 'Исправьте адрес прокси в «Свойствах браузера → Подключения → Настройка сети» или отключите его, если прокси больше не используется.' });
    }
    if (px.autoConfigUrl && px.pacReach && !px.pacReach.ok) {
      add({ id: 'net.pac_unreachable', category: 'network', severity: 'warning', impact: 'medium',
        title: 'Сценарий автонастройки прокси недоступен',
        details: `Адрес ${px.autoConfigUrl} не отвечает; каждое HTTP-подключение сначала ждёт загрузки сценария.`,
        recommendation: 'Исправьте или уберите адрес сценария автонастройки в «Свойствах браузера → Подключения → Настройка сети».' });
    }
    if (px.autoDetect && px.wpad && !px.wpad.found) {
      const slow = px.wpad.ms >= 1500;
      add({ id: 'net.wpad', category: 'network', severity: slow ? 'warning' : 'info', impact: slow ? 'medium' : 'low',
        title: slow ? `Автоопределение прокси (WPAD) задерживает подключения на ${fmtMs(px.wpad.ms)}` : 'Включено автоматическое определение прокси (WPAD), но прокси в сети нет',
        details: 'Перед HTTP-подключением Windows ищет в сети сервер настроек прокси «wpad». Если его нет, поиск добавляет задержку к подключениям веб-клиента 1С, Интернет-поддержки и баз, опубликованных на веб-сервере.',
        recommendation: 'Снимите флажок «Автоматическое определение параметров» в «Свойствах браузера → Подключения → Настройка сети».' });
    }
  }

  // ---------------- время
  const tm = c.time;
  if (tm) {
    const ok = (tm.checks || []).find((x) => x.ok);
    if (ok) {
      param('Система', 'Точность часов', `${fmtOffset(ok.offsetMs)} относительно ${ok.server}`);
      const a = Math.abs(ok.offsetMs);
      if (a >= 120000) {
        add({ id: 'sys.time_skew', category: 'system', severity: a >= 300000 ? 'critical' : 'warning', impact: 'high',
          title: `Часы компьютера ${fmtOffset(ok.offsetMs)} (по ${ok.server})`,
          details: 'При расхождении времени больше 5 минут перестаёт работать доменная авторизация (Kerberos): вход в 1С по учётной записи Windows замедляется или не работает, возможны ошибки лицензирования и сертификатов при подключении к сервису 1С.',
          recommendation: 'Включите синхронизацию времени: «Параметры → Время и язык → Синхронизировать сейчас» или от администратора: w32tm /resync.' });
      } else if (a >= 30000) {
        add({ id: 'sys.time_skew', category: 'system', severity: 'info', impact: 'low',
          title: `Часы компьютера ${fmtOffset(ok.offsetMs)}`, recommendation: 'Проверьте синхронизацию времени (служба «Служба времени Windows»).' });
      }
    } else if ((tm.checks || []).length) {
      param('Система', 'Точность часов', 'не удалось проверить (серверы времени не ответили)');
    }
    if (tm.service && !/running/i.test(tm.service) && tm.domain) {
      add({ id: 'sys.time_service', category: 'system', severity: 'info', impact: 'low', title: 'Служба времени Windows не запущена',
        recommendation: 'Запустите службу «Служба времени Windows» (W32Time) и установите тип запуска «Автоматически».' });
    }
  }

  // ---------------- сетевые диски и папки
  const nf = c.netFolders;
  if (nf) {
    const bad = (nf.mapped || []).filter((m) => (m.reach && m.reach.ok === false) || /unavailable|disconnected/i.test(m.status || ''));
    if ((nf.mapped || []).length) param('Сеть', 'Сетевые диски', nf.mapped.map((m) => `${m.letter}: ${m.remote}${bad.includes(m) ? ' (недоступен)' : ''}`).join('; '));
    if (bad.length) {
      const baseOnBad = selBase && selBase.type === 'file' && bad.some((m) => String(selBase.path || '').toUpperCase().startsWith(m.letter + ':'));
      add({ id: 'net.mapped_unavailable', category: 'network', severity: baseOnBad ? 'critical' : 'warning', impact: baseOnBad ? 'high' : 'medium',
        title: `Недоступные сетевые диски: ${bad.map((m) => m.letter + ':').join(', ')}`,
        details: `${bad.map((m) => `${m.letter}: → ${m.remote}`).join('; ')}. Проводник, окна выбора файлов (в том числе в 1С) и некоторые программы ждут ответа от отключённых дисков — десятки секунд.` + (baseOnBad ? ' Выбранная информационная база находится на таком диске.' : ''),
        recommendation: 'Отключите неиспользуемые сетевые диски (Проводник → «Отключить сетевой диск») или восстановите доступ к серверу.' });
    }
    const uncBad = (nf.unc || []).filter((u) => u.reach && u.reach.ok === false);
    const uncSlow = (nf.unc || []).filter((u) => u.reach && u.reach.ok && u.reach.ms > 60);
    if (uncBad.length) {
      add({ id: 'net.unc_unavailable', category: 'network', severity: 'warning', impact: 'high',
        title: '1С обращается к недоступной сетевой папке',
        details: uncBad.slice(0, 6).map((u) => `${u.path} (${u.source}) — сервер ${u.server} не отвечает`).join('; ') + '. При запуске 1CEStart и платформа читают эти пути и ждут ответа сервера.',
        recommendation: 'Удалите устаревшие базы и общие списки из списка баз (1CEStart → «Настройка»), исправьте пути или восстановите доступ к серверу.' });
    }
    if (uncSlow.length) {
      add({ id: 'net.unc_slow', category: 'network', severity: 'info', impact: 'medium', title: 'Медленный ответ сетевых папок 1С',
        details: uncSlow.slice(0, 6).map((u) => `${u.server}: ${fmtMs(u.reach.ms)} (${u.source})`).join('; '),
        recommendation: 'Проверьте сеть до файлового сервера (Wi-Fi, VPN, перегруженный коммутатор).' });
    }
  }

  // ---------------- SMB и автономные файлы (важно для файловых баз в сетевой папке)
  const smb = c.smb;
  if (smb && anyNetFile) {
    param('Сеть', 'Клиент SMB', [smb.requireSigning ? 'обязательная подпись' : 'подпись по запросу', smb.smb1Client ? 'SMB1 включён' : null, smb.offlineFiles && smb.offlineFiles.enabled ? 'автономные файлы включены' : null].filter(Boolean).join(', '));
    if (smb.offlineFiles && smb.offlineFiles.enabled && smb.offlineFiles.active) {
      add({ id: 'net.offline_files', category: 'network', severity: 'warning', impact: 'medium', title: 'Включены автономные файлы Windows',
        details: 'Автономные файлы кэшируют и синхронизируют содержимое сетевых папок. Для файловой базы 1С это лишняя работа при каждом обращении и риск конфликтов.',
        recommendation: 'Отключите автономные файлы (Панель управления → Центр синхронизации → Автономные файлы) или исключите папку с базой из синхронизации.' });
    }
    if (smb.requireSigning) {
      add({ id: 'net.smb_signing', category: 'network', severity: 'info', impact: 'medium', title: 'Включена обязательная подпись SMB',
        details: 'Подпись каждого пакета SMB снижает скорость работы с файловой базой в сетевой папке (заметно на старом оборудовании). Это настройка безопасности — менять её стоит только по согласованию с администратором.',
        recommendation: 'Лучшее решение — перевести базу на сервер 1С или опубликовать через веб-сервер; либо разместить файловую базу локально на SSD.' });
    }
    if (smb.smb1Client) {
      add({ id: 'net.smb1', category: 'network', severity: 'info', impact: 'low', title: 'Включён устаревший протокол SMB1',
        details: 'SMB1 медленнее и небезопаснее SMB2/3. Если файловый сервер поддерживает только SMB1 — работа с базой будет медленной.',
        recommendation: 'Обновите файловый сервер или NAS до поддержки SMB2/3 и отключите SMB1.' });
    }
  }

  // ---------------- версия сервера 1С
  const sv = c.serverVersion;
  if (sv && selBase && selBase.type === 'server') {
    if (sv.version) {
      param('Платформа 1С', 'Версия сервера 1С', `${sv.version} (${sv.host})`);
      if (selInstall && selInstall.version && selInstall.version !== sv.version) {
        add({ id: 'platform.server_mismatch', category: 'platform', severity: 'warning', impact: 'high',
          title: `Версия клиента ${selInstall.version} не совпадает с версией сервера ${sv.version}`,
          details: 'Клиент должен точно совпадать с версией сервера 1С. Иначе подключение не выполняется или 1CEStart при каждом запуске ищет и загружает нужную версию.',
          recommendation: `Установите на компьютер платформу ${sv.version} и укажите её в списке баз (параметр «Версия»).` });
      }
    } else if (sv.reach && !sv.reach.ok) {
      param('Платформа 1С', 'Версия сервера 1С', 'не проверена (сервер администрирования RAS недоступен)');
    }
  }

  // ---------------- параметры базы в списке ibases.v8i
  if (selBase) {
    if (selBase.version) param('Платформа 1С', 'Версия в списке баз', selBase.version);
    if (/^low$/i.test(selBase.speed || '')) {
      add({ id: 'platform.low_speed_mode', category: 'platform', severity: 'info', impact: 'low',
        title: 'Для базы включён режим «Низкая скорость соединения»',
        details: 'Режим предназначен для медленных каналов (мобильный интернет). В локальной сети он только добавляет задержки: формы открываются с дополнительными подтверждениями и обращениями к серверу.',
        recommendation: 'В списке баз откройте «Изменить → Дополнительно» и выберите «Обычная» скорость соединения.' });
    }
  }

  // ---------------- индексирование Windows Search
  const ix = c.searchIndex;
  if (ix && ix.service) {
    param('Система', 'Служба Windows Search', ix.service === 'Running' ? 'работает' : ix.service);
    if (ix.service === 'Running') {
      const hits = (ix.paths || []).filter((x) => x.exists && x.notIndexed !== true)
        .map((x) => Object.assign({}, x, { rule: isIndexed(x.real || x.path, ix.rules) }))
        .filter((x) => x.rule.include);
      if (hits.length) {
        const role = { base: 'база', cache: 'кэш 1С', settings: 'настройки 1С' };
        const prof = String((d.paths || {}).appData || '').replace(/\\AppData\\Roaming$/i, '').toLowerCase();
        add({ id: 'sys.search_indexing', category: 'system', severity: 'info', impact: 'medium',
          title: `Windows Search индексирует папки 1С (${hits.length})`,
          details: 'Служба индексирования обрабатывает каждый изменённый файл: при работе с базой и кэшем 1С это добавляет нагрузку на диск и процессор и может кратковременно блокировать файлы. Папки: ' +
            hits.map((x) => `${x.path} (${role[x.role] || x.role})`).join('; '),
          recommendation: 'Исключите папки из индексирования: «Параметры индексирования → Изменить» или кнопкой ниже (установит атрибут «не индексировать содержимое» для папок и файлов). Закройте 1С перед исправлением.',
          fix: { action: 'not_indexed', params: { paths: hits.map((x) => x.path) }, admin: hits.some((x) => prof && !x.path.toLowerCase().startsWith(prof)), label: 'Исключить из индексирования', needs1CClosed: true } });
      }
    }
  }

  // ---------------- IFEO и защита от эксплойтов для 1С
  const ep = c.exploit;
  if (ep) {
    for (const e of ep.ifeo || []) {
      param('Платформа 1С', `Параметры запуска ${e.exe} (IFEO)`, (e.values || []).join(', ') || 'пусто');
      if (e.debugger) {
        add({ id: 'platform.ifeo_debugger', category: 'platform', severity: 'critical', impact: 'high', title: `Вместо ${e.exe} запускается другая программа`,
          details: `В разделе реестра Image File Execution Options\\${e.exe} указан параметр Debugger = «${e.debugger}». Windows при каждом запуске 1С сначала запускает эту программу. Так работают отладчики, но так же действуют и вредоносные программы.`,
          recommendation: `Если программа вам неизвестна — удалите параметр Debugger в HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Image File Execution Options\\${e.exe} и проверьте компьютер антивирусом.` });
      }
      const gf = parseInt(e.globalFlag || '0', e.globalFlag && /^0x/i.test(e.globalFlag) ? 16 : 10) || 0;
      if (gf) {
        add({ id: 'platform.ifeo_globalflag', category: 'platform', severity: (gf & 0x02000000) ? 'warning' : 'info', impact: (gf & 0x02000000) ? 'high' : 'medium', title: `Для ${e.exe} включены отладочные флаги Windows (GlobalFlag)`,
          details: `GlobalFlag = 0x${gf.toString(16)}.` + ((gf & 0x02000000) ? ' Включена проверка кучи (page heap) — 1С работает в разы медленнее и потребляет намного больше памяти.' : ' Отладочные флаги замедляют работу процесса.'),
          recommendation: 'Если отладка не ведётся — удалите параметр GlobalFlag (или выключите флаги в gflags.exe / Application Verifier).' });
      }
      const slow = (e.enabled || []).filter((x) => SLOW_MITIGATIONS.test(x));
      if (slow.length) {
        add({ id: 'platform.exploit_mitigation', category: 'antivirus', severity: 'warning', impact: 'medium', title: `Для ${e.exe} включены дополнительные меры защиты от эксплойтов`,
          details: `Включено: ${slow.join(', ')}. Эти меры проверяют каждую загрузку модуля и системный вызов; 1С загружает сотни модулей и внешние компоненты, поэтому запуск замедляется, а некоторые компоненты могут не работать.`,
          recommendation: 'Безопасность Windows → Управление приложениями и браузером → Защита от эксплойтов → Параметры программ: удалите или ослабьте правила для 1cv8*.exe (по согласованию со службой безопасности).' });
      }
    }
    if (ep.system && ep.system.forceRelocate) param('Система', 'Принудительный ASLR (защита от эксплойтов)', ep.system.forceRelocate);
  }

  // ---------------- батарея
  const pw = c.power || {};
  if (pw.hasBattery) {
    param('Система', 'Питание', pw.onBattery ? `от батареи${pw.batteryPercent ? `, заряд ${pw.batteryPercent}%` : ''}` : 'от сети');
    if (pw.onBattery) {
      add({ id: 'sys.on_battery', category: 'system', severity: 'warning', impact: 'medium', title: 'Ноутбук работает от батареи',
        details: 'От батареи Windows снижает частоту процессора и производительность диска, поэтому 1С запускается медленнее, а результаты замера получаются хуже реальных.' + (pw.batteryPercent && pw.batteryPercent <= 20 ? ` Заряд ${pw.batteryPercent}% — включается режим экономии энергии.` : ''),
        recommendation: 'Подключите зарядное устройство и повторите замер.' });
    }
  }

  // ---------------- параметры базы в ibases.v8i
  if (selBase) {
    const installs = d.installs || [];
    const versions = [...new Set(installs.map((i) => i.version).filter(Boolean))];
    const exact = /^\d+\.\d+\.\d+\.\d+$/.test(selBase.version || '');
    if (selBase.type === 'server' && !exact && versions.length > 1) {
      const sv = c.serverVersion && c.serverVersion.version;
      add({ id: 'platform.version_mask', category: 'platform', severity: 'info', impact: 'low',
        title: selBase.version ? `В списке баз указана неполная версия платформы «${selBase.version}»` : 'В списке баз не указана версия платформы',
        details: `Установлено версий платформы: ${versions.length} (${versions.join(', ')}). Без точной версии 1С запускает самую новую подходящую; если она не совпадает с версией сервера, подключение завершится ошибкой или клиент начнёт загружать другую версию с сервера.`,
        recommendation: `В свойствах базы (Изменить → Дополнительно) укажите версию ${sv || 'сервера 1С'} полностью.` });
    }
    if (selBase.wa !== undefined) param('Платформа 1С', 'Аутентификация ОС (WA)', selBase.wa === '0' ? 'выключена' : 'включена');
    const dc = c.time && c.time.dc;
    if (c.time && c.time.domain && dc && dc.ok === false && !dc.cached && selBase.wa !== '0') {
      add({ id: 'platform.wa_dc_unreachable', category: 'network', severity: 'warning', impact: 'medium', title: `Контроллер домена ${dc.name} недоступен`,
        details: 'Компьютер в домене, а для базы включена аутентификация операционной системы: при запуске 1С проверяет пользователя Windows через контроллер домена и ждёт ответа. Недоступность контроллера также замедляет доступ к сетевым папкам и принтерам.',
        recommendation: 'Проверьте сеть и DNS (контроллер домена должен быть доступен). Если вход в 1С выполняется по паролю — отключите аутентификацию ОС для базы (параметр WA=0 в строке подключения или «Изменить → Дополнительно»).' });
    }
  }

  // ---------------- журналы Windows
  const ev = c.events;
  if (ev) {
    const crashes = ev.onecCrashes || [];
    const hangs = ev.onecHangs || [];
    const diskEv = ev.disk || [];
    const diskTotal = diskEv.reduce((a, x) => a + (x.count || 0), 0);
    param('Система', `Журналы Windows за ${ev.days} дн.`, `падений 1С: ${crashes.length}, зависаний 1С: ${hangs.length}, ошибок диска: ${diskTotal}, аппаратных ошибок: ${ev.whea || 0}, внезапных выключений: ${ev.unexpectedShutdowns || 0}`);
    if (crashes.length) {
      const mods = {};
      for (const x of crashes) if (x.module) mods[x.module] = (mods[x.module] || 0) + 1;
      const top = Object.entries(mods).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, v]) => `${k} (${v})`).join(', ');
      add({ id: 'sys.onec_crashes', category: 'system', severity: crashes.length >= 3 ? 'warning' : 'info', impact: 'medium',
        title: `1С аварийно завершалась ${crashes.length} раз за ${ev.days} дн.`,
        details: `Последнее падение: ${new Date(crashes[0].time).toLocaleString('ru-RU')}.` + (top ? ` Сбойный модуль: ${top}.` : '') + ' Частые падения обычно связаны с повреждённым кэшем, несовместимыми драйверами видео/принтеров, антивирусом или ошибками платформы.',
        recommendation: 'Очистите кэш 1С, обновите платформу до актуального релиза и драйверы видеокарты; если сбойный модуль принадлежит антивирусу — добавьте 1С в исключения.' });
    }
    if (hangs.length) {
      add({ id: 'sys.onec_hangs', category: 'system', severity: hangs.length >= 3 ? 'warning' : 'info', impact: 'medium',
        title: `1С «зависала» и закрывалась Windows ${hangs.length} раз за ${ev.days} дн.`,
        details: 'Окно 1С переставало отвечать, и его закрыли принудительно. Причины те же, что у медленного запуска: ожидание сети/сервера/лицензии, нехватка памяти, медленный диск.',
        recommendation: 'Включите технологический журнал в замере, чтобы найти длительные операции.' });
    }
    if (diskTotal) {
      add({ id: 'disk.events', category: 'disk', severity: diskEv.some((x) => [7, 51, 55, 157].includes(x.id)) ? 'critical' : 'warning', impact: 'high',
        title: `Ошибки диска в журнале Windows: ${diskTotal} за ${ev.days} дн.`,
        details: diskEv.map((x) => `${x.provider} ${x.id} — ${DISK_EVENT_TEXT[x.id] || 'ошибка'}: ${x.count}`).join('; ') + '. Повторы и сбросы операций чтения многократно замедляют работу и предвещают отказ диска.',
        recommendation: 'Сделайте резервную копию баз и документов, проверьте диск (chkdsk, SMART) и кабели; при повторении замените диск.' });
    }
    if (ev.whea) {
      add({ id: 'sys.whea', category: 'system', severity: 'warning', impact: 'medium', title: `Аппаратные ошибки (WHEA): ${ev.whea} за ${ev.days} дн.`,
        details: 'Windows фиксировала исправленные или неисправимые ошибки процессора, памяти или шины PCIe. Это признак нестабильного оборудования (перегрев, разгон, неисправная память).',
        recommendation: 'Проверьте охлаждение, отключите разгон, проверьте память (mdsched.exe).' });
    }
    if (ev.unexpectedShutdowns) {
      add({ id: 'sys.unexpected_shutdowns', category: 'system', severity: 'info', impact: 'low', title: `Внезапные выключения компьютера: ${ev.unexpectedShutdowns} за ${ev.days} дн.`,
        details: 'Компьютер выключался без завершения работы (питание, перегрев, зависание). Для файловых баз 1С это риск повреждения данных.',
        recommendation: 'Проверьте питание (ИБП), охлаждение и регулярно делайте резервные копии баз.' });
    }
    if (ev.lowMemory) {
      add({ id: 'sys.low_virtual_memory', category: 'system', severity: 'warning', impact: 'medium', title: `Windows сообщала о нехватке памяти ${ev.lowMemory} раз за ${ev.days} дн.`,
        recommendation: 'Увеличьте файл подкачки (размер по выбору системы), закройте лишние программы или добавьте оперативной памяти.' });
    }
  }

  // ---------------- SMART и TRIM
  const sm = c.smart;
  const isVm = !!(c.os && c.os.isVirtual);
  if (sm) {
    for (const dk of sm.disks || []) {
      // у виртуальных дисков нет SMART: тип, износ и температура — выдумка виртуального контроллера
      if (isVm || /virtual|vmware|qemu|vbox|virtio|msft/i.test(dk.model || '')) continue;
      const vals = [];
      if (dk.wear !== undefined && dk.wear !== null) vals.push(`износ ${dk.wear}%`);
      if (dk.temperature) vals.push(`${dk.temperature} °C`);
      if (dk.powerOnHours) vals.push(`${dk.powerOnHours} ч работы`);
      if (dk.readErrorsUncorrected) vals.push(`неисправленных ошибок чтения: ${dk.readErrorsUncorrected}`);
      param('Диски', `Состояние: ${dk.model || dk.id}`, [dk.media, dk.health].concat(vals).filter(Boolean).join(', '));
      if ((dk.readErrorsUncorrected || 0) > 0 || (dk.writeErrorsUncorrected || 0) > 0) {
        add({ id: 'disk.smart_errors', category: 'disk', severity: 'critical', impact: 'high', title: `Диск ${dk.model || dk.id} сообщает о неисправленных ошибках`,
          details: `Ошибок чтения: ${dk.readErrorsUncorrected || 0}, записи: ${dk.writeErrorsUncorrected || 0}.`, recommendation: 'Срочно сделайте резервную копию и замените диск.' });
      }
      if (dk.wear >= 90) {
        add({ id: 'disk.ssd_wear', category: 'disk', severity: 'warning', impact: 'high', title: `SSD ${dk.model || dk.id} изношен на ${dk.wear}%`,
          details: 'Изношенный SSD работает медленнее и может перейти в режим «только чтение».', recommendation: 'Запланируйте замену накопителя.' });
      }
      if (dk.temperature >= (/hdd/i.test(dk.media || '') ? 55 : 75)) {
        add({ id: 'disk.hot', category: 'disk', severity: 'warning', impact: 'medium', title: `Диск ${dk.model || dk.id} перегревается: ${dk.temperature} °C`,
          details: 'При перегреве SSD снижают скорость (троттлинг).', recommendation: 'Улучшите охлаждение корпуса или установите радиатор на NVMe-накопитель.' });
      }
    }
    if (sm.failurePredicted) {
      add({ id: 'disk.smart_predict', category: 'disk', severity: 'critical', impact: 'high', title: 'SMART предсказывает отказ диска',
        recommendation: 'Срочно сделайте резервную копию баз и документов и замените диск.' });
    }
    if (sm.access === false) param('Диски', 'SMART', 'подробные показатели доступны при запуске программы от имени администратора');
    const hasSsd = (c.disks || []).some((x) => x.media === 'SSD') || (!isVm && (sm.disks || []).some((x) => x.media === 'SSD'));
    if (sm.trimDisabled && (hasSsd || isVm)) {
      add({ id: 'disk.trim_off', category: 'disk', severity: 'warning', impact: 'medium', title: isVm ? 'TRIM (освобождение блоков) в Windows отключён' : 'TRIM для SSD отключён',
        details: isVm
          ? 'Windows не сообщает хранилищу об удалённых данных. «Тонкие» (динамические) виртуальные диски на хосте только растут, а SSD хоста со временем замедляет запись.'
          : 'Без TRIM SSD со временем заметно замедляет запись.',
        recommendation: 'Выполните в командной строке от имени администратора: fsutil behavior set DisableDeleteNotify 0, затем «Оптимизация дисков» → выберите диск → «Оптимизировать».'
          + (isVm ? ' На хосте для диска ВМ также должно быть разрешено освобождение блоков (Proxmox — «Discard», VMware — тонкий диск на VMFS 6, Hyper-V — включено по умолчанию для VHDX).' : '') });
    }
  }

  // ---------------- модули памяти
  const mm = c.memoryModules;
  // в виртуальной машине «модули памяти» и их частота — условность гипервизора
  if (mm && (mm.modules || []).length && !isVm) {
    const mods = mm.modules;
    param('Система', 'Модули памяти', mods.map((x) => `${fmtMB(x.sizeMB)}${x.configured || x.speed ? ` ${x.configured || x.speed} МГц` : ''}${x.slot ? ` (${x.slot})` : ''}`).join('; ') + (mm.slots ? `; слотов: ${mm.slots}` : ''));
    if (mods.length === 1 && mm.slots >= 2) {
      add({ id: 'sys.ram_single_channel', category: 'system', severity: 'info', impact: 'medium', title: 'Память работает в одноканальном режиме',
        details: 'Установлен один модуль памяти при наличии свободных слотов. В одноканальном режиме пропускная способность памяти вдвое ниже — это замедляет загрузку платформы и работу толстого клиента (особенно со встроенной графикой).',
        recommendation: 'Установите второй такой же модуль памяти (двухканальный режим).' });
    }
    const slow = mods.filter((x) => x.speed && x.configured && x.configured < x.speed * 0.8);
    if (slow.length) {
      add({ id: 'sys.ram_slow', category: 'system', severity: 'info', impact: 'low', title: 'Память работает ниже своей номинальной частоты',
        details: slow.map((x) => `${x.slot || 'модуль'}: ${x.configured} из ${x.speed} МГц`).join('; '),
        recommendation: 'Включите профиль XMP/DOCP в BIOS или проверьте совместимость модулей.' });
    }
  }

  // ---------------- сеансы: RDP, терминальный сервер
  const ss = c.sessions;
  if (ss) {
    if (ss.rdp) param('Система', 'Сеанс', `удалённый рабочий стол (${ss.name})`);
    if (ss.users !== null && ss.users !== undefined) param('Система', 'Пользователей в системе', String(ss.users));
    if (ss.onecProcs) param('Система', 'Процессов 1С (все пользователи)', `${ss.onecProcs}, память ${fmtMB(ss.onecWsMB)}`);
    const total = (c.os && c.os.totalMemMB) || 0;
    if ((ss.terminalServer || ss.users >= 3) && total && ss.onecWsMB > total * 0.6) {
      add({ id: 'sys.terminal_memory', category: 'system', severity: 'warning', impact: 'high',
        title: `Сеансы 1С занимают ${fmtMB(ss.onecWsMB)} из ${fmtMB(total)} памяти сервера`,
        details: `На компьютере работают ${ss.users || 'несколько'} пользователей и ${ss.onecProcs} процессов 1С. При нехватке памяти запуск каждого нового сеанса замедляется.`,
        recommendation: 'Добавьте оперативной памяти на терминальный сервер, используйте тонкий клиент вместо толстого, ограничьте число сеансов.' });
    }
  }

  // ---------------- контролируемый доступ к папкам
  const dx = c.defenderExtra;
  if (dx && dx.controlledFolderAccess === 1) {
    const allowed = (dx.allowedApps || []).some((a) => /1cv8/i.test(a));
    if (!allowed) {
      add({ id: 'av.cfa', category: 'antivirus', severity: 'warning', impact: 'medium', title: 'Включён контролируемый доступ к папкам, 1С не добавлена в разрешённые',
        details: 'Защитник Windows блокирует или проверяет запись 1С в «Документы», «Рабочий стол» и другие защищённые папки (выгрузки, отчёты, вложения). Это вызывает ошибки и задержки.',
        recommendation: 'Безопасность Windows → Защита от вирусов → Управление защитой от программ-шантажистов → «Разрешить работу приложения через контролируемый доступ» → добавьте 1cv8.exe и 1cv8c.exe.' });
    }
  }
}

module.exports = { analyzeExtra, fmtOffset, isIndexed };
