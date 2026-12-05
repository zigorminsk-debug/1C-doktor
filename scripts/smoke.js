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
// GitHub показывает не более 10 аннотаций на шаг — второстепенные выводим только в лог
const notice = (text, quiet) => { console.log(text); if (gha && !quiet) console.log(`::notice title=${enc(current)}::${enc(text)}`); };

(async () => {
  step('discover.ps1');
  const d = await ps.runJson('discover.ps1', undefined, 120000);
  assert.ok(Array.isArray(d.installs), 'installs должен быть массивом');
  assert.strictEqual(typeof d.isAdmin, 'boolean');
  assert.ok(d.paths && d.paths.appData, 'paths.appData');
  notice(`installs=${d.installs.length} lists=${(d.infobaseLists || []).length} admin=${d.isAdmin}`, true);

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
    indexPaths: [{ path: fileBase, role: 'base' }],
  }, 300000);
  assert.ok(c.os && c.os.totalMemMB > 0, 'os.totalMemMB');
  assert.ok(c.cpu && c.cpu.logical > 0, 'cpu.logical');
  assert.ok(Array.isArray(c.disks) && c.disks.length > 0, 'disks');
  assert.ok(Array.isArray(c.caches), 'caches');
  assert.ok(c.locations && c.locations.temp && c.locations.temp.real, 'locations.temp.real');
  const lp = (c.locations.platform || [])[0];
  assert.ok(lp, 'locations.platform');
  assert.ok(/\\настоящий каталог\\8\.3\.99\.1$/i.test(lp.real) && !/ссылка/.test(lp.real), 'junction раскрыт: ' + JSON.stringify(lp));
  notice('locations: ' + JSON.stringify(c.locations), true);
  for (const k of ['printers', 'proxy', 'time', 'netFolders', 'smb', 'events', 'smart', 'memoryModules', 'sessions']) assert.ok(c[k], 'collect.' + k);
  assert.ok(Array.isArray(c.time.checks) && c.time.checks.length, 'time.checks');
  assert.ok(c.memoryModules.modules.length > 0, 'memoryModules.modules');
  assert.ok(c.searchIndex && Array.isArray(c.searchIndex.rules), 'collect.searchIndex');
  assert.ok((c.searchIndex.paths || []).some((x) => x.role === 'base' && x.exists && typeof x.notIndexed === 'boolean'), 'searchIndex: база найдена');
  assert.ok(c.exploit && Array.isArray(c.exploit.ifeo), 'collect.exploit');
  assert.ok(c.tuning && Array.isArray(c.tuning.writeCache), 'collect.tuning');
  assert.ok(c.tuning.sysMain && c.tuning.tcpAutoTuning && c.tuning.dnsCache, 'tuning: SysMain, TCP, DNS: ' + JSON.stringify(c.tuning));
  assert.ok(!(c.errors || []).some((e) => /^tuning/.test(e)), 'tuning без ошибок');
  notice('tuning: ' + JSON.stringify(c.tuning).slice(0, 3000), true);
  notice('extra2: ' + JSON.stringify({ searchIndex: c.searchIndex, exploit: c.exploit, power: c.power, dc: c.time.dc }).slice(0, 3500), true);
  notice('extra: ' + JSON.stringify({ printers: c.printers, proxy: c.proxy, time: c.time, netFolders: c.netFolders, smb: c.smb, events: c.events, smart: c.smart, memoryModules: c.memoryModules, sessions: c.sessions, defenderExtra: c.defenderExtra, errors: c.errors }).slice(0, 3500), true);
  const fb = c.bases.find((b) => b.id === 'a');
  assert.strictEqual(fb.exists, true, 'файловая база найдена (путь с кириллицей и пробелами)');
  assert.strictEqual(fb.cdSize, 1024 * 1024, 'размер 1Cv8.1CD');
  const sb = c.bases.find((b) => b.id === 'b');
  assert.strictEqual(sb.host, 'localhost');
  assert.strictEqual(sb.port, 1541);
  notice(JSON.stringify({ os: c.os, cpu: c.cpu, power: c.power, disks: c.disks, av: c.antivirus, bases: c.bases, durationMs: c.durationMs, errors: c.errors }), true);
  // v1.6: определение ВМ и замер реальной скорости дисков
  assert.ok(!(c.errors || []).some((e) => /^(vm|diskProbe)/.test(e)), 'vm/diskProbe без ошибок: ' + JSON.stringify(c.errors));
  assert.ok(c.diskProbe && !c.diskProbe.error, 'diskProbe: ' + JSON.stringify(c.diskProbe));
  {
    const sysL = String(c.systemDrive || 'C').toUpperCase();
    const pr = c.diskProbe[sysL];
    assert.ok(pr && pr.read && pr.read.n >= 20 && pr.read.med > 0, 'замер чтения системного диска: ' + JSON.stringify(pr));
    assert.ok(pr.write && pr.write.n >= 10 && pr.write.med > 0, 'замер записи системного диска: ' + JSON.stringify(pr));
    if (c.os.isVirtual) {
      assert.ok(c.vm && c.vm.isVirtual && c.vm.hypervisor, 'гипервизор определён: ' + JSON.stringify(c.vm));
      for (const dk of c.disks.filter((x) => x.type === 'local')) assert.strictEqual(dk.virtual, true, 'диск ВМ помечен виртуальным: ' + JSON.stringify(dk));
    }
    const left = fs.readdirSync(os.tmpdir()).filter((f) => /^1c-doktor-disktest-/.test(f));
    assert.strictEqual(left.length, 0, 'временные файлы замера удалены');
    notice('vm/diskProbe: ' + JSON.stringify({ vm: c.vm, diskProbe: c.diskProbe, disks: c.disks.map((x) => ({ letter: x.letter, media: x.media, mediaReported: x.mediaReported, virtual: x.virtual, bus: x.bus, model: x.model })) }));
  }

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
  notice(`hello=${JSON.stringify(hello)} firstSampleMs=${firstAt} perf=${samples.map((x) => x.perf).join(',')}\n` + JSON.stringify(samples[samples.length - 1]).slice(0, 1200), true);

  step('monitor.ps1: окна, зависание и соединения процесса «1cv8c»');
  {
    // поддельный клиент 1С: копия powershell.exe под именем 1cv8c.exe с окном WinForms
    const fakeDir = path.join(tmp, 'fake1c');
    fs.mkdirSync(fakeDir, { recursive: true });
    const fakeExe = path.join(fakeDir, '1cv8c.exe');
    fs.copyFileSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), fakeExe);
    const fakePs1 = path.join(fakeDir, 'fake.ps1');
    fs.writeFileSync(fakePs1, [
      'Add-Type -AssemblyName System.Windows.Forms',
      '$f = New-Object System.Windows.Forms.Form',
      "$f.Text = 'Doktor Smoke 1C'",
      '$f.Add_Shown({',
      '  $f.Refresh()',
      "  $c1 = New-Object Net.Sockets.TcpClient; [void]$c1.BeginConnect('10.255.255.1', 475, $null, $null)",
      "  $c2 = New-Object Net.Sockets.TcpClient; try { $c2.Connect('github.com', 443) } catch {}",
      '  $script:keep = @($c1, $c2)',
      '  Start-Sleep -Seconds 4',
      '  [System.Windows.Forms.Application]::DoEvents()',
      '  $end = (Get-Date).AddSeconds(12); $x = 0; while ((Get-Date) -lt $end) { $x++ }',
      '})',
      '$t = New-Object System.Windows.Forms.Timer; $t.Interval = 40000; $t.Add_Tick({ $f.Close() }); $t.Start()',
      '[System.Windows.Forms.Application]::Run($f)',
    ].join('\r\n'));
    const { spawn } = require('child_process');
    const fake = spawn(fakeExe, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', fakePs1], { stdio: 'ignore' });
    const got = await new Promise((resolve, reject) => {
      const arr = [];
      const t0 = Date.now();
      const timer = setTimeout(() => { mon.stop(); resolve(arr); }, 30000);
      const mon = backend.startMonitor((smp) => {
        if (smp.hello) return;
        arr.push(smp);
        const seenHung = arr.some((x) => (x.wins || []).some((w) => w.hung));
        if (seenHung && Date.now() - t0 > 18000) { clearTimeout(timer); mon.stop(); resolve(arr); }
      }, (code, det) => { clearTimeout(timer); reject(new Error('monitor exited ' + code + ': ' + det)); });
    });
    try { fake.kill(); } catch (e) { /* ignore */ }
    const mine = got.filter((x) => (x.procs || []).some((p) => p.pid === fake.pid));
    const wins = mine.flatMap((x) => (x.wins || []).filter((w) => w.pid === fake.pid));
    const conns = mine.flatMap((x) => (x.conns || []).filter((cn) => cn.pid === fake.pid));
    const winErr = got.map((x) => x.winError).find(Boolean);
    notice(`samples=${got.length} with1c=${mine.length} wins=${JSON.stringify([...new Set(wins.map((w) => w.title + (w.hung ? ' [hung]' : '')))])} conns=${JSON.stringify([...new Set(conns.map((cn) => `${cn.ra}:${cn.rp} ${cn.st}`))])} winError=${winErr || ''}`, true);
    assert.ok(mine.length > 0, 'монитор видит процесс 1cv8c');
    assert.ok(wins.some((w) => w.title === 'Doktor Smoke 1C'), 'окно процесса 1С найдено: ' + (winErr || ''));
    assert.ok(conns.length > 0, 'соединения процесса 1С собраны');
    assert.ok(wins.some((w) => w.hung), 'зависание окна обнаружено (IsHungAppWindow)');
  }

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
  notice(JSON.stringify(basic[basic.length - 1]) + '\n' + JSON.stringify(tl.find((p) => p.pid === process.pid)), true);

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
  notice(JSON.stringify(res), true);
  assert.ok(res.find((r) => r.id === '1').ok, 'set_conf');
  const txt = fs.readFileSync(conf, 'utf8');
  assert.ok(/^\ufeff/.test(txt), 'BOM сохранён');
  assert.ok(/UseHwLicenses=0/.test(txt) && !/UseHwLicenses=1/.test(txt), 'UseHwLicenses=0');
  assert.ok(/ConfLocation=C:\\x/.test(txt), 'прочие строки сохранены');
  assert.ok(fs.readdirSync(path.dirname(conf)).some((f) => f.startsWith('conf.cfg.bak-')), 'резервная копия');
  assert.ok(res.find((r) => r.id === '2').ok && !fs.existsSync(logcfg), 'disable_techlog');
  assert.ok(res.find((r) => r.id === '3').ok, 'clean_temp');
  assert.strictEqual(res.find((r) => r.id === '4').ok, false, 'неизвестное действие -> ошибка');

  step('fix.ps1: настройка Windows (v1.4)');
  {
    // одноразовая ВМ CI: безопасно применить все действия и проверить, что collect.ps1 видит результат
    const before = c.tuning;
    const items = ['sysmain_on', 'tcp_autotuning', 'ntfs_lastaccess', 'power_throttling_off', 'dnscache_on', 'fast_startup_off'].map((a) => ({ id: a, action: a, params: {} }));
    const tr = await ps.runJson('fix.ps1', { items }, 120000);
    notice('tuning fix: ' + JSON.stringify(tr), true);
    for (const a of ['tcp_autotuning', 'ntfs_lastaccess', 'power_throttling_off', 'dnscache_on']) {
      const r = tr.find((x) => x.id === a);
      assert.ok(r && r.ok, a + ': ' + (r && r.error));
    }
    const c2 = await ps.runJson('collect.ps1', { bases: [] }, 300000);
    const t2 = c2.tuning || {};
    notice('tuning after fix: ' + JSON.stringify(t2).slice(0, 2000), true);
    assert.strictEqual(String(t2.tcpAutoTuning).toLowerCase(), 'normal', 'autotuning=normal');
    assert.ok(t2.lastAccess && t2.lastAccess.disabled, 'lastAccess disabled');
    assert.strictEqual(t2.powerThrottlingOff, true, 'PowerThrottlingOff');
    assert.strictEqual(t2.dnsCache && t2.dnsCache.start, 2, 'Dnscache Start=2');
    assert.strictEqual(t2.fastStartup === true, false, 'HiberbootEnabled=0');

    step('fix.ps1: откат изменений (restore)');
    const steps = tr.filter((x) => x.ok && x.result && Array.isArray(x.result.undo)).flatMap((x) => x.result.undo);
    notice('undo: ' + JSON.stringify(steps), true);
    assert.ok(steps.some((x) => x.kind === 'reg' && x.id === 'powerThrottling'), 'undo для PowerThrottling');
    const back = await ps.runJson('fix.ps1', { items: [{ id: 'r', action: 'restore', params: { steps } }] }, 120000);
    assert.ok(back[0].ok, 'restore: ' + back[0].error);
    const c3 = await ps.runJson('collect.ps1', { bases: [] }, 300000);
    const t3 = c3.tuning || {};
    notice('tuning after restore: ' + JSON.stringify({ before: { sysMain: before.sysMain, lastAccess: before.lastAccess, pt: before.powerThrottlingOff, dns: before.dnsCache, fs: before.fastStartup }, after: { sysMain: t3.sysMain, lastAccess: t3.lastAccess, pt: t3.powerThrottlingOff, dns: t3.dnsCache, fs: t3.fastStartup } }), true);
    assert.strictEqual(t3.sysMain.startType, before.sysMain.startType, 'SysMain: прежний тип запуска');
    assert.strictEqual(t3.powerThrottlingOff, before.powerThrottlingOff, 'PowerThrottling: прежнее значение');
    assert.deepStrictEqual(t3.lastAccess, before.lastAccess, 'NTFS last access: прежний режим');
    assert.strictEqual(t3.dnsCache.start, before.dnsCache.start, 'Dnscache: прежний тип запуска');
    assert.strictEqual(t3.fastStartup, before.fastStartup, 'быстрый запуск: прежнее значение');
    // белый список: чужие службы, неизвестные виды и параметры реестра отклоняются
    const bad = await ps.runJson('fix.ps1', { items: [
      { id: 'b1', action: 'restore', params: { steps: [{ kind: 'service', name: 'WinDefend', startType: 'Disabled', running: false }] } },
      { id: 'b2', action: 'restore', params: { steps: [{ kind: 'reg', id: 'HKLM:\\SOFTWARE\\x', value: 1 }] } },
      { id: 'b3', action: 'restore', params: { steps: [{ kind: 'shell', cmd: 'calc' }] } },
      { id: 'b4', action: 'restore', params: { steps: [{ kind: 'tcp', level: 'normal; calc' }] } },
    ] }, 60000);
    for (const r of bad) assert.ok(!r.ok, 'отклонено: ' + r.id);
    assert.match(bad[0].error, /not allowed/);
    // исключения Защитника: откат удаляет только добавленное программой
    const dxPath = path.join(tmp, 'dx-undo-test');
    fs.mkdirSync(dxPath, { recursive: true });
    const dx = await ps.runJson('fix.ps1', { items: [{ id: 'dx', action: 'defender_exclusions', params: { paths: [dxPath], processes: [] } }] }, 60000);
    if (dx[0].ok) {
      const u = dx[0].result.undo || [];
      assert.ok(u.length === 1 && u[0].kind === 'defender' && u[0].paths.length === 1, 'undo Защитника: ' + JSON.stringify(u));
      const dr = await ps.runJson('fix.ps1', { items: [{ id: 'dr', action: 'restore', params: { steps: u } }] }, 60000);
      assert.ok(dr[0].ok, 'restore defender: ' + dr[0].error);
    } else notice('Защитник недоступен: ' + dx[0].error, true);
    // сетевые адаптеры: только сбор данных (перезапуск адаптера разорвал бы связь с CI)
    assert.ok(Array.isArray(c3.tuning.nics), 'tuning.nics');
    notice('nics: ' + JSON.stringify(c3.tuning.nics).slice(0, 1500), true);
  }

  step('fix.ps1: временный технологический журнал (techlog_on / techlog_off)');
  {
    const tlFile = path.join(tmp, 'bin', 'conf', 'logcfg.xml');
    const tlLoc = backend.techlogDir('smoke');
    const on = await ps.runJson('fix.ps1', { items: [{ id: 'on', action: 'techlog_on', params: { file: tlFile, location: tlLoc, userSid: d.userSid } }] }, 60000);
    notice('on: ' + JSON.stringify(on) + ' userSid=' + d.userSid, true);
    assert.ok(on[0].ok, 'techlog_on: ' + on[0].error);
    const xml = fs.readFileSync(tlFile, 'utf8');
    assert.ok(/1C-Doktor temporary technological log/.test(xml) && xml.includes(tlLoc), 'logcfg.xml содержит маркер и каталог');
    assert.ok(/value="SCALL"/.test(xml), 'SCALL в журнале');
    const again = await ps.runJson('fix.ps1', { items: [{ id: 'on2', action: 'techlog_on', params: { file: tlFile, location: tlLoc } }] }, 60000);
    assert.ok(!again[0].ok && /TECHLOG_EXISTS/.test(again[0].error), 'повторное включение отклонено');
    const foreign = path.join(tmp, 'foreign', 'logcfg.xml');
    fs.mkdirSync(path.dirname(foreign), { recursive: true });
    fs.writeFileSync(foreign, '<config/>');
    const off = await ps.runJson('fix.ps1', { items: [{ id: 'off', action: 'techlog_off', params: { file: tlFile } }, { id: 'f', action: 'techlog_off', params: { file: foreign } }] }, 60000);
    assert.ok(off[0].ok && !fs.existsSync(tlFile), 'techlog_off удалил временный файл');
    assert.ok(fs.existsSync(foreign), 'чужой logcfg.xml не тронут');
    fs.mkdirSync(path.join(tlLoc, '1cv8c_1'), { recursive: true });
    fs.writeFileSync(path.join(tlLoc, '1cv8c_1', '26120310.log'), '\ufeff05:01.100001-2100000,SCALL,1,Context=\'X\'\r\n', 'utf8');
    const files = await backend.readTechlog(tlLoc);
    assert.strictEqual(files.length, 1, 'readTechlog');
    await backend.removeDir(tlLoc);
    assert.ok(!fs.existsSync(tlLoc), 'removeDir');
    const ni = path.join(tmp, 'noindex', 'sub');
    fs.mkdirSync(ni, { recursive: true });
    fs.writeFileSync(path.join(ni, 'a.txt'), 'x');
    const nr = await ps.runJson('fix.ps1', { items: [{ id: 'ni', action: 'not_indexed', params: { paths: [path.dirname(ni)] } }] }, 60000);
    notice('off: ' + JSON.stringify(off) + '\nnot_indexed: ' + JSON.stringify(nr), true);
    assert.ok(nr[0].ok && nr[0].result.items >= 3, 'not_indexed');
  }

  step('launch: Start-Process, путь с пробелами и кириллицей');
  const pwsh = ['C:\\Program Files\\PowerShell\\7\\pwsh.exe'].find((p) => fs.existsSync(p));
  if (pwsh) {
    const out = path.join(tmp, 'cl.txt');
    const t0 = Date.now();
    const pr = await backend.launch({ exe: pwsh, args: `-NoProfile -Command "[Environment]::CommandLine | Out-File -Encoding utf8 '${out}'"` });
    notice(`pid=${pr.pid} startedAt-t0=${pr.startedAt - t0}ms`, true);
    assert.ok(pr.pid > 0, 'pid');
    // файл появляется раньше, чем pwsh допишет содержимое, — ждём сам текст
    const readCl = () => { try { return fs.readFileSync(out, 'utf8').replace(/^\ufeff/, '').trim(); } catch (e) { return ''; } };
    let cl = '';
    for (let i = 0; i < 90 && !(cl = readCl()).includes('Out-File'); i++) await new Promise((r) => setTimeout(r, 500));
    notice(cl, true);
    assert.ok(cl.includes('Out-File'), 'аргументы переданы');
  } else {
    notice('pwsh не найден — пропуск');
  }

  step('Фоновое наблюдение и Планировщик заданий');
  {
    const { Watcher } = require('../src/main/watcher');
    const schedule = require('../src/main/schedule');
    const wdir = path.join(tmp, 'watch');
    const w = new Watcher({ backend, dir: wdir, intervalMs: 1000 });
    w.start({ type: 'server', name: 'loc', server: 'localhost:1541' });
    const t0 = Date.now();
    while (Date.now() - t0 < 20000 && !(w.lastSampleAt && Date.now() - w.lastSampleAt < 1500 && Date.now() - t0 > 8000)) await new Promise((r) => setTimeout(r, 500));
    w.stop();
    const text = fs.readFileSync(w.file(Date.now()), 'utf8');
    const recs = text.split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((o) => o.k === 'm');
    assert.ok(recs.length >= 1 && typeof recs[0].cpu === 'number', 'наблюдение записало минуту: ' + text.slice(0, 300));
    const exe = process.execPath;
    const en = await schedule.enableWeekly({ exe, day: 1, time: '10:00' });
    const st1 = await schedule.weeklyStatus();
    const dis = await schedule.disableWeekly();
    const st2 = await schedule.weeklyStatus();
    notice('watch: ' + JSON.stringify(recs[recs.length - 1]) + `\nschtasks: enable=${JSON.stringify(en)} status=${JSON.stringify(st1)} disable=${JSON.stringify(dis)} after=${JSON.stringify(st2)}`, true);
    assert.ok(st1.enabled, 'задание создано');
    assert.ok(!st2.enabled, 'задание удалено');
  }

  step('server.ps1: службы, СУБД, кластер через имитацию rac');
  {
    const net = require('net');
    const fake = net.createServer((sock) => sock.end()).listen(15450, '127.0.0.1');
    await new Promise((r) => fake.on('listening', r));
    const rac = path.join(os.tmpdir(), 'doktor-rac-smoke.cmd');
    const CL = '11111111-2222-3333-4444-555555555555';
    fs.writeFileSync(rac, [
      '@echo off',
      'if "%1"=="agent" (echo 8.3.24.1548& exit /b 0)',
      `if "%1"=="cluster" (echo cluster                       : ${CL}& echo host                          : smoke& echo port                          : 1541& echo name                          : "Smoke cluster"& echo lifetime-limit                : 0& echo max-memory-size               : 0& echo security-level                : 0& exit /b 0)`,
      'if "%1"=="process" (echo process : aaaa& echo pid : 4321& echo running : yes& echo turned-on : yes& echo memory-size : 1048576& echo connections : 5& echo available-perfomance : 45& echo avg-call-time : 0.200& echo avg-db-call-time : 0.150& echo avg-lock-call-time : 0.002& echo avg-server-call-time : 0.040& exit /b 0)',
      'if "%1"=="session" (echo session : s1& echo user-name : smoke& echo app-id : 1CV8C& echo blocked-by-dbms : 1& echo.& echo session : s2& echo app-id : BackgroundJob& exit /b 0)',
      'echo.',
      'exit /b 0',
      '',
    ].join('\r\n'), 'ascii');
    const t0 = Date.now();
    const data = await backend.server({ rac: { host: '127.0.0.1', port: 15450, user: '', pwd: '', candidates: [rac] }, dbms: true });
    fake.close();
    const { analyzeServer } = require('../src/core/server');
    const a = analyzeServer(data, {});
    assert.ok(!(data.errors || []).some((e) => /^diskProbe/.test(e)), 'server diskProbe без ошибок: ' + JSON.stringify(data.errors));
    notice('server vm/probe: ' + JSON.stringify({ machine: data.machine, vm: data.vm, diskProbe: data.diskProbe }).slice(0, 2500));
    notice(`ms=${Date.now() - t0} roles=${a.summary.roles.join(',')} services=${JSON.stringify((data.services || []).map((x) => x.kind + ':' + x.name + ':' + x.state))} mssql=${JSON.stringify(data.mssql || []).slice(0, 600)} pg=${(data.postgres || []).length} ` +
      `rac=${JSON.stringify({ reach: data.rac.reach, exe: data.rac.exe, ver: data.rac.agentVersion, clusters: (data.rac.clusters || []).length })} procs=${a.summary.processes.length} sessions=${a.summary.sessions && a.summary.sessions.total} machine=${JSON.stringify(data.machine)} errors=${JSON.stringify(data.errors)}\n` +
      `score=${a.score} ` + a.findings.map((f) => `[${f.severity}] ${f.title}`).join('; '));
    assert.ok(data.machine && data.machine.totalMemMB > 0, 'machine');
    assert.ok(data.rac.reach.ok, 'rac reach');
    assert.strictEqual(data.rac.agentVersion, '8.3.24.1548');
    assert.strictEqual((data.rac.clusters || []).length, 1, 'кластер прочитан через rac');
    assert.strictEqual(a.summary.processes.length, 1, 'process list');
    assert.strictEqual(a.summary.processes[0].perf, 45);
    assert.strictEqual(a.summary.sessions.total, 2, 'session list');
    assert.ok(a.findings.some((f) => f.id.startsWith('srv.db_bound.')), 'db_bound');
    assert.ok(a.findings.some((f) => f.id === 'srv.blocked'), 'blocked');
    // fix.ps1: белый список операций SQL Server
    const bad = await ps.runJson('fix.ps1', { items: [
      { id: 'a', action: 'mssql_config', params: { instance: '.', op: 'sp_configure', name: 'xp_cmdshell', value: 1 } },
      { id: 'b', action: 'mssql_config', params: { instance: '.; DROP', op: 'sp_configure', name: 'max degree of parallelism', value: 1 } },
      { id: 'c', action: 'mssql_config', params: { instance: '.', op: 'db_option', db: 'x', option: 'AUTO_SHRINK', value: 'ON' } },
    ] }, 60000);
    notice('mssql whitelist: ' + JSON.stringify(bad), true);
    assert.ok(bad.every((x) => !x.ok), 'запрещённые операции отклонены');
    assert.ok(/not allowed/i.test(bad[0].error) && /Bad instance/i.test(bad[1].error) && /not allowed/i.test(bad[2].error));
  }

  step('Engine.checkOnly (реальные данные)');
  const engine = new Engine({ backend, store: { load: () => [], save: () => {} }, appVersion: 'smoke' });
  const disc = await engine.discover();
  const r = await engine.checkOnly({ baseKey: disc.bases[0] && disc.bases[0].key });
  assert.ok(typeof r.analysis.score === 'number');
  if (r.collect.os && r.collect.os.isVirtual) {
    // на виртуальной машине CI: виртуальные адаптеры и диски не дают ложных советов
    const fake = r.analysis.findings.filter((f) => ['tune.nic_power', 'disk.system_hdd', 'disk.onec_hdd', 'ib.hdd', 'disk.hot', 'disk.ssd_wear', 'sys.ram_single_channel', 'sys.ram_slow'].includes(f.id) || f.id.startsWith('tune.write_cache'));
    assert.strictEqual(fake.length, 0, 'ложные советы на ВМ: ' + fake.map((f) => f.title).join('; '));
    assert.ok(r.analysis.findings.some((f) => f.id === 'system.virtual'), 'находка про ВМ');
    const vmF = r.analysis.findings.filter((f) => /^(system\.virtual|vm\.|disk\.system_|ib\.)/.test(f.id));
    notice('VM findings:\n' + vmF.map((f) => `[${f.severity}] ${f.id}: ${f.title}\n${f.details}\n>> ${f.recommendation}`).join('\n\n').slice(0, 3800));
  }
  notice(`score=${r.analysis.score} findings=${r.analysis.findings.length}\n` + r.analysis.findings.map((f) => `[${f.severity}] ${f.title}`).join('\n'));

  console.log('\nSMOKE OK');
})().catch((e) => {
  console.error('SMOKE FAILED:', e && e.stack ? e.stack : e);
  if (gha) console.log(`::error title=SMOKE FAILED (${enc(current)})::${enc(e && e.stack ? e.stack : e)}`);
  process.exit(1);
});
