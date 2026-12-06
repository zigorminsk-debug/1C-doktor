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

test('технологический журнал: разбор записей с кавычками и многострочными значениями', () => {
  const { parseTechlogText, summarizeTechlog } = require('../src/core/techlog');
  const text = '\ufeff12:01.123456-2500000,SCALL,1,process=1cv8c,Context=\'Модуль.Функция,\nстрока 2\',Usr=Иванов\r\n' +
    '12:02.000001-0,EXCP,1,Descr="Ошибка ""в кавычках"", с запятой"\r\n' +
    '12:03.500000-1500000,LIC,2,Txt=\'Лицензия не обнаружена\'\r\n';
  const recs = parseTechlogText(text, '26120312');
  assert.strictEqual(recs.length, 3);
  assert.strictEqual(recs[0].props.Context, 'Модуль.Функция,\nстрока 2');
  assert.strictEqual(recs[0].props.Usr, 'Иванов');
  assert.strictEqual(recs[1].props.Descr, 'Ошибка "в кавычках", с запятой');
  assert.strictEqual(recs[2].durationUs, 1500000);
  const sum = summarizeTechlog([{ name: '1cv8c_1/26120312.log', text }]);
  assert.strictEqual(sum.serverCalls.totalMs, 2500);
  assert.strictEqual(sum.license.maxMs, 1500);
  const r = analyze({ discover: {}, collect: {}, measurement: { status: 'ready', cleanMs: 6000, readyMs: 6000, firstWindowMs: 2000, userWaitMs: 0, stats: {}, techlog: { status: 'ok', summary: sum } }, context: {}, bases: [] });
  const ids = r.findings.map((f) => f.id);
  for (const id of ['tl.license', 'tl.server_calls', 'tl.exceptions']) assert.ok(ids.includes(id), id);
});

test('технологический журнал в замере (демо): включение, разбор, отключение', { timeout: 60000 }, async () => {
  const backend = new DemoBackend({ speed: 5 });
  const calls = [];
  const origFix = backend.fix.bind(backend);
  backend.fix = async (items, elevated) => { calls.push(...items.map((i) => i.action + (elevated ? ':elevated' : ''))); return origFix(items, elevated); };
  const engine = new Engine({ backend, store: memStore(), appVersion: 't' });
  const d = await engine.discover();
  const buh = d.bases.find((b) => b.type === 'file' && !b.path.startsWith('\\\\'));
  const result = await new Promise((resolve, reject) => {
    engine.emit = (ev) => { if (ev.type === 'done') resolve(ev.result); if (ev.type === 'error') reject(new Error(ev.message)); };
    engine.startDiagnostics({ baseKey: buh.key, techlog: true }).catch(reject);
  });
  assert.deepStrictEqual(calls, ['techlog_on', 'techlog_off']);
  assert.strictEqual(result.measurement.techlog.status, 'ok');
  const ids = result.analysis.findings.map((f) => f.id);
  for (const id of ['tl.license', 'tl.server_calls', 'tl.slow_queries', 'tl.exceptions']) assert.ok(ids.includes(id), id);
});

test('оставшийся временный logcfg.xml удаляется при следующем запуске программы', async () => {
  const backend = new DemoBackend({ speed: 20 });
  const origDiscover = backend.discover.bind(backend);
  backend.discover = async () => { const d = await origDiscover(); d.logcfg = [{ path: 'C:\\x\\conf\\logcfg.xml', text: '<!-- 1C-Doktor temporary technological log: removed automatically -->' }]; return d; };
  const seen = [];
  const origFix = backend.fix.bind(backend);
  backend.fix = async (items, el) => { seen.push(...items); return origFix(items, el); };
  const engine = new Engine({ backend, store: memStore(), appVersion: 't' });
  const r = await engine.discover();
  assert.strictEqual(seen[0].action, 'techlog_off');
  assert.strictEqual(r.discover.logcfg.length, 0);
});

test('чистый запуск: первый запуск с /ClearCache, сравнение с запуском с кэшем', { timeout: 90000 }, async () => {
  const backend = new DemoBackend({ speed: 5 });
  const cmds = [];
  const orig = backend.launch.bind(backend);
  backend.launch = async (cmd) => { cmds.push(cmd.args); return orig(cmd); };
  const engine = new Engine({ backend, store: memStore(), appVersion: 't' });
  const d = await engine.discover();
  const buh = d.bases.find((b) => b.type === 'file' && !b.path.startsWith('\\\\'));
  const result = await new Promise((resolve, reject) => {
    engine.emit = (ev) => { if (ev.type === 'done') resolve(ev.result); if (ev.type === 'error') reject(new Error(ev.message)); };
    engine.startDiagnostics({ baseKey: buh.key, runs: 2, cleanStart: true }).catch(reject);
  });
  assert.strictEqual(cmds.length, 2);
  assert.match(cmds[0], /\/ClearCache/);
  assert.doesNotMatch(cmds[1], /\/ClearCache/);
  assert.strictEqual(result.measurement.cleanStart, true);
  assert.ok(result.analysis.findings.some((f) => f.id === 'launch.cache_rebuild' || f.id === 'launch.cache_ok'));
});

test('отмена во время включения техжурнала: 1С не запускается, журнал отключается, замер не зависает', { timeout: 30000 }, async () => {
  const backend = new DemoBackend({ speed: 5 });
  const calls = [];
  let launched = 0;
  const origFix = backend.fix.bind(backend);
  const origLaunch = backend.launch.bind(backend);
  backend.launch = async (cmd) => { launched++; return origLaunch(cmd); };
  const engine = new Engine({ backend, store: memStore(), appVersion: 't' });
  backend.fix = async (items, elevated) => {
    calls.push(...items.map((i) => i.action));
    // пользователь нажал «Отмена», пока висит окно UAC / включается журнал
    if (items.some((i) => i.action === 'techlog_on')) engine.cancel();
    return origFix(items, elevated);
  };
  const d = await engine.discover();
  const buh = d.bases.find((b) => b.type === 'file' && !b.path.startsWith('\\\\\\\\'));
  const events = [];
  engine.emit = (ev) => events.push(ev.type);
  await engine.startDiagnostics({ baseKey: buh.key, techlog: true });
  const t0 = Date.now();
  while (!calls.includes('techlog_off') && Date.now() - t0 < 15000) await new Promise((r) => setTimeout(r, 50));
  assert.deepStrictEqual(calls, ['techlog_on', 'techlog_off'], 'журнал включён и отключён');
  assert.strictEqual(launched, 0, '1С не запускалась');
  assert.ok(events.includes('cancelled'));
  assert.ok(!events.includes('done') && !events.includes('error'));
});
