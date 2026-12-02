'use strict';
const test = require('node:test');
const assert = require('node:assert');
const P = require('../src/core/parsers');

test('parseConnectString: файловая, серверная, веб, кавычки', () => {
  assert.deepStrictEqual(P.parseConnectString('File="C:\\Bases\\Buh";'), { file: 'C:\\Bases\\Buh' });
  assert.deepStrictEqual(P.parseConnectString('Srvr="srv:1641";Ref="buh";'), { srvr: 'srv:1641', ref: 'buh' });
  assert.deepStrictEqual(P.parseConnectString('ws="http://host/base";'), { ws: 'http://host/base' });
  assert.strictEqual(P.parseConnectString('File="C:\\a ""b""";').file, 'C:\\a "b"');
});

test('parseIbases: BOM, папки без Connect пропускаются', () => {
  const txt = '\ufeff[Папка]\r\nFolder=/\r\n[База 1]\r\nConnect=File="D:\\B1";\r\nID={ABC-1}\r\nApp=ThinClient\r\nVersion=8.3.24\r\n[База 2]\r\nConnect=Srvr="srv";Ref="zup";\r\nID=def-2\r\n';
  const list = P.parseIbases(txt, 'user');
  assert.strictEqual(list.length, 2);
  assert.strictEqual(list[0].type, 'file');
  assert.strictEqual(list[0].path, 'D:\\B1');
  assert.strictEqual(list[0].id, 'abc-1');
  assert.strictEqual(list[0].version, '8.3.24');
  assert.strictEqual(list[1].type, 'server');
  assert.strictEqual(list[1].ref, 'zup');
});

test('parseLogcfg: комментарии не считаются', () => {
  assert.strictEqual(P.parseLogcfg('<config><!-- <log location="c:\\x"/> --></config>').enabled, false);
  const r = P.parseLogcfg('<config><log location="C:\\TL" history="24"><event/></log><dump create="false"/></config>');
  assert.strictEqual(r.enabled, true);
  assert.strictEqual(r.logs[0].location, 'C:\\TL');
  assert.strictEqual(r.logs[0].history, 24);
});

test('parseNethasp', () => {
  const r = P.parseNethasp('[NH_COMMON]\nNH_TCPIP = Enabled\n[NH_TCPIP]\nNH_SERVER_ADDR = 192.168.1.5\nNH_USE_BROADCAST = Disabled ; comment\n');
  assert.strictEqual(r.serverAddr, '192.168.1.5');
  assert.strictEqual(r.broadcastDisabled, true);
  assert.strictEqual(P.parseNethasp(';NH_SERVER_ADDR = 1.1.1.1').serverAddr, null);
});

test('compareVersions / versionMatches', () => {
  assert.strictEqual(P.compareVersions('8.3.24.1548', '8.3.9.2309'), 1);
  assert.strictEqual(P.compareVersions('8.3.18', '8.3.22'), -1);
  assert.strictEqual(P.versionMatches('8.3.24.1548', '8.3'), true);
  assert.strictEqual(P.versionMatches('8.3.24.1548', '8.3.2'), false);
});
