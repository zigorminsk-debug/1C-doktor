'use strict';
/**
 * Отслеживание запуска клиента 1С по потоку замеров монитора.
 * Определяет моменты: появление процесса, первое окно, диалог авторизации,
 * готовность к работе (процесс «успокоился»), завершение процесса, таймаут.
 */

const LOGIN_RE = /доступ к информационной базе|access to (the )?infobase|infobase access|авторизац/i;
const DIALOG_RE = /предупреждение безопасности|security warning|обновление конфигурации|ошибка|error|внимание|лицензи|license/i;
const CLIENT_NAMES = new Set(['1cv8', '1cv8c', '1cv8s']);

const DEFAULTS = {
  idleCoreCpu: 12,          // % одного ядра — ниже считается «тишиной»
  idleIoBytesPerSec: 1.5e6, // чтение/запись процесса ниже — «тишина»
  idleNetExtra: 150e3,      // превышение сетевого трафика над фоном (байт/с)
  idleSamples: 6,           // сколько замеров тишины подряд нужно для готовности
  notStartedMs: 30000,      // процесс так и не появился
  timeoutMs: 240000,
};

class LaunchTracker {
  constructor(opts) {
    this.o = Object.assign({}, DEFAULTS, opts || {});
    this.knownPids = new Set(this.o.knownPids || []);
    this.launchAt = typeof this.o.launchAt === 'number' ? this.o.launchAt : Date.now();
    this.remote = !!this.o.remote; // серверная/веб/сетевая база
    this.events = [];
    this.phase = 'waiting_process';
    this.firstProcessAt = null;
    this.firstWindowAt = null;
    this.readyAt = null;
    this.status = null; // ready | manual | timeout | exited | not_started | cancelled
    this.userWaitMs = 0;
    this.inLogin = false;
    this.inDialog = false;
    this.lastTitle = null;
    this.idleStreak = 0;
    this.lastBusyT = null;
    this.prevT = null;
    this.prevIo = new Map();
    this.prevWs = 0;
    this.seenPids = new Set();
    this.baselineNet = this.o.baselineNet || 0;
    this.mainPid = null;
    this.peak = { ws: 0, priv: 0, threads: 0, handles: 0 };
    this.done = false;
    this.windows = new Map();   // заголовок → { title, firstRel, lastRel, owned, hungMs }
    this.endpoints = new Map(); // адрес:порт → { ra, rp, firstRel, lastRel, states, synMs, estMs }
    this.hungMs = 0;
    this.hungSince = null;
    this.hungTitle = '';
    this.hungPeriods = [];
    this.winData = false;
    this.netData = false;
  }

  emit(type, t, data) {
    const ev = Object.assign({ type, t, rel: Math.max(0, t - this.launchAt) }, data || {});
    this.events.push(ev);
    return ev;
  }

  trackedProcs(sample) {
    return (sample.procs || []).filter((p) => !this.knownPids.has(p.pid) && CLIENT_NAMES.has(String(p.name).toLowerCase()));
  }

  finish(status, t) {
    if (this.done) return null;
    this.done = true;
    this.status = status;
    if (status === 'ready' || status === 'manual' || status === 'timeout') {
      if (!this.readyAt) this.readyAt = t;
    }
    return this.emit(status, t);
  }

  /** Ручная отметка «1С готова» */
  markReady(t) {
    t = t || Date.now();
    if (this.done) return [];
    this.readyAt = t;
    return [this.finish('manual', t)];
  }

  cancel(t) {
    if (this.done) return [];
    return [this.finish('cancelled', t || Date.now())];
  }

  /** Добавить замер, вернуть массив новых событий */
  add(sample) {
    if (this.done) return [];
    const out = [];
    const t = sample.t;
    const dt = this.prevT ? Math.max(0.2, (t - this.prevT) / 1000) : 1;
    const procs = this.trackedProcs(sample);

    if (!procs.length) {
      if (this.firstProcessAt) {
        // небольшая пауза: клиент 1С может перезапустить сам себя
        this.missing = (this.missing || 0) + 1;
        if (this.missing >= 3) {
          out.push(this.emit('process_exit', t, { message: 'Процесс 1С завершился' }));
          out.push(this.finish('exited', t));
        }
      } else if (t - this.launchAt > this.o.notStartedMs) {
        out.push(this.finish('not_started', t));
      }
      this.prevT = t;
      return out.filter(Boolean);
    }

    this.missing = 0;
    for (const p of procs) {
      if (!this.seenPids.has(p.pid)) {
        this.seenPids.add(p.pid);
        const at = p.started && p.started >= this.launchAt - 2000 ? Math.max(p.started, this.launchAt) : t;
        if (!this.firstProcessAt) {
          this.firstProcessAt = at;
          this.phase = 'starting';
          out.push(this.emit('process', at, { pid: p.pid, name: p.name }));
        } else {
          out.push(this.emit('process_extra', t, { pid: p.pid, name: p.name }));
        }
      }
    }

    // главный процесс — с окном и наибольшей памятью
    const main = procs.slice().sort((a, b) => (b.hwnd ? 1 : 0) - (a.hwnd ? 1 : 0) || b.ws - a.ws)[0];
    this.mainPid = main.pid;
    let ws = 0, priv = 0, cpuCore = 0, io = 0;
    for (const p of procs) {
      ws += p.ws || 0;
      priv += p.priv || 0;
      cpuCore += p.cpuCore || 0;
      const ioTotal = (p.ioRead || 0) + (p.ioWrite || 0);
      const prev = this.prevIo.get(p.pid);
      if (prev !== undefined) io += Math.max(0, ioTotal - prev) / dt;
      this.prevIo.set(p.pid, ioTotal);
    }
    this.peak.ws = Math.max(this.peak.ws, ws);
    this.peak.priv = Math.max(this.peak.priv, priv);
    this.peak.threads = Math.max(this.peak.threads, main.threads || 0);
    this.peak.handles = Math.max(this.peak.handles, main.handles || 0);

    const title = (main.title || '').trim();
    if (main.hwnd && !this.firstWindowAt) {
      this.firstWindowAt = t;
      this.phase = 'window';
      out.push(this.emit('window', t, { title }));
    }
    if (title && title !== this.lastTitle) {
      out.push(this.emit('title', t, { title }));
      this.lastTitle = title;
    }

    // все окна процессов 1С (главное, диалоги, заставка) и сетевые соединения
    const pidSet = new Set(procs.map((p) => p.pid));
    const wins = Array.isArray(sample.wins) ? sample.wins.filter((w) => pidSet.has(w.pid)) : null;
    const rel = Math.max(0, t - this.launchAt);
    let hung = false, hungTitle = '';
    if (wins) {
      this.winData = true;
      for (const w of wins) {
        const wt = String(w.title || '').trim();
        if (w.hung) { hung = true; hungTitle = hungTitle || wt; }
        if (!wt) continue;
        let rec = this.windows.get(wt);
        if (!rec) {
          rec = { title: wt, firstRel: rel, lastRel: rel, owned: !!w.owned, hungMs: 0 };
          this.windows.set(wt, rec);
          if (wt !== title) out.push(this.emit('window_open', t, { title: wt, owned: !!w.owned }));
        }
        rec.lastRel = rel;
        if (w.hung) rec.hungMs += dt * 1000;
      }
    } else if (main.resp === false) {
      hung = true; hungTitle = title;
    }
    if (hung) {
      this.hungMs += dt * 1000;
      if (this.hungSince === null) {
        this.hungSince = t;
        this.hungTitle = hungTitle;
        out.push(this.emit('hung', t, { title: hungTitle }));
      }
    } else if (this.hungSince !== null) {
      const ms = t - this.hungSince;
      this.hungPeriods.push({ rel: this.hungSince - this.launchAt, ms, title: this.hungTitle });
      out.push(this.emit('hung_end', t, { ms }));
      this.hungSince = null;
    }
    if (Array.isArray(sample.conns)) {
      this.netData = true;
      for (const c of sample.conns) {
        if (!pidSet.has(c.pid) || !c.ra) continue;
        const key = `${c.ra}:${c.rp}`;
        let e = this.endpoints.get(key);
        if (!e) {
          e = { ra: c.ra, rp: c.rp, firstRel: rel, lastRel: rel, states: [], synMs: 0, estMs: 0, samples: 0 };
          this.endpoints.set(key, e);
        }
        e.lastRel = rel;
        e.samples++;
        if (!e.states.includes(c.st)) e.states.push(c.st);
        if (c.st === 'SynSent') e.synMs += dt * 1000;
        if (c.st === 'Established') e.estMs += dt * 1000;
      }
    }
    const titles = wins ? wins.map((w) => String(w.title || '').trim()).filter(Boolean) : [title];
    if (!titles.includes(title)) titles.push(title);
    const login = titles.some((x) => LOGIN_RE.test(x));
    const dialogTitle = login ? '' : (titles.find((x) => DIALOG_RE.test(x)) || '');
    const dialog = !!dialogTitle;
    if (login && !this.inLogin) { this.inLogin = true; this.phase = 'login'; out.push(this.emit('login', t, { title })); }
    if (!login && this.inLogin) { this.inLogin = false; this.phase = 'window'; out.push(this.emit('login_done', t)); this.idleStreak = 0; }
    if (dialog && !this.inDialog) { this.inDialog = true; out.push(this.emit('dialog', t, { title: dialogTitle })); }
    if (!dialog && this.inDialog) { this.inDialog = false; this.idleStreak = 0; }
    if (this.inLogin) this.userWaitMs += dt * 1000;

    // определение готовности
    const wsGrowth = Math.abs(ws - this.prevWs) / dt;
    this.prevWs = ws;
    const netExtra = Math.max(0, (sample.netRx || 0) - this.baselineNet);
    const quiet = cpuCore < this.o.idleCoreCpu && io < this.o.idleIoBytesPerSec && wsGrowth < 3e6 &&
      (!this.remote || netExtra < this.o.idleNetExtra);

    if (this.firstWindowAt && !this.inLogin && title) {
      if (quiet) {
        this.idleStreak++;
        if (this.idleStreak === 1 && this.lastBusyT === null) this.lastBusyT = this.prevT || t;
      } else {
        this.idleStreak = 0;
        this.lastBusyT = t;
      }
      if (this.idleStreak >= this.o.idleSamples && !this.inDialog) {
        this.readyAt = Math.max(this.firstWindowAt, this.lastBusyT || t);
        out.push(this.finish('ready', this.readyAt));
      }
    } else if (!quiet) {
      this.lastBusyT = t;
    }

    if (!this.done && t - this.launchAt > this.o.timeoutMs) {
      this.readyAt = this.lastBusyT || t;
      out.push(this.finish('timeout', t));
    }
    this.prevT = t;
    return out.filter(Boolean);
  }

  result() {
    if (this.hungSince !== null) {
      const end = this.prevT || this.hungSince;
      this.hungPeriods.push({ rel: this.hungSince - this.launchAt, ms: Math.max(0, end - this.hungSince), title: this.hungTitle });
      this.hungSince = null;
    }
    const r = {
      status: this.status,
      launchAt: this.launchAt,
      firstProcessMs: this.firstProcessAt ? this.firstProcessAt - this.launchAt : null,
      firstWindowMs: this.firstWindowAt ? this.firstWindowAt - this.launchAt : null,
      readyMs: this.readyAt ? this.readyAt - this.launchAt : null,
      userWaitMs: Math.round(this.userWaitMs),
      mainPid: this.mainPid,
      peak: this.peak,
      events: this.events,
      hungMs: Math.round(this.hungMs),
      hungPeriods: this.hungPeriods.map((h) => ({ rel: Math.round(h.rel), ms: Math.round(h.ms), title: h.title })),
      windows: this.winData ? [...this.windows.values()].map((w) => ({ title: w.title, firstRel: Math.round(w.firstRel), lastRel: Math.round(w.lastRel), owned: w.owned, hungMs: Math.round(w.hungMs) })) : null,
      endpoints: this.netData ? [...this.endpoints.values()].map((e) => ({ ra: e.ra, rp: e.rp, firstRel: Math.round(e.firstRel), lastRel: Math.round(e.lastRel), states: e.states, synMs: Math.round(e.synMs), estMs: Math.round(e.estMs) })) : null,
    };
    r.cleanMs = r.readyMs !== null ? Math.max(0, r.readyMs - r.userWaitMs) : null;
    return r;
  }
}

module.exports = { LaunchTracker, LOGIN_RE, DEFAULTS };
