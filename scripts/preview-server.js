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

const PORT = Number(process.argv[2] || process.env.PORT || 8080);
const ROOT = path.join(__dirname, '..', 'src', 'renderer');
const DATA = path.join(os.tmpdir(), '1c-doktor-preview');
const clients = new Set();

const engine = new Engine({
  backend: new DemoBackend(),
  store: createStore(DATA),
  results: createResultStore(path.join(DATA, 'results')),
  appVersion: pkg.version,
  emit: (ev) => {
    const data = 'data: ' + JSON.stringify(ev) + '\n\n';
    for (const res of clients) res.write(data);
  },
});

const methods = {
  info: () => ({ version: pkg.version, platform: process.platform, demo: true, isWindows: false }),
  discover: () => engine.discover(),
  start: (o) => engine.startDiagnostics(o || {}),
  markReady: () => engine.markReady(),
  cancel: () => engine.cancel(),
  checkOnly: (o) => engine.checkOnly(o || {}),
  applyFixes: (items) => engine.applyFixes(items || []),
  history: () => engine.getHistory(),
  clearHistory: () => engine.clearHistory(),
  getResult: (id) => engine.getResult(id),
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
