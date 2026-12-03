'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { analyze } = require('../src/core/analyzer');
const { parseIbases } = require('../src/core/parsers');

function run(collect, ctx, bases) {
  return analyze({ discover: {}, collect, measurement: null, context: ctx || {}, bases: bases || [] });
}
const ids = (r) => r.findings.map((f) => f.id);
const get = (r, id) => r.findings.find((f) => f.id === id);

test('принтер по умолчанию недоступен и медленный список принтеров', () => {
  const r = run({ printers: { count: 6, listMs: 4200, default: { name: '\\\\print\\HP', network: true, target: 'print', targetPort: 445, reach: { ok: false, error: 'timeout' } } } });
  assert.ok(get(r, 'sys.printer_unavailable'));
  assert.ok(get(r, 'sys.printers_slow'));
  const ok = run({ printers: { count: 1, listMs: 40, default: { name: 'Microsoft Print to PDF', network: false } } });
  assert.ok(!get(ok, 'sys.printer_unavailable'));
});

test('прокси: недоступный сервер, сценарий и медленный WPAD', () => {
  const r = run({ proxy: { enabled: true, server: '10.0.0.1:3128', serverReach: { ok: false }, autoConfigUrl: 'http://cfg/proxy.pac', pacReach: { ok: false }, autoDetect: true, wpad: { found: false, ms: 2600 } } });
  for (const id of ['net.proxy_unreachable', 'net.pac_unreachable', 'net.wpad']) assert.ok(get(r, id), id);
  assert.strictEqual(get(r, 'net.wpad').severity, 'warning');
  const quiet = run({ proxy: { enabled: false, autoDetect: true, wpad: { found: false, ms: 30 } } });
  assert.strictEqual(get(quiet, 'net.wpad').severity, 'info');
});

test('расхождение времени', () => {
  assert.strictEqual(get(run({ time: { checks: [{ server: 'dc1', ok: true, offsetMs: 400000 }] } }), 'sys.time_skew').severity, 'critical');
  assert.strictEqual(get(run({ time: { checks: [{ server: 'dc1', ok: true, offsetMs: -150000 }] } }), 'sys.time_skew').severity, 'warning');
  assert.ok(!get(run({ time: { checks: [{ server: 'dc1', ok: true, offsetMs: 800 }] } }), 'sys.time_skew'));
  const p = run({ time: { checks: [{ server: 'dc1', ok: false }, { server: 'time.windows.com', ok: true, offsetMs: -2500 }] } }).params.find((x) => x.name === 'Точность часов');
  assert.match(p.value, /спешит на 2,5 с относительно time\.windows\.com/);
});

test('сетевые диски и папки 1С', () => {
  const sel = { type: 'file', name: 'УТ', path: 'Z:\\Bases\\UT' };
  const r = run({ netFolders: {
    mapped: [{ letter: 'Z', remote: '\\\\old\\share', status: 'Unavailable', reach: { ok: false } }, { letter: 'Y', remote: '\\\\fs\\docs', status: 'OK', reach: { ok: true, ms: 2 } }],
    unc: [{ path: '\\\\old\\lists\\common.v8i', source: 'общий список баз (1CEStart)', server: 'old', reach: { ok: false } }, { path: '\\\\fs\\1c\\b', source: 'база «Б»', server: 'fs', reach: { ok: true, ms: 120 } }],
  } }, { base: sel });
  assert.strictEqual(get(r, 'net.mapped_unavailable').severity, 'critical', 'база на недоступном диске');
  assert.match(get(r, 'net.unc_unavailable').details, /общий список баз/);
  assert.ok(get(r, 'net.unc_slow'));
});

test('SMB и автономные файлы — только при файловой базе в сети', () => {
  const smb = { requireSigning: true, smb1Client: true, offlineFiles: { enabled: true, active: true } };
  const r = run({ smb }, { base: { type: 'file', name: 'УТ', path: '\\\\fs\\1c\\ut' } });
  for (const id of ['net.offline_files', 'net.smb_signing', 'net.smb1']) assert.ok(get(r, id), id);
  const local = run({ smb }, { base: { type: 'file', name: 'Б', path: 'D:\\b' } }, [{ type: 'file', path: 'D:\\b' }]);
  assert.ok(!ids(local).some((i) => i.startsWith('net.smb') || i === 'net.offline_files'));
});

test('версия сервера 1С и режим низкой скорости', () => {
  const base = { type: 'server', name: 'ЗУП', server: 'srv', ref: 'zup', speed: 'Low', version: '8.3' };
  const r = run({ serverVersion: { host: 'srv', version: '8.3.25.1286', reach: { ok: true } } }, { base, install: { version: '8.3.24.1548' } });
  assert.match(get(r, 'platform.server_mismatch').title, /8\.3\.24\.1548.*8\.3\.25\.1286/);
  assert.ok(get(r, 'platform.low_speed_mode'));
  const v8i = parseIbases('[X]\r\nConnect=Srvr="s";Ref="r";\r\nClientConnectionSpeed=Low\r\n', 'user');
  assert.strictEqual(v8i[0].speed, 'Low');
});

test('журналы Windows: падения 1С, ошибки диска, WHEA', () => {
  const r = run({ events: { days: 7, onecCrashes: [{ time: '2026-12-01T10:00:00Z', app: '1cv8c.exe', module: 'nvoglv64.dll' }, { time: '2026-11-30T10:00:00Z', app: '1cv8c.exe', module: 'nvoglv64.dll' }, { time: '2026-11-29T10:00:00Z', app: '1cv8.exe', module: 'backend.dll' }],
    onecHangs: [{ time: '2026-12-01T09:00:00Z', app: '1cv8.exe' }], disk: [{ provider: 'disk', id: 153, count: 12 }, { provider: 'disk', id: 7, count: 1 }], whea: 2, unexpectedShutdowns: 1, lowMemory: 3 } });
  assert.strictEqual(get(r, 'sys.onec_crashes').severity, 'warning');
  assert.match(get(r, 'sys.onec_crashes').details, /nvoglv64\.dll \(2\)/);
  assert.strictEqual(get(r, 'disk.events').severity, 'critical');
  for (const id of ['sys.onec_hangs', 'sys.whea', 'sys.unexpected_shutdowns', 'sys.low_virtual_memory']) assert.ok(get(r, id), id);
});

test('SMART, TRIM, память, терминальный сервер, контролируемый доступ', () => {
  const r = run({
    disks: [{ letter: 'C', type: 'local', media: 'SSD' }],
    smart: { access: true, failurePredicted: false, trimDisabled: true, disks: [{ id: '0', model: 'SSD X', media: 'SSD', health: 'Healthy', wear: 93, temperature: 71, readErrorsUncorrected: 4 }] },
    memoryModules: { slots: 2, modules: [{ sizeMB: 8192, speed: 3200, configured: 2133, slot: 'DIMM1' }] },
    os: { totalMemMB: 32768 }, sessions: { name: 'RDP-Tcp#3', rdp: true, users: 12, onecProcs: 14, onecWsMB: 24000, terminalServer: true },
    defenderExtra: { controlledFolderAccess: 1, allowedApps: [] },
  });
  for (const id of ['disk.smart_errors', 'disk.ssd_wear', 'disk.hot', 'disk.trim_off', 'sys.ram_single_channel', 'sys.ram_slow', 'sys.terminal_memory', 'av.cfa']) assert.ok(get(r, id), id);
  const allowed = run({ defenderExtra: { controlledFolderAccess: 1, allowedApps: ['C:\\Program Files\\1cv8\\8.3.24.1548\\bin\\1cv8c.exe'] } });
  assert.ok(!get(allowed, 'av.cfa'));
});
