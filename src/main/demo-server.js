'use strict';
/** Демонстрационные данные режима «Сервер 1С» (сервер 1С + MS SQL на одном компьютере) */

const CL = 'b1f6a7c2-6d3e-4c11-9a0e-3f2b7c9d1e01';
const IB = {
  buh: '0e3c2d1a-5a6b-4c7d-8e9f-0a1b2c3d4e01',
  zup: '1f4d3e2b-6b7c-4d8e-9fa0-1b2c3d4e5f02',
  ut: '2a5e4f3c-7c8d-4e9f-a0b1-2c3d4e5f6a03',
};

function rec(obj) { return Object.entries(obj).map(([k, v]) => `${k.padEnd(30)} : ${v}`).join('\r\n'); }
function list(arr) { return arr.map(rec).join('\r\n\r\n') + '\r\n'; }

function demoServer(state) {
  const st = state || {};
  const fixed = (key) => (st.serverFixes || []).some((p) => key(p));
  const maxMem = fixed((p) => p.name === 'max server memory (MB)') ? 22528 : 2147483647;
  const maxdop = fixed((p) => p.name === 'max degree of parallelism') ? 1 : 0;
  const noShrink = fixed((p) => p.option === 'AUTO_SHRINK');
  const highPerf = st.applied && st.applied.has('power_high');
  const excl = st.applied && st.applied.has('defender_exclusions');
  const now = Date.now();
  const iso = (msAgo) => new Date(now - msAgo).toISOString();
  const racTime = (msAgo) => new Date(now - msAgo).toISOString().slice(0, 19);

  const procs = [
    { pid: 4412, port: 1560, mem: 5_620_000, conn: 41, perf: 132, call: 0.214, db: 0.131, lock: 0.012, srv: 0.071, excess: 0, started: 3 * 864e5 },
    { pid: 5120, port: 1561, mem: 3_910_000, conn: 37, perf: 118, call: 0.236, db: 0.152, lock: 0.015, srv: 0.069, excess: 0, started: 3 * 864e5 },
    { pid: 6684, port: 1562, mem: 7_350_000, conn: 29, perf: 54, call: 0.298, db: 0.201, lock: 0.019, srv: 0.078, excess: 140, started: 9 * 864e5 },
  ];
  const users = ['Иванова О.', 'Петров С.', 'Сидорова А.', 'Козлов Д.', 'Морозова Е.', 'Волков И.', 'Никитина Т.', 'Фёдоров П.', 'Орлова Н.', 'Белов К.'];
  const sessions = [];
  let sid = 1;
  for (let i = 0; i < 46; i++) {
    const ib = i % 3 === 0 ? IB.zup : i % 4 === 0 ? IB.ut : IB.buh;
    const bg = i % 11 === 5;
    const long = i === 7 || i === 19;
    sessions.push({
      session: `5c${String(i).padStart(6, '0')}-0000-4000-8000-00000000${String(i).padStart(4, '0')}`,
      'session-id': sid++,
      infobase: ib,
      process: procs[i % 3].pid,
      'user-name': bg ? 'DefUser' : users[i % users.length],
      host: bg ? 'srv1c' : `PC-${String(10 + (i % 23)).padStart(3, '0')}`,
      'app-id': bg ? 'BackgroundJob' : i % 9 === 0 ? 'Designer' : i % 6 === 0 ? 'WebClient' : '1CV8C',
      'started-at': racTime((i + 1) * 1800e3),
      'last-active-at': racTime(i * 9e3),
      hibernate: i % 13 === 3 ? 'yes' : 'no',
      'blocked-by-dbms': i === 19 ? 1 : 0,
      'blocked-by-ls': i === 23 ? 1 : 0,
      'duration-current': long ? (i === 7 ? 184300 : 72100) : i % 5 === 0 ? 1200 : 0,
      'duration-current-dbms': long ? (i === 7 ? 151200 : 6900) : 0,
      'memory-current': 1048576,
    });
  }

  return {
    schema: 1, timestamp: new Date(now).toISOString(), computer: 'SRV1C', errors: [], durationMs: 6200,
    machine: { caption: 'Microsoft Windows Server 2019 Standard', totalMemMB: 32768, freeMemMB: maxMem < 2147483647 ? 5400 : 1720, cpu: 'Intel(R) Xeon(R) Silver 4210R CPU @ 2.40GHz', cores: 10, logical: 20, isVirtual: true, hypervisor: 'vmware',
      powerGuid: highPerf ? '8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c' : '381b4222-f694-41f0-9685-ff5bb260df2e' },
    vm: { isVirtual: true, hypervisor: 'vmware', manufacturer: 'VMware, Inc.', model: 'VMware7,1', controllers: ['LSI Adapter, SAS 3000 series, 8-port with 1068'], drivers: ['vmxnet3ndis6', 'vmmemctl'], services: { VMTools: 'Running' }, vmwareMem: { MemoryBalloonedinMB: 0, MemoryLimitinMB: 4294967295 } },
    // замер: C: и D: — хранилище на SSD, E: — на HDD (VMware все виртуальные диски показывает как HDD)
    diskProbe: {
      C: { letter: 'C', read: { n: 160, med: 0.41, p90: 0.9, min: 0.2 }, write: { n: 80, med: 0.8, p90: 1.6, min: 0.4 } },
      D: { letter: 'D', read: { n: 160, med: 0.35, p90: 0.7, min: 0.18 }, write: { n: 80, med: 0.72, p90: 1.4, min: 0.3 } },
      E: { letter: 'E', read: { n: 120, med: 11.8, p90: 24.5, min: 3.1 }, write: { n: 80, med: 14.2, p90: 28.9, min: 6.4 } },
    },
    services: [
      { kind: 'ragent', name: '1C:Enterprise 8.3 Server Agent (x86-64)', display: 'Агент сервера 1С:Предприятия 8.3 (x86-64)', state: 'Running', startMode: 'Auto', account: '.\\USR1CV8', pid: 2210,
        path: '"C:\\Program Files\\1cv8\\8.3.24.1548\\bin\\ragent.exe" -debug -srvc -agent -regport 1541 -port 1540 -range 1560:1591 -d "C:\\Program Files\\1cv8\\srvinfo"',
        exe: 'C:\\Program Files\\1cv8\\8.3.24.1548\\bin\\ragent.exe', debug: true, port: 1540, regport: 1541, range: '1560:1591', srvinfo: 'C:\\Program Files\\1cv8\\srvinfo', version: '8.3.24.1548' },
      { kind: 'ras', name: '1C:Enterprise 8.3 Remote Server', display: 'Сервер администрирования 1С', state: 'Running', startMode: 'Auto', account: '.\\USR1CV8', port: 1545 },
      { kind: 'mssql', name: 'MSSQLSERVER', display: 'SQL Server (MSSQLSERVER)', state: 'Running', startMode: 'Auto', account: 'NT Service\\MSSQLSERVER' },
    ],
    srvinfo: [{ path: 'C:\\Program Files\\1cv8\\srvinfo', agent: '1C:Enterprise 8.3 Server Agent (x86-64)', drive: { letter: 'C', media: 'HDD', bus: 'SAS', model: 'VMware Virtual disk', freeGB: 38.4 },
      clusters: [{ name: 'reg_1541', snccntx: 3.4 * 1024 ** 3, snccntxDirs: 3, infobases: 3, lstBytes: 18400 }] }],
    processes: [
      { name: 'ragent', pid: 2210, ws: 38e6, priv: 30e6 },
      { name: 'rmngr', pid: 2290, ws: 410e6, priv: 380e6 },
      ...procs.map((p) => ({ name: 'rphost', pid: p.pid, ws: p.mem * 1024, priv: p.mem * 1024 })),
      { name: 'ras', pid: 2400, ws: 22e6, priv: 18e6 },
      { name: 'sqlservr', pid: 1880, ws: maxMem < 2147483647 ? 21.4 * 1024 ** 3 : 14.9 * 1024 ** 3, priv: 400e6 },
    ],
    defender: { realtime: true, paths: excl ? ['C:\\Program Files\\1cv8\\srvinfo', 'D:\\SQLData', 'E:\\SQLLog'] : [], processes: excl ? ['ragent.exe', 'rmngr.exe', 'rphost.exe', 'ras.exe', 'sqlservr.exe'] : [] },
    rac: {
      host: 'localhost', port: 1545, reach: { ok: true, ms: 0.4 }, exe: 'C:\\Program Files\\1cv8\\8.3.24.1548\\bin\\rac.exe', agentVersion: '8.3.24.1548',
      clusterList: list([{ cluster: CL, host: 'srv1c', port: 1541, name: '"Локальный кластер"', 'expiration-timeout': 60, 'lifetime-limit': 0, 'max-memory-size': 0, 'max-memory-time-limit': 0,
        'security-level': 0, 'session-fault-tolerance-level': 0, 'load-balancing-mode': 'performance', 'errors-count-threshold': 0, 'kill-problem-processes': 0, 'kill-by-memory-with-dump': 'no' }]),
      clusters: [{
        id: CL,
        servers: { ok: true, out: list([{ server: 'aa11bb22-0000-4000-8000-000000000001', 'agent-host': 'srv1c', 'agent-port': 1540, 'port-range': '1560:1591', name: '"Центральный сервер"', using: 'main',
          'dedicate-managers': 'none', 'infobases-limit': 8, 'memory-limit': 0, 'connections-limit': 128, 'safe-working-processes-memory-limit': 0, 'safe-call-memory-limit': 0, 'cluster-port': 1541, 'main-port': 1541, 'critical-total-memory': 0 }]) },
        processes: { ok: true, out: list(procs.map((p) => ({ process: `cc${p.pid}-0000-4000-8000-000000000000`, host: 'srv1c', port: p.port, pid: p.pid, 'turned-on': 'yes', running: 'yes',
          'started-at': racTime(p.started), use: 'used', 'available-perfomance': p.perf, capacity: 1000, connections: p.conn, 'memory-size': p.mem, 'memory-excess-time': p.excess,
          'selection-size': 61200, 'avg-back-call-time': 0, 'avg-call-time': p.call, 'avg-db-call-time': p.db, 'avg-lock-call-time': p.lock, 'avg-server-call-time': p.srv, 'avg-threads': 1.8, reserve: 'no' }))) },
        infobases: { ok: true, out: list([{ infobase: IB.buh, name: 'buh_main', descr: '"Бухгалтерия предприятия"' }, { infobase: IB.zup, name: 'zup', descr: '"Зарплата и управление персоналом"' }, { infobase: IB.ut, name: 'ut11', descr: '"Управление торговлей"' }]) },
        sessions: { ok: true, out: list(sessions) },
        connections: { ok: true, out: '' },
        locks: { ok: true, out: list(Array.from({ length: 17 }, (_, i) => ({ connection: '00000000-0000-0000-0000-000000000000', session: sessions[i].session, object: `"${i}"`, locked: racTime(i * 1000), descr: '"Разделяемая"' }))) },
      }],
    },
    mssql: [{
      instance: '.', service: 'MSSQLSERVER', account: 'NT Service\\MSSQLSERVER',
      version: { v: '15.0.4365.2', e: 'Standard Edition (64-bit)', l: 'RTM' },
      config: { 'max server memory (MB)': maxMem, 'min server memory (MB)': 0, 'max degree of parallelism': maxdop, 'cost threshold for parallelism': 5, 'optimize for ad hoc workloads': 0 },
      tempdbFiles: 1, ple: maxMem < 2147483647 ? 2140 : 212, ifi: 'N', memModel: 'CONVENTIONAL',
      databases: [
        { name: 'buh_main', recovery: 'FULL', autoShrink: !noShrink, autoClose: false, autoStats: true, rcsi: false, compat: 150, logWait: 'LOG_BACKUP', dataMB: 48210, logMB: 61340,
          dataFile: 'D:\\SQLData\\buh_main.mdf', logFile: 'E:\\SQLLog\\buh_main_log.ldf', logPercentGrowth: 1, lastFull: iso(864e5 * 0.6), lastLog: null,
          dataDrive: { letter: 'D', media: 'HDD', bus: 'SAS', model: 'VMware Virtual disk', freeGB: 210 }, logDrive: { letter: 'E', media: 'HDD', bus: 'SAS', model: 'VMware Virtual disk', freeGB: 95 } },
        { name: 'zup', recovery: 'SIMPLE', autoShrink: false, autoClose: false, autoStats: true, rcsi: false, compat: 150, logWait: 'NOTHING', dataMB: 9820, logMB: 512,
          dataFile: 'D:\\SQLData\\zup.mdf', logFile: 'E:\\SQLLog\\zup_log.ldf', logPercentGrowth: 0, lastFull: iso(864e5 * 0.6), lastLog: null,
          dataDrive: { letter: 'D', media: 'HDD', bus: 'SAS', model: 'VMware Virtual disk', freeGB: 210 }, logDrive: { letter: 'E', media: 'HDD', bus: 'SAS', model: 'VMware Virtual disk', freeGB: 95 } },
        { name: 'ut11', recovery: 'SIMPLE', autoShrink: false, autoClose: false, autoStats: true, rcsi: false, compat: 150, logWait: 'NOTHING', dataMB: 21300, logMB: 2048,
          dataFile: 'D:\\SQLData\\ut11.mdf', logFile: 'E:\\SQLLog\\ut11_log.ldf', logPercentGrowth: 0, lastFull: iso(864e5 * 12), lastLog: null,
          dataDrive: { letter: 'D', media: 'HDD', bus: 'SAS', model: 'VMware Virtual disk', freeGB: 210 }, logDrive: { letter: 'E', media: 'HDD', bus: 'SAS', model: 'VMware Virtual disk', freeGB: 95 } },
      ],
    }],
    postgres: [],
  };
}

module.exports = { demoServer };

/**
 * Демонстрационный набор выгрузок для сводного отчёта: из одного результата проверки
 * делаются «компьютеры» с разным железом, временем запуска и набором проблем.
 */
function demoFleet(result, server) {
  if (!result) return [];
  const clone = (x) => JSON.parse(JSON.stringify(x));
  const pcs = [
    { name: 'BUH-PC-07', ram: 8072, disk: 'HDD', bus: 'SATA', cpu: 'Intel(R) Core(TM) i5-8400 CPU @ 2.80GHz', ms: 41200, drop: [] },
    { name: 'BUH-PC-02', ram: 16310, disk: 'SSD', bus: 'NVMe', cpu: 'Intel(R) Core(TM) i5-12400', ms: 9800, drop: ['disk.', 'system.ram', 'cache.'] },
    { name: 'KADRY-01', ram: 4012, disk: 'HDD', bus: 'SATA', cpu: 'Intel(R) Pentium(R) G4560 CPU @ 3.50GHz', ms: 58600, drop: ['license.'], ver: '8.3.22.2208' },
    { name: 'SKLAD-03', ram: 8072, disk: 'SSD', bus: 'SATA', cpu: 'AMD Ryzen 3 3200G', ms: 17400, drop: ['disk.', 'net.'] },
    { name: 'DIR-NB', ram: 16310, disk: 'SSD', bus: 'NVMe', cpu: 'Intel(R) Core(TM) i7-1165G7', ms: null, drop: ['disk.', 'cache.', 'system.', 'av.'] },
  ];
  const out = pcs.map((pc, i) => {
    const r = clone(result);
    r.id = `demo-${i}`;
    r.finishedAt = Date.now() - i * 3600e3 * 5;
    r.discover = Object.assign({}, r.discover, { computer: pc.name });
    r.collect = r.collect || {};
    r.collect.os = Object.assign({}, r.collect.os, { totalMemMB: pc.ram, freeMemMB: Math.round(pc.ram * 0.3) });
    r.collect.cpu = Object.assign({}, r.collect.cpu, { name: pc.cpu });
    r.collect.disks = [{ letter: 'C', type: 'local', media: pc.disk, bus: pc.bus, sizeGB: 237, freeGB: 60 }];
    r.collect.systemDrive = 'C';
    r.context = r.context || {};
    if (!r.context.base) r.context.base = { key: 'demo-buh', name: 'Бухгалтерия предприятия', type: 'server' };
    if (!r.context.install) r.context.install = { version: '8.3.24.1548', arch: 'x86_64' };
    if (!r.context.client) r.context.client = 'thin';
    if (pc.ver && r.context && r.context.install) r.context.install = Object.assign({}, r.context.install, { version: pc.ver });
    if (pc.ms === null) { r.measurement = null; r.mode = 'check'; } else {
      r.mode = 'launch';
      r.measurement = Object.assign({}, r.measurement || {}, { cleanMs: pc.ms, firstWindowMs: Math.round(pc.ms * 0.3), series: [] });
    }
    const a = r.analysis;
    a.findings = a.findings.filter((f) => !pc.drop.some((p) => String(f.id).startsWith(p)));
    let score = 100;
    const pen = { critical: 0.12, warning: 0.05, info: 0.015, ok: 0 };
    for (const f of a.findings) score *= 1 - (pen[f.severity] || 0);
    if (pc.ms) score *= Math.max(0.6, 1 - Math.max(0, pc.ms / 1000 - 10) * 0.012);
    a.score = Math.round(score);
    a.grade = a.score >= 85 ? 'Отлично' : a.score >= 70 ? 'Хорошо' : a.score >= 50 ? 'Средне' : 'Плохо';
    a.counts = { critical: 0, warning: 0, info: 0, ok: 0 };
    for (const f of a.findings) a.counts[f.severity]++;
    return { name: `1C-Doktor-${pc.name}.json`, data: { kind: '1c-doktor-export', version: 1, computer: pc.name, exportedAt: r.finishedAt, result: r, server: null } };
  });
  if (server) out.push({ name: '1C-Doktor-server-SRV1C.json', data: clone(server) });
  return out;
}

module.exports.demoFleet = demoFleet;
