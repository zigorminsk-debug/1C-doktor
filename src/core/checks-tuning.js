'use strict';
/**
 * Настройка Windows на максимальную производительность (v1.4):
 * SysMain/Prefetch, автонастройка TCP, обновление времени доступа NTFS, регулирование мощности (EcoQoS),
 * кэширование записи на диск, служба DNS-клиента, принудительный ASLR, целостность памяти (HVCI),
 * быстрый запуск Windows, энергосбережение сетевых адаптеров (v1.5).
 * Данные собирает collect.ps1 (секция tuning); исправления — fix.ps1.
 */

const SLOW_TCP = new Set(['disabled', 'highlyrestricted', 'restricted']);
const START_TEXT = { Automatic: 'автоматически', AutomaticDelayedStart: 'автоматически (отложенный)', Manual: 'вручную', Disabled: 'отключена' };
const TCP_TEXT = { disabled: 'отключена', highlyrestricted: 'сильно ограничена', restricted: 'ограничена', normal: 'обычная', experimental: 'экспериментальная' };

// NdisPhysicalMedium: 1 WirelessLan, 8 WirelessWan, 9 Native 802.11, 10 Bluetooth, 12 WiMax, 13 UWB, 16 IrDA, 20 802.15.4
const WIRELESS_MEDIUM = new Set(['1', '8', '9', '10', '12', '13', '16', '20']);
function isWirelessNic(n) {
  return WIRELESS_MEDIUM.has(String(n.media)) || /wireless|802\.11|bluetooth|wwan|mobile broadband/i.test(`${n.media || ''} ${n.mediaType || ''}`) || /wi-?fi|wireless|wlan|802\.11|bluetooth/i.test(n.desc || '');
}
function isVirtualNic(n) {
  return n.virtual === true || /virtual|hyper-v|vmware|vmxnet|virtio|xen|parallels|tap-windows|wintun|wireguard|vpn/i.test(n.desc || '');
}

function analyzeTuning({ c, d, selBase, bases, add, param }) {
  const tn = c.tuning;
  if (!tn) return;
  const os = c.os || {};
  const isServerOs = /server/i.test(os.caption || '');
  const disks = c.disks || [];
  const sysLetter = String(c.systemDrive || 'C').toUpperCase();
  const sysDisk = disks.find((x) => String(x.letter).toUpperCase() === sysLetter) || null;
  // буквы дисков, на которых лежат файловые базы
  const baseLetters = new Set((c.bases || []).map((b) => b.letter || (b.drive && b.drive.letter)).filter(Boolean).map((l) => String(l).toUpperCase()));
  const hddLetters = disks.filter((x) => x.type === 'local' && x.media === 'HDD').map((x) => String(x.letter).toUpperCase());
  const hddInvolved = (sysDisk && sysDisk.media === 'HDD') || hddLetters.some((l) => baseLetters.has(l));
  const allBases = bases || [];
  const remote = (selBase && ['server', 'web'].includes(selBase.type)) || allBases.some((b) => ['server', 'web'].includes(b.type));
  let issues = 0;
  const found = (f) => { issues++; add(f); };

  // ---------------- SysMain (Superfetch) и Prefetch
  const sm = tn.sysMain;
  const smOff = sm && (sm.startType === 'Disabled' || (sm.status !== 'Running' && sm.startType !== 'Automatic'));
  const pfOff = tn.prefetcher === 0;
  if (sm) param('Система', 'Служба SysMain (Superfetch)', `${sm.status === 'Running' ? 'работает' : 'остановлена'}, запуск: ${START_TEXT[sm.startType] || sm.startType || '—'}` + (pfOff ? '; Prefetch отключён' : ''));
  if (!isServerOs && (smOff || pfOff)) {
    found({ id: 'tune.sysmain_off', category: 'system', severity: hddInvolved ? 'warning' : 'info', impact: hddInvolved ? 'medium' : 'low',
      title: smOff ? 'Служба SysMain (Superfetch) отключена' : 'Отключена предварительная загрузка программ (Prefetch)',
      details: 'SysMain и Prefetch заранее загружают в память файлы часто запускаемых программ, в том числе платформы 1С. Их отключают «оптимизаторы» и старые советы для SSD, но на практике без них холодный запуск 1С медленнее'
        + (hddInvolved ? `, особенно с медленного диска (${os.isVirtual ? 'виртуальный диск на медленном хранилище' : 'HDD'}): платформа читает сотни DLL вразброс.` : '; на SSD разница меньше.'),
      recommendation: 'Включите службу SysMain (тип запуска «Автоматически») и Prefetch (EnablePrefetcher = 3) — кнопкой ниже.',
      fix: { action: 'sysmain_on', params: {}, admin: true, label: 'Включить SysMain и Prefetch' } });
  }

  // ---------------- автонастройка окна приёма TCP
  const lvl = String(tn.tcpAutoTuning || '').toLowerCase();
  if (lvl) param('Сеть', 'Автонастройка окна приёма TCP', TCP_TEXT[lvl] || tn.tcpAutoTuning);
  if (SLOW_TCP.has(lvl)) {
    found({ id: 'tune.tcp_autotuning', category: 'network', severity: remote ? 'warning' : 'info', impact: remote ? 'medium' : 'low',
      title: `Автонастройка окна приёма TCP ${TCP_TEXT[lvl]}`,
      details: 'Windows не увеличивает окно приёма TCP, поэтому скорость загрузки ограничена даже в быстрой сети. Это заметно при получении конфигурации и данных с сервера 1С, веб-сервера или по VPN: чем больше задержка, тем медленнее загрузка.'
        + (remote ? ' У вас есть клиент-серверные или веб-базы.' : ''),
      recommendation: 'Верните стандартный режим: netsh int tcp set global autotuninglevel=normal — кнопкой ниже.',
      fix: { action: 'tcp_autotuning', params: {}, admin: true, label: 'Включить автонастройку TCP' } });
  }

  // ---------------- обновление времени последнего доступа NTFS
  const la = tn.lastAccess;
  if (la) param('Диски', 'Обновление времени доступа NTFS', la.disabled ? 'отключено' : `включено${la.systemManaged ? ' (управляет система)' : ''}`);
  if (la && !la.disabled && !la.systemManaged) {
    found({ id: 'tune.ntfs_lastaccess', category: 'disk', severity: 'info', impact: hddInvolved ? 'medium' : 'low',
      title: 'NTFS обновляет время последнего доступа при каждом чтении файла',
      details: 'При каждом открытии файла Windows записывает на диск новое время доступа. 1С при запуске читает тысячи файлов платформы и кэша конфигурации, и каждое чтение порождает дополнительную запись в метаданные NTFS.',
      recommendation: 'Отключите обновление: fsutil behavior set disablelastaccess 1 (кнопкой ниже). Действует после перезагрузки. Резервное копирование и антивирус от этого не зависят.',
      fix: { action: 'ntfs_lastaccess', params: {}, admin: true, label: 'Отключить (после перезагрузки)' } });
  }

  // ---------------- регулирование мощности (EcoQoS) на ноутбуках
  const pw = c.power || {};
  if (pw.hasBattery) param('Система', 'Регулирование мощности фоновых процессов', tn.powerThrottlingOff ? 'отключено' : 'включено');
  if (pw.hasBattery && !tn.powerThrottlingOff) {
    found({ id: 'tune.power_throttling', category: 'system', severity: 'info', impact: 'low',
      title: 'Windows замедляет 1С, когда окно в фоне (регулирование мощности)',
      details: 'На ноутбуках Windows переводит неактивные окна на энергоэффективные ядра и пониженную частоту. Если переключиться в другое окно во время формирования отчёта, проведения документов или обновления конфигурации, 1С будет работать заметно медленнее.',
      recommendation: 'Отключите регулирование мощности (PowerThrottlingOff = 1). Действует после перезагрузки; ноутбук будет расходовать батарею немного быстрее.',
      fix: { action: 'power_throttling_off', params: {}, admin: true, label: 'Отключить (после перезагрузки)' } });
  }

  // ---------------- кэширование записи на диск
  if (!os.isVirtual) {
    for (const w of tn.writeCache || []) {
      if (w.cacheEnabled !== false) continue;
      const letters = (w.letters || []).map((l) => String(l).toUpperCase());
      const important = letters.includes(sysLetter) || letters.some((l) => baseLetters.has(l));
      found({ id: `tune.write_cache.${w.disk}`, category: 'disk', severity: important ? 'warning' : 'info', impact: important ? 'high' : 'medium',
        title: `Отключено кэширование записи на диск ${letters.map((l) => l + ':').join(', ')}${w.model ? ` (${w.model})` : ''}`,
        details: 'Без кэша записи каждая запись ждёт физического завершения на диске. Файловая база 1С, журнал регистрации и кэш конфигурации пишутся мелкими блоками, поэтому запись и проведение документов замедляются в разы.'
          + (w.powerProtected === false ? ' Защита от потери питания не заявлена — при включении кэша желателен ИБП.' : ''),
        recommendation: 'Диспетчер устройств → Дисковые устройства → свойства диска → вкладка «Политика» → отметьте «Разрешить кэширование записей для этого устройства». На серверах с RAID-контроллером включите кэш записи контроллера (при наличии батареи/ИБП).' });
    }
  }
  const wcOn = (tn.writeCache || []).filter((w) => w.cacheEnabled === true).length;
  const wcOff = (tn.writeCache || []).filter((w) => w.cacheEnabled === false).length;
  if (os.isVirtual && (wcOn || wcOff)) param('Диски', 'Кэширование записи', 'виртуальные диски — кэш записи задаётся на хосте (в Windows ВМ не настраивается)');
  else if (wcOn || wcOff) param('Диски', 'Кэширование записи', wcOff ? `отключено на ${wcOff} из ${wcOn + wcOff} дисков` : 'включено');

  // ---------------- служба DNS-клиента
  const dc = tn.dnsCache;
  if (dc && dc.start === 4) {
    found({ id: 'tune.dnscache_off', category: 'network', severity: 'warning', impact: 'medium',
      title: 'Отключена служба DNS-клиента (кэш DNS)',
      details: 'Без кэша каждое обращение по имени (сервер 1С, сервер лицензий, сетевые папки, веб-публикации) заново отправляет DNS-запрос. Это добавляет задержку к каждому соединению, а при медленном DNS-сервере — секунды к запуску.',
      recommendation: 'Включите службу «DNS-клиент» (Dnscache): тип запуска «Автоматически». Кнопкой ниже; может потребоваться перезагрузка.',
      fix: { action: 'dnscache_on', params: {}, admin: true, label: 'Включить DNS-клиент' } });
  }

  // ---------------- быстрый запуск Windows (гибридное завершение работы)
  if (!isServerOs && tn.fastStartup === true) {
    const days = os.uptimeHours ? Math.round(os.uptimeHours / 24) : 0;
    param('Система', 'Быстрый запуск Windows', 'включён');
    found({ id: 'tune.fast_startup', category: 'system', severity: 'info', impact: days > 7 ? 'medium' : 'low',
      title: 'Включён быстрый запуск Windows: «Завершение работы» не перезапускает систему',
      details: 'При быстром запуске ядро Windows и драйверы не перезапускаются, а восстанавливаются из файла гибернации. Утечки памяти, «зависшие» драйверы сети и диска и ошибки обновлений сохраняются между включениями, а сетевые диски иногда не подключаются вовремя.'
        + (days > 1 ? ` Система работает без настоящей перезагрузки ${days} дн.` : ''),
      recommendation: 'Отключите быстрый запуск (Панель управления → Электропитание → Действия кнопок питания) — кнопкой ниже. Включение компьютера станет на несколько секунд дольше, зато каждый раз будет «чистым».',
      fix: { action: 'fast_startup_off', params: {}, admin: true, label: 'Отключить быстрый запуск' } });
  } else if (tn.fastStartup === false) param('Система', 'Быстрый запуск Windows', 'выключен');

  // ---------------- энергосбережение сетевых адаптеров
  const nicIssues = [];
  for (const n of os.isVirtual ? [] : tn.nics || []) {
    if (isWirelessNic(n) || isVirtualNic(n)) continue;
    const turnOff = n.allowTurnOff === 'Enabled';
    const eee = (n.eee || []).filter((e) => /^\d+$/.test(e.value) && e.value !== '0');
    param('Сеть', `Энергосбережение адаптера «${n.name}»`, [turnOff ? 'отключение для экономии энергии разрешено' : 'отключение запрещено', eee.length ? 'Energy Efficient Ethernet: ' + eee.map((e) => e.name || e.keyword).join(', ') : ''].filter(Boolean).join('; '));
    if (turnOff || eee.length) nicIssues.push({ n, turnOff, eee });
  }
  if (nicIssues.length) {
    found({ id: 'tune.nic_power', category: 'network', severity: remote ? 'warning' : 'info', impact: remote ? 'medium' : 'low',
      title: `Включено энергосбережение сетевого адаптера (${nicIssues.map((x) => x.n.name).join(', ')})`,
      details: nicIssues.map((x) => `«${x.n.name}» (${x.n.desc || 'адаптер'}): ` + [x.turnOff ? 'Windows может отключать адаптер для экономии энергии' : '', x.eee.length ? 'включено ' + x.eee.map((e) => e.name || e.keyword).join(', ') : ''].filter(Boolean).join(', ')).join('; ')
        + '. Энергосберегающий Ethernet (EEE, Green Ethernet) усыпляет канал между пакетами, а отключение адаптера приводит к обрывам после простоя. Для 1С это задержки на каждом вызове сервера, «Соединение с сервером разорвано» и повреждения файловых баз в сетевой папке.',
      recommendation: 'Запретите отключение адаптера и выключите Energy Efficient Ethernet / Green Ethernet (Диспетчер устройств → сетевой адаптер → «Управление электропитанием» и «Дополнительно») — кнопкой ниже. Сеть пропадёт на несколько секунд.',
      fix: { action: 'nic_power', params: { adapters: nicIssues.map((x) => x.n.name) }, admin: true, label: 'Отключить энергосбережение', needs1CClosed: true,
        confirm: 'Сетевой адаптер будет перезапущен — связь пропадёт на 5–10 секунд. Закройте 1С и сетевые документы перед продолжением.' } });
  }

  // ---------------- принудительный ASLR для всей системы
  const sysEp = c.exploit && c.exploit.system;
  if (sysEp && String(sysEp.forceRelocate).toUpperCase() === 'ON') {
    found({ id: 'tune.force_aslr', category: 'antivirus', severity: 'warning', impact: 'low',
      title: 'Для всей системы включён принудительный ASLR (Force randomization for images)',
      details: 'Windows принудительно перемещает в памяти все загружаемые модули, даже не рассчитанные на это. Загрузка модулей платформы и внешних компонент 1С становится медленнее, а старые компоненты могут перестать работать. По умолчанию этот параметр выключен.',
      recommendation: 'Безопасность Windows → Управление приложениями и браузером → Защита от эксплойтов → Системные параметры → «Принудительная рандомизация для образов» → «По умолчанию (выкл.)». Если параметр задан групповой политикой, согласуйте изменение со службой безопасности.' });
  }

  // ---------------- целостность памяти (HVCI)
  const vbs = tn.vbs;
  const hvci = vbs && (vbs.running || []).includes(2);
  if (vbs) param('Система', 'Целостность памяти (HVCI)', hvci ? 'включена' : 'выключена');
  if (hvci) {
    add({ id: 'tune.hvci', category: 'system', severity: 'info', impact: 'low',
      title: 'Включена целостность памяти (HVCI)',
      details: `Проверка кода ядра в изолированной среде повышает защиту, но снижает производительность на 5–15 %, особенно на процессорах без аппаратной поддержки (MBEC), например Intel до 7-го поколения и AMD до Zen 2.${c.cpu && c.cpu.name ? ` Процессор: ${c.cpu.name}.` : ''}`,
      recommendation: 'Отключать её ради скорости стоит только на компьютерах без доступа в интернет или по согласованию со службой безопасности: Безопасность Windows → Безопасность устройства → Изоляция ядра → Целостность памяти. Автоматически программа это не меняет.' });
  }

  if (!issues) add({ id: 'tune.ok', category: 'system', severity: 'ok', title: 'Системные настройки производительности Windows в порядке', details: 'SysMain, автонастройка TCP, кэш записи, DNS-клиент, энергосбережение сети и защита от эксплойтов настроены правильно.' });
}

module.exports = { analyzeTuning };
