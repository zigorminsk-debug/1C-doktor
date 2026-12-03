'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const { Engine } = require('./engine');
const { createStore, createResultStore } = require('./store');
const { buildReport } = require('../core/report');

const isWindows = process.platform === 'win32';
const screenshotsDir = process.env.DOKTOR_SCREENSHOTS || null;
const demo = !isWindows || !!screenshotsDir || process.argv.includes('--demo') || process.env.DOKTOR_DEMO === '1';
if (screenshotsDir) app.setPath('userData', path.join(require('os').tmpdir(), '1c-doktor-shots-' + Date.now()));

let win = null;
let engine = null;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
  });
}

function createEngine() {
  const backend = demo ? new (require('./backend-demo').DemoBackend)() : require('./backend-win');
  const dataDir = app.getPath('userData');
  engine = new Engine({
    backend,
    store: createStore(dataDir, demo ? 'history-demo.json' : 'history.json'),
    results: createResultStore(path.join(dataDir, demo ? 'results-demo' : 'results')),
    appVersion: app.getVersion(),
    ignoreNames: ['1c-doktor', '1C-Doktor', 'electron'],
    ignorePids: [process.pid],
    emit: (ev) => { if (win && !win.isDestroyed()) win.webContents.send('diag:event', ev); },
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1320,
    height: 880,
    minWidth: 1080,
    minHeight: 700,
    backgroundColor: '#0f1420',
    title: '1С-Доктор',
    icon: path.join(__dirname, '..', 'renderer', 'assets', 'icon.png'),
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  Menu.setApplicationMenu(null);
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.once('ready-to-show', () => win.show());
  if (screenshotsDir) {
    win.setSize(1440, 960);
    win.webContents.once('did-finish-load', () => {
      require('./screenshots').run(win, screenshotsDir)
        .then(() => app.exit(0))
        .catch((e) => { console.error(e); app.exit(1); });
    });
  }
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
}

function handle(channel, fn) {
  ipcMain.handle(channel, async (_e, ...args) => {
    try {
      return { ok: true, data: await fn(...args) };
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : String(err) };
    }
  });
}

function registerIpc() {
  handle('app:info', () => ({ version: app.getVersion(), platform: process.platform, demo, isWindows }));
  handle('discover', () => engine.discover());
  handle('diag:start', (opts) => engine.startDiagnostics(opts || {}));
  handle('diag:markReady', () => engine.markReady());
  handle('diag:cancel', () => engine.cancel());
  handle('check:run', (opts) => engine.checkOnly(opts || {}));
  handle('fix:apply', (items) => engine.applyFixes(items || []));
  handle('history:get', () => engine.getHistory());
  handle('history:clear', () => engine.clearHistory());
  handle('result:get', (id) => engine.getResult(id));
  handle('dialog:pickFolder', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Каталог файловой информационной базы', properties: ['openDirectory'] });
    return r.canceled ? null : r.filePaths[0];
  });
  handle('report:export', async (id) => {
    const result = engine.getResult(id);
    if (!result) throw new Error('Результат не найден');
    const d = new Date(result.finishedAt);
    const pad = (n) => String(n).padStart(2, '0');
    const name = `1C-Doktor-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.html`;
    const r = await dialog.showSaveDialog(win, {
      title: 'Сохранить отчёт',
      defaultPath: path.join(app.getPath('documents'), name),
      filters: [{ name: 'HTML-отчёт', extensions: ['html'] }, { name: 'JSON (все данные)', extensions: ['json'] }],
    });
    if (r.canceled || !r.filePath) return null;
    if (/\.json$/i.test(r.filePath)) fs.writeFileSync(r.filePath, JSON.stringify(result, null, 2), 'utf8');
    else fs.writeFileSync(r.filePath, buildReport(result, app.getVersion()), 'utf8');
    shell.showItemInFolder(r.filePath);
    return r.filePath;
  });
  handle('shell:openExternal', (url) => { if (/^https?:/i.test(url)) shell.openExternal(url); return true; });
}

app.whenReady().then(() => {
  createEngine();
  registerIpc();
  createWindow();
});

app.on('window-all-closed', () => {
  try { if (engine) engine.cancel(); } catch (e) { /* ignore */ }
  app.quit();
});
