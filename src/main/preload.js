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
  getResult: (id) => call('result:get', id),
  pickFolder: () => call('dialog:pickFolder'),
  exportReport: (id) => call('report:export', id),
  openExternal: (url) => call('shell:openExternal', url),
  onEvent: (cb) => {
    const fn = (_e, ev) => cb(ev);
    ipcRenderer.on('diag:event', fn);
    return () => ipcRenderer.removeListener('diag:event', fn);
  },
});
