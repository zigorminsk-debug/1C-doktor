'use strict';
const { contextBridge, ipcRenderer } = require('electron');

async function call(channel, ...args) {
  const r = await ipcRenderer.invoke(channel, ...args);
  if (!r || !r.ok) throw new Error((r && r.error) || 'Ошибка');
  return r.data;
}

contextBridge.exposeInMainWorld('doctor', {
  info: () => call('app:info'),
  discover: () => call('discover'),
  start: (opts) => call('diag:start', opts),
  markReady: () => call('diag:markReady'),
  cancel: () => call('diag:cancel'),
  checkOnly: (opts) => call('check:run', opts),
  applyFixes: (items) => call('fix:apply', items),
  history: () => call('history:get'),
  clearHistory: () => call('history:clear'),
  changes: () => call('changes:list'),
  undoChange: (id) => call('changes:undo', id),
  getResult: (id) => call('result:get', id),
  pickFolder: () => call('dialog:pickFolder'),
  exportReport: (id) => call('report:export', id),
  openExternal: (url) => call('shell:openExternal', url),
  watchStatus: () => call('watch:status'),
  watchStart: (baseKey) => call('watch:start', baseKey),
  watchStop: () => call('watch:stop'),
  watchReport: (days) => call('watch:report', days),
  watchNotify: (on) => call('watch:notify', on),
  watchAutostart: (on) => call('watch:autostart', on),
  watchWeekly: (cfg) => call('watch:weekly', cfg),
  watchWeeklyNow: () => call('watch:weeklyNow'),
  watchExport: (days) => call('watch:export', days),
  serverCheck: (opts) => call('server:check', opts),
  serverLast: () => call('server:last'),
  serverFix: (items) => call('server:fix', items),
  serverExport: () => call('server:export'),
  fleetSelf: () => call('fleet:self'),
  fleetSaveSelf: () => call('fleet:saveSelf'),
  fleetDemo: () => call('fleet:demo'),
  fleetSummarize: (files) => call('fleet:summarize', files),
  fleetExport: (summary) => call('fleet:export', summary),
  onAppEvent: (cb) => {
    const chans = ['watch:status', 'nav', 'open-result'];
    const fns = chans.map((ch) => { const fn = (_e, payload) => cb(ch, payload); ipcRenderer.on(ch, fn); return [ch, fn]; });
    return () => fns.forEach(([ch, fn]) => ipcRenderer.removeListener(ch, fn));
  },
  onEvent: (cb) => {
    const fn = (_e, ev) => cb(ev);
    ipcRenderer.on('diag:event', fn);
    return () => ipcRenderer.removeListener('diag:event', fn);
  },
});
