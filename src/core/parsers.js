'use strict';
/**
 * Парсеры файлов настроек 1С:Предприятие 8:
 *  - ibases.v8i (список информационных баз)
 *  - 1cestart.cfg / conf.cfg (key=value)
 *  - logcfg.xml (настройки технологического журнала)
 *  - nethasp.ini (поиск сетевых HASP-ключей)
 */

function stripBom(text) {
  if (typeof text !== 'string') return '';
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** Разбор строки соединения: File="C:\Base";Srvr="srv";Ref="buh"; */
function parseConnectString(str) {
  const res = {};
  if (!str) return res;
  let i = 0;
  const s = String(str);
  while (i < s.length) {
    while (i < s.length && (s[i] === ';' || s[i] === ' ')) i++;
    let key = '';
    while (i < s.length && s[i] !== '=' && s[i] !== ';') key += s[i++];
    key = key.trim();
    if (!key) break;
    if (s[i] !== '=') { res[key.toLowerCase()] = ''; continue; }
    i++; // '='
    let val = '';
    if (s[i] === '"') {
      i++;
      while (i < s.length) {
        if (s[i] === '"') {
          if (s[i + 1] === '"') { val += '"'; i += 2; continue; }
          i++;
          break;
        }
        val += s[i++];
      }
      while (i < s.length && s[i] !== ';') i++;
    } else {
      while (i < s.length && s[i] !== ';') val += s[i++];
      val = val.trim();
    }
    res[key.toLowerCase()] = val;
  }
  return res;
}

function normalizeId(id) {
  return String(id || '').trim().replace(/[{}]/g, '').toLowerCase();
}

/** Разбор ibases.v8i */
function parseIbases(text, source) {
  const lines = stripBom(text).split(/\r?\n/);
  const bases = [];
  let cur = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const sec = /^\[(.*)\]$/.exec(line);
    if (sec) {
      cur = { name: sec[1], props: {} };
      bases.push(cur);
      continue;
    }
    if (!cur) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const k = line.slice(0, eq).trim();
    const v = line.slice(eq + 1).trim();
    cur.props[k.toLowerCase()] = v;
  }
  return bases
    .map((b) => {
      const conn = parseConnectString(b.props.connect || '');
      const base = {
        id: normalizeId(b.props.id),
        name: b.name,
        folder: b.props.folder || '/',
        app: (b.props.app || 'Auto'),
        version: b.props.version || '',
        speed: b.props.clientconnectionspeed || '',
        wa: b.props.wa === undefined ? '' : b.props.wa,
        appArch: b.props.apparch || '',
        source: source || 'user',
        connect: b.props.connect || '',
        type: 'unknown',
      };
      if (conn.file !== undefined) {
        base.type = 'file';
        base.path = conn.file;
      } else if (conn.srvr !== undefined) {
        base.type = 'server';
        base.server = conn.srvr;
        base.ref = conn.ref || '';
      } else if (conn.ws !== undefined) {
        base.type = 'web';
        base.url = conn.ws;
      }
      return base;
    })
    // папки в дереве списка баз не содержат Connect
    .filter((b) => b.connect);
}

/** key=value, ключи могут повторяться */
function parseKeyValue(text) {
  const out = {};
  for (const raw of stripBom(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const k = line.slice(0, eq).trim().toLowerCase();
    const v = line.slice(eq + 1).trim();
    if (out[k] === undefined) out[k] = v;
    else if (Array.isArray(out[k])) out[k].push(v);
    else out[k] = [out[k], v];
  }
  return out;
}

/** Технологический журнал: есть ли активные <log> элементы и куда они пишут */
function parseLogcfg(text) {
  const t = stripBom(text)
    // убираем XML-комментарии
    .replace(/<!--[\s\S]*?-->/g, '');
  const logs = [];
  const re = /<log\b([^>]*)>/gi;
  let m;
  while ((m = re.exec(t))) {
    const attrs = m[1];
    const loc = /location\s*=\s*"([^"]*)"/i.exec(attrs);
    const hist = /history\s*=\s*"([^"]*)"/i.exec(attrs);
    logs.push({ location: loc ? loc[1] : '', history: hist ? Number(hist[1]) : null });
  }
  const dump = /<dump\b/i.test(t);
  const mem = /<mem\s*\/?>/i.test(t);
  const leaks = /<leaks\b/i.test(t);
  const plansql = /<plansql\s*\/?>/i.test(t);
  return { enabled: logs.length > 0, logs, dump, mem, leaks, plansql };
}

/** nethasp.ini: настроен ли адрес сервера ключей и отключён ли широковещательный поиск */
function parseNethasp(text) {
  const t = stripBom(text).replace(/;.*$/gm, '');
  const get = (k) => {
    const m = new RegExp('^\\s*' + k + '\\s*=\\s*(.+?)\\s*$', 'im').exec(t);
    return m ? m[1] : null;
  };
  const addr = get('NH_SERVER_ADDR');
  const broadcast = get('NH_USE_BROADCAST');
  const tcpip = get('NH_TCPIP');
  return {
    serverAddr: addr,
    broadcast: broadcast,
    tcpip: tcpip,
    broadcastDisabled: !!broadcast && /^disabled$/i.test(broadcast),
  };
}

/** Сравнение версий платформы 8.3.24.1342 */
function compareVersions(a, b) {
  const pa = String(a || '0').split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b || '0').split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

/** Подходит ли версия под маску из ibases.v8i (например "8.3" или "8.3.24") */
function versionMatches(version, mask) {
  if (!mask) return true;
  return version === mask || String(version).startsWith(mask + '.');
}

module.exports = {
  stripBom,
  parseConnectString,
  parseIbases,
  parseKeyValue,
  parseLogcfg,
  parseNethasp,
  compareVersions,
  versionMatches,
  normalizeId,
};
