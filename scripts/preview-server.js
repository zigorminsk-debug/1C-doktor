'use strict';
/**
 * Предпросмотр интерфейса в браузере в демо-режиме (без Windows и Electron).
 *   node scripts/preview-server.js [port]
 */
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Engine } = require('../src/main/engine');
const { DemoBackend } = require('../src/main/backend-demo');
const { createStore, createResultStore } = require('../src/main/store');
const { buildReport } = require('../src/core/report');
const pkg = require('../package.json');
const { Watcher, seedDemoWatch } = require('../src/main/watcher');
const { buildWatchReport } = require('../src/core/watch-report');
const { buildServerReport } = require('../src/core/server-report');
const { summarizeFleet, buildFleetReport } = require('../src/core/fleet');

const PORT = Number(process.argv[2] || process.env.PORT || 8080);
const ROOT = path.join(__dirname, '..', 'src', 'renderer');
const DATA = path.join(os.tmpdir(), '1c-doktor-preview');
const clients = new Set();

const engine = new Engine({
  backend: new DemoBackend(),
  store: createStore(DATA),
  results: createResultStore(path.join(DATA, 'results')),
  changes: createStore(DATA, 'changes.json'),
  appVersion: pkg.version,
  emit: (ev) => {
    const data = 'data: ' + JSON.stringify(ev) + '\n\n';
    for (const res of clients) res.write(data);
  },
});

const broadcast = (ev) => { const data = 'data: ' + JSON.stringify(ev) + '\n\n'; for (const res of clients) res.write(data); };
const WATCH_DIR = path.join(DATA, 'watch');
seedDemoWatch(WATCH_DIR, 7);
const watcher = new Watcher({ backend: engine.backend, dir: WATCH_DIR, intervalMs: 5000, onChange: (st) => broadcast({ type: 'app', ch: 'watch:status', payload: st }) });
const prefs = { watch: { enabled: false, baseKey: null, notify: true }, weekly: { enabled: false, day: 1, time: '10:00' }, autostart: false, lastWeekly: null };

const methods = {
  watchStatus: () => Object.assign(watcher.status(), { settings: prefs, weeklyTask: null }),
  watchStart: async (k) => { if (!engine.lastBases.length) await engine.discover(); prefs.watch.enabled = true; prefs.watch.baseKey = k || null; return watcher.start(engine.lastBases.find((b) => b.key === k) || null); },
  watchStop: () => { prefs.watch.enabled = false; return watcher.stop(); },
  watchReport: (d) => watcher.report(d),
  watchNotify: (on) => { prefs.watch.notify = !!on; watcher.setNotify(!!on); return !!on; },
  watchAutostart: (on) => { prefs.autostart = !!on; return prefs.autostart; },
  watchWeekly: (cfg) => { prefs.weekly = Object.assign(prefs.weekly, cfg || {}); return prefs.weekly; },
  watchWeeklyNow: async () => { const r = await engine.scheduledCheck({ baseKey: prefs.watch.baseKey || undefined }); prefs.lastWeekly = { at: Date.now(), score: r.summary.score, resultId: r.summary.resultId, text: r.summary.text }; return r.summary; },
  info: () => ({ version: pkg.version, platform: process.platform, demo: true, isWindows: false }),
  discover: () => engine.discover(),
  start: (o) => engine.startDiagnostics(o || {}),
  markReady: () => engine.markReady(),
  cancel: () => engine.cancel(),
  checkOnly: (o) => engine.checkOnly(o || {}),
  applyFixes: (items) => engine.applyFixes(items || []),
  history: () => engine.getHistory(),
  clearHistory: () => engine.clearHistory(),
  changes: () => engine.getChanges(),
  undoChange: (id) => engine.undoChange(id),
  getResult: (id) => engine.getResult(id),
  serverCheck: (o) => engine.checkServer(o || {}),
  serverLast: () => engine.getServerResult(),
  serverFix: (items) => engine.applyFixes(items || [], 'server'),
  fleetSelf: () => engine.exportBundle(),
  fleetSummarize: (files) => summarizeFleet(files || []),
  fleetDemo: async () => {
    let r = engine.lastResult;
    if (!r) r = await engine.checkOnly({});
    const srvRes = engine.getServerResult() || await engine.checkServer({});
    return require('../src/main/demo-server').demoFleet(r, srvRes);
  },
  fleetReportHtml: (summary) => buildFleetReport(summary, pkg.version),
};

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/api/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(': ok\n\n');
    clients.add(res);
    const ka = setInterval(() => res.write(': ka\n\n'), 15000);
    req.on('close', () => { clearInterval(ka); clients.delete(res); });
    return;
  }
  if (url.pathname.startsWith('/api/watch-report/')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(buildWatchReport(watcher.report(Number(url.pathname.slice(18)) || 1), pkg.version));
    return;
  }
  if (url.pathname === '/api/server-report') {
    const r = engine.getServerResult();
    if (!r) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(buildServerReport(r, pkg.version));
    return;
  }
  if (url.pathname.startsWith('/api/report/')) {
    const r = engine.getResult(decodeURIComponent(url.pathname.slice(12)));
    if (!r) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(buildReport(r, pkg.version));
    return;
  }
  if (url.pathname.startsWith('/api/') && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', async () => {
      const name = url.pathname.slice(5);
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      try {
        if (!methods[name]) throw new Error('Unknown method ' + name);
        const args = (JSON.parse(body || '{}').args) || [];
        const data = await methods[name](...args);
        res.end(JSON.stringify({ ok: true, data: data === undefined ? null : data }));
      } catch (e) {
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    });
    return;
  }
  let p = decodeURIComponent(url.pathname);
  if (p === '/') p = '/index.html';
  const file = path.join(ROOT, path.normalize(p).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(ROOT)) { res.writeHead(403); res.end(); return; }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(buf);
  });
});

server.listen(PORT, '0.0.0.0', () => console.log(`1C-Doktor preview: http://0.0.0.0:${PORT}`));
