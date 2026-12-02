'use strict';
/** Доступ к системе Windows через PowerShell и запуск клиента 1С */
const { spawn } = require('child_process');
const path = require('path');
const ps = require('./ps');

function launch(cmd) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(cmd.exe, [cmd.args], {
        argv0: `"${cmd.exe}"`,
        windowsVerbatimArguments: true,
        detached: true,
        stdio: 'ignore',
        cwd: path.dirname(cmd.exe),
      });
    } catch (e) {
      reject(e);
      return;
    }
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve({ pid: child.pid });
    });
  });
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
