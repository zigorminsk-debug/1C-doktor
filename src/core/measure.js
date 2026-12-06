'use strict';
/** Агрегирование замеров монитора за период запуска 1С */

const ONEC = new Set(['1cv8', '1cv8c', '1cv8s', '1cestart']);
const IGNORE = new Set(['idle', '_total', 'system idle process', 'memory compression']);
const AV_RE = /^(msmpeng|nissrv|mpdefendercoreservice|mssense|avp|avpui|kavfs|kavfswp|ekrn|egui|dwservice|dwengine|dwnetfilter|spideragent|dwarkdaemon|avastsvc|avgsvc|mcshield|mfemms|mfevtps|savservice|sophos.*|bdservicehost|vsserv|epsecurityservice|ccsvchst|nortonsecurity|sentinelagent|csfalconservice|cylancesvc|360tray|zhudongfangyu|psanhost|pavsrvx86|fsav.*|f-secure.*|tmbmsrv|ntrtscan|pccntmon|coreserviceshell|wrsa|smc|smcgui)$/i;

function avg(arr) { return arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0; }
function max(arr) { return arr.length ? Math.max(...arr) : 0; }
function min(arr) { return arr.length ? Math.min(...arr) : 0; }
function round(v, d = 1) { const k = 10 ** d; return Math.round(v * k) / k; }

function isAv(name) { return AV_RE.test(String(name || '')); }

/**
 * @param samples  массив замеров монитора
 * @param tr       результат LaunchTracker.result()
 * @param opts     { ignorePids:[], ignoreNames:[] }
 */
function summarize(samples, tr, opts) {
  opts = opts || {};
  const ignorePids = new Set(opts.ignorePids || []);
  const ignoreNames = new Set((opts.ignoreNames || []).map((n) => String(n).toLowerCase()));
  const launchAt = tr.launchAt;
  const endAt = tr.readyMs !== null && tr.readyMs !== undefined ? launchAt + tr.readyMs : (samples.length ? samples[samples.length - 1].t : launchAt);
  const base = samples.filter((s) => s.t < launchAt);
  const win = samples.filter((s) => s.t >= launchAt && s.t <= endAt + 1000);
  const pick = (arr, k) => arr.map((s) => s[k]).filter((v) => typeof v === 'number');

  const baseline = {
    cpu: round(avg(pick(base, 'cpu'))),
    diskBusy: round(avg(pick(base, 'diskBusy'))),
    netRx: Math.round(avg(pick(base, 'netRx'))),
    freeMemMB: Math.round(avg(pick(base, 'freeMemMB'))),
  };

  const durSec = Math.max(1, (endAt - launchAt) / 1000);
  let netRxBytes = 0, netTxBytes = 0, diskReadBytes = 0;
  let prevT = null;
  for (const s of win) {
    const dt = prevT ? (s.t - prevT) / 1000 : 1;
    prevT = s.t;
    netRxBytes += (s.netRx || 0) * dt;
    netTxBytes += (s.netTx || 0) * dt;
    diskReadBytes += (s.diskRead || 0) * dt;
  }

  // процессы 1С
  const oneCcpu = [];
  let ioStart = null, ioEnd = null;
  for (const s of win) {
    let c = 0, io = 0, any = false;
    for (const p of s.procs || []) {
      if (!ONEC.has(String(p.name).toLowerCase()) || p.name === '1cestart') continue;
      if ((opts.knownPids || []).includes(p.pid)) continue;
      c += p.cpuCore || 0;
      io += (p.ioRead || 0);
      any = true;
    }
    oneCcpu.push(c);
    if (any) { if (ioStart === null) ioStart = 0; ioEnd = io; }
  }

  // «соседи» по CPU
  const others = new Map();
  let avCpuSum = 0;
  for (const s of win) {
    let avNow = 0;
    for (const p of s.top || []) {
      const n = String(p.name || '');
      const ln = n.toLowerCase();
      if (ONEC.has(ln) || IGNORE.has(ln) || ignorePids.has(p.pid) || ignoreNames.has(ln)) continue;
      const o = others.get(ln) || { name: n, sum: 0, peak: 0, samples: 0, av: isAv(n) };
      o.sum += p.cpu;
      o.peak = Math.max(o.peak, p.cpu);
      o.samples++;
      others.set(ln, o);
      if (isAv(n)) avNow += p.cpu;
    }
    avCpuSum += avNow;
  }
  const n = Math.max(1, win.length);
  const topOthers = [...others.values()]
    .map((o) => ({ name: o.name, avg: round(o.sum / n), peak: round(o.peak), av: o.av }))
    .sort((a, b) => b.avg - a.avg)
    .slice(0, 8);

  return {
    durationSec: round(durSec),
    samples: win.length,
    baseline,
    cpu: { avg: round(avg(pick(win, 'cpu'))), max: max(pick(win, 'cpu')) },
    cpuPerf: pick(win, 'cpuPerf').length ? { avg: round(avg(pick(win, 'cpuPerf'))), min: min(pick(win, 'cpuPerf')), samples: pick(win, 'cpuPerf').length } : null,
    disk: {
      busyAvg: round(avg(pick(win, 'diskBusy'))),
      busyMax: max(pick(win, 'diskBusy')),
      queueAvg: round(avg(pick(win, 'diskQueue')), 2),
      queueMax: max(pick(win, 'diskQueue')),
      readBytes: Math.round(diskReadBytes),
    },
    mem: {
      freeMinMB: min(pick(win, 'freeMemMB')),
      totalMB: max(pick(win, 'totalMemMB')),
    },
    net: { rxBytes: Math.round(netRxBytes), txBytes: Math.round(netTxBytes) },
    onec: {
      cpuCoreAvg: round(avg(oneCcpu)),
      cpuCorePeak: round(max(oneCcpu)),
      ioReadBytes: ioEnd !== null ? ioEnd : 0,
      peakWsBytes: tr.peak ? tr.peak.ws : 0,
      peakPrivBytes: tr.peak ? tr.peak.priv : 0,
    },
    antivirusCpuAvg: round(avCpuSum / n),
    topOthers,
  };
}

/** Прореживание ряда для графиков/истории */
function compactSeries(samples, maxPoints = 400) {
  const step = Math.max(1, Math.ceil(samples.length / maxPoints));
  const out = [];
  for (let i = 0; i < samples.length; i += step) {
    const s = samples[i];
    let c1 = 0, ws = 0;
    for (const p of s.procs || []) {
      const ln = String(p.name).toLowerCase();
      if (ln === '1cestart') continue;
      c1 += p.cpuCore || 0;
      ws += p.ws || 0;
    }
    out.push({ t: s.t, cpu: s.cpu || 0, disk: s.diskBusy || 0, net: s.netRx || 0, mem: s.freeMemMB || 0, c1: round(c1), ws });
  }
  return out;
}

module.exports = { summarize, compactSeries, isAv };
