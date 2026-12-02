'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { buildLaunch, pickInstall, defaultClient } = require('../src/core/launch');

const installs = [
  { version: '8.3.18.1289', arch: 'x86', thin: 'C:\\x86\\1cv8c.exe', thick: 'C:\\x86\\1cv8.exe' },
  { version: '8.3.24.1548', arch: 'x64', thin: 'C:\\Program Files\\1cv8\\8.3.24.1548\\bin\\1cv8c.exe', thick: 'C:\\Program Files\\1cv8\\8.3.24.1548\\bin\\1cv8.exe' },
  { version: '8.3.24.1548', arch: 'x86', thin: 'C:\\x86b\\1cv8c.exe', thick: null },
];

test('pickInstall: новейшая x64 по умолчанию, маска версии', () => {
  assert.strictEqual(pickInstall(installs, { version: '' }).arch, 'x64');
  assert.strictEqual(pickInstall(installs, { version: '8.3.18' }).version, '8.3.18.1289');
  assert.strictEqual(pickInstall(installs, { version: '8.3.24', appArch: 'x86' }).thin, 'C:\\x86b\\1cv8c.exe');
});

test('buildLaunch: файловая база, экранирование, скрытие пароля', () => {
  const r = buildLaunch({ install: installs[1], base: { type: 'file', path: 'D:\\Мои базы\\Buh "1"' }, client: 'thin', user: 'Иванов', password: 'p"w' });
  assert.match(r.exe, /1cv8c\.exe$/);
  assert.strictEqual(r.args, 'ENTERPRISE /F"D:\\Мои базы\\Buh ""1""" /N"Иванов" /P"p""w" /DisableStartupDialogs /DisableStartupMessages');
  assert.ok(!r.display.includes('p""w'));
});

test('buildLaunch: серверная и веб', () => {
  assert.match(buildLaunch({ install: installs[1], base: { type: 'server', server: 'srv', ref: 'zup' }, client: 'thick' }).args, /^ENTERPRISE \/S"srv\\zup"/);
  const w = buildLaunch({ install: installs[1], base: { type: 'web', url: 'http://h/b' }, client: 'thick' });
  assert.match(w.exe, /1cv8c\.exe$/);
});

test('defaultClient', () => {
  assert.strictEqual(defaultClient({ app: 'ThickClient' }, installs[1]), 'thick');
  assert.strictEqual(defaultClient({ app: 'Auto' }, installs[1]), 'thin');
  assert.strictEqual(defaultClient({ app: 'ThickClient' }, installs[2]), 'thin');
});
