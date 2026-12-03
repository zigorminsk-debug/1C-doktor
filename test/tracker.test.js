'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { LaunchTracker } = require('../src/core/tracker');

function proc(o) { return Object.assign({ pid: 500, name: '1cv8c', cpuCore: 0, ws: 1e8, ioRead: 0, ioWrite: 0, hwnd: 0, title: '' }, o); }

test('готовность определяется после затишья, время = последний активный замер', () => {
  const t0 = 1_000_000;
  const tr = new LaunchTracker({ launchAt: t0, knownPids: [42] });
  let io = 0;
  const events = [];
  for (let i = 1; i <= 30; i++) {
    const t = t0 + i * 1000;
    const busy = i <= 12;
    io += busy ? 2e7 : 0;
    const p = proc({ cpuCore: busy ? 80 : 1, ioRead: io, ws: busy ? 1e8 + i * 1e7 : 2.2e8, hwnd: i >= 4 ? 1 : 0, title: i >= 4 ? 'Бухгалтерия' : '', started: t0 + 300 });
    events.push(...tr.add({ t, procs: [p, proc({ pid: 42, cpuCore: 90 })] }));
    if (tr.done) break;
  }
  const r = tr.result();
  assert.strictEqual(r.status, 'ready');
  assert.strictEqual(r.firstProcessMs, 300);
  assert.strictEqual(r.firstWindowMs, 4000);
  assert.strictEqual(r.readyMs, 12000);
  assert.ok(events.find((e) => e.type === 'window'));
});

test('время в окне авторизации исключается', () => {
  const t0 = 0;
  const tr = new LaunchTracker({ launchAt: t0 });
  for (let i = 1; i <= 40 && !tr.done; i++) {
    let title = '', cpu = 70;
    if (i >= 3 && i < 13) { title = 'Доступ к информационной базе'; cpu = 0; }
    if (i >= 13) title = 'ЗУП';
    if (i >= 18) cpu = 0;
    tr.add({ t: i * 1000, procs: [proc({ cpuCore: cpu, hwnd: i >= 3 ? 1 : 0, title })] });
  }
  const r = tr.result();
  assert.strictEqual(r.status, 'ready');
  assert.strictEqual(r.userWaitMs, 10000);
  assert.strictEqual(r.readyMs, 17000);
  assert.strictEqual(r.cleanMs, 7000);
});

test('процесс завершился / не запустился / вручную', () => {
  const a = new LaunchTracker({ launchAt: 0 });
  a.add({ t: 1000, procs: [proc({ cpuCore: 50 })] });
  for (let i = 2; i < 6; i++) a.add({ t: i * 1000, procs: [] });
  assert.strictEqual(a.result().status, 'exited');

  const b = new LaunchTracker({ launchAt: 0, notStartedMs: 5000 });
  for (let i = 1; i < 8; i++) b.add({ t: i * 1000, procs: [] });
  assert.strictEqual(b.result().status, 'not_started');

  const c = new LaunchTracker({ launchAt: 0 });
  c.add({ t: 1000, procs: [proc({ cpuCore: 50 })] });
  c.markReady(5500);
  assert.strictEqual(c.result().status, 'manual');
  assert.strictEqual(c.result().readyMs, 5500);
});
