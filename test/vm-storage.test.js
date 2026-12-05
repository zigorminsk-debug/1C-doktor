'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { analyze } = require('../src/core/analyzer');
const { analyzeServer } = require('../src/core/server');
const { speedClass, normalizeDisk, hypervisorOf, storageSteps, resourceSteps } = require('../src/core/storage');

const PLATFORM = 'C:\\Program Files\\1cv8\\8.3.24.1548';
const probe = (readMs, writeMs) => ({ read: readMs === null ? null : { n: 160, med: readMs, p90: readMs * 1.5, min: readMs / 2 }, write: writeMs === null ? null : { n: 80, med: writeMs, p90: writeMs * 1.5, min: writeMs / 2 } });

function vmCollect({ hv = 'vmware', media = 'HDD', bus = 'SAS', model = 'VMware Virtual disk', readMs = 0.3, writeMs = 0.6, vm = {}, cpu = 'Intel(R) Xeon(R) Gold 6248R', memModules = true } = {}) {
  return {
    systemDrive: 'C',
    os: { caption: 'Microsoft Windows Server 2022 Standard', build: '20348', totalMemMB: 16384, freeMemMB: 8000, uptimeHours: 5, isVirtual: true, hypervisor: hv, manufacturer: 'VMware, Inc.', model: 'VMware7,1' },
    cpu: { name: cpu, cores: 4, logical: 4, maxClockMHz: 3000 },
    vm: Object.assign({ isVirtual: true, hypervisor: hv, controllers: [], drivers: [], services: {} }, vm),
    disks: [{ letter: 'C', type: 'local', media, mediaReported: media, virtual: true, bus, model, sizeGB: 100, freeGB: 50, diskNumber: 0 }],
    diskProbe: readMs === null && writeMs === null ? {} : { C: Object.assign({ letter: 'C' }, probe(readMs, writeMs)) },
    smart: { access: true, disks: [{ id: '0', model, media, health: 'Healthy', temperature: 80, wear: 95 }], trimDisabled: false },
    memoryModules: memModules ? { modules: [{ sizeMB: 16384, speed: 0, configured: 0, slot: 'RAM slot #0' }], slots: 4 } : undefined,
    caches: [{ root: 'C:\\Users\\u\\AppData\\Local\\1C\\1cv8', real: 'C:\\Users\\u\\AppData\\Local\\1C\\1cv8', dirs: [] }],
    locations: { platform: [{ path: PLATFORM, real: PLATFORM }] },
    tuning: { writeCache: [{ disk: 0, model, letters: ['C'], cacheEnabled: false }], nics: [] },
  };
}
const discover = { installs: [{ version: '8.3.24.1548', path: PLATFORM, bin: PLATFORM + '\\bin', arch: 'x64' }] };
const run = (collect) => analyze({ discover, collect, measurement: null, context: {}, bases: [] });
const ids = (r) => r.findings.map((f) => f.id);
const byId = (r, id) => r.findings.find((f) => f.id === id);

test('speedClass: границы по чтению и по записи', () => {
  assert.strictEqual(speedClass(probe(0.2, 0.5)), 'fast');
  assert.strictEqual(speedClass(probe(2, 3)), 'medium');
  assert.strictEqual(speedClass(probe(9, 12)), 'slow');
  assert.strictEqual(speedClass(probe(null, 0.8)), 'fast');
  assert.strictEqual(speedClass(probe(null, 20)), 'slow');
  assert.strictEqual(speedClass(null), null);
  assert.strictEqual(speedClass({ read: { n: 3, med: 20 } }), null, 'мало замеров — не судим');
});

test('ВМ VMware на SSD: «HDD» от виртуального контроллера не принимается, советов «купить SSD» нет', () => {
  const r = run(vmCollect());
  const list = ids(r);
  for (const bad of ['disk.system_hdd', 'disk.onec_hdd', 'disk.hot', 'disk.ssd_wear', 'sys.ram_single_channel', 'tune.write_cache.0']) assert.ok(!list.includes(bad), 'лишнее: ' + bad);
  const ok = byId(r, 'disk.system_ssd');
  assert.ok(ok, 'системный диск определён как быстрый');
  assert.match(ok.title, /виртуальный диск, по скорости — SSD/);
  assert.ok(byId(r, 'system.virtual'));
  assert.match(byId(r, 'system.virtual').title, /VMware/);
  // признак SSD: быстрый диск, но гипервизор сообщает HDD
  const flag = byId(r, 'vm.ssd_flag');
  assert.ok(flag, 'vm.ssd_flag');
  assert.match(flag.recommendation, /virtualSSD = 1/);
  // VMware Tools не запущены
  assert.ok(byId(r, 'vm.tools'));
});

test('ВМ на медленном хранилище: понятная находка с пошаговой инструкцией для гипервизора', () => {
  const r = run(vmCollect({ hv: 'kvm', media: 'HDD', bus: 'SCSI', model: 'QEMU QEMU HARDDISK', readMs: 9, writeMs: 15, vm: { drivers: ['vioscsi'], controllers: ['Red Hat VirtIO SCSI pass-through controller'], services: { 'QEMU-GA': 'Running' } } }));
  assert.ok(!byId(r, 'disk.system_hdd'), 'не «жёсткий диск», а медленное хранилище ВМ');
  const f = byId(r, 'disk.system_slow_vm');
  assert.ok(f, 'disk.system_slow_vm');
  assert.match(f.details, /9,00 мс/);
  assert.match(f.recommendation, /Move Storage/);
  assert.match(f.recommendation, /\n1\. /, 'нумерованные шаги');
  assert.ok(!byId(r, 'vm.controller'), 'VirtIO уже стоит');
  assert.ok(!byId(r, 'vm.ssd_flag'), 'диск медленный — признак SSD не советуем');
});

test('ВМ без замера: тип диска не выдумывается', () => {
  const r = run(vmCollect({ readMs: null, writeMs: null }));
  assert.ok(!byId(r, 'disk.system_hdd'));
  assert.ok(!byId(r, 'disk.system_ssd'));
  const p = r.params.find((x) => x.name === 'Диск C:');
  assert.match(p.value, /скорость не измерена/);
});

test('Hyper-V: «не определено» + средняя скорость, динамическая память', () => {
  const r = run(vmCollect({ hv: 'hyperv', media: 'Unspecified', bus: 'SCSI', model: 'Msft Virtual Disk', readMs: 2.2, writeMs: 3, vm: { dynamicMemory: true } }));
  assert.ok(byId(r, 'disk.system_vm_medium'));
  assert.match(byId(r, 'disk.system_vm_medium').recommendation, /Move-VMStorage/);
  const dm = byId(r, 'vm.dynamic_memory');
  assert.ok(dm);
  assert.match(dm.recommendation, /DynamicMemoryEnabled \$false/);
});

test('Proxmox: обобщённый процессор, эмулируемый SATA, нет гостевого агента', () => {
  const r = run(vmCollect({ hv: 'kvm', media: 'HDD', bus: 'SATA', model: 'QEMU HARDDISK', cpu: 'QEMU Virtual CPU version 2.5+', vm: { controllers: ['Standard SATA AHCI Controller'], drivers: [] } }));
  assert.match(byId(r, 'vm.cpu_generic').recommendation, /Type»: host/);
  assert.match(byId(r, 'vm.controller').recommendation, /VirtIO SCSI single/);
  assert.ok(byId(r, 'vm.agent'));
  assert.match(byId(r, 'vm.ssd_flag').recommendation, /ssd=1/);
});

test('физический компьютер: замер уточняет «не определено» и находит медленный SSD', () => {
  const ctx = { vm: false, probe: { C: probe(0.15, 0.4), D: probe(11, 14), E: probe(6, 9) } };
  const c = normalizeDisk({ letter: 'C', type: 'local', media: 'Unspecified', bus: 'RAID' }, ctx);
  assert.strictEqual(c.media, 'SSD');
  assert.strictEqual(c.mediaSource, 'probe');
  const d = normalizeDisk({ letter: 'D', type: 'local', media: 'HDD', bus: 'SATA' }, ctx);
  assert.strictEqual(d.media, 'HDD');
  const e = normalizeDisk({ letter: 'E', type: 'local', media: 'SSD', bus: 'SATA', model: 'Cheap SSD' }, ctx);
  assert.strictEqual(e.media, 'SSD');
  assert.strictEqual(e.slowSsd, true);
  // идемпотентность
  normalizeDisk(c, ctx);
  assert.strictEqual(c.mediaReported, 'Unspecified');
  // NVMe без признака в ВМ (VMware NVMe-контроллер) — не SSD без замера
  const v = normalizeDisk({ letter: 'F', type: 'local', media: 'Unspecified', bus: 'NVMe', model: 'VMware Virtual NVMe Disk' }, { vm: true, probe: {} });
  assert.strictEqual(v.media, 'Unspecified');
});

test('медленный SSD на физическом ПК — находка с инструкцией', () => {
  const c = vmCollect({ media: 'SSD', bus: 'SATA', model: 'Cheap SSD', readMs: 7, writeMs: 9 });
  c.os.isVirtual = false; delete c.os.hypervisor; c.vm = { isVirtual: false }; c.disks[0].virtual = false;
  const r = run(c);
  assert.ok(byId(r, 'disk.ssd_slow'));
  assert.match(byId(r, 'disk.ssd_slow').recommendation, /AHCI/);
  assert.ok(!byId(r, 'system.virtual'));
});

test('hypervisorOf: старые отчёты без поля vm', () => {
  assert.strictEqual(hypervisorOf({ os: { isVirtual: true, manufacturer: 'Microsoft Corporation', model: 'Virtual Machine' } }), 'hyperv');
  assert.strictEqual(hypervisorOf({ os: { isVirtual: true, manufacturer: 'QEMU', model: 'Standard PC (Q35 + ICH9, 2009)' } }), 'kvm');
  assert.strictEqual(hypervisorOf({ os: { isVirtual: false, manufacturer: 'Dell Inc.', model: 'OptiPlex 7090' } }), '');
});

test('инструкции есть для всех гипервизоров и пронумерованы', () => {
  for (const hv of ['hyperv', 'azure', 'vmware', 'kvm', 'virtualbox', 'xen', 'parallels', 'aws', 'gcp', 'nutanix', 'other']) {
    assert.match(storageSteps(hv), /^1\. .+\n2\. /s, hv);
    assert.match(resourceSteps(hv, { server: true }), /^1\. /, hv);
  }
});

test('сервер в ВМ: SQL на SSD-хранилище не считается «на HDD»', () => {
  const base = {
    timestamp: '2026-12-01T10:00:00Z',
    machine: { caption: 'Windows Server 2022', totalMemMB: 32768, freeMemMB: 8000, cpu: 'Intel Xeon', cores: 8, logical: 8, isVirtual: true, hypervisor: 'vmware', powerGuid: '8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c' },
    vm: { isVirtual: true, hypervisor: 'vmware', controllers: ['VMware PVSCSI Controller'], drivers: ['pvscsi'], services: { VMTools: 'Running' } },
    services: [{ kind: 'mssql', name: 'MSSQLSERVER', state: 'Running', startMode: 'Auto' }],
    mssql: [{ instance: 'MSSQLSERVER', databases: [{ name: 'buh', dataMB: 10000, logMB: 500, recovery: 'SIMPLE', dataFile: 'E:\\SQL\\buh.mdf', logFile: 'E:\\SQL\\buh_log.ldf',
      dataDrive: { letter: 'E', media: 'HDD', mediaReported: 'HDD', virtual: true, bus: 'SAS', model: 'VMware Virtual disk' },
      logDrive: { letter: 'E', media: 'HDD', mediaReported: 'HDD', virtual: true, bus: 'SAS', model: 'VMware Virtual disk' } }] }],
  };
  const fast = analyzeServer(Object.assign({}, JSON.parse(JSON.stringify(base)), { diskProbe: { E: probe(0.25, 0.5) } }));
  assert.ok(!fast.findings.some((f) => f.id.startsWith('sql.hdd.')), 'быстрое хранилище — не HDD');
  assert.ok(fast.findings.some((f) => f.id === 'srv.vm'));
  const slow = analyzeServer(Object.assign({}, JSON.parse(JSON.stringify(base)), { diskProbe: { E: probe(12, 20) } }));
  const f = slow.findings.find((x) => x.id.startsWith('sql.hdd.'));
  assert.ok(f, 'медленное хранилище — находка');
  assert.match(f.title, /медленном виртуальном диске/);
  assert.match(f.recommendation, /Change storage only/);
  const none = analyzeServer(JSON.parse(JSON.stringify(base)));
  assert.ok(!none.findings.some((x) => x.id.startsWith('sql.hdd.')), 'без замера тип не выдумывается');
});
