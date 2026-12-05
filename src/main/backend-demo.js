'use strict';
const { demoServer } = require('./demo-server');
/**
 * Демонстрационный режим (не Windows / предпросмотр интерфейса):
 * имитирует компьютер с 1С, мониторинг и запуск клиента.
 * После применения исправлений имитированный запуск становится быстрее.
 */

const BASE_IDS = {
  buh: '6f1d2c3a-1111-4c8e-9a51-0a1b2c3d4e5f',
  zup: '7a2e3d4b-2222-4d9f-8b62-1b2c3d4e5f60',
  ut: '8b3f4e5c-3333-4ea0-9c73-2c3d4e5f6071',
};
const ORPHAN = ['9c405f6d-4444-4fb1-8d84-3d4e5f607182', 'ad51607e-5555-40c2-9e95-4e5f60718293'];

const IBASES = `\ufeff[Бухгалтерия предприятия (демо)]
Connect=File="D:\\Bases\\Buh";
ID=${BASE_IDS.buh}
OrderInList=0
Folder=/
External=0
ClientConnectionSpeed=Normal
App=Auto
WA=1
Version=8.3
[Зарплата и управление персоналом]
Connect=Srvr="srv1c";Ref="zup";
ID=${BASE_IDS.zup}
Folder=/
App=ThinClient
WA=1
Version=8.3
[Управление торговлей (сетевая папка)]
Connect=File="\\\\fileserver\\1C\\UT";
ID=${BASE_IDS.ut}
Folder=/
App=Auto
WA=1
Version=8.3
`;

const LOGCFG = `<?xml version="1.0" encoding="UTF-8"?>
<config xmlns="http://v8.1c.ru/v8/tech-log">
  <log location="C:\\TechLog" history="24">
    <event><ne property="name" value=""/></event>
    <property name="all"/>
  </log>
</config>`;

function rnd(a, b) { return a + Math.random() * (b - a); }

class DemoBackend {
  constructor(opts) {
    this.speed = (opts && opts.speed) || 1; // ускорение имитации (для тестов)
    this.name = 'demo';
    this.applied = new Set();
    this.launchState = null;
    this.cacheCleared = false;
  }

  delay(ms) { return new Promise((r) => setTimeout(r, ms / this.speed)); }

  async discover() {
    await this.delay(600);
    const techlogOn = !this.applied.has('disable_techlog');
    const hwOff = this.applied.has('set_conf');
    return {
      schema: 1, timestamp: new Date().toISOString(), computer: 'BUH-PC-07', user: 'buh', isAdmin: false, is64BitOS: true,
      paths: { appData: 'C:\\Users\\buh\\AppData\\Roaming', localAppData: 'C:\\Users\\buh\\AppData\\Local', programData: 'C:\\ProgramData', temp: 'C:\\Users\\buh\\AppData\\Local\\Temp' },
      installs: [
        { version: '8.3.24.1548', root: 'C:\\Program Files\\1cv8', path: 'C:\\Program Files\\1cv8\\8.3.24.1548', bin: 'C:\\Program Files\\1cv8\\8.3.24.1548\\bin', arch: 'x64',
          thick: 'C:\\Program Files\\1cv8\\8.3.24.1548\\bin\\1cv8.exe', thin: 'C:\\Program Files\\1cv8\\8.3.24.1548\\bin\\1cv8c.exe', server: false,
          confCfg: { path: 'C:\\Program Files\\1cv8\\8.3.24.1548\\bin\\conf\\conf.cfg', size: 40, text: hwOff ? 'ConfLocation=C:\\Program Files\\1cv8\\conf\r\nUseHwLicenses=0\r\n' : 'ConfLocation=C:\\Program Files\\1cv8\\conf\r\n' }, nethasp: null },
        { version: '8.3.18.1289', root: 'C:\\Program Files (x86)\\1cv8', path: 'C:\\Program Files (x86)\\1cv8\\8.3.18.1289', bin: 'C:\\Program Files (x86)\\1cv8\\8.3.18.1289\\bin', arch: 'x86',
          thick: 'C:\\Program Files (x86)\\1cv8\\8.3.18.1289\\bin\\1cv8.exe', thin: 'C:\\Program Files (x86)\\1cv8\\8.3.18.1289\\bin\\1cv8c.exe', server: false,
          confCfg: { path: 'C:\\Program Files (x86)\\1cv8\\8.3.18.1289\\bin\\conf\\conf.cfg', size: 40, text: hwOff ? 'UseHwLicenses=0\r\n' : '' }, nethasp: null },
      ],
      roots: [
        { path: 'C:\\Program Files\\1cv8', confCfg: null, cestartExe: 'C:\\Program Files\\1cv8\\common\\1cestart.exe' },
        { path: 'C:\\Program Files (x86)\\1cv8', confCfg: null, cestartExe: null },
      ],
      cestart: [{ path: 'C:\\Users\\buh\\AppData\\Roaming\\1C\\1CEStart\\1cestart.cfg', text: 'InstalledLocation=C:\\Program Files\\1cv8\r\n' }],
      infobaseLists: [{ path: 'C:\\Users\\buh\\AppData\\Roaming\\1C\\1CEStart\\ibases.v8i', kind: 'user', text: IBASES }],
      logcfg: techlogOn ? [{ path: 'C:\\Program Files\\1cv8\\conf\\logcfg.xml', size: 300, text: LOGCFG }] : [],
      running: [],
      services: [],
      licenses: { softwareFiles: ['C:\\ProgramData\\1C\\licenses\\20240115123456.lic'], hasplmsInstalled: false, hasplmsRunning: false },
    };
  }

  async collect(input) {
    await this.delay(1800);
    const cache = (id, gb) => ({ id, path: 'C:\\Users\\buh\\AppData\\Roaming\\1C\\1cv8\\' + id, bytes: Math.round(gb * 1024 ** 3), files: Math.round(gb * 9000), modified: new Date().toISOString() });
    const cleared = this.applied.has('clear_cache');
    const dirs = cleared ? [cache(BASE_IDS.buh, 0.18)] : [cache(BASE_IDS.buh, 1.7), cache(BASE_IDS.zup, 0.9), cache(BASE_IDS.ut, 0.4), cache(ORPHAN[0], 0.35), cache(ORPHAN[1], 0.28)];
    const total = dirs.reduce((a, x) => a + x.bytes, 0);
    const bases = (input.bases || []).map((b) => {
      if (b.type === 'file' && /^\\\\/.test(b.path)) return { id: b.id, name: b.name, type: 'file', path: b.path, exists: true, unc: true, cdSize: 2.9 * 1024 ** 3, log: { exists: true, bytes: 420 * 1024 ** 2, files: 30 }, listMs: b.full ? 180 : undefined };
      if (b.type === 'file') return { id: b.id, name: b.name, type: 'file', path: b.path, exists: true, unc: false, letter: 'D', drive: { letter: 'D', type: 'local', media: 'HDD', sizeGB: 931.5, freeGB: 402.1 }, cdSize: 6.4 * 1024 ** 3, log: { exists: true, bytes: 1.3 * 1024 ** 3, files: 120 } };
      if (b.type === 'server') return { id: b.id, name: b.name, type: 'server', host: 'srv1c', port: 1541, ref: b.ref, dnsMs: 4.2, addresses: ['192.168.1.10'], ping: { sent: 5, lost: 0, times: [1, 1, 2, 1, 1], avg: 1.2, max: 2 }, tcp: [{ ok: true, ms: 1.1 }, { ok: true, ms: 0.9 }, { ok: true, ms: 1.0 }], isLocal: false };
      return { id: b.id, name: b.name, type: b.type };
    });
    return {
      schema: 1, timestamp: new Date().toISOString(), errors: [],
      os: { caption: 'Microsoft Windows 10 Pro', version: '10.0.19045', build: '19045', arch: '64-bit', uptimeHours: 290.5, totalMemMB: 8072, freeMemMB: 2140, commitLimitMB: 12800, commitFreeMB: 4900, manufacturer: 'Dell Inc.', model: 'OptiPlex 3060', autoPagefile: true, isVirtual: false },
      pagefile: [{ name: 'C:\\pagefile.sys', allocatedMB: 4800, currentMB: 900, peakMB: 1700 }],
      cpu: { name: 'Intel(R) Core(TM) i5-8400 CPU @ 2.80GHz', sockets: 1, cores: 6, logical: 6, maxClockMHz: 2808, curClockMHz: 2808, loadPercent: 9, performancePercent: this.applied.has('power_high') ? 135 : 54 },
      disks: [
        { letter: 'C', type: 'local', fs: 'NTFS', sizeGB: 237.9, freeGB: 41.3, media: 'SSD', bus: 'NVMe', model: 'KINGSTON SA2000M8250G', health: 'Healthy' },
        { letter: 'D', type: 'local', fs: 'NTFS', sizeGB: 931.5, freeGB: 402.1, media: 'HDD', bus: 'SATA', model: 'WDC WD10EZEX', health: 'Healthy' },
      ],
      systemDrive: 'C',
      diskProbe: {
        C: { letter: 'C', read: { n: 160, med: 0.12, p90: 0.21, min: 0.07 }, write: { n: 80, med: 0.34, p90: 0.62, min: 0.2 } },
        D: { letter: 'D', read: { n: 140, med: 9.6, p90: 15.8, min: 2.1 }, write: { n: 80, med: 12.4, p90: 19.7, min: 5.3 } },
      },
      power: this.applied.has('power_high') ? { guid: '8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c', name: 'Высокая производительность', hasBattery: false } : { guid: '381b4222-f694-41f0-9685-ff5bb260df2e', name: 'Сбалансированная', hasBattery: false },
      antivirus: {
        defender: { realtime: true, serviceEnabled: true, exclusionsReadable: true, exclusionPath: this.applied.has('defender_exclusions') ? ['C:\\Program Files\\1cv8', 'C:\\Program Files (x86)\\1cv8', 'C:\\Users\\buh\\AppData\\Roaming\\1C\\1cv8', 'C:\\Users\\buh\\AppData\\Local\\1C\\1cv8', 'D:\\Bases\\Buh'] : [], exclusionProcess: this.applied.has('defender_exclusions') ? ['1cv8.exe', '1cv8c.exe', '1cv8s.exe', '1cestart.exe'] : [] },
        products: [{ name: 'Windows Defender', state: 397568, enabled: true }],
      },
      network: { adapters: [{ name: 'Ethernet', desc: 'Intel(R) Ethernet Connection I219-V', speedBps: 1e9, media: '802.3', wireless: false, virtual: false }] },
      caches: [
        { root: 'C:\\Users\\buh\\AppData\\Roaming\\1C\\1cv8', exists: true, dirs, bytes: total, files: dirs.reduce((a, x) => a + x.files, 0) },
        { root: 'C:\\Users\\buh\\AppData\\Local\\1C\\1cv8', exists: true, dirs: [], bytes: 0, files: 0 },
      ],
      temp: this.applied.has('clean_temp') ? { exists: true, bytes: 96 * 1024 ** 2, files: 1400, path: 'C:\\Users\\buh\\AppData\\Local\\Temp' } : { exists: true, bytes: 2.6 * 1024 ** 3, files: 72400, path: 'C:\\Users\\buh\\AppData\\Local\\Temp' },
      techLogDirs: (input.techLogDirs || []).map((p) => ({ path: p, exists: true, bytes: 1.9 * 1024 ** 3, files: 2400 })),
      bases,
      topMemory: [{ name: 'chrome', pid: 4120, wsMB: 1450 }, { name: 'Telegram', pid: 5120, wsMB: 410 }, { name: 'MsMpEng', pid: 3000, wsMB: 260 }],
      processCount: 212, startupItems: 14, servicesState: { wsearch: 'Running', sysmain: this.applied.has('sysmain_on') ? 'Running' : 'Stopped' }, durationMs: 1800,
      printers: { count: 5, listMs: 380, default: { name: '\\\\office-pc\\HP LaserJet 1020', network: true, offline: false, target: 'office-pc', targetPort: 445, reach: { ok: false, error: 'timeout' } } },
      proxy: { enabled: false, server: '', autoConfigUrl: '', autoDetect: true, wpad: { found: false, ms: 1900 }, winhttp: { proxy: '', direct: true } },
      time: { service: 'Running', domain: false, checks: [{ server: 'time.windows.com', ok: true, offsetMs: 1240, rttMs: 38 }] },
      netFolders: { mapped: [{ letter: 'Z', remote: '\\\\old-nas\\scan', status: 'Unavailable', server: 'old-nas', reach: { ok: false, error: 'timeout' } }], unc: (input.uncPaths || []).map((u) => ({ path: u.path, source: u.source, server: (u.path.split('\\')[2] || ''), reach: { ok: true, ms: 3.1 } })) },
      smb: { requireSigning: false, smb1Client: false, offlineFiles: { enabled: false, active: false } },
      serverVersion: input.rac ? { host: input.rac.host, port: 1545, reach: { ok: true, ms: 1.2 }, version: '8.3.24.1548' } : undefined,
      events: { days: 7, readable: true, onecCrashes: [{ time: new Date(Date.now() - 2 * 864e5).toISOString(), app: '1cv8c.exe', module: 'ig9icd64.dll', code: 'c0000005' }, { time: new Date(Date.now() - 5 * 864e5).toISOString(), app: '1cv8c.exe', module: 'ig9icd64.dll', code: 'c0000005' }], onecHangs: [], disk: [], whea: 0, unexpectedShutdowns: 0, lowMemory: 0 },
      smart: { access: false, failurePredicted: false, trimDisabled: false, disks: [{ id: '0', model: 'KINGSTON SA2000M8250G', media: 'SSD', health: 'Healthy' }, { id: '1', model: 'WDC WD10EZEX', media: 'HDD', health: 'Healthy' }] },
      memoryModules: { slots: 2, modules: [{ sizeMB: 8192, speed: 2666, configured: 2666, slot: 'DIMM1', bank: 'BANK 0' }] },
      sessions: { name: 'Console', rdp: false, users: 1, onecProcs: 0, onecWsMB: 0 },
      searchIndex: {
        service: 'Running', startType: 'Automatic',
        rules: [
          { url: 'file:///C:\\Users\\*', include: true, kind: 'DefaultRules' },
          { url: 'file:///C:\\Users\\*\\AppData\\*', include: false, kind: 'DefaultRules' },
          { url: 'file:///D:\\Bases\\', include: true, kind: 'WorkingSetRules' },
        ],
        paths: (input.indexPaths || []).map((x) => ({ path: x.path, role: x.role, exists: true, notIndexed: this.applied.has('not_indexed') }))
          .concat([{ path: 'C:\\Users\\buh\\AppData\\Local\\1C\\1cv8', role: 'cache', exists: true, notIndexed: false }]),
      },
      exploit: { ifeo: [], system: { forceRelocate: 'NOTSET', bottomUp: 'NOTSET', dep: 'NOTSET', cfg: 'NOTSET', sehop: 'NOTSET' } },
      defenderExtra: { controlledFolderAccess: 0, allowedApps: [] },
      tuning: {
        sysMain: this.applied.has('sysmain_on') ? { status: 'Running', startType: 'Automatic' } : { status: 'Stopped', startType: 'Disabled' },
        prefetcher: this.applied.has('sysmain_on') ? 3 : 0,
        lastAccess: { raw: 2147483650, systemManaged: true, disabled: false },
        tcpAutoTuning: this.applied.has('tcp_autotuning') ? 'Normal' : 'Disabled',
        powerThrottlingOff: false,
        dnsCache: { start: 2, status: 'Running' },
        writeCache: [
          { disk: 0, model: 'KINGSTON SA2000M8250G', letters: ['C'], cacheEnabled: true, powerProtected: false },
          { disk: 1, model: 'WDC WD10EZEX', letters: ['D'], cacheEnabled: true, powerProtected: false },
        ],
        vbs: { status: 0, running: [] },
        fastStartup: !this.applied.has('fast_startup_off'),
        hibernate: true,
        nics: [{ name: 'Ethernet', desc: 'Intel(R) Ethernet Connection I219-V', media: '802.3', speed: '1 Gbps',
          allowTurnOff: this.applied.has('nic_power') ? 'Disabled' : 'Enabled',
          eee: [{ keyword: '*EEE', name: 'Energy Efficient Ethernet', value: this.applied.has('nic_power') ? '0' : '1', display: this.applied.has('nic_power') ? 'Off' : 'On' }] }],
      },
    };
  }

  async server(input) {
    await this.delay(2200);
    const data = demoServer({ applied: this.applied, serverFixes: this.serverFixes || [] });
    if (input && input.rac && input.rac.host && !/^(localhost|127\.0\.0\.1|srv1c)$/i.test(input.rac.host)) {
      data.rac.host = input.rac.host;
    }
    if (input && input.dbms === false) { delete data.mssql; delete data.postgres; }
    return data;
  }

  plan() {
    // базовое время + «штрафы», снимаемые исправлениями
    let windowAt = 1800, loadMs = 4500;
    if (!this.applied.has('defender_exclusions')) { windowAt += 2600; loadMs += 3000; }
    if (!this.applied.has('set_conf')) windowAt += 3200;
    if (!this.applied.has('disable_techlog')) loadMs += 2400;
    if (!this.applied.has('power_high')) { windowAt += 700; loadMs += 1600; }
    if (!this.applied.has('clear_cache')) loadMs += 1200;
    return { windowAt: windowAt / this.speed, readyAt: (windowAt + loadMs) / this.speed };
  }

  startMonitor(onSample, onExit, opts) {
    let alive = true;
    const prevCpu = new Map();
    const tick = () => {
      if (!alive) return;
      const t = Date.now();
      const s = { t, cpu: Math.round(rnd(4, 12)), freeMemMB: 2100 + Math.round(rnd(-40, 40)), totalMemMB: 8072, diskBusy: Math.round(rnd(1, 6)), diskRead: Math.round(rnd(0, 2e5)), diskWrite: Math.round(rnd(0, 1e5)), diskQueue: 0, netRx: Math.round(rnd(2e3, 2e4)), netTx: Math.round(rnd(1e3, 8e3)), top: [], procs: [] };
      s.top.push({ name: 'chrome', pid: 4120, cpu: +rnd(0.5, 3).toFixed(1) });
      const L = this.launchState;
      if (L && !L.closed) {
        const rel = t - L.at;
        if (rel > 500 / this.speed) {
          const busy = rel < L.plan.readyAt;
          const startPhase = rel < L.plan.windowAt;
          const cpuCore = busy ? rnd(startPhase ? 45 : 60, startPhase ? 85 : 98) : rnd(0, 3);
          L.io += busy ? rnd(8e6, 25e6) : rnd(0, 2e4);
          L.ws = Math.min(L.ws + (busy ? rnd(15e6, 40e6) : 0), 620e6);
          s.cpu = Math.min(100, Math.round(s.cpu + (busy ? cpuCore / 6 + rnd(10, 25) : 0)));
          s.diskBusy = busy ? Math.round(rnd(35, 75)) : s.diskBusy;
          s.diskRead = busy ? Math.round(rnd(8e6, 30e6)) : s.diskRead;
          s.freeMemMB -= Math.round(L.ws / 1048576);
          let title = '';
          if (rel >= L.plan.windowAt) title = rel < L.plan.windowAt + 1200 / this.speed ? '1С:Предприятие' : 'Бухгалтерия предприятия, редакция 3.0 / Демо';
          s.procs.push({ pid: L.pid, name: '1cv8c', cpu: +(cpuCore / 6).toFixed(1), cpuCore: +cpuCore.toFixed(1), ws: Math.round(L.ws), priv: Math.round(L.ws * 0.8), hwnd: rel >= L.plan.windowAt ? 133742 : 0, title, resp: true, threads: 38, handles: 900, started: L.at + 450 / this.speed, ioRead: Math.round(L.io), ioWrite: Math.round(L.io * 0.05), parent: 1 });
          if (busy && !this.applied.has('defender_exclusions')) s.top.unshift({ name: 'MsMpEng', pid: 3000, cpu: +rnd(14, 28).toFixed(1) });
          s.perf = 'wmi';
          s.cpuPerf = this.applied.has('power_high') ? Math.round(rnd(128, 140)) : Math.round(rnd(50, 60));
          if (rel >= L.plan.windowAt) {
            const hung = !this.applied.has('set_conf') && rel > L.plan.windowAt + 1500 / this.speed && rel < L.plan.windowAt + 4800 / this.speed;
            s.wins = [{ pid: L.pid, hwnd: 133742, hung, owned: false, title }];
          } else if (rel > 900 / this.speed) {
            s.wins = [{ pid: L.pid, hwnd: 133700, hung: false, owned: false, title: '' }];
          }
          s.conns = [];
          if (!this.applied.has('set_conf') && rel > 800 / this.speed && rel < 4200 / this.speed) s.conns.push({ pid: L.pid, ra: '192.168.1.50', rp: 475, st: 'SynSent' });
          if (rel > 1500 / this.speed) s.conns.push({ pid: L.pid, ra: '192.168.1.10', rp: 445, st: 'Established' });
          if (busy) s.top.unshift({ name: '1cv8c', pid: L.pid, cpu: +(cpuCore / 6).toFixed(1) });
        }
      }
      prevCpu.set(t, s.cpu);
      onSample(s);
    };
    const timer = setInterval(tick, ((opts && opts.intervalMs) || 1000) / this.speed);
    setTimeout(tick, 400 / this.speed);
    return { pid: 99999, stop() { alive = false; clearInterval(timer); } };
  }

  async launch(cmd) {
    const plan = this.plan();
    if (this.warm) { plan.windowAt *= 0.7; plan.readyAt *= 0.75; }
    if (cmd && /\/ClearCache/.test(cmd.args || '')) plan.readyAt += 6500 / this.speed;
    this.launchState = { at: Date.now(), pid: 10000 + Math.floor(Math.random() * 5000), plan, io: 0, ws: 30e6, closed: false };
    return { pid: this.launchState.pid };
  }

  async closeWindow() {
    if (this.launchState) { this.launchState.closed = true; this.warm = true; }
  }

  async kill() { return this.closeWindow(); }

  techlogDir(id) { return 'C:\\Users\\buh\\AppData\\Local\\Temp\\1C-Doktor-techlog\\' + id; }

  async readTechlog() {
    const lic = this.applied.has('set_conf') ? 120000 : 4200000;
    const lines = [
      `05:01.100001-${lic},LIC,2,process=1cv8c,Txt='Поиск лицензии: аппаратный ключ HASP не обнаружен; получена программная лицензия'`,
      '05:02.200001-3100000,SCALL,1,process=1cv8c,Context=\'Общий модуль ОбщегоНазначенияВызовСервера.ПараметрыРаботыКлиентаПриЗапуске\',MName=ПараметрыРаботыКлиента',
      '05:03.400001-1900000,SCALL,1,process=1cv8c,Context=\'Форма Обработка.НачальнаяСтраница.ПриСозданииНаСервере\'',
      '05:03.900001-640000,SCALL,1,process=1cv8c,Context=\'ОбновлениеИнформационнойБазыВызовСервера.ВыполнитьОбновление\'',
      "05:04.000001-0,EXCP,1,process=1cv8c,Descr='Ошибка при вызове метода контекста (Выполнить): Не удалось подключиться к сервису Интернет-поддержки'",
      "05:04.100001-0,EXCP,1,process=1cv8c,Descr='Ошибка при вызове метода контекста (Выполнить): Не удалось подключиться к сервису Интернет-поддержки'",
      '05:04.500001-2400000,DBV8DBENG,4,process=1cv8c,Sql="SELECT ... FROM _Document123 ORDER BY _Date_Time DESC",Context=\'Форма Документ.РеализацияТоваровУслуг.ФормаСписка\'',
    ];
    return [{ name: '1cv8c_12345/26120310.log', text: '\ufeff' + lines.join('\r\n') }];
  }

  async removeDir() {}

  async fix(items, elevated) {
    await this.delay(elevated ? 1500 : 700);
    return items.map((i) => {
      if (i.action === 'restore') {
        for (const st of (i.params && i.params.steps) || []) if (st.demo) this.applied.delete(st.demo);
        return { id: i.id, action: i.action, ok: true, result: { message: 'demo restore' } };
      }
      this.applied.add(i.action);
      if (i.action === 'mssql_config') { this.serverFixes = this.serverFixes || []; this.serverFixes.push(i.params || {}); }
      if (i.action === 'clear_cache') this.cacheCleared = true;
      const result = { message: 'demo' };
      if (DEMO_UNDO[i.action]) result.undo = DEMO_UNDO[i.action](i.params || {}).map((st) => Object.assign(st, { demo: i.action }));
      if (DEMO_REBOOT.has(i.action)) result.reboot = true;
      return { id: i.id, action: i.action, ok: true, result };
    });
  }
}

// действия, которые в настоящем fix.ps1 возвращают шаги отката
// (те же виды шагов, что в fix.ps1; поле demo — какое действие отменить в имитации)
const DEMO_UNDO = {
  power_high: () => [{ kind: 'powerplan', guid: '381b4222-f694-41f0-9685-ff5bb260df2e' }],
  defender_exclusions: (p) => [{ kind: 'defender', paths: p.paths || [], processes: p.processes || [] }],
  sysmain_on: () => [{ kind: 'service', name: 'SysMain', startType: 'Disabled', running: false }, { kind: 'reg', id: 'prefetcher', value: 0 }],
  tcp_autotuning: () => [{ kind: 'tcp', level: 'disabled' }],
  ntfs_lastaccess: () => [{ kind: 'lastaccess', value: 2 }],
  power_throttling_off: () => [{ kind: 'reg', id: 'powerThrottling', value: null }],
  dnscache_on: () => [{ kind: 'reg', id: 'dnscache', value: 4 }],
  fast_startup_off: () => [{ kind: 'reg', id: 'hiberboot', value: 1 }],
  nic_power: (p) => (p.adapters || []).flatMap((a) => [{ kind: 'nic_turnoff', adapter: a, state: 'Enabled' }, { kind: 'nic_prop', adapter: a, keyword: '*EEE', value: '1' }]),
};
const DEMO_REBOOT = new Set(['ntfs_lastaccess', 'power_throttling_off']);

module.exports = { DemoBackend };
