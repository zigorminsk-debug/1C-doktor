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
  assert.deepStrictEqual(fixes, ['sysmain_on', 'tcp_autotuning']);
  await b.fix(fixes.map((action) => ({ id: action, action })), true);
  const r2 = run(await b.collect({ bases: [base] }), { base }, [base]);
  assert.ok(byId(r2, 'tune.ok'));
});

test('tuning: fix.ps1 знает все действия анализатора', () => {
  const fs = require('fs');
  const ps = fs.readFileSync(require.resolve('../src/ps/fix.ps1'), 'utf8');
  for (const a of ['sysmain_on', 'tcp_autotuning', 'ntfs_lastaccess', 'power_throttling_off', 'dnscache_on']) {
    assert.match(ps, new RegExp(`'${a}'\\s+\\{`), a);
  }
});
