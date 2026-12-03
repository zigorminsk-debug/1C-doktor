'use strict';
/* Транспорт для предпросмотра интерфейса в браузере (без Electron): HTTP + SSE */
(function () {
  if (window.doctor) return;
  async function call(name, ...args) {
    const r = await fetch('api/' + name, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ args }) });
    const j = await r.json();
    if (!j.ok) throw new Error(j.error || 'Ошибка');
    return j.data;
  }
  const listeners = new Set();
  let es = null;
  function ensureEvents() {
    if (es) return;
    es = new EventSource('api/events');
    es.onmessage = (m) => {
      let ev;
      try { ev = JSON.parse(m.data); } catch (e) { return; }
      listeners.forEach((cb) => cb(ev));
    };
  }
  window.doctor = {
    info: () => call('info'),
    discover: () => call('discover'),
    start: (o) => call('start', o),
    markReady: () => call('markReady'),
    cancel: () => call('cancel'),
    checkOnly: (o) => call('checkOnly', o),
    applyFixes: (items) => call('applyFixes', items),
    history: () => call('history'),
    clearHistory: () => call('clearHistory'),
    getResult: (id) => call('getResult', id),
    pickFolder: async () => window.prompt('Каталог файловой информационной базы:', 'D:\\Bases\\Buh'),
    exportReport: async (id) => { window.open('api/report/' + encodeURIComponent(id), '_blank'); return 'отчёт открыт в новой вкладке'; },
    openExternal: async (url) => { window.open(url, '_blank'); return true; },
    watchStatus: () => call('watchStatus'),
    watchStart: (k) => call('watchStart', k),
    watchStop: () => call('watchStop'),
    watchReport: (d) => call('watchReport', d),
    watchNotify: (on) => call('watchNotify', on),
    watchAutostart: (on) => call('watchAutostart', on),
    watchWeekly: (cfg) => call('watchWeekly', cfg),
    watchWeeklyNow: () => call('watchWeeklyNow'),
    watchExport: async (d) => { window.open('api/watch-report/' + (Number(d) || 1), '_blank'); return null; },
    onAppEvent: (cb) => { ensureEvents(); listeners.add((ev) => { if (ev && ev.type === 'app') cb(ev.ch, ev.payload); }); },
    onEvent: (cb) => { ensureEvents(); listeners.add(cb); return () => listeners.delete(cb); },
  };
})();
