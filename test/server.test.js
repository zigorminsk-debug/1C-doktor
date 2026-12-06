'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { parseRac, analyzeServer, pgBytes } = require('../src/core/server');
const { demoServer, demoFleet } = require('../src/main/demo-server');
const { summarizeFleet, buildFleetReport, makeExport, unpack } = require('../src/core/fleet');
const { buildServerReport } = require('../src/core/server-report');
const { Engine } = require('../src/main/engine');
const { DemoBackend } = require('../src/main/backend-demo');

const memStore = () => { let l = []; return { load: () => l, save: (x) => { l = x; } }; };

test('parseRac: записи, кавычки, пустые строки, CRLF', () => {
  const txt = 'cluster                       : 1111\r\nname                          : "Локальный ""кластер"""\r\nport : 1541\r\n\r\n\r\ncluster : 2222\r\nname : x\r\n';
  const r = parseRac(txt);
  assert.strictEqual(r.length, 2);
  assert.strictEqual(r[0].cluster, '1111');
  assert.strictEqual(r[0].name, 'Локальный "кластер"');
  assert.strictEqual(r[0].port, '1541');
  assert.strictEqual(r[1].name, 'x');
  assert.deepStrictEqual(parseRac(''), []);
});

test('pgBytes: единицы postgresql.conf', () => {
  assert.strictEqual(pgBytes('128MB', 8192), 128 * 1024 * 1024);
  assert.strictEqual(pgBytes('2GB'), 2 * 1024 ** 3);
  assert.strictEqual(pgBytes('16384', 8192), 16384 * 8192);
  assert.strictEqual(pgBytes('4096', 1024), 4096 * 1024);
  assert.strictEqual(pgBytes('abc'), null);
});

test('analyzeServer: демо-сервер 1С + MS SQL — ключевые проблемы и исправления', () => {
  const a = analyzeServer(demoServer({ applied: new Set() }), { discover: { installs: [{ version: '8.3.22.2208' }] } });
  const ids = a.findings.map((f) => f.id);
  for (const p of ['sql.maxmem.', 'sql.maxdop.', 'srv.debug.', 'srv.snccntx', 'srv.db_bound.', 'srv.blocked', 'srv.defender', 'srv.power', 'sql.shrink.', 'sql.loghdd.', 'srv.restart_off.', 'srv.client_ver.']) {
    assert.ok(ids.some((x) => x.startsWith(p)), 'нет ' + p);
  }
  assert.ok(ids.every((x) => /^[\w.-]+$/.test(x)), 'id без пробелов и спецсимволов');
  const mem = a.findings.find((f) => f.id.startsWith('sql.maxmem.'));
  assert.strictEqual(mem.severity, 'critical');
  assert.strictEqual(mem.fix.action, 'mssql_config');
  assert.ok(mem.fix.params.value >= 2048 && mem.fix.params.value < 32768, 'рекомендация памяти в пределах ОЗУ: ' + mem.fix.params.value);
  assert.strictEqual(typeof mem.fix.confirm, 'string');
  assert.strictEqual(a.summary.processes.length, 3);
  assert.strictEqual(a.summary.sessions.total, 46);
  assert.strictEqual(a.summary.sessions.blockedDbms + a.summary.sessions.blockedLs, 2);
  assert.strictEqual(a.summary.databases.length, 3);
  assert.ok(a.score < 50);
  // после исправлений оценка растёт, исправленные проблемы исчезают
  const b = analyzeServer(demoServer({ applied: new Set(['power_high', 'defender_exclusions']), serverFixes: [{ name: 'max server memory (MB)' }, { name: 'max degree of parallelism' }, { option: 'AUTO_SHRINK' }] }));
  const bids = b.findings.map((f) => f.id);
  assert.ok(!bids.some((x) => /^(sql\.maxmem|sql\.maxdop|sql\.shrink|srv\.power|srv\.defender)/.test(x)));
  assert.ok(b.score > a.score);
  // Lock Pages in Memory советуется только когда max server memory уже ограничен
  assert.ok(!ids.some((x) => x.startsWith('sql.lpim.')), 'без лимита памяти LPIM не советуем');
  const lp = b.findings.find((f) => f.id.startsWith('sql.lpim.'));
  assert.ok(lp && lp.severity === 'info' && !lp.fix, 'LPIM — совет без автоматического изменения');
  assert.ok(b.params.some((p) => /модель памяти/.test(p.name)));
});

test('analyzeServer: пустой компьютер, PostgreSQL и недоступный RAS', () => {
  const none = analyzeServer({ computer: 'PC', machine: { totalMemMB: 8000, freeMemMB: 4000 }, services: [], processes: [], rac: { host: 'srv', port: 1545, reach: { ok: false } } });
  assert.deepStrictEqual(none.findings.map((f) => f.id), ['srv.none']);
  assert.strictEqual(none.summary.found, false);

  const pg = analyzeServer({
    computer: 'PG', machine: { totalMemMB: 32768, freeMemMB: 12000, powerGuid: '8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c' },
    services: [{ kind: 'postgres', name: 'postgresql-x64-15', state: 'Running', startMode: 'Auto', dataDir: 'D:\\pg' },
      { kind: 'ragent', name: 'agent', state: 'Running', startMode: 'Auto', port: 1540, version: '8.3.24.1548' }],
    processes: [{ name: 'rphost', ws: 2 * 1024 ** 3 }],
    rac: { host: 'localhost', port: 1545, reach: { ok: false } },
    postgres: [{ service: 'postgresql-x64-15', state: 'Running', dataDir: 'D:\\pg', version: '15', drive: { letter: 'D', media: 'HDD' },
      settings: { shared_buffers: '128MB', work_mem: '4MB', max_locks_per_transaction: '64', autovacuum: 'off' } }],
  });
  const ids = pg.findings.map((f) => f.id);
  for (const p of ['pg.sb.', 'pg.wm.', 'pg.locks.', 'pg.autovacuum.', 'pg.hdd.', 'srv.ras_off']) assert.ok(ids.some((x) => x.startsWith(p)), 'нет ' + p);
  assert.ok(!ids.includes('srv.power'));
  const good = analyzeServer({
    computer: 'PG', machine: { totalMemMB: 32768, freeMemMB: 12000 },
    services: [{ kind: 'postgres', name: 'pg', state: 'Running', startMode: 'Auto' }], processes: [],
    postgres: [{ service: 'pg', state: 'Running', dataDir: 'D:\\pg', drive: { letter: 'D', media: 'SSD' }, settings: { shared_buffers: '8GB', work_mem: '64MB', effective_cache_size: '20GB', max_locks_per_transaction: '256' } }],
  });
  assert.ok(good.findings.some((f) => f.id === 'pg.ok'));
  // установленный, но не используемый экземпляр (как на CI-машине GitHub) — без советов по настройке
  const idle = analyzeServer({
    computer: 'CI', machine: { totalMemMB: 16000, freeMemMB: 12000 },
    services: [{ kind: 'postgres', name: 'postgresql-x64-17', state: 'Stopped', startMode: 'Manual' }], processes: [],
    postgres: [{ service: 'postgresql-x64-17', state: 'Stopped', dataDir: 'C:\\pg', settings: { shared_buffers: '128MB' } }],
  });
  assert.deepStrictEqual(idle.findings.map((f) => f.severity + ':' + f.id), ['info:pg.stopped.postgresql-x64-17']);
});

test('Engine.checkServer + исправления сервера не попадают в результат клиента', async () => {
  const be = new DemoBackend({ speed: 50 });
  const e = new Engine({ backend: be, store: memStore() });
  const client = await e.checkOnly({});
  const r = await e.checkServer({ host: '', port: 1545, user: 'admin', pwd: 'secret', dbms: true });
  assert.strictEqual(r.mode, 'server');
  assert.ok(!JSON.stringify(r).includes('secret'), 'пароль администратора не сохраняется');
  assert.strictEqual(r.options.user, 'admin');
  const f = r.analysis.findings.find((x) => x.id.startsWith('sql.maxdop.'));
  const res = await e.applyFixes([{ id: f.id, action: f.fix.action, params: f.fix.params, label: f.fix.label }], 'server');
  assert.ok(res[0].ok);
  assert.strictEqual(e.getServerResult().fixes.length, 1);
  assert.strictEqual((client.fixes || []).length, 0);
  const r2 = await e.checkServer({});
  assert.ok(!r2.analysis.findings.some((x) => x.id.startsWith('sql.maxdop.')));
  const html = buildServerReport(r2, '1.3.0');
  assert.ok(html.includes('Рабочие процессы') && html.includes('buh_main'));
  // без СУБД
  const r3 = await e.checkServer({ dbms: false });
  assert.ok(!r3.analysis.findings.some((x) => x.category === 'srv_mssql'));
});

test('Сводный отчёт: импорт форматов, общие проблемы, сравнение одной базы', async () => {
  const be = new DemoBackend({ speed: 50 });
  const e = new Engine({ backend: be, store: memStore() });
  const r = await e.checkOnly({});
  const s = await e.checkServer({});
  const bundle = makeExport(r, s, '1.3.0');
  assert.strictEqual(unpack(bundle).length, 2);
  assert.strictEqual(unpack(r).length, 1);
  assert.strictEqual(unpack({ hello: 1 }).length, 0);
  const files = demoFleet(r, s).map((x) => x.data);
  files.push({ junk: true });
  files.push(files[0]); // дубликат не удваивает компьютер
  const sum = summarizeFleet(files);
  assert.strictEqual(sum.stats.computers, 5);
  assert.strictEqual(sum.stats.servers, 1);
  assert.strictEqual(sum.skipped, 1);
  assert.strictEqual(sum.clients[0].score, Math.min(...sum.clients.map((c) => c.score)), 'сначала худшие');
  assert.ok(sum.stats.platforms.length === 2);
  assert.ok(sum.insights.some((i) => /разные версии платформы/.test(i.text)));
  assert.ok(sum.insights.some((i) => /HDD/.test(i.text)));
  assert.ok(sum.baseCompare.length === 1 && sum.baseCompare[0].runs.length === 4);
  assert.ok(sum.commonProblems[0].computers.length >= 4);
  const html = buildFleetReport(sum, '1.3.0');
  assert.ok(html.includes('KADRY-01') && html.includes('SRV1C') && html.includes('Проблемы по частоте'));
  // engine.exportBundle
  const b2 = e.exportBundle();
  assert.strictEqual(b2.kind, '1c-doktor-export');
  assert.ok(b2.result && b2.server);
});
