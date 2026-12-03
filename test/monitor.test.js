'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { parseTasklist, parseCpuTime, parseMem, startBasicMonitor } = require('../src/main/monitor-basic');
const { Engine } = require('../src/main/engine');
const { DemoBackend } = require('../src/main/backend-demo');

const RU = [
  '"1cv8c.exe","10452","Console","1","312 448 КБ","Running","PC\\buh","0:00:07","Бухгалтерия предприятия, редакция 3.0"',
  '"1cv8c.exe","10500","Console","1","45\u00a0120 КБ","Unknown","PC\\buh","0:00:00","Н/Д"',
  'ИНФОРМАЦИЯ: что-то',
].join('\r\n');
const EN = '"1cv8.exe","7","Console","1","1,024 K","Not Responding","PC\\u","1:02:03","N/A"';

test('parseTasklist: русская и английская Windows', () => {
  const ru = parseTasklist(RU);
  assert.strictEqual(ru.length, 2);
  assert.deepStrictEqual([ru[0].name, ru[0].pid, ru[0].ws, ru[0].cpuSec], ['1cv8c', 10452, 312448 * 1024, 7]);
  assert.strictEqual(ru[0].title, 'Бухгалтерия предприятия, редакция 3.0');
  assert.strictEqual(ru[1].title, '');
  assert.strictEqual(ru[1].ws, 45120 * 1024);
  const en = parseTasklist(EN);
  assert.strictEqual(en[0].cpuSec, 3723);
  assert.strictEqual(en[0].title, '');
  assert.strictEqual(parseCpuTime('x'), 0);
  assert.strictEqual(parseMem('—'), 0);
});

test('упрощённый монитор выдаёт замеры в формате основного', async () => {
  let n = 0;
  const samples = [];
  const m = startBasicMonitor((s) => samples.push(s), {
    intervalMs: 30,
    runTasklist: (cb) => { n++; cb(null, `"1cv8c.exe","1","C","1","1 000 K","Running","u","0:00:0${Math.min(9, n)}","${n > 2 ? 'База' : 'N/A'}"`); },
  });
  await new Promise((r) => setTimeout(r, 200));
  m.stop();
  assert.ok(samples.length >= 3);
  const last = samples[samples.length - 1];
  assert.strictEqual(typeof last.cpu, 'number');
  assert.strictEqual(last.procs[0].pid, 1);
  assert.strictEqual(last.procs[0].hwnd, 1);
  assert.ok(last.procs[0].cpuCore > 0);
});

function memStore() { let l = []; return { load: () => l.slice(), save: (x) => { l = x.slice(); } }; }
function run(engine, opts) {
  const logs = [];
  return new Promise((resolve, reject) => {
    engine.emit = (ev) => {
      if (ev.type === 'log') logs.push(ev.text);
      if (ev.type === 'done') resolve({ result: ev.result, logs });
      if (ev.type === 'error') reject(new Error(ev.message + '\n' + logs.join('\n')));
    };
    engine.startDiagnostics(opts).catch(reject);
  });
}

test('если PowerShell-монитор молчит — переключение на упрощённый, замер продолжается', { timeout: 60000 }, async () => {
  const demo = new DemoBackend({ speed: 5 });
  const backend = demo;
  backend.startBasicMonitor = DemoBackend.prototype.startMonitor.bind(demo);
  backend.startMonitor = () => ({ pid: 1, details: () => 'Access denied by policy', stop() {} });
  const engine = new Engine({ backend, store: memStore(), monitorStartTimeoutMs: 300 });
  const d = await engine.discover();
  const { result, logs } = await run(engine, { baseKey: d.bases[0].key });
  assert.strictEqual(result.measurement.status, 'ready');
  assert.strictEqual(result.measurement.monitor, 'basic');
  assert.ok(logs.some((l) => /Access denied by policy/.test(l)), 'причина показана в журнале');
  assert.ok(result.analysis.findings.find((f) => f.id === 'launch.basic_monitor'));
});

test('если PowerShell-монитор упал с ошибкой — причина в журнале и переключение', { timeout: 60000 }, async () => {
  const demo = new DemoBackend({ speed: 5 });
  const backend = demo;
  backend.startBasicMonitor = DemoBackend.prototype.startMonitor.bind(demo);
  backend.startMonitor = (onSample, onExit) => { setTimeout(() => onExit(1, 'File monitor.ps1 cannot be loaded because running scripts is disabled'), 50); return { stop() {} }; };
  const engine = new Engine({ backend, store: memStore(), monitorStartTimeoutMs: 20000 });
  const d = await engine.discover();
  const t0 = Date.now();
  const { result, logs } = await run(engine, { baseKey: d.bases[0].key });
  assert.strictEqual(result.measurement.status, 'ready');
  assert.ok(Date.now() - t0 < 19000, 'не ждём таймаут, если процесс уже завершился');
  assert.ok(logs.some((l) => /running scripts is disabled/.test(l)));
});

test('если не работает ни один монитор — понятная ошибка', { timeout: 20000 }, async () => {
  const backend = new DemoBackend({ speed: 10 });
  backend.startMonitor = () => ({ stop() {} });
  backend.startBasicMonitor = () => ({ stop() {} });
  const engine = new Engine({ backend, store: memStore(), monitorStartTimeoutMs: 200 });
  const d = await engine.discover();
  await assert.rejects(run(engine, { baseKey: d.bases[0].key }), /ни одним способом/);
});
