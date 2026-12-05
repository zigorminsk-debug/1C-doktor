'use strict';
/**
 * Движок диагностики: мониторинг → запуск 1С → отслеживание готовности →
 * сбор параметров → анализ → рекомендации → применение исправлений.
 * Не зависит от Electron: используется и приложением, и сервером предпросмотра.
 */
const { parseIbases, parseLogcfg, normalizeId } = require('../core/parsers');
const { buildLaunch, pickInstall, defaultClient } = require('../core/launch');
const { LaunchTracker } = require('../core/tracker');
const { summarize, compactSeries } = require('../core/measure');
const { analyze } = require('../core/analyzer');
const { summarizeTechlog } = require('../core/techlog');
const { analyzeServer } = require('../core/server');
const { makeExport } = require('../core/fleet');

const ONEC = new Set(['1cv8', '1cv8c', '1cv8s']);

function baseKey(b) {
  if (b.id) return b.id;
  const loc = b.type === 'file' ? b.path : b.type === 'server' ? `${b.server}\\${b.ref}` : b.url;
  return `${b.type}:${loc}`;
}

class Engine {
  /**
   * @param {object} o
   * @param {object} o.backend  реализация доступа к системе (Windows или демо)
   * @param {object} o.store    хранилище истории { load(), save(list) }
   * @param {function} o.emit   отправка событий в интерфейс
   */
  constructor(o) {
    this.backend = o.backend;
    this.store = o.store;
    this.results = o.results || null; // { save(result), load(id), remove(id) }
    this.changes = o.changes || null; // журнал изменений настроек: { load(), save(list) }
    this.emit = o.emit || (() => {});
    this.appVersion = o.appVersion || '0.0.0';
    this.ignoreNames = o.ignoreNames || [];
    this.ignorePids = o.ignorePids || [];
    this.monitorStartTimeoutMs = o.monitorStartTimeoutMs || 45000;
    this.closeWaitMs = o.closeWaitMs || 12000;
    this.lastDiscover = null;
    this.lastBases = [];
    this.session = null;
    this.lastResult = null;
  }

  // ------------------------------------------------------------------ discovery
  async discover() {
    const d = await this.backend.discover();
    await this.cleanupStaleTechlog(d);
    const bases = [];
    const seen = new Set();
    for (const l of d.infobaseLists || []) {
      if (!l.text) continue;
      for (const b of parseIbases(l.text, l.kind)) {
        const k = baseKey(b);
        if (seen.has(k)) continue;
        seen.add(k);
        b.key = k;
        bases.push(b);
      }
    }
    this.lastDiscover = d;
    this.lastBases = bases;
    return {
      discover: d,
      bases,
      defaults: bases.map((b) => {
        const inst = pickInstall(d.installs, b);
        return { key: b.key, install: inst ? `${inst.version}|${inst.arch}` : null, client: defaultClient(b, inst) };
      }),
    };
  }

  /** Удалить временный logcfg.xml, оставшийся после прерванного замера */
  async cleanupStaleTechlog(d) {
    const stale = (d.logcfg || []).filter((f) => /1C-Doktor temporary technological log/.test(f.text || ''));
    if (!stale.length || !this.backend.fix) return;
    try {
      const res = await this.backend.fix(stale.map((f, i) => ({ id: 'tl' + i, action: 'techlog_off', params: { file: f.path } })), false);
      const removed = new Set(stale.filter((f, i) => (res.find((r) => r.id === 'tl' + i) || {}).ok));
      d.logcfg = d.logcfg.filter((f) => !removed.has(f));
    } catch (e) { /* ignore */ }
  }

  resolveTarget(opts) {
    const d = this.lastDiscover || {};
    let base = null;
    if (opts.customPath) {
      base = { id: '', key: 'custom', name: opts.customName || opts.customPath, type: 'file', path: opts.customPath, app: 'Auto', version: '' };
      if (/^(https?:)\/\//i.test(opts.customPath)) { base.type = 'web'; base.url = opts.customPath; delete base.path; }
      else if (/^srvr=/i.test(opts.customPath) || /^[^\\/:]+\\[^\\]+$/.test(opts.customPath)) {
        const m = /^(?:srvr=)?([^\\]+)\\(.+)$/i.exec(opts.customPath);
        if (m) { base.type = 'server'; base.server = m[1]; base.ref = m[2]; delete base.path; }
      }
    } else {
      base = this.lastBases.find((b) => b.key === opts.baseKey) || null;
    }
    let install = null;
    if (opts.install) {
      const [ver, arch] = String(opts.install).split('|');
      install = (d.installs || []).find((i) => i.version === ver && (!arch || i.arch === arch)) || null;
    }
    if (!install) install = pickInstall(d.installs, base);
    const client = opts.client || defaultClient(base, install);
    return { base, install, client };
  }

  // ------------------------------------------------------------------ diagnostics
  async startDiagnostics(opts) {
    if (this.session && !this.session.finished) throw new Error('Диагностика уже выполняется');
    // всегда свежие данные: после исправлений настройки (conf.cfg, logcfg.xml) могли измениться
    await this.discover();
    const { base, install, client } = this.resolveTarget(opts);
    if (!base) throw new Error('Выберите информационную базу');
    if (!install) throw new Error('Не найдена установленная платформа 1С:Предприятие 8');
    const cmd = buildLaunch({ install, base, client, user: opts.user, password: opts.password });
    const s = {
      id: 'r' + Date.now(),
      startedAt: Date.now(),
      opts: Object.assign({}, opts, { password: undefined }),
      base, install, client, cmd,
      cmdClean: opts.cleanStart ? buildLaunch({ install, base, client, user: opts.user, password: opts.password, extraArgs: '/ClearCache' }) : null,
      samples: [],
      tracker: null,
      finished: false,
      cancelled: false,
      monitor: null,
    };
    this.session = s;
    this.run(s).catch((err) => {
      s.finished = true;
      try { if (s.monitor) s.monitor.stop(); } catch (e) { /* ignore */ }
      this.emit({ type: 'error', message: err.message || String(err) });
    });
    return { id: s.id, command: `"${cmd.exe}" ${cmd.display}` };
  }

  stage(name, label) { this.emit({ type: 'stage', stage: name, label, t: Date.now() }); }
  log(text, level) { this.emit({ type: 'log', text, level: level || 'info', t: Date.now() }); }

  async run(s) {
    const timeoutMs = Math.max(30, Number(s.opts.timeoutSec) || 240) * 1000;
    this.stage('monitor', 'Запуск мониторинга ресурсов');
    this.log('Запуск монитора производительности…');

    let resolveFirst;
    let firstSample = new Promise((r) => { resolveFirst = r; });
    let doneResolve;
    let done = new Promise((r) => { doneResolve = r; });
    let tailLeft = 2;
    let gen = 0; // поколение монитора: замеры «старого» монитора после переключения игнорируются
    let perfMode = null;
    let perfErrorShown = false;

    const onSample = (my) => (sample) => {
      if (s.finished || my !== gen) return;
      if (sample.hello) {
        this.log(`PowerShell ${sample.ps || ''} запущен (режим языка: ${sample.lang || '?'}), ожидание данных…`);
        if (sample.lang && sample.lang !== 'FullLanguage') this.log('PowerShell работает в ограниченном режиме (политика безопасности) — часть данных может быть недоступна', 'warn');
        return;
      }
      if (sample.perf && sample.perf !== perfMode) {
        if (sample.perf === 'wmi') this.log('Счётчики производительности Windows (WMI) подключены');
        else if (sample.perf === 'proc') this.log('Счётчики WMI ещё не готовы — загрузка CPU оценивается по процессам, диск и сеть появятся позже');
        perfMode = sample.perf;
      }
      if (sample.perfError && !perfErrorShown) { perfErrorShown = true; this.log('WMI: ' + String(sample.perfError).slice(0, 300), 'warn'); }
      s.samples.push(sample);
      resolveFirst(sample);
      this.emit({ type: 'sample', sample: this.uiSample(sample, s) });
      if (s.tracker) {
        if (!s.tracker.done) {
          const evs = s.tracker.add(sample);
          for (const ev of evs) this.onTrackerEvent(ev, s);
        } else if (tailLeft-- <= 0) {
          doneResolve();
        }
      }
    };

    let switched = false;
    const switchToBasic = (reason) => {
      if (switched || s.finished) return false;
      switched = true;
      gen++;
      try { if (s.monitor) s.monitor.stop(); } catch (e) { /* ignore */ }
      this.log('Основной монитор недоступен: ' + reason, 'warn');
      if (!this.backend.startBasicMonitor) {
        s.monitor = null;
        return false;
      }
      this.log('Включён упрощённый мониторинг (без PowerShell): CPU, память и процессы 1С; данных о диске и сети не будет', 'warn');
      s.monitorKind = 'basic';
      s.monitor = this.backend.startBasicMonitor(onSample(gen));
      return true;
    };

    const onExit = (my) => (code, details) => {
      if (s.finished || my !== gen) return;
      const reason = `процесс PowerShell завершился (код ${code})` + (details ? ': ' + details.split(/\r?\n/).slice(-6).join(' ').slice(0, 600) : '');
      if (!switchToBasic(reason)) {
        if (s.tracker && !s.tracker.done) {
          for (const ev of s.tracker.markReady(Date.now())) this.onTrackerEvent(ev, s);
        }
        doneResolve();
      }
    };

    s.monitorKind = 'powershell';
    s.monitor = this.backend.startMonitor(onSample(gen), onExit(gen));

    let first = await Promise.race([firstSample, delay(this.monitorStartTimeoutMs).then(() => null)]);
    if (s.cancelled) return this.finishCancelled(s);
    if (!first && !switched) {
      const det = s.monitor && s.monitor.details ? s.monitor.details() : '';
      switchToBasic(`нет данных от PowerShell в течение ${Math.round(this.monitorStartTimeoutMs / 1000)} с` + (det ? ': ' + det.slice(0, 400) : ''));
    }
    if (!first && switched) {
      firstSample = new Promise((r) => { resolveFirst = r; });
      if (s.samples.length) first = s.samples[0];
      else first = await Promise.race([firstSample, delay(15000).then(() => null)]);
    }
    if (s.cancelled) return this.finishCancelled(s);
    if (!first) throw new Error('Не удалось запустить мониторинг ни одним способом. Подробности — в журнале событий выше.');
    this.log('Мониторинг включён. Сбор фоновых показателей…');
    this.stage('baseline', 'Измерение фоновой нагрузки');
    await this.waitSamples(s, 3, 8000);
    if (s.cancelled) return this.finishCancelled(s);

    const last = s.samples[s.samples.length - 1] || {};
    const pre = (last.procs || []).filter((p) => ONEC.has(String(p.name).toLowerCase()));
    s.preRunning = pre.map((p) => p.pid);
    if (pre.length) this.log(`Уже запущено процессов 1С: ${pre.length} — они не учитываются в замере`, 'warn');

    const runsWanted = Math.min(5, Math.max(1, Math.round(Number(s.opts.runs) || 1)));
    const remote = s.base.type !== 'file' || /^\\\\/.test(s.base.path || '');
    const runs = [];
    let knownPids = s.preRunning.slice();
    s.techlog = s.opts.techlog ? await this.techlogOn(s) : null;
    try {
      for (let i = 0; i < runsWanted; i++) {
        // отмена до появления трекера (например, во время включения техжурнала) — 1С не запускаем
        if (s.cancelled) break;
        if (i > 0) {
          this.log(`Пауза перед запуском ${i + 1} из ${runsWanted}…`);
          await this.waitSamples(s, 3, 8000);
          if (s.cancelled) break;
        }
        this.stage('launch', runsWanted > 1 ? `Запуск 1С:Предприятие (${i + 1} из ${runsWanted})` : 'Запуск 1С:Предприятие');
        const cmd = i === 0 && s.cmdClean ? s.cmdClean : s.cmd;
        if (i === 0) this.log(`Команда: "${cmd.exe}" ${cmd.display}` + (s.cmdClean ? ' — первый запуск без кэша конфигурации (/ClearCache)' : ''));
        else this.log(`Запуск ${i + 1} из ${runsWanted}${i === 1 ? ' (повторный, «тёплый»: файлы уже в памяти Windows)' : ''}`);
        tailLeft = 2;
        done = new Promise((r) => { doneResolve = r; });
        const requestAt = Date.now();
        let pr;
        try {
          pr = await this.backend.launch(cmd);
        } catch (e) {
          if (i === 0) throw new Error('Не удалось запустить 1С: ' + e.message);
          this.log('Не удалось запустить 1С повторно: ' + e.message, 'warn');
          break;
        }
        s.launchedPid = pr && pr.pid;
        // точка отсчёта — фактический старт процесса (если известен), иначе момент команды
        let launchAt = requestAt;
        if (pr && pr.startedAt && pr.startedAt >= requestAt - 2000 && pr.startedAt <= Date.now() + 1000) launchAt = pr.startedAt;
        const recent = s.samples.filter((x) => x.t < launchAt).slice(-4).map((x) => x.netRx || 0);
        const baselineNet = recent.length ? recent.reduce((a, b) => a + b, 0) / recent.length : 0;
        s.tracker = new LaunchTracker({ knownPids, launchAt, remote, baselineNet, timeoutMs });
        // замеры, пришедшие во время запуска, передаём трекеру
        for (const smp of s.samples.filter((x) => x.t >= launchAt)) {
          for (const ev of s.tracker.add(smp)) this.onTrackerEvent(ev, s);
        }
        this.emit({ type: 'launched', t: launchAt, run: i + 1, runs: runsWanted });
        this.stage('waiting', runsWanted > 1 ? `Ожидание загрузки 1С (${i + 1} из ${runsWanted})` : 'Ожидание загрузки 1С');

        await done;
        if (s.cancelled && s.tracker.status === 'cancelled') {
          if (!runs.length) { if (s.monitor) s.monitor.stop(); return this.finishCancelled(s); }
          break;
        }
        const tr = s.tracker.result();
        runs.push({ tr, knownPids: knownPids.slice() });
        const ok = ['ready', 'manual', 'timeout'].includes(tr.status);
        if (runsWanted > 1 && tr.cleanMs !== null) this.log(`Запуск ${i + 1}: ${(tr.cleanMs / 1000).toFixed(1)} с`);
        const last = i === runsWanted - 1 || !ok;
        if (ok && tr.mainPid && (!last || s.opts.closeAfter)) {
          const left = await this.closeClient(s, tr, knownPids);
          if (left.length) knownPids = knownPids.concat(left);
        }
        if (!ok) {
          if (runsWanted > 1 && i < runsWanted - 1) this.log('Серия замеров прервана: запуск не завершился успешно', 'warn');
          break;
        }
      }
    } finally {
      if (s.techlog && s.techlog.status === 'on') await this.techlogOff(s);
    }
    if (s.monitor) s.monitor.stop();
    if (!runs.length) return this.finishCancelled(s);

    this.stage('collect', 'Сбор и проверка параметров системы и 1С');
    this.log('Проверка системы, дисков, антивируса, платформы, кэша и информационной базы…');
    const collect = await this.collect(s.base);

    this.stage('analyze', 'Анализ и подбор решений');
    const ignorePids = this.ignorePids.concat(s.monitor && s.monitor.pid ? [s.monitor.pid] : []);
    const done2 = runs.map((r) => Object.assign({}, r, { stats: summarize(s.samples, r.tr, { knownPids: r.knownPids, ignoreNames: this.ignoreNames, ignorePids }) }));
    // основной замер серии — запуск с медианным временем
    const okRuns = done2.filter((r) => r.tr.cleanMs !== null && ['ready', 'manual', 'timeout'].includes(r.tr.status));
    let main = done2[0];
    if (okRuns.length > 1) main = okRuns.slice().sort((a, b) => a.tr.cleanMs - b.tr.cleanMs)[Math.floor((okRuns.length - 1) / 2)];
    const measurement = Object.assign({}, main.tr, {
      stats: main.stats,
      series: compactSeries(s.samples),
      monitor: s.monitorKind,
      perfSource: (s.samples.find((x) => x.perf === 'wmi') ? 'wmi' : (s.samples[0] || {}).perf) || null,
    });
    if (runsWanted > 1) {
      measurement.runIndex = done2.indexOf(main) + 1;
      measurement.runs = done2.map((r, k) => ({ n: k + 1, status: r.tr.status, launchAt: r.tr.launchAt, firstWindowMs: r.tr.firstWindowMs, readyMs: r.tr.readyMs, cleanMs: r.tr.cleanMs, userWaitMs: r.tr.userWaitMs, hungMs: r.tr.hungMs, diskReadBytes: r.stats.disk.readBytes, onecIoReadBytes: r.stats.onec.ioReadBytes }));
      measurement.runsWanted = runsWanted;
    }
    if (s.cmdClean) measurement.cleanStart = true;
    if (s.techlog) measurement.techlog = { status: s.techlog.status, error: s.techlog.error || null, summary: s.techlog.summary || null, file: s.techlog.file || null };
    const result = this.buildResult(s, collect, measurement);
    s.finished = true;
    this.lastResult = result;
    this.saveHistory(result);
    this.emit({ type: 'done', result });
  }

  // ------------------------------------------------------------------ технологический журнал
  /** Включить временный технологический журнал для выбранной платформы */
  async techlogOn(s) {
    const d = this.lastDiscover || {};
    if (!this.backend.techlogDir || !s.install || !s.install.bin) return { status: 'unsupported' };
    const file = s.install.bin + '\\conf\\logcfg.xml';
    if ((d.logcfg || []).some((f) => String(f.path).toLowerCase() === file.toLowerCase())) {
      this.log('Технологический журнал уже настроен для этой платформы — временный журнал не включается', 'warn');
      return { status: 'skipped_exists', file };
    }
    const location = this.backend.techlogDir(s.id);
    const item = { id: 'tl_on', action: 'techlog_on', params: { file, location, userSid: d.userSid || null } };
    this.log('Включение технологического журнала на время замера…');
    let r = null;
    try { r = (await this.backend.fix([item], false))[0]; } catch (e) { r = { ok: false, error: e.message }; }
    if ((!r || !r.ok) && !d.isAdmin && !/TECHLOG_EXISTS/.test((r && r.error) || '')) {
      this.log('Для записи в каталог платформы нужны права администратора — подтвердите запрос Windows');
      try { r = (await this.backend.fix([item], true))[0]; } catch (e) { r = { ok: false, error: e.message }; }
    }
    if (!r || !r.ok) {
      this.log('Технологический журнал не включён: ' + ((r && r.error) || 'ошибка'), 'warn');
      return { status: 'failed', file, error: (r && r.error) || 'ошибка' };
    }
    this.log('Технологический журнал включён: ' + location);
    return { status: 'on', file, location, granted: !!(r.result && r.result.granted) };
  }

  /** Выключить временный журнал, прочитать и разобрать записи */
  async techlogOff(s) {
    const tl = s.techlog;
    const item = { id: 'tl_off', action: 'techlog_off', params: { file: tl.file } };
    let r = null;
    try { r = (await this.backend.fix([item], false))[0]; } catch (e) { r = { ok: false, error: e.message }; }
    if ((!r || !r.ok) && !(this.lastDiscover || {}).isAdmin) {
      this.log('Для отключения технологического журнала нужны права администратора — подтвердите запрос Windows');
      try { r = (await this.backend.fix([item], true))[0]; } catch (e) { r = { ok: false, error: e.message }; }
    }
    if (!r || !r.ok) this.log(`Не удалось удалить временный ${tl.file} — удалите файл вручную, иначе журнал продолжит записываться`, 'warn');
    else this.log('Технологический журнал отключён');
    try {
      const files = await this.backend.readTechlog(tl.location);
      tl.summary = summarizeTechlog(files);
      tl.status = 'ok';
      this.log(`Технологический журнал: ${tl.summary.records} записей в ${tl.summary.files} файлах`);
    } catch (e) {
      tl.status = 'failed';
      tl.error = 'чтение журнала: ' + e.message;
    }
    try { if (this.backend.removeDir) await this.backend.removeDir(tl.location); } catch (e) { /* ignore */ }
    return tl;
  }

  /** Закрыть клиент 1С после замера; вернуть PID процессов, которые не удалось завершить */
  async closeClient(s, tr, knownPids) {
    const alive = () => {
      const last = s.samples[s.samples.length - 1] || {};
      return (last.procs || []).filter((p) => ONEC.has(String(p.name).toLowerCase()) && !knownPids.includes(p.pid)).map((p) => p.pid);
    };
    this.log('Закрытие окна 1С…');
    try { await this.backend.closeWindow(tr.mainPid); } catch (e) { /* ignore */ }
    const t0 = Date.now();
    while (Date.now() - t0 < this.closeWaitMs && !s.cancelled) {
      await delay(300);
      if (!alive().length && s.samples.length && s.samples[s.samples.length - 1].t > t0) return [];
    }
    let left = alive();
    if (!left.length) return [];
    if (this.backend.kill) {
      this.log('1С не закрылась сама (возможно, запрос подтверждения выхода) — процесс завершён принудительно', 'warn');
      try { await this.backend.kill(left); } catch (e) { /* ignore */ }
      const t1 = Date.now();
      while (Date.now() - t1 < 5000) {
        await delay(300);
        left = alive();
        if (!left.length) return [];
      }
    }
    this.log('Не удалось закрыть 1С — следующие процессы не учитываются в замере', 'warn');
    return left;
  }

  async checkOnly(opts) {
    await this.discover();
    const { base, install, client } = this.resolveTarget(opts || {});
    this.stage('collect', 'Сбор и проверка параметров системы и 1С');
    const collect = await this.collect(base);
    this.stage('analyze', 'Анализ и подбор решений');
    const s = { id: 'c' + Date.now(), startedAt: Date.now(), base, install, client, preRunning: [] };
    const result = this.buildResult(s, collect, null);
    this.lastResult = result;
    this.saveHistory(result);
    return result;
  }

  /**
   * Проверка сервера 1С и СУБД (режим администратора): службы, rphost, srvinfo, кластер через RAS, MS SQL / PostgreSQL.
   * @param {object} opts { host, port, user, pwd, dbms }
   */
  async checkServer(opts) {
    const o = opts || {};
    if (!this.backend.server) throw new Error('Проверка сервера недоступна');
    if (!this.lastDiscover) { try { await this.discover(); } catch (e) { /* ignore */ } }
    const d = this.lastDiscover || {};
    const bins = [...new Set((d.installs || []).filter((i) => i.bin).sort((a, b) => cmpVersion(b.version, a.version)).map((i) => i.bin + '\\rac.exe'))];
    const host = String(o.host || '').trim() || 'localhost';
    const port = Number(o.port) || 1545;
    const input = {
      rac: { host, port, user: o.user ? String(o.user) : '', pwd: o.pwd ? String(o.pwd) : '', candidates: bins.slice(0, 6) },
      dbms: o.dbms !== false,
    };
    const startedAt = Date.now();
    const data = await this.backend.server(input);
    const analysis = analyzeServer(data, { discover: d });
    const result = {
      id: 'server-last', mode: 'server', startedAt, finishedAt: Date.now(), appVersion: this.appVersion,
      computer: data && data.computer, options: { host, port, user: input.rac.user, dbms: input.dbms },
      data, analysis, fixes: [],
    };
    this.lastServer = result;
    if (this.results) { try { this.results.save(result); } catch (e) { /* ignore */ } }
    return result;
  }

  /** Пакет «этот компьютер» для сводного отчёта: последняя проверка/замер + проверка сервера */
  exportBundle() {
    let result = this.lastResult;
    if (!result) {
      const h = this.getHistory()[0];
      if (h) result = this.getResult(h.id);
    }
    const server = this.getServerResult();
    if (!result && !server) throw new Error('Сначала выполните проверку или замер запуска на этом компьютере');
    return makeExport(result, server, this.appVersion);
  }

  getServerResult() {
    if (this.lastServer) return this.lastServer;
    if (!this.results) return null;
    try { this.lastServer = this.results.load('server-last') || null; } catch (e) { this.lastServer = null; }
    return this.lastServer;
  }

  /**
   * Плановая (еженедельная) проверка без запуска 1С: сравнение с прошлой проверкой той же базы.
   * @returns {{ result, prev, summary: { score, prevScore, newProblems: [{id,title,severity}], text } }}
   */
  async scheduledCheck(opts) {
    const before = this.getHistory();
    const result = await this.checkOnly(opts || {});
    const key = result.context.base ? result.context.base.key : null;
    const prevEntry = before.find((h) => h.mode === 'check' && h.baseKey === key) || before.find((h) => h.baseKey === key);
    const prev = prevEntry ? this.getResult(prevEntry.id) : null;
    this.lastResult = result;
    const bad = (r) => (r ? r.analysis.findings.filter((f) => f.severity === 'critical' || f.severity === 'warning') : []);
    const prevIds = new Set(bad(prev).map((f) => f.id));
    const newProblems = bad(result).filter((f) => !prevIds.has(f.id)).map((f) => ({ id: f.id, title: f.title, severity: f.severity }));
    const score = result.analysis.score;
    const prevScore = prev ? prev.analysis.score : null;
    let text = `Оценка ${score} из 100` + (prevScore !== null ? ` (была ${prevScore})` : '') + '. ';
    if (newProblems.length) text += `Новые проблемы: ${newProblems.slice(0, 3).map((f) => f.title).join('; ')}${newProblems.length > 3 ? ` и ещё ${newProblems.length - 3}` : ''}.`;
    else text += prev ? 'Новых проблем нет.' : `Проблем, требующих внимания: ${bad(result).length}.`;
    return { result, prev: prevEntry || null, summary: { score, prevScore, newProblems, text, resultId: result.id } };
  }

  async collect(base) {
    const d = this.lastDiscover || {};
    const list = [];
    if (base) list.push(Object.assign({}, base, { full: true }));
    for (const b of this.lastBases) {
      if (base && b.key === base.key) continue;
      if (b.type === 'file') list.push(Object.assign({}, b, { full: false }));
      if (list.length > 40) break;
    }
    const techLogDirs = [];
    for (const f of d.logcfg || []) {
      const p = parseLogcfg(f.text || '');
      for (const l of p.logs) if (l.location && !techLogDirs.includes(l.location)) techLogDirs.push(l.location);
    }
    return this.backend.collect({
      bases: list.map((b) => ({ id: b.id || '', name: b.name, type: b.type, path: b.path, server: b.server, ref: b.ref, url: b.url, full: !!b.full })),
      techLogDirs,
      platformPaths: [...new Set((d.installs || []).map((i) => i.path).filter(Boolean))].slice(0, 12),
      timeRefs: base && base.type === 'server' && serverHost(base.server) ? [serverHost(base.server)] : [],
      uncPaths: uncPathsFor(d, this.lastBases, base),
      rac: racFor(d, base),
      indexPaths: indexPathsFor(this.lastBases, base),
    });
  }

  buildResult(s, collect, measurement) {
    const d = this.lastDiscover || {};
    const context = { base: s.base, install: s.install, client: s.client, preRunning: s.preRunning };
    const analysis = analyze({ discover: d, collect, measurement, context, bases: this.lastBases });
    return {
      id: s.id,
      mode: measurement ? 'launch' : 'check',
      startedAt: s.startedAt,
      finishedAt: Date.now(),
      appVersion: this.appVersion,
      context: { base: s.base, install: s.install ? { version: s.install.version, arch: s.install.arch } : null, client: s.client },
      discover: d,
      collect,
      measurement,
      analysis,
      fixes: [],
    };
  }

  uiSample(sample, s) {
    let c1 = 0, ws = 0;
    const known = new Set(s.preRunning || []);
    for (const p of sample.procs || []) {
      if (!ONEC.has(String(p.name).toLowerCase()) || known.has(p.pid)) continue;
      c1 += p.cpuCore || 0;
      ws += p.ws || 0;
    }
    return {
      t: sample.t, cpu: sample.cpu || 0, disk: sample.diskBusy || 0, net: sample.netRx || 0,
      freeMem: sample.freeMemMB, totalMem: sample.totalMemMB, c1: Math.round(c1 * 10) / 10, ws,
      top: (sample.top || []).slice(0, 4),
    };
  }

  onTrackerEvent(ev, s) {
    const msgs = {
      process: `Процесс ${ev.name}.exe запущен (PID ${ev.pid})`,
      process_extra: `Дополнительный процесс ${ev.name}.exe (PID ${ev.pid})`,
      window: 'Появилось окно 1С',
      title: `Заголовок окна: «${ev.title}»`,
      login: 'Ожидание ввода пользователя и пароля (время не учитывается)',
      login_done: 'Авторизация выполнена',
      dialog: `Диалог: «${ev.title}»`,
      window_open: `Открылось окно${ev.owned ? ' (диалог)' : ''}: «${ev.title}»`,
      hung: `Окно 1С не отвечает${ev.title ? ` («${ev.title}»)` : ''}…`,
      hung_end: `Окно 1С снова отвечает (не отвечало ${(ev.ms / 1000).toFixed(1)} с)`,
      process_exit: 'Процесс 1С завершился',
      ready: '1С готова к работе',
      manual: 'Готовность отмечена вручную',
      timeout: 'Превышено время ожидания',
      exited: 'Запуск прерван: процесс 1С завершился',
      not_started: 'Процесс 1С не появился',
      cancelled: 'Диагностика отменена',
    };
    this.emit({ type: 'event', event: ev, text: msgs[ev.type] || ev.type });
  }

  async waitSamples(s, n, maxMs) {
    const start = s.samples.length;
    const t0 = Date.now();
    while (s.samples.length - start < n && Date.now() - t0 < maxMs && !s.cancelled) await delay(150);
  }

  markReady() {
    const s = this.session;
    if (!s || !s.tracker || s.tracker.done) return false;
    for (const ev of s.tracker.markReady(Date.now())) this.onTrackerEvent(ev, s);
    return true;
  }

  cancel() {
    const s = this.session;
    if (!s || s.finished) return false;
    s.cancelled = true;
    if (s.tracker && !s.tracker.done) for (const ev of s.tracker.cancel(Date.now())) this.onTrackerEvent(ev, s);
    if (!s.tracker) this.finishCancelled(s);
    return true;
  }

  finishCancelled(s) {
    if (s.finished) return;
    s.finished = true;
    try { if (s.monitor) s.monitor.stop(); } catch (e) { /* ignore */ }
    this.emit({ type: 'cancelled' });
  }

  // ------------------------------------------------------------------ fixes
  /** Выполнить действия fix.ps1: без повышения прав — сразу, требующие администратора — одним окном UAC */
  async runFixItems(items) {
    const d = this.lastDiscover || {};
    const plain = items.filter((i) => !i.admin || d.isAdmin);
    const elevated = items.filter((i) => i.admin && !d.isAdmin);
    const results = [];
    const strip = (i) => ({ id: i.id, action: i.action, params: i.params });
    if (plain.length) results.push(...(await this.backend.fix(plain.map(strip), false)));
    if (elevated.length) {
      try {
        results.push(...(await this.backend.fix(elevated.map(strip), true)));
      } catch (e) {
        for (const i of elevated) results.push({ id: i.id, action: i.action, ok: false, error: e.message });
      }
    }
    return results;
  }

  async applyFixes(items, target) {
    const results = await this.runFixItems(items);
    const byId = new Map(items.map((i) => [i.id, i]));
    const out = results.map((r) => {
      let err = r.error;
      if (err && /1C_RUNNING/.test(err)) err = 'Закройте все окна 1С и повторите';
      return Object.assign({}, r, { error: err, label: (byId.get(r.id) || {}).label, at: Date.now() });
    });
    this.recordChanges(out, byId, target);
    if (target === 'server') {
      if (this.lastServer) {
        this.lastServer.fixes = (this.lastServer.fixes || []).concat(out);
        if (this.results) { try { this.results.save(this.lastServer); } catch (e) { /* ignore */ } }
      }
    } else if (this.lastResult) {
      this.lastResult.fixes = (this.lastResult.fixes || []).concat(out);
      this.updateHistoryFixes(this.lastResult);
    }
    return out;
  }

  // ------------------------------------------------------------------ журнал изменений и откат
  /** Изменения настроек Windows, которые можно вернуть (fix.ps1 возвращает шаги «undo») */
  recordChanges(out, byId, target) {
    if (!this.changes) return;
    const fresh = [];
    for (const r of out) {
      const steps = r.ok && r.result && Array.isArray(r.result.undo) ? r.result.undo.filter((x) => x && x.kind) : [];
      if (!steps.length) continue;
      const item = byId.get(r.id) || {};
      fresh.push({ id: `ch-${Date.now().toString(36)}-${fresh.length}`, at: r.at || Date.now(), findingId: r.id, action: r.action, label: item.label || r.action,
        target: target || 'client', computer: (this.lastDiscover || {}).computer || '', admin: !!item.admin, steps, reboot: !!(r.result && r.result.reboot), restoredAt: null });
    }
    if (!fresh.length) return;
    try { this.changes.save(fresh.reverse().concat(this.getChanges()).slice(0, 200)); } catch (e) { /* ignore */ }
  }

  getChanges() { try { return this.changes ? this.changes.load() : []; } catch (e) { return []; } }

  async undoChange(id) {
    const list = this.getChanges();
    const ch = list.find((x) => x.id === id);
    if (!ch) throw new Error('Изменение не найдено');
    if (ch.restoredAt) throw new Error('Это изменение уже отменено');
    const [r] = await this.runFixItems([{ id: 'undo-' + ch.id, action: 'restore', params: { steps: ch.steps }, admin: ch.admin }]);
    if (!r || !r.ok) throw new Error('Не удалось вернуть прежние настройки: ' + ((r && r.error) || 'нет ответа'));
    ch.restoredAt = Date.now();
    ch.restoreReboot = !!(r.result && r.result.reboot);
    try { this.changes.save(list); } catch (e) { /* ignore */ }
    return ch;
  }

  // ------------------------------------------------------------------ history
  historyEntry(r) {
    const m = r.measurement;
    return {
      id: r.id,
      mode: r.mode,
      date: r.finishedAt,
      base: r.context.base ? r.context.base.name : '—',
      baseKey: r.context.base ? r.context.base.key : null,
      platform: r.context.install ? `${r.context.install.version} ${r.context.install.arch}` : '',
      client: r.context.client,
      status: m ? m.status : null,
      cleanMs: m ? m.cleanMs : null,
      firstWindowMs: m ? m.firstWindowMs : null,
      score: r.analysis.score,
      grade: r.analysis.grade,
      counts: r.analysis.counts,
      fixes: (r.fixes || []).filter((f) => f.ok).map((f) => f.label || f.action),
    };
  }

  saveHistory(r) {
    try {
      const list = this.store.load();
      list.unshift(this.historyEntry(r));
      const keep = list.slice(0, 200);
      this.store.save(keep);
      if (this.results) {
        this.results.save(r);
        for (const old of list.slice(30)) this.results.remove(old.id);
      }
    } catch (e) { /* ignore */ }
  }

  updateHistoryFixes(r) {
    try {
      const list = this.store.load();
      const i = list.findIndex((x) => x.id === r.id);
      if (i >= 0) { list[i] = this.historyEntry(r); this.store.save(list); }
      if (this.results) this.results.save(r);
    } catch (e) { /* ignore */ }
  }

  getResult(id) {
    if (this.lastResult && this.lastResult.id === id) return this.lastResult;
    if (!this.results) return null;
    const r = this.results.load(id);
    if (r) this.lastResult = r;
    return r;
  }

  getHistory() { try { return this.store.load(); } catch (e) { return []; } }
  clearHistory() {
    if (this.results) for (const h of this.getHistory()) this.results.remove(h.id);
    this.store.save([]);
    return true;
  }
}

/** Имя первого сервера из строки Srvr (tcp://srv1:1541,srv2) */
function serverHost(server) {
  const first = String(server || '').split(/[,;]/)[0].trim().replace(/^tcp:\/\//i, '');
  const br = /^\[([^\]]+)\](:\d+)?$/.exec(first);
  if (br) return br[1];
  const h = (first.match(/:/g) || []).length > 1 ? first : first.replace(/:\d+$/, '');
  return h || null;
}

/** Сетевые пути, к которым 1С обращается при запуске: файловые базы, общие списки, настройки 1CEStart */
function uncPathsFor(d, bases, sel) {
  const out = [];
  const add = (path, source) => { if (/^\\\\[^\\]+\\/.test(path || '') && !out.some((x) => x.path.toLowerCase() === path.toLowerCase())) out.push({ path, source }); };
  if (sel && sel.type === 'file') add(sel.path, `выбранная база «${sel.name}»`);
  for (const l of d.infobaseLists || []) if (l.kind === 'common') add(l.path, 'общий список баз (1CEStart)');
  for (const f of d.cestart || []) {
    for (const line of String(f.text || '').split(/\r?\n/)) {
      const m = /^\s*([A-Za-z]+)\s*=\s*(\\\\.+?)\s*$/.exec(line);
      if (m) add(m[2], `1cestart.cfg: ${m[1]}`);
    }
  }
  for (const b of bases || []) if (b.type === 'file') add(b.path, `база «${b.name}»`);
  return out.slice(0, 20);
}

/** Локальные каталоги файловых баз — для проверки индексирования Windows Search */
function indexPathsFor(bases, sel) {
  const out = [];
  const add = (b) => { if (b && b.type === 'file' && b.path && !/^\\\\/.test(b.path) && !out.some((x) => x.path.toLowerCase() === b.path.toLowerCase())) out.push({ path: b.path, role: 'base', name: b.name }); };
  add(sel);
  for (const b of bases || []) add(b);
  return out.slice(0, 15);
}

/** rac.exe выбранной платформы и сервер выбранной базы — для сверки версии сервера 1С */
function racFor(d, base) {
  if (!base || base.type !== 'server') return null;
  const host = serverHost(base.server);
  const inst = (d.installs || []).find((i) => i.server) || (d.installs || [])[0];
  if (!host || !inst || !inst.bin) return null;
  return { exe: inst.bin + '\\rac.exe', host };
}

function cmpVersion(a, b) {
  const pa = String(a || '').split('.').map(Number);
  const pb = String(b || '').split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x !== y) return x - y;
  }
  return 0;
}

function delay(ms) { return new Promise((r) => setTimeout(r, ms)); }

module.exports = { Engine, normalizeId, serverHost, uncPathsFor, indexPathsFor };
