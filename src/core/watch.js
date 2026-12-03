'use strict';
/**
 * Фоновое наблюдение: сворачивание потока отсчётов монитора в поминутные записи
 * и обнаружение событий (зависания 1С, рост памяти, пики CPU и диска, нехватка памяти,
 * задержки сети до сервера 1С). Чистые функции — без Electron и файловой системы.
 */

const ONEC = new Set(['1cv8', '1cv8c', '1cv8s']);
const MB = 1048576;

const EVENT_TEXT = {
  freeze: 'Зависание окна 1С',
  mem32: 'Память 32-битного клиента 1С близка к пределу',
  memgrowth: 'Быстрый рост памяти клиента 1С',
  cpu: 'Высокая загрузка процессора',
  disk: 'Диск загружен на 100%',
  lowmem: 'Не хватает оперативной памяти',
  latency: 'Медленная сеть до сервера 1С',
  netfail: 'Нет связи с сервером 1С',
};

const DEFAULTS = {
  freezeMinSec: 5,
  mem32WarnMB: 1500,
  mem32CritMB: 1800,
  growthMB: 800,
  growthWindowMin: 60,
  cpuHigh: 90,
  diskHigh: 90,
  highMinutes: 2,
  lowMemPercent: 8,
  latencyMs: 60,
  latencyStreak: 3,
};

const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
const r1 = (v) => (v === null || v === undefined ? null : Math.round(v * 10) / 10);

class WatchAggregator {
  /**
   * @param opts.onRecord(record) — поминутная запись
   * @param opts.onEvent(event)   — событие
   */
  constructor(opts) {
    this.o = Object.assign({}, DEFAULTS, opts || {});
    this.onRecord = this.o.onRecord || (() => {});
    this.onEvent = this.o.onEvent || (() => {});
    this.bucket = null;
    this.hung = null; // { start, last, title, pid }
    this.wsHist = new Map(); // pid -> [{t, mb}]
    this.mem32Level = new Map(); // pid -> 1|2
    this.growthAt = new Map(); // pid -> t последнего события
    this.highCpu = 0;
    this.highDisk = 0;
    this.lowMemMin = 0;
    this.latBad = 0;
    this.lastLatency = null;
    this.cooldown = {};
  }

  minuteOf(t) { return Math.floor(t / 60000) * 60000; }

  push(s) {
    if (!s || !s.t) return;
    const m = this.minuteOf(s.t);
    if (this.bucket && this.bucket.t !== m) this.flush();
    if (!this.bucket) this.bucket = { t: m, n: 0, cpu: [], disk: [], free: [], total: null, onecCpu: [], onecWs: [], onecMax: 0, onecProcs: 0, hungSec: 0, top: {}, lastT: null };
    const b = this.bucket;
    const dt = b.lastT ? Math.min(30, Math.max(0, (s.t - b.lastT) / 1000)) : 0;
    b.lastT = s.t;
    b.n++;
    if (typeof s.cpu === 'number') b.cpu.push(s.cpu);
    if (typeof s.diskBusy === 'number') b.disk.push(s.diskBusy);
    if (typeof s.freeMemMB === 'number') b.free.push(s.freeMemMB);
    if (s.totalMemMB) b.total = s.totalMemMB;
    for (const tp of s.top || []) {
      if (!tp || !tp.name || ONEC.has(String(tp.name).toLowerCase())) continue;
      b.top[tp.name] = (b.top[tp.name] || 0) + (tp.cpu || 0);
    }
    const procs = (s.procs || []).filter((p) => ONEC.has(String(p.name).toLowerCase()));
    let wsSum = 0, cpuSum = 0;
    for (const p of procs) {
      const mb = (p.priv || p.ws || 0) / MB;
      wsSum += (p.ws || 0) / MB;
      cpuSum += p.cpu || 0;
      if (mb > b.onecMax) b.onecMax = mb;
      this.checkMemory(p, s.t, mb);
    }
    b.onecProcs = Math.max(b.onecProcs, procs.length);
    b.onecWs.push(wsSum);
    b.onecCpu.push(cpuSum);
    // зависание: окно процесса 1С помечено как «не отвечает»
    const hungWin = (s.wins || []).find((w) => w && w.hung);
    if (hungWin) {
      b.hungSec += dt;
      if (!this.hung) this.hung = { start: s.t, last: s.t, title: hungWin.title || '', pid: hungWin.pid };
      else this.hung.last = s.t;
    } else if (this.hung) {
      this.endFreeze(s.t);
    }
  }

  endFreeze(t) {
    const h = this.hung;
    this.hung = null;
    const sec = Math.round((t - h.start) / 1000);
    if (sec >= this.o.freezeMinSec) {
      this.emit({ type: 'freeze', t: h.start, durationSec: sec, title: h.title, pid: h.pid, text: `Окно 1С не отвечало ${sec} с${h.title ? ` («${h.title}»)` : ''}` }, 0);
    }
  }

  checkMemory(p, t, mb) {
    const is32 = /\(x86\)/i.test(p.path || '') || p.arch === 'x86';
    const pid = p.pid;
    if (is32) {
      const lvl = mb >= this.o.mem32CritMB ? 2 : mb >= this.o.mem32WarnMB ? 1 : 0;
      if (lvl > (this.mem32Level.get(pid) || 0)) {
        this.mem32Level.set(pid, lvl);
        this.emit({ type: 'mem32', t, pid, mb: Math.round(mb), level: lvl, text: `32-битный клиент 1С (PID ${pid}) использует ${Math.round(mb)} МБ — при ~2 ГБ возможна ошибка «Недостаточно памяти» и аварийное завершение` }, 0);
      }
    }
    // рост памяти за окно наблюдения — оцениваем раз в минуту
    let hist = this.wsHist.get(pid);
    if (!hist) { hist = []; this.wsHist.set(pid, hist); }
    if (!hist.length || t - hist[hist.length - 1].t >= 60000) {
      hist.push({ t, mb });
      const from = t - this.o.growthWindowMin * 60000;
      while (hist.length && hist[0].t < from) hist.shift();
      const minMb = Math.min(...hist.map((x) => x.mb));
      const last = this.growthAt.get(pid) || 0;
      if (mb - minMb >= this.o.growthMB && t - last >= this.o.growthWindowMin * 60000) {
        this.growthAt.set(pid, t);
        this.emit({ type: 'memgrowth', t, pid, mb: Math.round(mb), growthMB: Math.round(mb - minMb), text: `Память клиента 1С (PID ${pid}) выросла на ${Math.round(mb - minMb)} МБ за ${this.o.growthWindowMin} мин (сейчас ${Math.round(mb)} МБ) — возможна утечка памяти в конфигурации или внешней компоненте` }, 0);
      }
    }
  }

  /** Результат проверки задержки до сервера 1С: { ok, ms, host, port } */
  pushLatency(l) {
    if (!l) return;
    this.lastLatency = l;
    if (this.bucket) {
      this.bucket.lat = this.bucket.lat || [];
      this.bucket.lat.push(l.ok ? l.ms : null);
    }
    if (!l.ok) {
      this.latBad++;
      if (this.latBad === 2) this.emit({ type: 'netfail', t: l.t || Date.now(), host: l.host, text: `Сервер ${l.host}:${l.port} не отвечает: ${l.error || 'нет соединения'}` });
      return;
    }
    if (l.ms >= this.o.latencyMs) {
      this.latBad++;
      if (this.latBad === this.o.latencyStreak) this.emit({ type: 'latency', t: l.t || Date.now(), host: l.host, ms: l.ms, text: `Подключение к ${l.host}:${l.port} занимает ${Math.round(l.ms)} мс (норма для локальной сети — до 5 мс)` });
    } else {
      this.latBad = 0;
    }
  }

  flush() {
    const b = this.bucket;
    if (!b) return null;
    this.bucket = null;
    const top = Object.entries(b.top).sort((x, y) => y[1] - x[1])[0];
    const free = b.free.length ? Math.min(...b.free) : null;
    const lat = (b.lat || []).filter((x) => x !== null);
    const rec = {
      t: b.t,
      n: b.n,
      cpu: r1(avg(b.cpu)), cpuMax: b.cpu.length ? Math.max(...b.cpu) : null,
      disk: r1(avg(b.disk)), diskMax: b.disk.length ? Math.max(...b.disk) : null,
      freeMB: free, totalMB: b.total,
      onecProcs: b.onecProcs, onecWsMB: Math.round(Math.max(0, ...b.onecWs)), onecMaxMB: Math.round(b.onecMax), onecCpu: r1(avg(b.onecCpu)),
      hungSec: Math.round(b.hungSec),
      latMs: lat.length ? r1(avg(lat)) : null, latFail: (b.lat || []).some((x) => x === null) || undefined,
      top: top && top[1] / Math.max(1, b.n) >= 5 ? top[0] : undefined,
    };
    // длительная высокая нагрузка
    this.highCpu = rec.cpu !== null && rec.cpu >= this.o.cpuHigh ? this.highCpu + 1 : 0;
    if (this.highCpu === this.o.highMinutes) this.emit({ type: 'cpu', t: b.t - (this.o.highMinutes - 1) * 60000, cpu: rec.cpu, top: rec.top, text: `Процессор загружен на ${Math.round(rec.cpu)}% дольше ${this.o.highMinutes} мин${rec.top ? ` (больше всех — ${rec.top})` : ''}` });
    this.highDisk = rec.disk !== null && rec.disk >= this.o.diskHigh ? this.highDisk + 1 : 0;
    if (this.highDisk === this.o.highMinutes) this.emit({ type: 'disk', t: b.t - (this.o.highMinutes - 1) * 60000, disk: rec.disk, text: `Диск загружен на ${Math.round(rec.disk)}% дольше ${this.o.highMinutes} мин — 1С в это время работает медленно` });
    const lowMem = free !== null && b.total && free / b.total * 100 < this.o.lowMemPercent;
    this.lowMemMin = lowMem ? this.lowMemMin + 1 : 0;
    if (this.lowMemMin === this.o.highMinutes) this.emit({ type: 'lowmem', t: b.t, freeMB: free, text: `Свободно только ${free} МБ из ${b.total} МБ оперативной памяти — Windows использует файл подкачки, 1С замедляется` });
    this.onRecord(rec);
    return rec;
  }

  /** Принудительно завершить текущую минуту и незакрытое зависание */
  close(t) {
    if (this.hung) this.endFreeze(t || this.hung.last);
    return this.flush();
  }

  emit(ev, cooldownMs) {
    const cd = cooldownMs === undefined ? 15 * 60000 : cooldownMs;
    const last = this.cooldown[ev.type] || 0;
    if (cd && ev.t - last < cd) return;
    this.cooldown[ev.type] = ev.t;
    ev.title = EVENT_TEXT[ev.type] || ev.type;
    this.onEvent(ev);
  }
}

/** Сводка по записям и событиям за период: по дням, по часам, итоги */
function summarizeWatch(records, events, opts) {
  const o = opts || {};
  const recs = (records || []).slice().sort((a, b) => a.t - b.t);
  const evs = (events || []).slice().sort((a, b) => a.t - b.t);
  const dayKey = (t) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  const days = new Map();
  for (const r of recs) {
    const k = dayKey(r.t);
    let d = days.get(k);
    if (!d) { d = { day: k, minutes: 0, onecMinutes: 0, cpu: [], disk: [], lat: [], hungSec: 0, onecMaxMB: 0, minFreeMB: null, events: {} }; days.set(k, d); }
    d.minutes++;
    if (r.onecProcs) d.onecMinutes++;
    if (r.cpu !== null && r.cpu !== undefined) d.cpu.push(r.cpu);
    if (r.disk !== null && r.disk !== undefined) d.disk.push(r.disk);
    if (r.latMs !== null && r.latMs !== undefined) d.lat.push(r.latMs);
    d.hungSec += r.hungSec || 0;
    d.onecMaxMB = Math.max(d.onecMaxMB, r.onecMaxMB || 0);
    if (r.freeMB !== null && r.freeMB !== undefined) d.minFreeMB = d.minFreeMB === null ? r.freeMB : Math.min(d.minFreeMB, r.freeMB);
  }
  for (const e of evs) {
    const k = dayKey(e.t);
    let d = days.get(k);
    if (!d) { d = { day: k, minutes: 0, onecMinutes: 0, cpu: [], disk: [], lat: [], hungSec: 0, onecMaxMB: 0, minFreeMB: null, events: {} }; days.set(k, d); }
    d.events[e.type] = (d.events[e.type] || 0) + 1;
  }
  const dayList = [...days.values()].sort((a, b) => (a.day < b.day ? -1 : 1)).map((d) => ({
    day: d.day, minutes: d.minutes, onecMinutes: d.onecMinutes,
    cpuAvg: r1(avg(d.cpu)), cpuP95: pct(d.cpu, 95), diskAvg: r1(avg(d.disk)), diskP95: pct(d.disk, 95),
    latAvg: r1(avg(d.lat)), latP95: pct(d.lat, 95), hungSec: Math.round(d.hungSec), onecMaxMB: d.onecMaxMB, minFreeMB: d.minFreeMB, events: d.events,
  }));
  // профиль по часам: где чаще всего тормозит
  const hours = Array.from({ length: 24 }, (_, h) => ({ h, cpu: [], disk: [], hung: 0, ev: 0 }));
  for (const r of recs) {
    const h = hours[new Date(r.t).getHours()];
    if (r.cpu !== null && r.cpu !== undefined) h.cpu.push(r.cpu);
    if (r.disk !== null && r.disk !== undefined) h.disk.push(r.disk);
    h.hung += r.hungSec || 0;
  }
  for (const e of evs) hours[new Date(e.t).getHours()].ev++;
  const byType = {};
  for (const e of evs) byType[e.type] = (byType[e.type] || 0) + 1;
  const freezes = evs.filter((e) => e.type === 'freeze');
  const totals = {
    minutes: recs.length,
    onecMinutes: recs.filter((r) => r.onecProcs).length,
    hungSec: Math.round(recs.reduce((a, r) => a + (r.hungSec || 0), 0)),
    freezes: freezes.length,
    longestFreezeSec: Math.max(0, ...freezes.map((e) => e.durationSec || 0)),
    onecMaxMB: Math.max(0, ...recs.map((r) => r.onecMaxMB || 0)),
    cpuAvg: r1(avg(recs.map((r) => r.cpu).filter((x) => x !== null && x !== undefined))),
    latAvg: r1(avg(recs.map((r) => r.latMs).filter((x) => x !== null && x !== undefined))),
    events: byType,
  };
  return {
    from: o.from || (recs[0] && recs[0].t) || null,
    to: o.to || (recs.length && recs[recs.length - 1].t) || null,
    days: dayList,
    hours: hours.map((h) => ({ h: h.h, cpu: r1(avg(h.cpu)), disk: r1(avg(h.disk)), hungSec: Math.round(h.hung), events: h.ev })),
    totals,
    events: evs.slice(-200),
    advice: watchAdvice(totals, dayList),
  };
}

function pct(a, p) {
  if (!a.length) return null;
  const s = a.slice().sort((x, y) => x - y);
  return r1(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]);
}

/** Выводы по итогам наблюдения */
function watchAdvice(t, days) {
  const out = [];
  const ev = t.events || {};
  if (t.freezes) out.push({ severity: t.freezes >= 5 || t.longestFreezeSec >= 30 ? 'warning' : 'info', text: `Зависаний окна 1С: ${t.freezes} (суммарно ${t.hungSec} с, самое долгое — ${t.longestFreezeSec} с). Запустите диагностику с технологическим журналом, чтобы найти медленные операции.` });
  if (ev.mem32) out.push({ severity: 'warning', text: '32-битный клиент 1С приближался к пределу памяти (~2 ГБ). Установите 64-битный клиент платформы.' });
  if (ev.memgrowth) out.push({ severity: 'info', text: 'Память клиента 1С быстро росла. Перезапускайте 1С в течение дня и сообщите разработчику конфигурации — возможна утечка памяти.' });
  if (ev.cpu) out.push({ severity: 'info', text: `Процессор долго был загружен на 90% и больше (случаев: ${ev.cpu}). Посмотрите, какие программы указаны в событиях.` });
  if (ev.disk) out.push({ severity: 'warning', text: `Диск долго был загружен на 100% (случаев: ${ev.disk}). Если это HDD — замените на SSD.` });
  if (ev.lowmem) out.push({ severity: 'warning', text: 'Не хватало оперативной памяти. Закройте лишние программы или добавьте память.' });
  if (ev.latency || ev.netfail) out.push({ severity: 'warning', text: 'Связь с сервером 1С была медленной или пропадала. Проверьте сеть (Wi-Fi, VPN, коммутатор).' });
  if (!out.length && t.minutes >= 60) out.push({ severity: 'ok', text: 'За период наблюдения проблем не обнаружено.' });
  return out;
}

module.exports = { WatchAggregator, summarizeWatch, EVENT_TEXT, WATCH_DEFAULTS: DEFAULTS };
