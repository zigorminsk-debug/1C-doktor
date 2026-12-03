'use strict';
/** Доступ к системе Windows через PowerShell и запуск клиента 1С */
const path = require('path');
const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');

/** Прочитать файлы технологического журнала (не более ~40 МБ) */
const LIMIT = 40 * 1024 * 1024;
function readTechlog(dir) {
  const out = [];
  let total = 0;
  const walk = (d, rel) => {
    let list = [];
    try { list = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
    for (const e of list) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full, rel ? rel + '/' + e.name : e.name);
      else if (/\.log$/i.test(e.name) && total < LIMIT) {
        try {
          const size = fs.statSync(full).size;
          const want = Math.min(size, LIMIT - total);
          let text;
          if (want >= size) text = fs.readFileSync(full, 'utf8');
          else {
            // огромный файл: читаем только хвост, первая (неполная) строка отбрасывается
            const fd = fs.openSync(full, 'r');
            try {
              const buf = Buffer.alloc(want);
              fs.readSync(fd, buf, 0, want, size - want);
              text = buf.toString('utf8');
              text = text.slice(text.indexOf('\n') + 1);
            } finally { fs.closeSync(fd); }
          }
          total += want;
          out.push({ name: (rel ? rel + '/' : '') + e.name, text });
        } catch (err) { /* файл может быть занят — пропускаем */ }
      }
    }
  };
  walk(dir, '');
  return out;
}
const ps = require('./ps');
const { startBasicMonitor } = require('./monitor-basic');

function launch(cmd) {
  return ps.startProcess(cmd.exe, cmd.args, path.dirname(cmd.exe));
}

module.exports = {
  name: 'windows',
  discover: () => ps.runJson('discover.ps1', undefined, 90000),
  collect: (input) => ps.runJson('collect.ps1', input, 300000),
  server: (input) => ps.runJson('server.ps1', input, 240000),
  startMonitor(onSample, onExit, opts) {
    const o = opts || {};
    const args = ['-IntervalMs', String(o.intervalMs || 1000)];
    if (o.maxSeconds) args.push('-MaxSeconds', String(o.maxSeconds));
    const child = ps.stream('monitor.ps1', args, onSample, onExit);
    return {
      pid: child.pid,
      kind: 'powershell',
      details: () => child.details(),
      stop() { try { child.kill(); } catch (e) { /* ignore */ } },
    };
  },
  startBasicMonitor: (onSample) => startBasicMonitor(onSample),
  launch,
  fix: (items, elevated) => (elevated ? ps.runJsonElevated('fix.ps1', { items }) : ps.runJson('fix.ps1', { items }, 600000)),
  closeWindow: (pid) => ps.closeProcessWindow(pid),
  techlogDir(id) {
    const dir = path.join(os.tmpdir(), '1C-Doktor-techlog', String(id).replace(/[^\w-]/g, ''));
    try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { /* ignore */ }
    return dir;
  },
  readTechlog: async (dir) => readTechlog(dir),
  removeDir: async (dir) => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* ignore */ } },
  kill: (pids) => new Promise((resolve) => {
    const args = [];
    for (const p of pids || []) args.push('/PID', String(Number(p)));
    if (!args.length) return resolve();
    execFile('taskkill', args.concat(['/T', '/F']), { windowsHide: true, timeout: 15000 }, () => resolve());
  }),
};
