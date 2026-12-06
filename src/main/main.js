'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, Menu, Tray, Notification, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const { Engine } = require('./engine');
const { createStore, createResultStore } = require('./store');
const { buildReport } = require('../core/report');
const { buildWatchReport } = require('../core/watch-report');
const { buildServerReport } = require('../core/server-report');
const { summarizeFleet, buildFleetReport } = require('../core/fleet');
const { Watcher, seedDemoWatch } = require('./watcher');
const schedule = require('./schedule');

const isWindows = process.platform === 'win32';
const screenshotsDir = process.env.DOKTOR_SCREENSHOTS || null;
const demo = !isWindows || !!screenshotsDir || process.argv.includes('--demo') || process.env.DOKTOR_DEMO === '1';
if (screenshotsDir) app.setPath('userData', path.join(require('os').tmpdir(), '1c-doktor-shots-' + Date.now()));

const startInTray = process.argv.includes('--tray');
const weeklyMode = process.argv.includes('--weekly-check');

let win = null;
let engine = null;
let watcher = null;
let tray = null;
let quitting = false;
let settings = {};

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    if (argv.includes('--weekly-check')) { runWeeklyCheck(false); return; }
    if (argv.includes('--tray')) return;
    showWindow();
  });
}
if (isWindows) app.setAppUserModelId('by.doktor1c.app');

// ------------------------------------------------------------------ settings
function settingsFile() { return path.join(app.getPath('userData'), demo ? 'settings-demo.json' : 'settings.json'); }
function loadSettings() {
  try { settings = JSON.parse(fs.readFileSync(settingsFile(), 'utf8')); } catch (e) { settings = {}; }
  settings.watch = Object.assign({ enabled: false, baseKey: null, notify: true }, settings.watch || {});
  settings.weekly = Object.assign({ enabled: false, day: 1, time: '10:00' }, settings.weekly || {});
  settings.autostart = !!settings.autostart;
}
function saveSettings() {
  try { fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 1), 'utf8'); } catch (e) { /* ignore */ }
}

function createEngine() {
  const backend = demo ? new (require('./backend-demo').DemoBackend)() : require('./backend-win');
  const dataDir = app.getPath('userData');
  engine = new Engine({
    backend,
    store: createStore(dataDir, demo ? 'history-demo.json' : 'history.json'),
    results: createResultStore(path.join(dataDir, demo ? 'results-demo' : 'results')),
    changes: createStore(dataDir, demo ? 'changes-demo.json' : 'changes.json'),
    appVersion: app.getVersion(),
    ignoreNames: ['1c-doktor', '1C-Doktor', 'electron'],
    ignorePids: [process.pid],
    emit: (ev) => { if (win && !win.isDestroyed()) win.webContents.send('diag:event', ev); },
  });
}

function showWindow() {
  if (!win || win.isDestroyed()) createWindow();
  else { if (win.isMinimized()) win.restore(); win.show(); win.focus(); }
}

function sendToWin(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

// ------------------------------------------------------------------ фоновое наблюдение и значок в трее
function createWatcher() {
  const backend = engine.backend;
  const dir = path.join(app.getPath('userData'), demo ? 'watch-demo' : 'watch');
  if (demo) { try { seedDemoWatch(dir, 7); } catch (e) { /* ignore */ } }
  watcher = new Watcher({
    backend,
    dir,
    intervalMs: 5000,
    notifyEnabled: settings.watch.notify,
    notify: (ev) => notify(ev.title, ev.text, () => { showWindow(); sendToWin('nav', 'watch'); }),
    onChange: (st) => { sendToWin('watch:status', st); updateTray(); },
  });
}

function notify(title, body, onClick) {
  try {
    if (!Notification.isSupported()) return;
    const n = new Notification({ title: '1С-Доктор: ' + title, body: String(body || '').slice(0, 250), icon: path.join(__dirname, '..', 'renderer', 'assets', 'icon.png') });
    if (onClick) n.on('click', onClick);
    n.show();
  } catch (e) { /* ignore */ }
}

async function startWatch(baseKey) {
  if (!engine.lastBases.length) { try { await engine.discover(); } catch (e) { /* ignore */ } }
  const key = baseKey || settings.watch.baseKey;
  const base = engine.lastBases.find((b) => b.key === key) || null;
  settings.watch.enabled = true;
  if (key) settings.watch.baseKey = key;
  saveSettings();
  ensureTray();
  return watcher.start(base);
}

function stopWatch() {
  settings.watch.enabled = false;
  saveSettings();
  const st = watcher.stop();
  updateTray();
  return st;
}

function ensureTray() {
  if (tray || screenshotsDir) return;
  try {
    const img = nativeImage.createFromPath(path.join(__dirname, '..', 'renderer', 'assets', 'icon.png')).resize({ width: 16, height: 16 });
    tray = new Tray(img);
    tray.on('click', () => showWindow());
    tray.on('double-click', () => showWindow());
    updateTray();
  } catch (e) { tray = null; }
}

function updateTray() {
  if (!tray) return;
  const st = watcher ? watcher.status() : { running: false };
  const last = st.last;
  let tip = '1С-Доктор';
  if (st.running) tip += ' — наблюдение включено' + (last ? `\nCPU ${Math.round(last.cpu || 0)}%, диск ${Math.round(last.disk || 0)}%, 1С ${last.onecWsMB || 0} МБ` : '');
  tray.setToolTip(tip.slice(0, 127));
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Открыть 1С-Доктор', click: () => showWindow() },
    { label: 'Отчёт наблюдения за сегодня', click: () => { showWindow(); sendToWin('nav', 'watch'); } },
    { type: 'separator' },
    st.running
      ? { label: 'Остановить наблюдение', click: () => stopWatch() }
      : { label: 'Включить наблюдение', click: () => startWatch() },
    { label: 'Уведомления', type: 'checkbox', checked: settings.watch.notify, click: (mi) => { settings.watch.notify = mi.checked; watcher.setNotify(mi.checked); saveSettings(); } },
    { label: 'Запускать при входе в Windows', type: 'checkbox', checked: settings.autostart, click: (mi) => setAutostart(mi.checked) },
    { type: 'separator' },
    { label: 'Выход', click: () => { quitting = true; app.quit(); } },
  ]));
}

function setAutostart(on) {
  settings.autostart = !!on;
  saveSettings();
  if (isWindows && !demo && app.isPackaged) {
    try { app.setLoginItemSettings({ openAtLogin: settings.autostart, path: process.execPath, args: ['--tray'] }); } catch (e) { /* ignore */ }
  }
  updateTray();
  return settings.autostart;
}

async function setWeekly(cfg) {
  const next = Object.assign({}, settings.weekly, cfg || {});
  if (isWindows && !demo) {
    if (next.enabled) await schedule.enableWeekly({ exe: process.execPath, day: Number(next.day), time: next.time });
    else await schedule.disableWeekly();
  }
  settings.weekly = next;
  saveSettings();
  return settings.weekly;
}

/** Еженедельная проверка: из Планировщика заданий (--weekly-check) или во втором экземпляре */
async function runWeeklyCheck(standalone) {
  try {
    const r = await engine.scheduledCheck({ baseKey: settings.watch.baseKey || undefined });
    settings.lastWeekly = { at: Date.now(), score: r.summary.score, resultId: r.summary.resultId, text: r.summary.text };
    saveSettings();
    const worse = r.summary.newProblems.length || (r.summary.prevScore !== null && r.summary.score < r.summary.prevScore);
    notify(worse ? 'еженедельная проверка — есть изменения' : 'еженедельная проверка', r.summary.text, () => {
      showWindow();
      sendToWin('open-result', r.summary.resultId);
    });
  } catch (e) {
    notify('еженедельная проверка не выполнена', e.message);
  }
  // при запуске из Планировщика — подождать возможного нажатия на уведомление и выйти
  if (standalone) setTimeout(() => { if ((!win || win.isDestroyed()) && !(watcher && watcher.running)) { quitting = true; app.quit(); } }, 90000);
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
    openExternalSafe(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.on('close', (e) => {
    // при включённом наблюдении окно сворачивается в область уведомлений
    if (!quitting && watcher && watcher.running && tray) {
      e.preventDefault();
      win.hide();
      if (!settings.trayHintShown) {
        settings.trayHintShown = true;
        saveSettings();
        notify('наблюдение продолжается', 'Программа свёрнута в область уведомлений и продолжает следить за работой 1С. Выход — через меню значка.');
      }
    }
  });
}

/** Внешние ссылки: только сайт (http/https), почта и телефон — без file:, javascript: и прочих схем */
function openExternalSafe(url) {
  const u = String(url || '');
  if (!/^(https?:\/\/|mailto:|tel:)/i.test(u) || u.length > 2000) return false;
  shell.openExternal(u).catch(() => { /* нет приложения для схемы */ });
  return true;
}

function stamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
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
  handle('changes:list', () => engine.getChanges());
  handle('changes:undo', (id) => engine.undoChange(id));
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
  handle('shell:openExternal', (url) => openExternalSafe(url));
  handle('watch:status', async () => Object.assign(watcher.status(), {
    settings: { watch: settings.watch, weekly: settings.weekly, autostart: settings.autostart, lastWeekly: settings.lastWeekly || null },
    weeklyTask: isWindows && !demo ? await schedule.weeklyStatus().catch(() => null) : null,
  }));
  handle('watch:start', (baseKey) => startWatch(baseKey));
  handle('watch:stop', () => stopWatch());
  handle('watch:report', (days) => watcher.report(days));
  handle('watch:notify', (on) => { settings.watch.notify = !!on; watcher.setNotify(!!on); saveSettings(); updateTray(); return settings.watch.notify; });
  handle('watch:autostart', (on) => setAutostart(on));
  handle('watch:weekly', (cfg) => setWeekly(cfg));
  handle('watch:weeklyNow', async () => { const r = await engine.scheduledCheck({ baseKey: settings.watch.baseKey || undefined }); settings.lastWeekly = { at: Date.now(), score: r.summary.score, resultId: r.summary.resultId, text: r.summary.text }; saveSettings(); return r.summary; });
  handle('server:check', (opts) => engine.checkServer(opts || {}));
  handle('server:last', () => engine.getServerResult());
  handle('server:fix', (items) => engine.applyFixes(items || [], 'server'));
  handle('server:export', async () => {
    const result = engine.getServerResult();
    if (!result) throw new Error('Сначала выполните проверку сервера');
    const r = await dialog.showSaveDialog(win, {
      title: 'Сохранить отчёт по серверу',
      defaultPath: path.join(app.getPath('documents'), `1C-Doktor-server-${result.computer || 'srv'}-${stamp()}.html`),
      filters: [{ name: 'HTML-отчёт', extensions: ['html'] }, { name: 'JSON (для сводного отчёта)', extensions: ['json'] }],
    });
    if (r.canceled || !r.filePath) return null;
    if (/\.json$/i.test(r.filePath)) fs.writeFileSync(r.filePath, JSON.stringify(result, null, 1), 'utf8');
    else fs.writeFileSync(r.filePath, buildServerReport(result, app.getVersion()), 'utf8');
    shell.showItemInFolder(r.filePath);
    return r.filePath;
  });
  handle('fleet:self', () => engine.exportBundle());
  handle('fleet:saveSelf', async () => {
    const bundle = engine.exportBundle();
    const r = await dialog.showSaveDialog(win, {
      title: 'Сохранить данные этого компьютера для сводного отчёта',
      defaultPath: path.join(app.getPath('documents'), `1C-Doktor-${bundle.computer || 'pc'}-${stamp()}.json`),
      filters: [{ name: 'Данные 1С-Доктор (JSON)', extensions: ['json'] }],
    });
    if (r.canceled || !r.filePath) return null;
    fs.writeFileSync(r.filePath, JSON.stringify(bundle), 'utf8');
    shell.showItemInFolder(r.filePath);
    return r.filePath;
  });
  handle('fleet:demo', async () => {
    if (!demo) throw new Error('Только в демо-режиме');
    const r = engine.lastResult || await engine.checkOnly({});
    const srvRes = engine.getServerResult() || await engine.checkServer({});
    return require('./demo-server').demoFleet(r, srvRes);
  });
  handle('fleet:summarize', (files) => summarizeFleet(files || []));
  handle('fleet:export', async (summary) => {
    if (!summary) throw new Error('Нет данных');
    const r = await dialog.showSaveDialog(win, {
      title: 'Сохранить сводный отчёт',
      defaultPath: path.join(app.getPath('documents'), `1C-Doktor-svod-${stamp()}.html`),
      filters: [{ name: 'HTML-отчёт', extensions: ['html'] }],
    });
    if (r.canceled || !r.filePath) return null;
    fs.writeFileSync(r.filePath, buildFleetReport(summary, app.getVersion()), 'utf8');
    shell.showItemInFolder(r.filePath);
    return r.filePath;
  });
  handle('watch:export', async (days) => {
    const rep = watcher.report(days);
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const r = await dialog.showSaveDialog(win, {
      title: 'Сохранить отчёт наблюдения',
      defaultPath: path.join(app.getPath('documents'), `1C-Doktor-watch-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}.html`),
      filters: [{ name: 'HTML-отчёт', extensions: ['html'] }],
    });
    if (r.canceled || !r.filePath) return null;
    fs.writeFileSync(r.filePath, buildWatchReport(rep, app.getVersion()), 'utf8');
    shell.showItemInFolder(r.filePath);
    return r.filePath;
  });
}

app.whenReady().then(async () => {
  loadSettings();
  createEngine();
  createWatcher();
  registerIpc();
  if (weeklyMode) {
    ensureTray();
    runWeeklyCheck(true);
    return;
  }
  if (settings.watch.enabled && !screenshotsDir) startWatch().catch(() => {});
  if (!(startInTray && settings.watch.enabled)) createWindow();
});

app.on('before-quit', () => {
  quitting = true;
  try { if (watcher) watcher.stop(); } catch (e) { /* ignore */ }
  // наблюдение остановлено, но в настройках остаётся включённым — возобновится при следующем запуске
});

app.on('window-all-closed', () => {
  try { if (engine) engine.cancel(); } catch (e) { /* ignore */ }
  if (watcher && watcher.running && tray && !quitting) return;
  if (weeklyMode) return;
  app.quit();
});
