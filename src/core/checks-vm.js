'use strict';
/**
 * Проверки виртуальной машины (v1.6): общие для рабочей станции (analyzer) и сервера (server.js).
 * Гипервизор, память (динамическая память, «раздувание»), тип процессора, контроллер дисков,
 * гостевые инструменты, признак SSD у виртуального диска. Инструкции — из storage.js.
 */
const { hvLabel, latencyText, mediaText, storageSteps, resourceSteps, steps } = require('./storage');

const GENERIC_CPU = /QEMU Virtual CPU|Common KVM processor|Common 32-bit KVM|\bkvm64\b|\bqemu64\b/i;

function num(v) { const n = Number(v); return Number.isFinite(n) ? n : null; }
function pick(obj, re) {
  for (const [k, v] of Object.entries(obj || {})) if (re.test(k)) return num(v);
  return null;
}

/**
 * @param {object} a
 * @param {string} a.hv            гипервизор (storage.hypervisorOf)
 * @param {object} a.vm            данные Get-VmInfo (может отсутствовать в старых отчётах)
 * @param {string} a.cpuName
 * @param {number} a.totalMemMB
 * @param {object[]} a.disks       нормализованные локальные диски
 * @param {boolean} a.server       роль сервера 1С / СУБД
 * @param {string} a.category      категория находок ('system' или 'srv_host')
 * @param {string} a.group         группа параметров
 */
function analyzeVm({ hv, vm, cpuName, totalMemMB, disks, server, category, group, add, param }) {
  const v = vm || {};
  const services = v.services || {};
  const drivers = new Set((v.drivers || []).map((x) => String(x).toLowerCase()));
  const controllers = (v.controllers || []).map(String);
  const vdisks = (disks || []).filter((x) => x && x.type !== 'network' && x.virtual);
  const role = server ? 'сервера 1С и СУБД' : '1С';
  const sev = server ? 'warning' : 'info';

  param(group, 'Виртуальная машина', `да, ${hvLabel(hv)}`);
  if (controllers.length) param(group, 'Контроллеры дисков ВМ', controllers.join('; '));
  for (const dk of vdisks) {
    if (dk.mediaReported && dk.mediaReported !== 'Unspecified') param('Диски', `Диск ${dk.letter}: тип по данным Windows`, `${dk.mediaReported} (в виртуальной машине не отражает реальное хранилище)`);
  }

  const diskLines = vdisks.map((dk) => `${dk.letter}: — ${mediaText(dk)}${latencyText(dk) ? ` (${latencyText(dk)})` : ''}`);
  add({ id: server ? 'srv.vm' : 'system.virtual', category, severity: 'info', impact: 'low',
    title: `${server ? 'Сервер работает' : 'Компьютер работает'} в виртуальной машине (${hvLabel(hv)})`,
    details: 'Внутри виртуальной машины Windows не знает, на чём на самом деле лежат диски, и всегда видит виртуальный контроллер: Hyper-V сообщает тип диска «не определён», VMware и KVM — обычно «HDD», даже если хранилище на NVMe. '
      + 'Поэтому 1С-Доктор определяет скорость дисков замером: задержка случайного чтения 4 КБ у SSD — 0,05–0,5 мс (через гипервизор — до 1 мс), у HDD — 6–15 мс.'
      + (diskLines.length ? ` Результат: ${diskLines.join('; ')}.` : ''),
    recommendation: `Скорость ${role} в ВМ зависит от выделенных ресурсов и настроек хоста. Проверьте на хосте:\n${resourceSteps(hv, { server })}` });

  // ---------------- память
  if (hv === 'hyperv' && v.dynamicMemory) {
    add({ id: server ? 'srv.vm_dynamic_memory' : 'vm.dynamic_memory', category, severity: sev, impact: server ? 'high' : 'medium',
      title: 'Включена динамическая память Hyper-V',
      details: `Hyper-V выдаёт ВМ память по требованию и забирает её обратно, когда она нужна другим ВМ. ${server ? 'Сервер 1С, MS SQL и PostgreSQL держат данные в памяти' : '1С держит кэш конфигурации и данных в памяти'}: при отборе памяти кэш вытесняется, и запуск, отчёты и проведение замедляются. MS SQL Server при динамической памяти к тому же неправильно рассчитывает свой объём буфера.`,
      recommendation: steps([
        'Выключите ВМ (динамическую память нельзя отключить на работающей ВМ).',
        'Диспетчер Hyper-V → ВМ → «Параметры» → «Память»: снимите «Включить динамическую память», в поле «ОЗУ» укажите нужный объём целиком.',
        'Или в PowerShell на хосте: Set-VMMemory -VMName "<имя ВМ>" -DynamicMemoryEnabled $false -StartupBytes 16GB (объём — ваш).',
        'Включите ВМ и запустите проверку ещё раз.',
      ]) });
  }
  if (hv === 'vmware') {
    const balloon = pick(v.vmwareMem, /balloon/i);
    const limit = pick(v.vmwareMem, /limit/i);
    if (balloon && balloon > 0) {
      add({ id: server ? 'srv.vm_balloon' : 'vm.balloon', category, severity: 'warning', impact: 'high',
        title: `Хост VMware отобрал у ВМ ${balloon} МБ памяти («раздувание», ballooning)`,
        details: 'Драйвер VMware Tools занял память внутри Windows, чтобы отдать её другим ВМ. Значит, на хосте не хватает памяти: у 1С и СУБД вытесняется кэш, Windows чаще пишет в файл подкачки.',
        recommendation: steps([
          'vSphere Client → ВМ → «Edit Settings» → «Virtual Hardware» → «Memory» → «Reservation»: отметьте «Reserve all guest memory (All locked)».',
          'Если резервировать нечем — добавьте память хосту или перенесите часть ВМ на другой хост (vMotion).',
          'Проверьте, что у ВМ и её пула ресурсов нет ограничения «Limit» по памяти.',
        ]) });
    }
    if (limit && totalMemMB && limit > 0 && limit < totalMemMB * 0.98) {
      add({ id: server ? 'srv.vm_mem_limit' : 'vm.mem_limit', category, severity: 'warning', impact: 'high',
        title: `Память ВМ ограничена на хосте: ${limit} МБ из ${totalMemMB} МБ`,
        details: 'Windows считает, что у неё есть вся память, но сверх лимита хост отдаёт её из своего файла подкачки — это в сотни раз медленнее.',
        recommendation: 'vSphere Client → ВМ → «Edit Settings» → «Memory» → «Limit» = «Unlimited»; проверьте также лимит пула ресурсов (Resource Pool → «Edit Resource Settings»).' });
    }
  }
  if (hv === 'kvm' && (services.BalloonService === 'Running' || drivers.has('balloon'))) {
    add({ id: server ? 'srv.vm_balloon' : 'vm.balloon', category, severity: 'info', impact: server ? 'medium' : 'low',
      title: 'В ВМ работает устройство «раздувания» памяти (VirtIO Balloon)',
      details: 'Когда памяти на хосте Proxmox/KVM становится мало (больше 80%), он забирает её у ВМ через это устройство. Для 1С и СУБД это означает вытеснение кэша и замедление.',
      recommendation: steps([
        'Proxmox: ВМ → «Hardware» → «Memory» → «Edit» → «Advanced»: снимите «Ballooning Device» или установите «Minimum memory» равным «Memory».',
        'Полностью выключите и включите ВМ.',
      ]) });
  }

  // ---------------- процессор
  if (hv !== 'hyperv' && GENERIC_CPU.test(cpuName || '')) {
    add({ id: server ? 'srv.vm_cpu_generic' : 'vm.cpu_generic', category, severity: 'warning', impact: 'medium',
      title: `ВМ получает «обобщённый» процессор: ${String(cpuName).trim()}`,
      details: 'С типом процессора по умолчанию (kvm64, qemu64, x86-64-v2-AES) ВМ не видит часть инструкций настоящего процессора (AVX, AVX2 и др.). Шифрование (HTTPS, веб-клиент, TLS к СУБД), сжатие и платформа 1С работают медленнее.',
      recommendation: steps([
        'Proxmox: ВМ → «Hardware» → «Processors» → «Edit» → «Type»: host. В кластере с разными процессорами — x86-64-v3 (или самый новый, общий для всех узлов), чтобы работала миграция.',
        'Командой на хосте: qm set <VMID> --cpu host. libvirt: <cpu mode="host-passthrough"/>.',
        'Полностью выключите и включите ВМ (перезагрузки изнутри Windows недостаточно).',
      ]) });
  }

  // ---------------- контроллер дисков и драйверы
  const buses = new Set(vdisks.map((dk) => String(dk.bus || '').toUpperCase()));
  const emulatedBus = buses.has('ATA') || buses.has('SATA');
  if (hv === 'kvm') {
    const virtio = drivers.has('vioscsi') || drivers.has('viostor') || controllers.some((x) => /virtio/i.test(x));
    const lsi = controllers.some((x) => /LSI|53C8|MegaRAID/i.test(x));
    if (!virtio || emulatedBus || lsi) {
      add({ id: server ? 'srv.vm_controller' : 'vm.controller', category, severity: 'warning', impact: 'high',
        title: `Диски ВМ подключены через эмулируемый контроллер${emulatedBus ? ' IDE/SATA' : lsi ? ' LSI' : ''}, а не VirtIO`,
        details: `Эмулируемый контроллер QEMU обрабатывает каждую операцию через медленную программную эмуляцию — даже NVMe хоста работает как старый диск. ${controllers.length ? `Контроллеры в ВМ: ${controllers.join('; ')}.` : ''}`,
        recommendation: steps([
          'Подключите к ВМ образ virtio-win.iso (https://fedorapeople.org/groups/virt/virtio-win/direct-downloads/stable-virtio/) и установите virtio-win-gt-x64.msi и virtio-win-guest-tools.exe.',
          'Proxmox: «Options» → «SCSI Controller» → «VirtIO SCSI single».',
          'Добавьте временный диск 1 ГБ на шине SCSI и загрузите Windows — она установит драйвер vioscsi.',
          'Выключите ВМ; системный диск: «Hardware» → «Detach», затем «Edit» → «Bus/Device»: SCSI, отметьте «IO thread», «Discard», «SSD emulation». Временный диск удалите.',
          '«Options» → «Boot Order»: поставьте первым новый scsi0. Включите ВМ.',
        ]) });
    }
    if (!services['QEMU-GA']) {
      add({ id: server ? 'srv.vm_agent' : 'vm.agent', category, severity: 'info', impact: 'low', title: 'Не установлен QEMU Guest Agent',
        details: 'Без агента хост не может корректно выключить ВМ, заморозить файловую систему при резервном копировании и узнать её адреса.',
        recommendation: 'Установите virtio-win-guest-tools.exe с образа virtio-win.iso и включите в Proxmox «Options» → «QEMU Guest Agent» → «Use QEMU Guest Agent».' });
    }
  }
  if (hv === 'vmware') {
    const pv = drivers.has('pvscsi') || controllers.some((x) => /PVSCSI|Paravirtual|NVM/i.test(x));
    const lsi = controllers.some((x) => /LSI|BusLogic/i.test(x));
    if ((lsi && !pv) || emulatedBus) {
      add({ id: server ? 'srv.vm_controller' : 'vm.controller', category, severity: server ? 'warning' : 'info', impact: 'medium',
        title: `Диски ВМ подключены к контроллеру ${emulatedBus ? 'SATA' : 'LSI Logic'}, а не VMware Paravirtual`,
        details: `Паравиртуальный контроллер (PVSCSI) или NVMe-контроллер обрабатывает операции с диском с меньшей нагрузкой на процессор и меньшей задержкой. ${controllers.length ? `Контроллеры в ВМ: ${controllers.join('; ')}.` : ''}`,
        recommendation: steps([
          'Убедитесь, что установлены VMware Tools (в них драйвер pvscsi).',
          'vSphere Client → ВМ → «Edit Settings» → «Add New Device» → «SCSI Controller», тип «VMware Paravirtual». Добавьте на него временный диск 1 ГБ и загрузите Windows — драйвер установится.',
          'Выключите ВМ; у системного диска и дисков с базами в «Virtual Device Node» выберите новый контроллер (SCSI(1:0) и т.д.). Временный диск удалите.',
          'Включите ВМ и проверьте загрузку.',
        ]) });
    }
    if (services.VMTools !== 'Running') {
      add({ id: server ? 'srv.vm_tools' : 'vm.tools', category, severity: 'warning', impact: 'medium',
        title: services.VMTools ? 'Служба VMware Tools не запущена' : 'Не установлены VMware Tools',
        details: 'Без VMware Tools нет паравиртуальных драйверов диска (pvscsi) и сети (vmxnet3), синхронизации времени и корректного выключения.',
        recommendation: 'vSphere Client → ВМ → «Guest OS» → «Install VMware Tools» (или «Upgrade VMware Tools»), затем в Windows запустите setup64.exe с подключённого диска и перезагрузите ВМ.' });
    }
  }
  if (hv === 'virtualbox') {
    if (buses.has('ATA') && controllers.some((x) => /IDE/i.test(x)) && !controllers.some((x) => /AHCI|SATA|NVM/i.test(x))) {
      add({ id: 'vm.controller', category, severity: 'info', impact: 'medium', title: 'Диск ВМ подключён к контроллеру IDE',
        recommendation: steps([
          'Выключите ВМ: «Настроить» → «Носители» → «Добавить контроллер» → «SATA (AHCI)».',
          'Перетащите диск с контроллера IDE на SATA и отметьте «Твердотельный накопитель (SSD)».',
          'Включите ВМ (Windows 10/11 сама установит драйвер AHCI).',
        ]) });
    }
    if (!services.VBoxService) {
      add({ id: 'vm.tools', category, severity: 'info', impact: 'low', title: 'Не установлены Дополнения гостевой ОС VirtualBox',
        recommendation: 'Меню ВМ «Устройства» → «Подключить образ диска Дополнений гостевой ОС», запустите VBoxWindowsAdditions.exe и перезагрузите ВМ.' });
    }
  }
  if (hv === 'xen' && !drivers.has('xenvbd')) {
    add({ id: server ? 'srv.vm_tools' : 'vm.tools', category, severity: 'warning', impact: 'high', title: 'Не установлены PV-драйверы Xen',
      details: 'Без паравиртуальных драйверов диск и сеть работают через медленную эмуляцию.',
      recommendation: 'Установите XCP-ng Windows PV Tools (https://github.com/xcp-ng/win-pv-drivers/releases) или Citrix VM Tools и перезагрузите ВМ.' });
  }

  // ---------------- признак SSD у быстрого виртуального диска
  const hddFlag = vdisks.filter((dk) => dk.speed === 'fast' && /hdd/i.test(dk.mediaReported || ''));
  if (hddFlag.length && ['vmware', 'kvm', 'virtualbox'].includes(hv)) {
    const how = {
      vmware: 'выключите ВМ → «Edit Settings» → «VM Options» → «Advanced» → «Edit Configuration» → добавьте параметр scsi0:0.virtualSSD = 1 (номер контроллера и диска — из «Virtual Device Node»; для NVMe: nvme0:0.virtualSSD = 1).',
      kvm: 'Proxmox: «Hardware» → диск → «Edit» → «Advanced» → отметьте «SSD emulation» и «Discard» (или qm set <VMID> --scsi0 <диск>,ssd=1,discard=on), затем выключите и включите ВМ.',
      virtualbox: '«Настроить» → «Носители» → выберите диск → отметьте «Твердотельный накопитель (SSD)».',
    }[hv];
    add({ id: server ? 'srv.vm_ssd_flag' : 'vm.ssd_flag', category, severity: 'info', impact: 'low',
      title: hddFlag.length > 1
        ? `Диски ${hddFlag.map((dk) => dk.letter + ':').join(', ')} быстрые, но Windows считает их жёсткими дисками (HDD)`
        : `Диск ${hddFlag[0].letter}: быстрый, но Windows считает его жёстким диском (HDD)`,
      details: `Замер показал скорость SSD (${hddFlag.map((dk) => `${dk.letter}: ${latencyText(dk)}`).join('; ')}), а гипервизор передаёт Windows признак «HDD». Из-за этого «Оптимизация дисков» по расписанию дефрагментирует диск вместо команды TRIM: лишняя запись, рост тонких (динамических) дисков на хосте.`,
      recommendation: `Передайте Windows признак SSD: ${how} После этого в Windows «Оптимизация дисков» покажет «Твёрдотельный накопитель».` });
  }
}

/** Рекомендация для медленного виртуального хранилища */
function vmSlowStorageRecommendation(hv, opt = {}) {
  return `Скорость виртуального диска задаётся на хосте (${hvLabel(hv)}), а не в Windows. Что сделать:\n${storageSteps(hv, opt)}\nПосле изменений запустите проверку ещё раз: задержка чтения должна стать меньше 1 мс.`;
}

module.exports = { analyzeVm, vmSlowStorageRecommendation, GENERIC_CPU };
