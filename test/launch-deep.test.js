'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { LaunchTracker } = require('../src/core/tracker');
const { analyze } = require('../src/core/analyzer');
const { Engine } = require('../src/main/engine');
const { DemoBackend } = require('../src/main/backend-demo');

function memStore() { let l = []; return { load: () => l.slice(), save: (x) => { l = x.slice(); } }; }

test('трекер: зависание окна, диалоги и сетевые соединения', () => {
  const t0 = 1000000;
  const tr = new LaunchTracker({ launchAt: t0 });
  const proc = (title) => ({ pid: 7, name: '1cv8c', cpuCore: 50, ws: 100e6, hwnd: title ? 1 : 0, title, ioRead: 0 });
  for (let i = 1; i <= 12; i++) {
    const t = t0 + i * 1000;
    const title = i >= 2 ? 'Бухгалтерия' : '';
    const s = { t, procs: [proc(title)], wins: [], conns: [] };
    if (i >= 2) s.wins.push({ pid: 7, title, hung: i >= 4 && i < 8, owned: false });
    if (i >= 5 && i < 7) s.wins.push({ pid: 7, title: 'Лицензия не обнаружена', hung: false, owned: true });
    if (i <= 4) s.conns.push({ pid: 7, ra: '10.0.0.5', rp: 475, st: 'SynSent' });
    s.conns.push({ pid: 7, ra: '10.0.0.9', rp: 1541, st: i < 2 ? 'SynSent' : 'Established' });
    s.conns.push({ pid: 99, ra: '8.8.8.8', rp: 443, st: 'Established' }); // чужой процесс
    tr.add(s);
  }
  tr.markReady(t0 + 13000);
  const r = tr.result();
  assert.ok(r.hungMs >= 3500 && r.hungMs <= 4500, 'hungMs=' + r.hungMs);
  assert.strictEqual(r.hungPeriods.length, 1);
  assert.ok(r.windows.find((w) => w.title === 'Лицензия не обнаружена' && w.owned));
  const hasp = r.endpoints.find((e) => e.rp === 475);
  assert.ok(hasp.synMs >= 3000, 'synMs=' + hasp.synMs);
  assert.deepStrictEqual(hasp.states, ['SynSent']);
  assert.ok(!r.endpoints.find((e) => e.ra === '8.8.8.8'), 'соединения чужих процессов не учитываются');
  assert.ok(r.events.some((e) => e.type === 'dialog' && /Лицензия/.test(e.title)), 'диалог из второго окна распознан');
});

test('анализ: недоступные адреса, зависание, частота CPU, холодный запуск', () => {
  const m = {
    status: 'ready', launchAt: 0, firstProcessMs: 300, firstWindowMs: 4000, readyMs: 15000, cleanMs: 15000, userWaitMs: 0,
    hungMs: 12000, hungPeriods: [{ rel: 5000, ms: 12000, title: 'Бухгалтерия' }],
    windows: [{ title: 'Бухгалтерия', firstRel: 4000, lastRel: 15000 }, { title: 'Лицензия не обнаружена', firstRel: 6000, lastRel: 9000, owned: true }],
    endpoints: [
      { ra: '10.0.0.5', rp: 475, firstRel: 800, lastRel: 4000, states: ['SynSent'], synMs: 3000, estMs: 0 },
      { ra: '10.0.0.9', rp: 1541, firstRel: 900, lastRel: 15000, states: ['SynSent', 'Established'], synMs: 2000, estMs: 13000 },
    ],
    stats: { cpuPerf: { avg: 52, min: 40, samples: 10 } },
    runs: [
      { n: 1, status: 'ready', cleanMs: 30000 },
      { n: 2, status: 'ready', cleanMs: 15000 },
      { n: 3, status: 'ready', cleanMs: 16000 },
    ],
    runIndex: 3,
  };
  const collect = { bases: [{ id: 'x', name: 'Б', type: 'server', addresses: ['10.0.0.9'] }], power: { onBattery: true } };
  const r = analyze({ discover: {}, collect, measurement: m, context: { base: { id: 'x', name: 'Б', type: 'server' } }, bases: [] });
  const f = (id) => r.analysis ? null : r.findings.find((x) => x.id === id);
  const fail = f('launch.conn_fail');
  assert.ok(fail, 'launch.conn_fail');
  assert.match(fail.details, /10\.0\.0\.5:475 — менеджер лицензий HASP/);
  assert.match(fail.recommendation, /аппаратные ключи/);
  assert.match(f('launch.conn_slow').details, /сервер выбранной базы, сервер 1С/);
  assert.strictEqual(f('launch.hung').severity, 'warning');
  assert.ok(f('launch.dlg_license'));
  assert.match(f('launch.cpu_throttled').details, /от батареи/);
  assert.ok(f('launch.cold_slow'), 'launch.cold_slow');
  assert.ok(r.params.find((p) => p.name === 'Серия запусков' && /медиана/.test(p.value)));
});

test('серия из 3 запусков в демо-режиме', { timeout: 90000 }, async () => {
  const engine = new Engine({ backend: new DemoBackend({ speed: 5 }), store: memStore(), appVersion: 't', closeWaitMs: 3000 });
  const d = await engine.discover();
  const buh = d.bases.find((b) => b.type === 'file' && !b.path.startsWith('\\\\'));
  const logs = [];
  const result = await new Promise((resolve, reject) => {
    engine.emit = (ev) => {
      if (ev.type === 'log') logs.push(ev.text);
      if (ev.type === 'done') resolve(ev.result);
      if (ev.type === 'error') reject(new Error(ev.message));
    };
    engine.startDiagnostics({ baseKey: buh.key, runs: 3 }).catch(reject);
  });
  const m = result.measurement;
  assert.strictEqual(m.runs.length, 3, JSON.stringify(m.runs));
  assert.ok(m.runs.every((x) => x.status === 'ready'), JSON.stringify(m.runs));
  assert.ok(m.runs[0].cleanMs > m.runs[1].cleanMs, 'холодный дольше тёплого');
  assert.ok([1, 2, 3].includes(m.runIndex));
  assert.ok(m.endpoints && m.endpoints.length, 'соединения собраны');
  assert.ok(m.endpoints.find((e) => e.rp === 475 && e.states.includes('SynSent')), 'демо: попытка подключения к серверу ключей');
  assert.ok(logs.some((x) => /Запуск 2 из 3/.test(x)));
});
