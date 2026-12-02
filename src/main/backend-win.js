'use strict';
/** Доступ к системе Windows через PowerShell и запуск клиента 1С */
const path = require('path');
const ps = require('./ps');

function launch(cmd) {
  return ps.startProcess(cmd.exe, cmd.args, path.dirname(cmd.exe));
}

module.exports = {
  name: 'windows',
  discover: () => ps.runJson('discover.ps1', undefined, 90000),
  collect: (input) => ps.runJson('collect.ps1', input, 300000),
  startMonitor(onSample, onExit) {
    const child = ps.stream('monitor.ps1', ['-IntervalMs', '1000'], onSample, onExit);
    return {
      pid: child.pid,
      stop() { try { child.kill(); } catch (e) { /* ignore */ } },
    };
  },
  launch,
  fix: (items, elevated) => (elevated ? ps.runJsonElevated('fix.ps1', { items }) : ps.runJson('fix.ps1', { items }, 600000)),
  closeWindow: (pid) => ps.closeProcessWindow(pid),
};
