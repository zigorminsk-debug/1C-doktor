'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { analyze } = require('../src/core/analyzer');

function run(collect, ctx, bases) {
  return analyze({ discover: {}, collect, measurement: null, context: ctx || {}, bases: bases || [] });
}
const ids = (r) => r.findings.map((f) => f.id);
const byId = (r, id) => r.findings.find((f) => f.id === id);

const GOOD = {
  sysMain: { status: 'Running', startType: 'Automatic' }, prefetcher: 3,
  lastAccess: { raw: 2147483651, systemManaged: true, disabled: true },
  tcpAutoTuning: 'Normal', powerThrottlingOff: false, dnsCache: { start: 2, status: 'Running' },
  writeCache: [{ disk: 0, letters: ['C'], cacheEnabled: true }], vbs: { status: 0, running: [] },
};

test('tuning: всё в порядке — только tune.ok', () => {
  const r = run({ os: { caption: 'Windows 11 Pro' }, tuning: GOOD });
  const t = ids(r).filter((x) => x.startsWith('tune.'));
  assert.deepStrictEqual(t, ['tune.ok']);
});

test('tuning: без секции tuning (старые данные) — проверок нет', () => {
  const r = run({ os: { caption: 'Windows 10 Pro' } });
  assert.ok(!ids(r).some((x) => x.startsWith('tune.')));
});

test('tuning: SysMain отключён — предупреждение при HDD, исправление sysmain_on', () => {
  const tn = Object.assign({}, GOOD, { sysMain: { status: 'Stopped', startType: 'Disabled' }, prefetcher: 0 });
  const hdd = run({ os: { caption: 'Windows 10 Pro' }, systemDrive: 'C', disks: [{ letter: 'C', type: 'local', media: 'HDD' }], tuning: tn });
  const f = byId(hdd, 'tune.sysmain_off');
  assert.ok(f);
  assert.strictEqual(f.severity, 'warning');
  assert.strictEqual(f.fix.action, 'sysmain_on');
  assert.ok(f.fix.admin);
  const ssd = run({ os: { caption: 'Windows 10 Pro' }, systemDrive: 'C', disks: [{ letter: 'C', type: 'local', media: 'SSD' }], tuning: tn });
  assert.strictEqual(byId(ssd, 'tune.sysmain_off').severity, 'info');
  // на Windows Server SysMain по умолчанию выключена — не считаем проблемой
  const srv = run({ os: { caption: 'Microsoft Windows Server 2022 Standard' }, tuning: tn });
  assert.ok(!byId(srv, 'tune.sysmain_off'));
});

test('tuning: автонастройка TCP отключена — предупреждение для серверных баз', () => {
  const tn = Object.assign({}, GOOD, { tcpAutoTuning: 'Disabled' });
  const base = { id: 's', name: 'УТ', type: 'server' };
  const r = run({ os: {}, tuning: tn }, { base }, [base]);
  const f = byId(r, 'tune.tcp_autotuning');
  assert.strictEqual(f.severity, 'warning');
  assert.strictEqual(f.fix.action, 'tcp_autotuning');
  const local = run({ os: {}, tuning: Object.assign({}, GOOD, { tcpAutoTuning: 'highlyrestricted' }) });
  assert.strictEqual(byId(local, 'tune.tcp_autotuning').severity, 'info');
  assert.ok(!byId(run({ os: {}, tuning: GOOD }), 'tune.tcp_autotuning'));
});

test('tuning: время доступа NTFS — только если включено вручную (не системой)', () => {
  const user = run({ os: {}, tuning: Object.assign({}, GOOD, { lastAccess: { raw: 0, systemManaged: false, disabled: false } }) });
  assert.strictEqual(byId(user, 'tune.ntfs_lastaccess').fix.action, 'ntfs_lastaccess');
  const sys = run({ os: {}, tuning: Object.assign({}, GOOD, { lastAccess: { raw: 2147483650, systemManaged: true, disabled: false } }) });
  assert.ok(!byId(sys, 'tune.ntfs_lastaccess'));
});

test('tuning: регулирование мощности — только на ноутбуках', () => {
  const lap = run({ os: {}, power: { hasBattery: true }, tuning: GOOD });
  assert.strictEqual(byId(lap, 'tune.power_throttling').fix.action, 'power_throttling_off');
  const off = run({ os: {}, power: { hasBattery: true }, tuning: Object.assign({}, GOOD, { powerThrottlingOff: true }) });
  assert.ok(!byId(off, 'tune.power_throttling'));
  assert.ok(!byId(run({ os: {}, power: { hasBattery: false }, tuning: GOOD }), 'tune.power_throttling'));
});

test('tuning: кэш записи отключён на диске с базой — предупреждение; в ВМ не проверяется', () => {
  const tn = Object.assign({}, GOOD, { writeCache: [{ disk: 0, letters: ['C'], cacheEnabled: true }, { disk: 1, model: 'WDC', letters: ['D'], cacheEnabled: false, powerProtected: false }] });
  const collect = { os: {}, systemDrive: 'C', bases: [{ id: 'b', type: 'file', letter: 'D' }], tuning: tn };
  const f = byId(run(collect), 'tune.write_cache.1');
  assert.ok(f);
  assert.strictEqual(f.severity, 'warning');
  assert.strictEqual(f.impact, 'high');
  assert.match(f.title, /D:/);
  assert.match(f.details, /ИБП/);
  assert.ok(!f.fix, 'включается вручную');
  const vm = run(Object.assign({}, collect, { os: { isVirtual: true } }));
  assert.ok(!byId(vm, 'tune.write_cache.1'));
});

test('tuning: DNS-клиент отключён, принудительный ASLR, HVCI', () => {
  const r = run({ os: {}, cpu: { name: 'Intel Core i5-6500' }, exploit: { ifeo: [], system: { forceRelocate: 'ON' } },
    tuning: Object.assign({}, GOOD, { dnsCache: { start: 4, status: 'Stopped' }, vbs: { status: 2, running: [1, 2] } }) });
  assert.strictEqual(byId(r, 'tune.dnscache_off').fix.action, 'dnscache_on');
  assert.ok(byId(r, 'tune.force_aslr'));
  const h = byId(r, 'tune.hvci');
  assert.strictEqual(h.severity, 'info');
  assert.ok(!h.fix, 'HVCI автоматически не отключаем');
  assert.match(h.details, /i5-6500/);
  assert.ok(!byId(r, 'tune.ok'));
});

test('tuning: исправления в демо-режиме снимают находки', async () => {
  const { DemoBackend } = require('../src/main/backend-demo');
  const b = new DemoBackend({ speed: 1000 });
  const base = { id: 'f', name: 'Б', type: 'file', path: 'D:\\Bases\\Buh' };
  const r1 = run(await b.collect({ bases: [base] }), { base }, [base]);
  const fixes = r1.findings.filter((f) => f.id.startsWith('tune.') && f.fix).map((f) => f.fix.action).sort();
  assert.deepStrictEqual(fixes, ['fast_startup_off', 'nic_power', 'sysmain_on', 'tcp_autotuning']);
  await b.fix(fixes.map((action) => ({ id: action, action })), true);
  const r2 = run(await b.collect({ bases: [base] }), { base }, [base]);
  assert.ok(byId(r2, 'tune.ok'));
});

test('tuning: fix.ps1 знает все действия анализатора', () => {
  const fs = require('fs');
  const ps = fs.readFileSync(require.resolve('../src/ps/fix.ps1'), 'utf8');
  for (const a of ['sysmain_on', 'tcp_autotuning', 'ntfs_lastaccess', 'power_throttling_off', 'dnscache_on', 'fast_startup_off', 'nic_power', 'restore']) {
    assert.match(ps, new RegExp(`'${a}'\\s+\\{`), a);
  }
});

test('tuning: быстрый запуск Windows — совет с исправлением; на сервере не проверяется', () => {
  const r = run({ os: { caption: 'Windows 11 Pro', uptimeHours: 24 * 20 }, tuning: Object.assign({}, GOOD, { fastStartup: true }) });
  const f = byId(r, 'tune.fast_startup');
  assert.strictEqual(f.fix.action, 'fast_startup_off');
  assert.strictEqual(f.impact, 'medium');
  assert.match(f.details, /20 дн/);
  assert.ok(!byId(run({ os: { caption: 'Windows 11 Pro' }, tuning: Object.assign({}, GOOD, { fastStartup: false }) }), 'tune.fast_startup'));
  assert.ok(!byId(run({ os: { caption: 'Windows Server 2019' }, tuning: Object.assign({}, GOOD, { fastStartup: true }) }), 'tune.fast_startup'));
});

test('tuning: энергосбережение сетевой карты — проводные адаптеры, подтверждение перед исправлением', () => {
  const nics = [
    { name: 'Ethernet', desc: 'Realtek PCIe GbE', media: '802.3', allowTurnOff: 'Disabled', eee: [{ keyword: '*EEE', name: 'Energy-Efficient Ethernet', value: '1' }, { keyword: 'EnableGreenEthernet', name: 'Green Ethernet', value: '0' }] },
    { name: 'Wi-Fi', desc: 'Intel Wi-Fi 6 AX201', media: 'Native 802.11', allowTurnOff: 'Enabled', eee: [] },
    { name: 'Ethernet 2', desc: 'Intel I219-V', media: '802.3', allowTurnOff: 'Enabled', eee: [] },
  ];
  const base = { id: 's', name: 'УТ', type: 'server' };
  const r = run({ os: {}, tuning: Object.assign({}, GOOD, { nics }) }, { base }, [base]);
  const f = byId(r, 'tune.nic_power');
  assert.strictEqual(f.severity, 'warning');
  assert.deepStrictEqual(f.fix.params.adapters, ['Ethernet', 'Ethernet 2'], 'Wi-Fi не трогаем');
  assert.ok(f.fix.confirm, 'нужно подтверждение: сеть пропадёт');
  assert.match(f.details, /Energy-Efficient Ethernet/);
  assert.match(f.details, /«Ethernet» \(Realtek PCIe GbE\): включено Energy-Efficient Ethernet;/, 'выключенный Green Ethernet не перечисляется');
  // настоящие данные Windows: NdisPhysicalMedium — число; Wi-Fi без слова Wi-Fi в названии; виртуальные адаптеры
  const real = [
    { name: 'Беспроводная сеть', desc: 'Intel(R) Dual Band AC 8265', media: '9', mediaType: 'Native 802.11', allowTurnOff: 'Enabled', eee: [] },
    { name: 'Ethernet 5', desc: 'Mellanox ConnectX-4 Lx Virtual Ethernet Adapter', media: '14', allowTurnOff: 'Enabled', eee: [] },
    { name: 'vEthernet', desc: 'Hyper-V Virtual Ethernet Adapter', media: '14', virtual: true, allowTurnOff: 'Enabled', eee: [] },
    { name: 'Ethernet', desc: 'Realtek PCIe GbE Family Controller', media: '14', mediaType: '802.3', allowTurnOff: 'Enabled', eee: [] },
  ];
  const rr = byId(run({ os: {}, tuning: Object.assign({}, GOOD, { nics: real }) }), 'tune.nic_power');
  assert.deepStrictEqual(rr.fix.params.adapters, ['Ethernet'], 'только физический проводной адаптер');
  assert.ok(!byId(run({ os: { isVirtual: true }, tuning: Object.assign({}, GOOD, { nics: real }) }), 'tune.nic_power'), 'на виртуальной машине не проверяется');
  const ok = run({ os: {}, tuning: Object.assign({}, GOOD, { nics: [{ name: 'Ethernet', media: '802.3', allowTurnOff: 'Unsupported', eee: [{ keyword: '*EEE', value: '0' }] }] }) });
  assert.ok(!byId(ok, 'tune.nic_power'));
  assert.ok(byId(ok, 'tune.ok'));
});

test('журнал изменений: исправление запоминается и откатывается', { timeout: 30000 }, async () => {
  const { Engine } = require('../src/main/engine');
  const { DemoBackend } = require('../src/main/backend-demo');
  const mem = () => { let l = []; return { load: () => l.slice(), save: (x) => { l = x.slice(); } }; };
  const backend = new DemoBackend({ speed: 50 });
  const engine = new Engine({ backend, store: mem(), changes: mem(), appVersion: 't' });
  await engine.discover();
  const r1 = await engine.checkOnly({});
  const fs1 = r1.analysis.findings.filter((f) => ['tune.sysmain_off', 'system.power', 'cache.temp'].includes(f.id) && f.fix);
  assert.strictEqual(fs1.length, 3);
  const out = await engine.applyFixes(fs1.map((f) => ({ id: f.id, action: f.fix.action, params: f.fix.params, admin: !!f.fix.admin, label: f.fix.label })));
  assert.ok(out.every((x) => x.ok));
  const ch = engine.getChanges();
  assert.deepStrictEqual(ch.map((c) => c.action).sort(), ['power_high', 'sysmain_on'], 'очистка TEMP не откатывается и в журнал не попадает');
  const r2 = await engine.checkOnly({});
  assert.ok(!r2.analysis.findings.some((f) => f.id === 'tune.sysmain_off'));
  const sm = ch.find((c) => c.action === 'sysmain_on');
  assert.ok(sm.admin);
  const back = await engine.undoChange(sm.id);
  assert.ok(back.restoredAt);
  await assert.rejects(() => engine.undoChange(sm.id), /уже отменено/);
  const r3 = await engine.checkOnly({});
  assert.ok(r3.analysis.findings.some((f) => f.id === 'tune.sysmain_off'), 'после отката проблема снова видна');
  assert.ok(!engine.getChanges().find((c) => c.action === 'power_high').restoredAt, 'другие изменения остаются в силе');
});

test('fix.ps1: каждое системное исправление возвращает шаги отката, restore — по белому списку', () => {
  const fs = require('fs');
  const ps = fs.readFileSync(require.resolve('../src/ps/fix.ps1'), 'utf8');
  for (const fn of ['Action-SysMainOn', 'Action-TcpAutoTuning', 'Action-NtfsLastAccess', 'Action-PowerThrottlingOff', 'Action-DnsCacheOn', 'Action-FastStartupOff', 'Action-NicPower', 'Action-PowerHigh', 'Action-DefenderExclusions']) {
    const body = ps.slice(ps.indexOf('function ' + fn), ps.indexOf('\n}\n', ps.indexOf('function ' + fn)));
    assert.match(body, /undo/, fn + ' возвращает undo');
  }
  const restore = ps.slice(ps.indexOf('function Action-Restore'));
  for (const kind of ['reg', 'service', 'tcp', 'lastaccess', 'nic_turnoff', 'nic_prop', 'powerplan', 'defender']) assert.match(restore, new RegExp(`'${kind}' \\{`), kind);
  assert.match(restore, /Unknown restore kind/);
  assert.match(restore, /Service not allowed/);
  // реестр — только по фиксированным идентификаторам
  assert.match(ps, /Unknown registry id/);
});
