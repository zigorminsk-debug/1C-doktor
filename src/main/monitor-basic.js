'use strict';
/**
 * Упрощённый монитор без PowerShell и WMI — резервный вариант, если основной
 * монитор не запустился (политики безопасности, антивирус, повреждённый WMI).
 *  - общая загрузка CPU: os.cpus()
 *  - память: os.freemem()/os.totalmem()
 *  - процессы 1С: tasklist /v /fo csv (PID, память, время CPU, заголовок окна)
 * Данных о диске, сети и вводе-выводе процессов нет.
 */
const os = require('os');
const { execFile } = require('child_process');

const NO_TITLE = new Set(['n/a', 'н/д', 'н/д.', '']);

/** Разбор строки CSV tasklist с учётом кавычек */
function parseCsvLine(line) {
  const out = [];
  let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; } else q = false;
      } else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}

/** "0:01:23" -> секунды */
function parseCpuTime(s) {
  const parts = String(s || '').trim().split(':').map((x) => parseInt(x, 10));
  if (parts.some((x) => isNaN(x))) return 0;
  return parts.reduce((acc, v) => acc * 60 + v, 0);
}

/** "123 456 K" / "123,456 КБ" -> байты */
function parseMem(s) {
  const digits = String(s || '').replace(/[^\d]/g, '');
  return digits ? Number(digits) * 1024 : 0;
}

/**
 * Разбор вывода `tasklist /v /fo csv /nh`.
 * Колонки (порядок не зависит от языка Windows): имя, PID, сеанс, №сеанса, память, состояние,
 * пользователь, время ЦП, заголовок окна.
 */
function parseTasklist(text) {
  const res = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith('"')) continue;
    const c = parseCsvLine(line);
    if (c.length < 9) continue;
    const pid = parseInt(c[1], 10);
    if (!pid) continue;
    const title = c[8].trim();
    res.push({
      name: c[0].replace(/\.exe$/i, ''),
      pid,
      ws: parseMem(c[4]),
      status: c[5],
      cpuSec: parseCpuTime(c[7]),
      title: NO_TITLE.has(title.toLowerCase()) ? '' : title,
    });
  }
  return res;
}

function decoderFor(cp) {
  const map = { 866: 'ibm866', 1251: 'windows-1251', 65001: 'utf-8', 1252: 'windows-1252' };
  try { return new TextDecoder(map[cp] || 'ibm866'); } catch (e) { return new TextDecoder('utf-8'); }
}

function detectOemCodepage() {
  return new Promise((resolve) => {
    execFile('cmd.exe', ['/c', 'chcp'], { windowsHide: true, timeout: 5000 }, (err, stdout) => {
      const m = /(\d{3,5})/.exec(String(stdout || ''));
      resolve(m ? Number(m[1]) : 866);
    });
  });
}

function cpuTimes() {
  let idle = 0, total = 0;
  for (const c of os.cpus()) {
    const t = c.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
}

/**
 * @param onSample  callback(sample) — формат совпадает с monitor.ps1
 * @param opts      { intervalMs, runTasklist(cb) — для тестов }
 */
function startBasicMonitor(onSample, opts) {
  opts = opts || {};
  const intervalMs = opts.intervalMs || 1000;
  const logical = os.cpus().length || 1;
  let alive = true;
  let busy = false;
  let seq = 0;
  let prevCpu = cpuTimes();
  let prevT = Date.now();
  const prevProc = new Map(); // pid -> [{t, cpuSec}]
  let decoder = null;

  const runTasklist = opts.runTasklist || ((cb) => {
    execFile('tasklist.exe', ['/v', '/fo', 'csv', '/nh', '/fi', 'imagename eq 1cv8*'],
      { windowsHide: true, timeout: 8000, encoding: 'buffer', maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => cb(err, decoder ? decoder.decode(stdout || Buffer.alloc(0)) : String(stdout || '')));
  });

  const tick = () => {
    if (!alive || busy) return;
    busy = true;
    runTasklist((err, text) => {
      busy = false;
      if (!alive) return;
      const t = Date.now();
      const dt = Math.max(0.2, (t - prevT) / 1000);
      prevT = t;
      const cur = cpuTimes();
      const dTotal = cur.total - prevCpu.total;
      const cpu = dTotal > 0 ? Math.round((1 - (cur.idle - prevCpu.idle) / dTotal) * 100) : 0;
      prevCpu = cur;

      const procs = [];
      const seen = new Set();
      for (const p of err ? [] : parseTasklist(text)) {
        seen.add(p.pid);
        // время ЦП в tasklist округлено до секунды — сглаживаем по окну ~3 с
        const hist = prevProc.get(p.pid) || [];
        hist.push({ t, cpuSec: p.cpuSec });
        while (hist.length > 4) hist.shift();
        prevProc.set(p.pid, hist);
        let cpuCore = 0;
        if (hist.length > 1) {
          const a = hist[0], b = hist[hist.length - 1];
          cpuCore = Math.max(0, (b.cpuSec - a.cpuSec) / Math.max(0.5, (b.t - a.t) / 1000) * 100);
        }
        cpuCore = Math.round(Math.min(100 * logical, cpuCore) * 10) / 10;
        procs.push({
          pid: p.pid,
          name: p.name,
          cpu: Math.round(cpuCore / logical * 10) / 10,
          cpuCore,
          ws: p.ws,
          priv: p.ws,
          hwnd: p.title ? 1 : 0,
          title: p.title,
          resp: !/not responding|не отвечает/i.test(p.status),
        });
      }
      for (const pid of [...prevProc.keys()]) if (!seen.has(pid)) prevProc.delete(pid);

      const top = procs.filter((p) => p.cpu > 0.4).map((p) => ({ name: p.name, pid: p.pid, cpu: p.cpu }));
      onSample({
        seq: ++seq,
        t,
        cpu: Math.max(0, Math.min(100, cpu)),
        freeMemMB: Math.round(os.freemem() / 1048576),
        totalMemMB: Math.round(os.totalmem() / 1048576),
        procs,
        top,
        perf: 'basic',
        dt,
      });
    });
  };

  let timer = null;
  const begin = () => {
    if (!alive) return;
    tick();
    timer = setInterval(tick, intervalMs);
  };
  if (opts.runTasklist) begin();
  else detectOemCodepage().then((cp) => { decoder = decoderFor(cp); begin(); });

  return {
    pid: null,
    kind: 'basic',
    stop() { alive = false; if (timer) clearInterval(timer); },
  };
}

module.exports = { startBasicMonitor, parseTasklist, parseCsvLine, parseCpuTime, parseMem };
