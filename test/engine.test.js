'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { Engine } = require('../src/main/engine');
const { DemoBackend } = require('../src/main/backend-demo');
const { buildReport } = require('../src/core/report');
const { isPathExcluded } = require('../src/core/analyzer');

function memStore() { let l = []; return { load: () => l.slice(), save: (x) => { l = x.slice(); } }; }
function memResults() { const m = new Map(); return { save: (r) => m.set(r.id, JSON.parse(JSON.stringify(r))), load: (id) => m.get(id) || null, remove: (id) => m.delete(id) }; }

function runOnce(engine, opts) {
  return new Promise((resolve, reject) => {
    engine.emit = (ev) => {
      if (ev.type === 'done') resolve(ev.result);
      if (ev.type === 'error') reject(new Error(ev.message));
    };
    engine.startDiagnostics(opts).catch(reject);
  });
}

test('полный цикл в демо-режиме: замер → анализ → исправления → ускорение', { timeout: 60000 }, async () => {
  const engine = new Engine({ backend: new DemoBackend({ speed: 5 }), store: memStore(), results: memResults(), appVersion: 't' });
  const d = await engine.discover();
  assert.strictEqual(d.bases.length, 3);
  const buh = d.bases.find((b) => b.type === 'file' && !b.path.startsWith('\\\\'));
  const r1 = await runOnce(engine, { baseKey: buh.key });
  assert.strictEqual(r1.measurement.status, 'ready');
  assert.ok(r1.measurement.cleanMs > 0);
  const ids = r1.analysis.findings.map((f) => f.id);
  for (const id of ['av.defender_exclusions', 'system.power', 'platform.techlog', 'license.hw_search', 'cache.total', 'ib.hdd']) assert.ok(ids.includes(id), 'нет ' + id);
  assert.ok(r1.analysis.score < 70);
  assert.ok(buildReport(r1, 't').includes('<html'));

  const fixes = r1.analysis.findings.filter((f) => f.fix).map((f) => ({ id: f.id, action: f.fix.action, params: f.fix.params, admin: f.fix.admin, label: f.fix.label }));
  const res = await engine.applyFixes(fixes);
  assert.ok(res.every((x) => x.ok));
  assert.strictEqual(engine.getHistory()[0].fixes.length, fixes.length);

  const r2 = await runOnce(engine, { baseKey: buh.key });
  assert.ok(!r2.analysis.findings.find((f) => f.id === 'platform.techlog'), 'настройки перечитаны после исправлений');
  assert.ok(r2.measurement.cleanMs < r1.measurement.cleanMs, `${r2.measurement.cleanMs} < ${r1.measurement.cleanMs}`);
  assert.ok(r2.analysis.score > r1.analysis.score);
  assert.strictEqual(engine.getHistory().length, 2);
});

test('проверка без запуска', { timeout: 20000 }, async () => {
  const engine = new Engine({ backend: new DemoBackend({ speed: 10 }), store: memStore(), appVersion: 't' });
  const d = await engine.discover();
  const srv = d.bases.find((b) => b.type === 'server');
  const r = await engine.checkOnly({ baseKey: srv.key });
  assert.strictEqual(r.mode, 'check');
  assert.ok(r.analysis.findings.find((f) => f.id === 'net.latency_ok'));
});

test('isPathExcluded', () => {
  const paths = { appData: 'C:\\Users\\u\\AppData\\Roaming' };
  assert.ok(isPathExcluded('C:\\Program Files\\1cv8', ['c:\\program files\\1cv8\\']));
  assert.ok(isPathExcluded('C:\\Program Files\\1cv8\\8.3', ['C:\\Program Files\\1cv8']));
  assert.ok(!isPathExcluded('C:\\Program Files\\1cv82', ['C:\\Program Files\\1cv8']));
  assert.ok(isPathExcluded('C:\\Users\\u\\AppData\\Roaming\\1C\\1cv8', ['%APPDATA%\\1C'], paths));
  assert.ok(isPathExcluded('D:\\Bases\\Buh', ['D:\\Bases\\*']));
});
