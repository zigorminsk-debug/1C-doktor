'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WatchAggregator, summarizeWatch } = require('../src/core/watch');
const { Watcher, latencyTarget, seedDemoWatch } = require('../src/main/watcher');
const { buildWatchReport } = require('../src/core/watch-report');
const { taskXml } = require('../src/main/schedule');

const MB = 1048576;
const T0 = new Date('2026-12-01T09:00:00').getTime();

function feed(agg, n, fn, step = 5000, from = T0) {
  for (let i = 0; i < n; i++) agg.push(Object.assign({ t: from + i * step }, fn(i)));
}

test('поминутные записи и зависание окна 1С', () => {
  const recs = [], evs = [];
  const agg = new WatchAggregator({ onRecord: (r) => recs.push(r), onEvent: (e) => evs.push(e) });
  feed(agg, 36, (i) => ({ cpu: 20, diskBusy: 5, freeMemMB: 4000, totalMemMB: 8000, procs: [{ pid: 1, name: '1cv8c', ws: 500 * MB, priv: 450 * MB, cpu: 3 }],
    wins: i >= 10 && i < 14 ? [{ pid: 1, hung: true, title: 'Бухгалтерия' }] : [{ pid: 1, hung: false }] }));
  agg.close(T0 + 36 * 5000);
  assert.strictEqual(recs.length, 3);
  assert.strictEqual(recs[0].cpu, 20);
  assert.strictEqual(recs[0].onecProcs, 1);
  assert.strictEqual(recs[0].onecWsMB, 500);
  const fr = evs.filter((e) => e.type === 'freeze');
  assert.strictEqual(fr.length, 1);
  assert.strictEqual(fr[0].durationSec, 20);
  assert.match(fr[0].text, /Бухгалтерия/);
});

test('память 32-битного клиента и рост памяти', () => {
  const evs = [];
  const agg = new WatchAggregator({ onEvent: (e) => evs.push(e) });
  // 70 минут, память растёт с 600 до 1900 МБ
  feed(agg, 70, (i) => ({ cpu: 10, procs: [{ pid: 7, name: '1cv8', path: 'C:\\Program Files (x86)\\1cv8\\8.3.24.1548\\bin\\1cv8.exe', ws: (600 + i * 19) * MB, priv: (600 + i * 19) * MB }] }), 60000);
  const m32 = evs.filter((e) => e.type === 'mem32');
  assert.deepStrictEqual(m32.map((e) => e.level), [1, 2]);
  assert.ok(evs.some((e) => e.type === 'memgrowth'));
});

test('длительная нагрузка CPU и диска, нехватка памяти, сеть', () => {
  const evs = [];
  const agg = new WatchAggregator({ onEvent: (e) => evs.push(e) });
  feed(agg, 4 * 12, () => ({ cpu: 97, diskBusy: 99, freeMemMB: 300, totalMemMB: 8000, top: [{ name: 'MsMpEng', cpu: 40 }] }));
  agg.close(T0 + 4 * 60000);
  const cpu = evs.find((e) => e.type === 'cpu');
  assert.ok(cpu && /MsMpEng/.test(cpu.text));
  assert.ok(evs.find((e) => e.type === 'disk'));
  assert.ok(evs.find((e) => e.type === 'lowmem'));
  for (let i = 0; i < 3; i++) agg.pushLatency({ ok: true, ms: 120, host: 'srv', port: 1541, t: T0 + i });
  assert.ok(evs.find((e) => e.type === 'latency'));
  agg.pushLatency({ ok: false, host: 'srv', port: 1541, error: 'таймаут', t: T0 + 10 });
  agg.pushLatency({ ok: false, host: 'srv', port: 1541, error: 'таймаут', t: T0 + 20 });
  // счётчик уже накоплен задержками — обрыв фиксируется при следующей серии
  const agg2 = new WatchAggregator({ onEvent: (e) => evs.push(e) });
  agg2.pushLatency({ ok: false, host: 'srv', port: 1541, error: 'таймаут', t: T0 });
  agg2.pushLatency({ ok: false, host: 'srv', port: 1541, error: 'таймаут', t: T0 + 1 });
  assert.ok(evs.find((e) => e.type === 'netfail'));
});

test('сводка за период: дни, часы, выводы; HTML-отчёт', () => {
  const recs = [];
  for (let m = 0; m < 120; m++) recs.push({ t: T0 + m * 60000, cpu: 10 + (m % 10), disk: 5, onecProcs: 1, onecWsMB: 700, onecMaxMB: 650, hungSec: m === 30 ? 12 : 0, latMs: 1.2, freeMB: 3000 });
  const evs = [{ t: T0 + 30 * 60000, type: 'freeze', durationSec: 12, title: 'Зависание окна 1С', text: 'x' }, { t: T0 + 50 * 60000, type: 'mem32', title: 'm', text: 'y' }];
  const s = summarizeWatch(recs, evs);
  assert.strictEqual(s.days.length, 1);
  assert.strictEqual(s.totals.freezes, 1);
  assert.strictEqual(s.totals.hungSec, 12);
  assert.strictEqual(s.hours[9].hungSec, 12);
  assert.ok(s.advice.some((a) => /64-битный/.test(a.text)));
  const html = buildWatchReport(Object.assign(s, { series: recs.map((r) => ({ t: r.t, cpu: r.cpu, disk: r.disk, memMB: r.onecWsMB, latMs: r.latMs })) }), '1.2.3');
  assert.match(html, /Наблюдение за работой 1С/);
  assert.match(html, /<svg/);
});

test('Watcher: запись в файлы, отчёт, демо-данные, цель проверки сети', async () => {
  assert.deepStrictEqual(latencyTarget({ type: 'server', server: 'srv1c:2541' }), { host: 'srv1c', port: 2541 });
  assert.deepStrictEqual(latencyTarget({ type: 'server', server: 'tcp://srv,srv2' }), { host: 'srv', port: 1541 });
  assert.deepStrictEqual(latencyTarget({ type: 'file', path: '\\\\nas\\1c\\buh' }), { host: 'nas', port: 445 });
  assert.deepStrictEqual(latencyTarget({ type: 'web', url: 'https://web.local/buh' }), { host: 'web.local', port: 443 });
  assert.strictEqual(latencyTarget({ type: 'file', path: 'D:\\Bases' }), null);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-'));
  seedDemoWatch(dir, 7);
  const files = fs.readdirSync(dir);
  assert.ok(files.length >= 4, 'демо-файлы за рабочие дни');
  let sampleCb = null;
  const backend = { startMonitor: (cb) => { sampleCb = cb; return { stop() {} }; } };
  const w = new Watcher({ backend, dir });
  const rep = w.report(7);
  assert.ok(rep.totals.minutes > 500);
  assert.ok(rep.series.length > 50);
  w.start(null);
  assert.ok(w.status().running);
  const now = Date.now();
  for (let i = 0; i < 30; i++) sampleCb({ t: now + i * 5000, cpu: 5, diskBusy: 1, procs: [] });
  w.stop();
  assert.ok(!w.status().running);
  const today = fs.readFileSync(w.file(now), 'utf8');
  assert.match(today, /"k":"s"/);
  assert.match(today, /"k":"m"/);
});

test('XML задания Планировщика', () => {
  const x = taskXml({ exe: 'C:\\Users\\Иван & Co\\1C-Doktor.exe', day: 3, time: '09:30' });
  assert.match(x, /<Wednesday \/>/);
  assert.match(x, /T09:30:00/);
  assert.match(x, /Иван &amp; Co/);
  assert.match(x, /<StartWhenAvailable>true<\/StartWhenAvailable>/);
  assert.match(x, /--weekly-check/);
});

test('еженедельная проверка: сравнение с прошлой проверкой той же базы', { timeout: 60000 }, async () => {
  const { Engine } = require('../src/main/engine');
  const { DemoBackend } = require('../src/main/backend-demo');
  let l = [];
  const results = new Map();
  const engine = new Engine({ backend: new DemoBackend({ speed: 50 }), store: { load: () => l.slice(), save: (x) => { l = x.slice(); } }, results: { save: (r) => results.set(r.id, r), load: (id) => results.get(id) || null, remove: (id) => results.delete(id) }, appVersion: 't' });
  engine.emit = () => {};
  const first = await engine.scheduledCheck({});
  assert.strictEqual(first.summary.prevScore, null);
  assert.match(first.summary.text, /Оценка \d+ из 100/);
  await new Promise((r) => setTimeout(r, 5));
  // «исправили» план электропитания — новых проблем нет, оценка выросла
  await engine.applyFixes([{ id: 'p', action: 'power_high', params: {} }]).catch(() => {});
  const second = await engine.scheduledCheck({});
  assert.strictEqual(second.summary.prevScore, first.summary.score);
  assert.strictEqual(second.summary.newProblems.length, 0);
  assert.match(second.summary.text, /была \d+/);
});
