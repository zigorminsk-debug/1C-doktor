'use strict';
/**
 * Фоновое наблюдение за 1С (режим в области уведомлений):
 * монитор ресурсов с редким опросом → поминутные записи и события в файлах
 * watch/ГГГГ-ММ-ДД.jsonl, проверка задержки до сервера 1С раз в минуту,
 * уведомления о событиях, сводки за день и неделю.
 */
const fs = require('fs');
const net = require('net');
const path = require('path');
const { WatchAggregator, summarizeWatch } = require('../core/watch');

const KEEP_DAYS = 31;

function dayKey(t) {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Время TCP-подключения к узлу (мс) */
function tcpLatency(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const t0 = process.hrtime.bigint();
    const sock = net.connect({ host, port });
    let done = false;
    const finish = (r) => { if (done) return; done = true; sock.destroy(); resolve(Object.assign({ host, port, t: Date.now() }, r)); };
    sock.setTimeout(timeoutMs || 3000, () => finish({ ok: false, error: 'таймаут' }));
    sock.once('connect', () => finish({ ok: true, ms: Math.round(Number(process.hrtime.bigint() - t0) / 1e4) / 100 }));
    sock.once('error', (e) => finish({ ok: false, error: e.code || e.message }));
  });
}

/** Узел и порт для проверки связи с выбранной базой */
function latencyTarget(base) {
  if (!base) return null;
  if (base.type === 'server' && base.server) {
    const first = String(base.server).split(/[,;]/)[0].trim().replace(/^tcp:\/\//i, '');
    let host = first, port = 1541;
    const v6 = /^\[([^\]]+)\](?::(\d+))?$/.exec(first);
    if (v6) { host = v6[1]; if (v6[2]) port = Number(v6[2]); }
    else if ((first.match(/:/g) || []).length === 1) { const [h, p] = first.split(':'); host = h; port = Number(p) || 1541; }
    return host ? { host, port } : null;
  }
  if (base.type === 'file' && /^\\\\[^\\]+\\/.test(base.path || '')) return { host: base.path.split('\\')[2], port: 445 };
  if (base.type === 'web' && base.url) {
    try { const u = new URL(base.url); return { host: u.hostname, port: Number(u.port) || (u.protocol === 'https:' ? 443 : 80) }; } catch (e) { return null; }
  }
  return null;
}

class Watcher {
  /**
   * @param opts.backend  — backend (startMonitor / startBasicMonitor)
   * @param opts.dir      — каталог для файлов наблюдения
   * @param opts.notify(ev) — показать уведомление
   * @param opts.onChange(status) — изменение состояния (для интерфейса и значка)
   */
  constructor(opts) {
    this.backend = opts.backend;
    this.dir = opts.dir;
    this.notify = opts.notify || (() => {});
    this.onChange = opts.onChange || (() => {});
    this.intervalMs = opts.intervalMs || 5000;
    this.running = false;
    this.mon = null;
    this.agg = null;
    this.target = null;
    this.startedAt = null;
    this.lastSampleAt = null;
    this.lastRecord = null;
    this.recentEvents = [];
    this.restartTimer = null;
    this.latTimer = null;
    this.notifyEnabled = opts.notifyEnabled !== false;
    try { fs.mkdirSync(this.dir, { recursive: true }); } catch (e) { /* ignore */ }
  }

  status() {
    return {
      running: this.running,
      startedAt: this.startedAt,
      lastSampleAt: this.lastSampleAt,
      target: this.target,
      last: this.lastRecord,
      events: this.recentEvents.slice(-20),
      notify: this.notifyEnabled,
    };
  }

  /** @param base — выбранная информационная база (для проверки сети), может быть null */
  start(base) {
    this.target = latencyTarget(base);
    if (base) this.target = Object.assign({ base: base.name }, this.target || {});
    if (this.running) { this.startLatency(); this.onChange(this.status()); return this.status(); }
    this.running = true;
    this.startedAt = Date.now();
    this.agg = new WatchAggregator({
      onRecord: (r) => { this.lastRecord = r; this.append({ k: 'm', ...r }); this.onChange(this.status()); },
      onEvent: (e) => {
        this.recentEvents.push(e);
        if (this.recentEvents.length > 100) this.recentEvents.shift();
        this.append({ k: 'e', ...e });
        if (this.notifyEnabled) { try { this.notify(e); } catch (err) { /* ignore */ } }
        this.onChange(this.status());
      },
    });
    this.append({ k: 's', t: Date.now(), target: this.target });
    this.startMonitor();
    this.startLatency();
    this.cleanup();
    this.onChange(this.status());
    return this.status();
  }

  /** Проверка задержки до сервера выбранной базы раз в минуту (перезапускается при смене базы) */
  startLatency() {
    clearInterval(this.latTimer);
    this.latTimer = null;
    if (!this.running || !this.target || !this.target.host) return;
    const probe = async () => {
      const t = this.target;
      if (!this.running || !t || !t.host) return;
      const r = await tcpLatency(t.host, t.port, 3000);
      if (this.agg && this.target === t) this.agg.pushLatency(r);
    };
    probe();
    this.latTimer = setInterval(probe, 60000);
  }

  startMonitor() {
    if (!this.running) return;
    const onSample = (s) => {
      if (!s || s.hello || !s.t) return;
      this.lastSampleAt = Date.now();
      if (this.agg) this.agg.push(s);
    };
    const onExit = () => {
      this.mon = null;
      if (!this.running) return;
      // монитор завершился (лимит времени или сбой) — перезапуск через 10 с
      clearTimeout(this.restartTimer);
      this.restartTimer = setTimeout(() => this.startMonitor(), 10000);
    };
    try {
      this.mon = this.backend.startMonitor(onSample, onExit, { intervalMs: this.intervalMs, maxSeconds: 6 * 3600 });
    } catch (e) {
      this.mon = this.backend.startBasicMonitor ? this.backend.startBasicMonitor(onSample) : null;
    }
  }

  stop() {
    if (!this.running) return this.status();
    this.running = false;
    clearTimeout(this.restartTimer);
    clearInterval(this.latTimer);
    try { if (this.mon) this.mon.stop(); } catch (e) { /* ignore */ }
    this.mon = null;
    if (this.agg) this.agg.close(Date.now());
    this.agg = null;
    this.append({ k: 'x', t: Date.now() });
    this.onChange(this.status());
    return this.status();
  }

  setNotify(on) { this.notifyEnabled = !!on; this.onChange(this.status()); }

  file(t) { return path.join(this.dir, dayKey(t) + '.jsonl'); }

  append(obj) {
    try { fs.appendFileSync(this.file(obj.t || Date.now()), JSON.stringify(obj) + '\n', 'utf8'); } catch (e) { /* ignore */ }
  }

  /** Прочитать записи за последние N дней */
  read(days) {
    const records = [], events = [];
    const now = Date.now();
    const from = now - days * 86400000;
    for (let i = days; i >= 0; i--) {
      const f = this.file(now - i * 86400000);
      let text = '';
      try { text = fs.readFileSync(f, 'utf8'); } catch (e) { continue; }
      for (const line of text.split('\n')) {
        if (!line) continue;
        let o;
        try { o = JSON.parse(line); } catch (e) { continue; }
        if (o.t < from) continue;
        if (o.k === 'm') records.push(o);
        else if (o.k === 'e') events.push(o);
      }
    }
    return { records, events, from, to: now };
  }

  report(days) {
    const d = Math.max(1, Math.min(KEEP_DAYS, Number(days) || 1));
    const { records, events, from, to } = this.read(d);
    const sum = summarizeWatch(records, events, { from, to });
    // ряд для графика: при длинном периоде — усреднение по 10 минутам
    const step = d > 2 ? 10 : 1;
    const series = [];
    let cur = null;
    for (const r of records) {
      const t = Math.floor(r.t / (step * 60000)) * step * 60000;
      if (!cur || cur.t !== t) { if (cur) series.push(fin(cur)); cur = { t, cpu: [], disk: [], mem: [], lat: [], hung: 0 }; }
      if (r.cpu != null) cur.cpu.push(r.cpu);
      if (r.disk != null) cur.disk.push(r.disk);
      cur.mem.push(r.onecWsMB || 0);
      if (r.latMs != null) cur.lat.push(r.latMs);
      cur.hung += r.hungSec || 0;
    }
    if (cur) series.push(fin(cur));
    sum.series = series;
    sum.period = d;
    return sum;
  }

  cleanup() {
    try {
      const limit = dayKey(Date.now() - KEEP_DAYS * 86400000);
      for (const f of fs.readdirSync(this.dir)) {
        const m = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(f);
        if (m && m[1] < limit) fs.unlinkSync(path.join(this.dir, f));
      }
    } catch (e) { /* ignore */ }
  }
}

function fin(c) {
  const a = (x) => (x.length ? Math.round(x.reduce((p, q) => p + q, 0) / x.length * 10) / 10 : null);
  return { t: c.t, cpu: a(c.cpu), disk: a(c.disk), memMB: c.mem.length ? Math.max(...c.mem) : 0, latMs: a(c.lat), hungSec: Math.round(c.hung) };
}

/** Демо-данные наблюдения за неделю (предпросмотр интерфейса, скриншоты) */
function seedDemoWatch(dir, days) {
  fs.mkdirSync(dir, { recursive: true });
  let seed = 7;
  const rnd = (a, b) => { seed = (seed * 16807) % 2147483647; return a + (seed / 2147483647) * (b - a); };
  const now = Date.now();
  const lines = new Map();
  const put = (o) => { const k = dayKey(o.t); if (!lines.has(k)) lines.set(k, []); lines.get(k).push(JSON.stringify(o)); };
  for (let dd = days; dd >= 0; dd--) {
    const day = new Date(now - dd * 86400000);
    day.setHours(9, 0, 0, 0);
    const wd = day.getDay();
    if (wd === 0 || wd === 6) continue;
    let mem = 380;
    for (let m = 0; m < 9 * 60; m++) {
      const t = day.getTime() + m * 60000;
      if (t > now) break;
      const lunch = m > 240 && m < 290;
      const busy = !lunch && rnd(0, 1) < 0.25;
      mem = Math.min(1700, mem + rnd(0, 4.4));
      if (m === 300) mem = 420;
      const backup = m >= 180 && m < 190 && dd % 2 === 1;
      const rec = { k: 'm', t, n: 12, cpu: Math.round(backup ? rnd(70, 95) : busy ? rnd(30, 60) : rnd(5, 18)), disk: Math.round(backup ? rnd(92, 100) : busy ? rnd(15, 45) : rnd(1, 8)), freeMB: Math.round(2600 - mem), totalMB: 8072, onecProcs: lunch ? 0 : 1, onecWsMB: lunch ? 0 : Math.round(mem), onecMaxMB: lunch ? 0 : Math.round(mem * 0.85), onecCpu: busy ? 8 : 0.5, hungSec: 0, latMs: +(rnd(0.6, 2.4)).toFixed(1) };
      rec.cpuMax = Math.min(100, rec.cpu + 12); rec.diskMax = Math.min(100, rec.disk + 10);
      if (backup) rec.top = 'Veeam.Agent';
      if (!lunch && rnd(0, 1) < 0.012) {
        const sec = Math.round(rnd(6, 28));
        rec.hungSec = Math.min(60, sec);
        put({ k: 'e', t: t + 20000, type: 'freeze', title: 'Зависание окна 1С', durationSec: sec, text: `Окно 1С не отвечало ${sec} с («Бухгалтерия предприятия, редакция 3.0»)` });
      }
      if (backup && m === 181) put({ k: 'e', t, type: 'disk', title: 'Диск загружен на 100%', disk: rec.disk, text: `Диск загружен на ${rec.disk}% дольше 2 мин — 1С в это время работает медленно` });
      if (m > 60 && mem > 1500 && !lines.get(dayKey(t)).some((x) => x.includes('"mem32"'))) put({ k: 'e', t, type: 'mem32', title: 'Память 32-битного клиента 1С близка к пределу', mb: Math.round(mem), text: `32-битный клиент 1С (PID 6120) использует ${Math.round(mem)} МБ — при ~2 ГБ возможна ошибка «Недостаточно памяти» и аварийное завершение` });
      put(rec);
    }
  }
  for (const [k, arr] of lines) {
    const f = path.join(dir, k + '.jsonl');
    if (!fs.existsSync(f)) fs.writeFileSync(f, arr.join('\n') + '\n', 'utf8');
  }
}

module.exports = { Watcher, tcpLatency, latencyTarget, seedDemoWatch };
