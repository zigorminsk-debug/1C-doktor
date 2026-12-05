'use strict';
/**
 * Хранилище и виртуальные машины (v1.6).
 *
 * Windows узнаёт тип диска (SSD/HDD) у контроллера. В виртуальной машине это виртуальный контроллер,
 * и он ничего не знает о настоящем хранилище: Hyper-V отвечает «не определено», VMware и KVM — обычно «HDD»,
 * даже если виртуальный диск лежит на NVMe. Поэтому для виртуальных дисков (и для дисков, тип которых
 * Windows не знает) тип определяется по замеру: задержка случайного чтения 4 КБ мимо кэша Windows
 * и задержка записи со сквозной записью (collect.ps1 / server.ps1 → diskProbe, src/ps/storage.ps1).
 *
 * Здесь же — пошаговые инструкции по настройке виртуальной машины для каждого гипервизора.
 */

const VIRTUAL_DISK_RE = /virtual|vmware|qemu|vbox|virtio|red hat|xensrc|\bxen\b|pvdisk|nutanix|vdisk|amazon elastic|persistentdisk|google|hyper-v|msft/i;

// задержка случайного чтения 4 КБ (медиана), мс
const READ_FAST = 1.2; // SSD/NVMe, в т.ч. через гипервизор
const READ_SLOW = 6; // HDD (7200 об/мин — 8–12 мс, 10–15 тыс. об/мин — 4–7 мс), RAID из HDD, перегруженное хранилище
// задержка записи 4 КБ со сквозной записью (если чтение измерить не удалось), мс
const WRITE_FAST = 1.5;
const WRITE_SLOW = 8;

const HV = {
  hyperv: 'Microsoft Hyper-V',
  azure: 'Microsoft Azure',
  vmware: 'VMware (vSphere/ESXi, Workstation)',
  kvm: 'KVM/QEMU (Proxmox VE, oVirt, OpenStack, libvirt)',
  virtualbox: 'Oracle VirtualBox',
  xen: 'Xen (XCP-ng, Citrix Hypervisor)',
  parallels: 'Parallels',
  aws: 'Amazon EC2',
  gcp: 'Google Cloud',
  nutanix: 'Nutanix AHV',
  other: 'гипервизор не определён',
};

/** Гипервизор по данным сборщика; для старых отчётов — по производителю и модели */
function hypervisorOf(c) {
  const os = (c && (c.os || c.machine)) || {};
  const vm = (c && c.vm) || {};
  if (vm.hypervisor) return vm.hypervisor;
  if (os.hypervisor) return os.hypervisor;
  const s = `${os.manufacturer || ''} ${os.model || ''}`;
  if (!os.isVirtual && !s.trim()) return '';
  if (/vmware/i.test(s)) return 'vmware';
  if (/virtualbox|innotek/i.test(s)) return 'virtualbox';
  if (/parallels/i.test(s)) return 'parallels';
  if (/amazon ec2/i.test(s)) return 'aws';
  if (/google/i.test(s)) return 'gcp';
  if (/nutanix/i.test(s)) return 'nutanix';
  if (/xen|hvm domu/i.test(s)) return 'xen';
  if (/qemu|kvm|bochs|standard pc \(/i.test(s)) return 'kvm';
  if (/microsoft/i.test(s) && /virtual/i.test(s)) return 'hyperv';
  return os.isVirtual ? 'other' : '';
}
function hvLabel(hv) { return HV[hv] || HV.other; }

/** Класс скорости по замеру: fast / medium / slow / null (нет данных) */
function speedClass(p) {
  if (!p) return null;
  const r = p.read && p.read.n >= 20 ? p.read.med : null;
  if (r !== null && r !== undefined) return r < READ_FAST ? 'fast' : r < READ_SLOW ? 'medium' : 'slow';
  const w = p.write && p.write.n >= 10 ? p.write.med : null;
  if (w !== null && w !== undefined) return w < WRITE_FAST ? 'fast' : w < WRITE_SLOW ? 'medium' : 'slow';
  return null;
}

const ms = (v) => (v === null || v === undefined ? '?' : (v < 10 ? v.toFixed(2) : v.toFixed(1)).replace('.', ',') + ' мс');

/** «чтение 0,31 мс, запись 0,85 мс» */
function latencyText(dk) {
  const p = dk && dk.probe;
  if (!p) return '';
  const parts = [];
  if (p.read && p.read.n) parts.push(`чтение ${ms(p.read.med)}${p.read.p90 > p.read.med * 3 && p.read.p90 > 5 ? ` (у 10% операций — дольше ${ms(p.read.p90)})` : ''}`);
  if (p.write && p.write.n) parts.push(`запись ${ms(p.write.med)}`);
  return parts.join(', ');
}

/**
 * Приводит описание диска к «настоящему» типу. Идемпотентна.
 * media — для правил анализа: 'SSD' / 'HDD' / 'Unspecified';
 * mediaReported — что сообщила Windows; virtual — виртуальный диск; speed — класс по замеру;
 * mediaSource — 'windows' | 'probe' (тип определён замером) | 'unknown'; slowSsd — SSD по паспорту, но медленный.
 */
function normalizeDisk(dk, ctx) {
  if (!dk || typeof dk !== 'object' || dk.type === 'network' || !dk.letter) return dk;
  if (dk.mediaReported === undefined) dk.mediaReported = dk.media || 'Unspecified';
  const rep = dk.mediaReported || 'Unspecified';
  if (dk.virtual === undefined) dk.virtual = !!(ctx.vm && dk.bus !== 'USB') || VIRTUAL_DISK_RE.test(dk.model || '');
  const p = ctx.probe && ctx.probe[String(dk.letter).toUpperCase()];
  if (p && (p.read || p.write)) dk.probe = { read: p.read || null, write: p.write || null };
  const sp = speedClass(dk.probe);
  dk.speed = sp;
  let media = rep === 'SCM' ? 'SSD' : rep;
  let source = 'windows';
  dk.slowSsd = false;
  if (dk.virtual) {
    // тип, который «видит» Windows в ВМ, ничего не говорит о реальном хранилище
    media = sp === 'fast' ? 'SSD' : sp === 'slow' ? 'HDD' : 'Unspecified';
    source = sp ? 'probe' : 'unknown';
  } else if (sp) {
    if (media !== 'SSD' && media !== 'HDD') { media = sp === 'fast' ? 'SSD' : sp === 'slow' ? 'HDD' : 'Unspecified'; source = 'probe'; } else if (media === 'HDD' && sp === 'fast') { media = 'SSD'; source = 'probe'; } else if (media === 'SSD' && sp === 'slow') dk.slowSsd = true;
  }
  dk.media = media;
  dk.mediaSource = source;
  return dk;
}

/** Нормализует все описания дисков в данных сборщика рабочей станции */
function normalizeCollect(c) {
  if (!c) return c;
  const ctx = { vm: !!(c.os && c.os.isVirtual), probe: c.diskProbe || {} };
  for (const dk of c.disks || []) normalizeDisk(dk, ctx);
  const byLetter = new Map((c.disks || []).filter((x) => x && x.letter).map((x) => [String(x.letter).toUpperCase(), x]));
  for (const b of c.bases || []) {
    if (b && b.drive && b.drive.letter) {
      const same = byLetter.get(String(b.drive.letter).toUpperCase());
      if (same) b.drive = same; else normalizeDisk(b.drive, ctx);
    }
  }
  return c;
}

/** Нормализует диски в данных проверки сервера (srvinfo, MS SQL, PostgreSQL) */
function normalizeServer(d) {
  if (!d) return d;
  const mach = d.machine || {};
  const ctx = { vm: !!mach.isVirtual, probe: d.diskProbe || {} };
  const norm = (x) => normalizeDisk(x, ctx);
  for (const s of d.srvinfo || []) norm(s.drive);
  for (const ms of [].concat(d.mssql || [])) for (const db of (ms && ms.databases) || []) { norm(db.dataDrive); norm(db.logDrive); }
  for (const pg of [].concat(d.postgres || d.pg || [])) if (pg) norm(pg.drive);
  return d;
}

/** Человеческое описание типа диска */
function mediaText(dk) {
  if (!dk) return 'диск не определён';
  if (dk.type === 'network') return 'сетевой диск';
  if (dk.virtual) {
    const sp = dk.speed;
    return sp === 'fast' ? 'виртуальный диск, по скорости — SSD' : sp === 'slow' ? 'виртуальный диск, по скорости — как HDD' : sp === 'medium' ? 'виртуальный диск, средняя скорость' : 'виртуальный диск, скорость не измерена';
  }
  const probe = dk.mediaSource === 'probe' ? ' (по замеру)' : '';
  if (dk.media === 'SSD') return (dk.bus === 'NVMe' ? 'SSD NVMe' : 'SSD') + probe + (dk.slowSsd ? ', но работает медленно' : '');
  if (dk.media === 'HDD') return 'HDD (жёсткий диск)' + probe;
  return 'тип не определён';
}

// ---------------------------------------------------------------- инструкции

const steps = (arr) => arr.filter(Boolean).map((s, i) => `${i + 1}. ${s}`).join('\n');

/** Где лежит виртуальный диск и как подключён: перенос на SSD, контроллер, кэш, TRIM */
function storageSteps(hv, opt = {}) {
  const db = opt.db; // диски СУБД / файловых баз
  switch (hv) {
    case 'hyperv':
      return steps([
        'На хосте Hyper-V откройте «Диспетчер Hyper-V» → ВМ → «Параметры» → «Жёсткий диск» и посмотрите путь к файлу .vhdx. Он должен лежать на томе хоста, который находится на SSD/NVMe (или на быстром общем хранилище).',
        'Если файл на HDD — перенесите его без остановки ВМ: ВМ → «Переместить» → «Переместить хранилище виртуальной машины», или в PowerShell на хосте: Move-VMStorage -VMName "<имя ВМ>" -DestinationStoragePath "D:\\Hyper-V\\<имя ВМ>" (D: — том на SSD).',
        'Удалите ненужные контрольные точки (снимки): ВМ → «Контрольные точки» → «Удалить поддерево». Работа «поверх» контрольной точки (файлы .avhdx) замедляет каждое чтение.',
        'Проверьте, что для диска не ограничены операции ввода-вывода: «Жёсткий диск» → «Качество обслуживания» — снимите «Включить управление качеством обслуживания» (или в PowerShell: Get-VMHardDiskDrive -VMName "<имя ВМ>" | Set-VMHardDiskDrive -MaximumIOPS 0).',
        db ? 'Для дисков с базами и СУБД используйте диск фиксированного размера: выключите ВМ и выполните на хосте Convert-VHD -Path "<старый>.vhdx" -DestinationPath "<новый>.vhdx" -VHDType Fixed, затем подключите новый файл.' : 'Для ВМ с файловыми базами или СУБД используйте диск фиксированного размера (Convert-VHD … -VHDType Fixed при выключенной ВМ).',
        'Дополнительные диски с базами подключайте к «SCSI-контроллеру» (у ВМ 1-го поколения системный диск на IDE — это допустимо, но новые диски — только на SCSI).',
      ]);
    case 'azure':
      return steps([
        'Портал Azure → ВМ → «Диски»: тип диска с системой и базами должен быть «SSD (цен. категория «Премиум»)», «SSD уровня «Премиум» v2» или «Ultra». «HDD (цен. категория «Стандартный»)» и «SSD (цен. категория «Стандартный»)» для 1С и СУБД медленные.',
        'Смена типа: остановите (освободите) ВМ → «Диски» → выберите диск → «Размер и производительность» → тип «Премиум SSD» и размер с нужным числом операций в секунду → «Сохранить».',
        'Кэширование на узле: для дисков с данными СУБД и файловыми базами — «Только для чтения», для диска с журналом транзакций — «Нет».',
        'Размер ВМ должен поддерживать премиум-хранилище (серии с буквой «s», например Dsv5, Esv5), а лимит ВМ по операциям ввода-вывода должен быть не меньше суммы лимитов дисков.',
        'Временный диск D: — самый быстрый, но очищается при перезапуске ВМ: годится только для tempdb и временных файлов.',
      ]);
    case 'vmware':
      return steps([
        'vSphere Client → ВМ → «Edit Settings» → «Hard disk» → посмотрите хранилище (datastore). Оно должно быть на SSD/NVMe или на all-flash системе хранения.',
        'Если хранилище на HDD — перенесите диск без остановки: ВМ → «Migrate» → «Change storage only» → выберите хранилище на SSD; для дисков с базами и СУБД в «Select virtual disk format» выберите «Thick Provision Eager Zeroed».',
        'Контроллер дисков — «VMware Paravirtual» (PVSCSI) или «NVMe Controller», а не «LSI Logic SAS»: сначала установите VMware Tools (в них драйвер pvscsi), затем «Edit Settings» → «Add New Device» → «SCSI Controller» → «VMware Paravirtual» и переключите на него диски (поле «Virtual Device Node»).',
        'Чтобы Windows видела диск как SSD (правильная оптимизация и TRIM): выключите ВМ → «Edit Settings» → «VM Options» → «Advanced» → «Edit Configuration» → «Add Configuration Params»: scsi0:0.virtualSSD = 1 (цифры — номер контроллера и диска, см. «Virtual Device Node»; для NVMe — nvme0:0.virtualSSD = 1).',
        'Удалите старые снимки: ВМ → «Snapshots» → «Manage Snapshots» → «Delete All». Работа поверх снимка (delta-файлы) замедляет диск.',
        'Проверьте ограничения: «Edit Settings» → «Hard disk» → «Limit - IOPS» = «Unlimited»; «Shares» — «Normal» или «High».',
      ]);
    case 'kvm':
      return steps([
        'Proxmox VE: ВМ → «Hardware» → «Hard Disk» → «Disk Action» → «Move Storage» → выберите хранилище на SSD/NVMe (для LVM-thin и ZFS формат raw, для каталога — qcow2 или raw). Перенос работает без остановки ВМ.',
        'ВМ → «Options» → «SCSI Controller» → «VirtIO SCSI single». Для каждого диска («Hardware» → «Hard Disk» → «Edit»): шина «SCSI», отметьте «IO thread», «Discard» и «SSD emulation» (в «Advanced»), «Cache» — «Default (No cache)»; при ИБП и контроллере с батареей можно «Write back».',
        'То же одной командой на хосте: qm set <VMID> --scsihw virtio-scsi-single --scsi0 <хранилище>:<диск>,iothread=1,discard=on,ssd=1,cache=none (затем полностью выключите и включите ВМ).',
        'В Windows установите драйверы VirtIO с образа virtio-win.iso (vioscsi, NetKVM, Balloon) и QEMU Guest Agent; в Proxmox включите «Options» → «QEMU Guest Agent». Если системный диск сейчас на IDE или SATA: сначала добавьте временный маленький диск на шине SCSI, чтобы Windows установила драйвер vioscsi, затем переключите системный диск на SCSI (Detach → Edit → Bus: SCSI) и поправьте «Boot Order».',
        'libvirt/virt-manager: для диска <driver name="qemu" type="raw" cache="none" io="native" discard="unmap"/>, шина bus="scsi" с контроллером model="virtio-scsi", в <target> добавьте rotation_rate="1" — Windows увидит SSD.',
      ]);
    case 'virtualbox':
      return steps([
        'Файл диска .vdi должен лежать на SSD хоста: «Файл» → «Инструменты» → «Менеджер виртуальных носителей» → выберите диск → «Переместить».',
        '«Настроить» → «Носители» → выберите диск → отметьте «Твердотельный накопитель (SSD)»; контроллер — «SATA (AHCI)» или «NVMe», не IDE.',
        'Для дисков с базами используйте фиксированный размер: «Менеджер виртуальных носителей» → «Копировать» → формат VDI → «Фиксированный виртуальный жёсткий диск».',
        'Установите «Дополнения гостевой ОС»: меню ВМ «Устройства» → «Подключить образ диска Дополнений гостевой ОС».',
      ]);
    case 'xen':
      return steps([
        'XCP-ng Center / Xen Orchestra: ВМ → «Storage» → диск → «Move» → выберите хранилище (SR) на SSD.',
        'Установите в Windows PV-драйверы (XCP-ng Windows PV Tools или Citrix VM Tools): без них диск и сеть работают в медленном режиме эмуляции.',
        'Удалите старые снимки ВМ («Snapshots» → «Delete»).',
      ]);
    case 'parallels':
      return steps([
        'Файл ВМ (.pvm) должен лежать на SSD Mac/ПК.',
        '«Конфигурация» → «Оборудование» → «Жёсткий диск» → «Дополнительно»: отметьте «Включить TRIM» и при необходимости «Сжимать диск автоматически» отключите.',
        'Установите Parallels Tools (меню «Действия» → «Установить Parallels Tools»).',
      ]);
    case 'aws':
      return steps([
        'Консоль EC2 → «Volumes»: тип тома gp3 (задайте 6000+ операций в секунду и 250+ МБ/с) или io2; тома st1/sc1 и старые standard (magnetic) для 1С не подходят. Тип меняется без остановки: «Actions» → «Modify volume».',
        'Тип инстанса должен быть EBS-optimized с достаточной полосой (линейки m6i, r6i и новее).',
        'Локальный NVMe-диск (instance store) — самый быстрый, но очищается при остановке: только для tempdb и временных файлов.',
      ]);
    case 'gcp':
      return steps([
        'Консоль Google Cloud → Compute Engine → «Disks»: тип диска pd-ssd, pd-balanced или Hyperdisk; pd-standard для 1С медленный.',
        'Производительность диска растёт с его размером и числом vCPU — проверьте лимиты в описании типа диска.',
      ]);
    case 'nutanix':
      return steps([
        'Prism → ВМ → «Update»: диски должны быть на шине SCSI с драйверами Nutanix VirtIO; установите Nutanix Guest Tools.',
        'Контейнер хранилища — с уровнем SSD; для дисков СУБД отключите дедупликацию при записи.',
      ]);
    default:
      return steps([
        'Разместите виртуальный диск ВМ на хранилище хоста из SSD/NVMe.',
        'Используйте паравиртуальный контроллер дисков (VirtIO, PVSCSI, SCSI Hyper-V) вместо эмулированного IDE/SATA и установите в Windows драйверы/инструменты гипервизора.',
        'Удалите старые снимки ВМ и снимите ограничения операций ввода-вывода для диска.',
      ]);
  }
}

/** Память и процессор ВМ: без динамической памяти и «раздувания», правильный тип процессора */
function resourceSteps(hv, opt = {}) {
  const role = opt.server ? 'сервера 1С и СУБД' : '1С';
  switch (hv) {
    case 'hyperv':
      return steps([
        `ВМ → «Параметры» → «Память»: снимите «Включить динамическую память» и задайте фиксированный объём (для ${role} — всю нужную память сразу). PowerShell на хосте при выключенной ВМ: Set-VMMemory -VMName "<имя ВМ>" -DynamicMemoryEnabled $false -StartupBytes 16GB.`,
        '«Процессор»: число виртуальных процессоров — не больше числа физических ядер одного процессора хоста (чтобы ВМ не растягивалась на два NUMA-узла); «Резерв» — 100% для серверов 1С и СУБД.',
        'На самом хосте включите схему электропитания «Высокая производительность» и режим «Performance» в BIOS/UEFI — экономия энергии хоста замедляет все ВМ.',
      ]);
    case 'vmware':
      return steps([
        `«Edit Settings» → «Memory» → «Reservation»: отметьте «Reserve all guest memory (All locked)» — для ${role} память не будет отбираться «раздуванием» (ballooning) и уходить в файл подкачки хоста.`,
        '«CPU»: не выделяйте vCPU «с запасом» (лишние vCPU увеличивают ожидание планировщика); «Cores per Socket» — так, чтобы ВМ помещалась в один физический процессор; «Limit» = «Unlimited».',
        'На хосте ESXi: «Configure» → «Hardware» → «Power Management» → «High performance».',
      ]);
    case 'kvm':
      return steps([
        'Proxmox: «Hardware» → «Processors» → «Type»: host (или x86-64-v3 в кластере с разными процессорами) — с типом по умолчанию (kvm64, x86-64-v2-AES) ВМ не получает часть инструкций процессора.',
        `«Hardware» → «Memory» → «Advanced»: снимите «Ballooning Device» или задайте «Minimum memory» равным «Memory» — для ${role} память не должна отбираться у ВМ.`,
        'Для ВМ с несколькими сокетами включите «Enable NUMA». После изменений полностью выключите и включите ВМ (не перезагрузка из Windows).',
        'На хосте: регулятор частоты процессора «performance» (cpupower frequency-set -g performance) и режим «Performance» в BIOS.',
      ]);
    case 'virtualbox':
      return steps([
        '«Настроить» → «Система» → «Процессор»: число процессоров не больше физических ядер хоста; «Ускорение» → «Интерфейс паравиртуализации» — «По умолчанию».',
        '«Система» → «Материнская плата»: памяти столько, чтобы хосту осталось не меньше 4 ГБ.',
      ]);
    default:
      return steps([
        `Зарезервируйте за ВМ всю память (без динамической памяти и «раздувания»/ballooning) — для ${role} это особенно важно.`,
        'Не выделяйте лишних vCPU; ВМ должна помещаться в один физический процессор хоста.',
        'На хосте включите режим максимальной производительности электропитания.',
      ]);
  }
}

module.exports = {
  HV, hypervisorOf, hvLabel, speedClass, latencyText, normalizeDisk, normalizeCollect, normalizeServer, mediaText,
  storageSteps, resourceSteps, steps, VIRTUAL_DISK_RE, READ_FAST, READ_SLOW,
};
