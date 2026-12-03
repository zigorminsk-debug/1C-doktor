'use strict';
/**
 * Дымовой тест PowerShell-сборщиков на реальной Windows (выполняется в GitHub Actions).
 * Проверяет, что скрипты работают в Windows PowerShell 5.1 и возвращают корректный JSON.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ps = require('../src/main/ps');
const backend = require('../src/main/backend-win');
const { Engine } = require('../src/main/engine');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'doktor smoke тест-'));
const gha = !!process.env.GITHUB_ACTIONS;
const enc = (t) => String(t).replace(/%/g, '%25').replace(/\r/g, '').replace(/\n/g, '%0A').slice(0, 3500);
let current = '';
const step = (name) => { current = name; console.log('\n=== ' + name); };
const notice = (text) => { console.log(text); if (gha) console.log(`::notice title=${enc(current)}::${enc(text)}`); };

(async () => {
  step('discover.ps1');
  const d = await ps.runJson('discover.ps1', undefined, 120000);
  assert.ok(Array.isArray(d.installs), 'installs должен быть массивом');
  assert.strictEqual(typeof d.isAdmin, 'boolean');
  assert.ok(d.paths && d.paths.appData, 'paths.appData');
  notice(`installs=${d.installs.length} lists=${(d.infobaseLists || []).length} admin=${d.isAdmin}`);

  step('collect.ps1 (тестовые базы)');
  const fileBase = path.join(tmp, 'База');
  fs.mkdirSync(path.join(fileBase, '1Cv8Log'), { recursive: true });
  fs.writeFileSync(path.join(fileBase, '1Cv8.1CD'), Buffer.alloc(1024 * 1024));
  // каталог-ссылка (junction): collect.ps1 должен показать настоящий путь
  const jTarget = path.join(tmp, 'настоящий каталог');
  fs.mkdirSync(path.join(jTarget, '8.3.99.1', 'bin'), { recursive: true });
  const jLink = path.join(tmp, 'ссылка');
  fs.symlinkSync(jTarget, jLink, 'junction');
  const c = await ps.runJson('collect.ps1', {
    bases: [
      { id: 'a', name: 'Файловая', type: 'file', path: fileBase, full: true },
      { id: 'b', name: 'Сервер', type: 'server', server: 'localhost:1541', ref: 'demo', full: true },
      { id: 'c', name: 'Веб', type: 'web', url: 'http://localhost:9/demo', full: true },
    ],
    techLogDirs: [tmp],
    platformPaths: [path.join(jLink, '8.3.99.1')],
  }, 300000);
  assert.ok(c.os && c.os.totalMemMB > 0, 'os.totalMemMB');
  assert.ok(c.cpu && c.cpu.logical > 0, 'cpu.logical');
  assert.ok(Array.isArray(c.disks) && c.disks.length > 0, 'disks');
  assert.ok(Array.isArray(c.caches), 'caches');
  assert.ok(c.locations && c.locations.temp && c.locations.temp.real, 'locations.temp.real');
  const lp = (c.locations.platform || [])[0];
  assert.ok(lp, 'locations.platform');
  assert.ok(/\\настоящий каталог\\8\.3\.99\.1$/i.test(lp.real) && !/ссылка/.test(lp.real), 'junction раскрыт: ' + JSON.stringify(lp));
  notice('locations: ' + JSON.stringify(c.locations));
  const fb = c.bases.find((b) => b.id === 'a');
  assert.strictEqual(fb.exists, true, 'файловая база найдена (путь с кириллицей и пробелами)');
  assert.strictEqual(fb.cdSize, 1024 * 1024, 'размер 1Cv8.1CD');
  const sb = c.bases.find((b) => b.id === 'b');
  assert.strictEqual(sb.host, 'localhost');
  assert.strictEqual(sb.port, 1541);
  notice(JSON.stringify({ os: c.os, cpu: c.cpu, power: c.power, disks: c.disks, av: c.antivirus, bases: c.bases, durationMs: c.durationMs, errors: c.errors }));

  step('monitor.ps1');
  const tMon = Date.now();
  let hello = null, firstAt = null;
  const samples = await new Promise((resolve, reject) => {
    const got = [];
    const timer = setTimeout(() => { m.stop(); reject(new Error('monitor timeout: ' + (m.details ? m.details() : ''))); }, 60000);
    const m = backend.startMonitor((s) => {
      if (s.hello) { hello = s; return; }
      if (!firstAt) firstAt = Date.now() - tMon;
      got.push(s);
      if (got.length >= 4) { clearTimeout(timer); m.stop(); resolve(got); }
    }, (code, details) => { if (got.length < 4) { clearTimeout(timer); reject(new Error('monitor exited ' + code + ': ' + details)); } });
  });
  assert.ok(hello, 'hello-строка от монитора');
  for (const s of samples) {
    assert.strictEqual(typeof s.t, 'number');
    assert.strictEqual(typeof s.cpu, 'number', 'cpu');
    assert.ok(s.totalMemMB > 0, 'память');
    assert.ok(Array.isArray(s.procs), 'procs');
    assert.ok(Array.isArray(s.top), 'top');
  }
  assert.ok(firstAt < 15000, 'первый замер быстрее 15 с, было ' + firstAt);
  notice(`hello=${JSON.stringify(hello)} firstSampleMs=${firstAt} perf=${samples.map((x) => x.perf).join(',')}\n` + JSON.stringify(samples[samples.length - 1]).slice(0, 1200));

  step('monitor-basic (резервный, без PowerShell)');
  const { startBasicMonitor } = require('../src/main/monitor-basic');
  const basic = await new Promise((resolve, reject) => {
    const got = [];
    const timer = setTimeout(() => { mb.stop(); reject(new Error('basic monitor timeout')); }, 30000);
    const mb = startBasicMonitor((s) => { got.push(s); if (got.length >= 3) { clearTimeout(timer); mb.stop(); resolve(got); } });
  });
  for (const s of basic) {
    assert.ok(s.cpu >= 0 && s.cpu <= 100, 'cpu');
    assert.ok(s.totalMemMB > 0, 'память');
    assert.ok(Array.isArray(s.procs));
  }
  const { execFileSync } = require('child_process');
  const { parseTasklist } = require('../src/main/monitor-basic');
  const tl = parseTasklist(execFileSync('tasklist.exe', ['/v', '/fo', 'csv', '/nh', '/fi', 'imagename eq node.exe']).toString('latin1'));
  assert.ok(tl.some((p) => p.pid === process.pid), 'tasklist видит текущий процесс node');
  notice(JSON.stringify(basic[basic.length - 1]) + '\n' + JSON.stringify(tl.find((p) => p.pid === process.pid)));

  step('fix.ps1 (на тестовых файлах)');
  const conf = path.join(tmp, 'conf', 'conf.cfg');
  fs.mkdirSync(path.dirname(conf), { recursive: true });
  fs.writeFileSync(conf, '\ufeffConfLocation=C:\\x\r\nUseHwLicenses=1\r\n', 'utf8');
  const logcfg = path.join(tmp, 'logcfg.xml');
  fs.writeFileSync(logcfg, '<config><log location="C:\\tl" history="1"/></config>');
  const res = await ps.runJson('fix.ps1', {
    items: [
      { id: '1', action: 'set_conf', params: { files: [conf], key: 'UseHwLicenses', value: '0' } },
      { id: '2', action: 'disable_techlog', params: { files: [logcfg] } },
      { id: '3', action: 'clean_temp', params: { olderThanHours: 10000000 } },
      { id: '4', action: 'unknown_action', params: {} },
    ],
  }, 120000);
  notice(JSON.stringify(res));
  assert.ok(res.find((r) => r.id === '1').ok, 'set_conf');
  const txt = fs.readFileSync(conf, 'utf8');
  assert.ok(/^\ufeff/.test(txt), 'BOM сохранён');
  assert.ok(/UseHwLicenses=0/.test(txt) && !/UseHwLicenses=1/.test(txt), 'UseHwLicenses=0');
  assert.ok(/ConfLocation=C:\\x/.test(txt), 'прочие строки сохранены');
  assert.ok(fs.readdirSync(path.dirname(conf)).some((f) => f.startsWith('conf.cfg.bak-')), 'резервная копия');
  assert.ok(res.find((r) => r.id === '2').ok && !fs.existsSync(logcfg), 'disable_techlog');
  assert.ok(res.find((r) => r.id === '3').ok, 'clean_temp');
  assert.strictEqual(res.find((r) => r.id === '4').ok, false, 'неизвестное действие -> ошибка');

  step('launch: Start-Process, путь с пробелами и кириллицей');
  const pwsh = ['C:\\Program Files\\PowerShell\\7\\pwsh.exe'].find((p) => fs.existsSync(p));
  if (pwsh) {
    const out = path.join(tmp, 'cl.txt');
    const t0 = Date.now();
    const pr = await backend.launch({ exe: pwsh, args: `-NoProfile -Command "[Environment]::CommandLine | Out-File -Encoding utf8 '${out}'"` });
    notice(`pid=${pr.pid} startedAt-t0=${pr.startedAt - t0}ms`);
    assert.ok(pr.pid > 0, 'pid');
    for (let i = 0; i < 60 && !fs.existsSync(out); i++) await new Promise((r) => setTimeout(r, 500));
    const cl = fs.readFileSync(out, 'utf8').replace(/^\ufeff/, '').trim();
    notice(cl);
    assert.ok(cl.includes('Out-File'), 'аргументы переданы');
  } else {
    notice('pwsh не найден — пропуск');
  }

  step('Engine.checkOnly (реальные данные)');
  const engine = new Engine({ backend, store: { load: () => [], save: () => {} }, appVersion: 'smoke' });
  const disc = await engine.discover();
  const r = await engine.checkOnly({ baseKey: disc.bases[0] && disc.bases[0].key });
  assert.ok(typeof r.analysis.score === 'number');
  notice(`score=${r.analysis.score} findings=${r.analysis.findings.length}\n` + r.analysis.findings.map((f) => `[${f.severity}] ${f.title}`).join('\n'));

  console.log('\nSMOKE OK');
})().catch((e) => {
  console.error('SMOKE FAILED:', e && e.stack ? e.stack : e);
  if (gha) console.log(`::error title=SMOKE FAILED (${enc(current)})::${enc(e && e.stack ? e.stack : e)}`);
  process.exit(1);
});
