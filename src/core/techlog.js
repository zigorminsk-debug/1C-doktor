'use strict';
/**
 * Разбор технологического журнала 1С:Предприятие 8.3, записанного во время замера.
 * Формат записи: «мм:сс.мммммм-длительность,СОБЫТИЕ,уровень,Свойство=Значение,…»;
 * значения могут быть в кавычках ' или " (удвоение кавычки — экранирование) и
 * содержать запятые и переводы строк. Длительность в 8.3 — в микросекундах.
 */

const RECORD_START = /^(\d{2}):(\d{2})\.(\d{4,6})-(\d+),([A-Za-z0-9_]+),(\d+)/;

/** Разбор свойств «k=v,k2='v,2',k3="v""3"» */
function parseProps(str) {
  const props = {};
  let i = 0;
  const n = str.length;
  while (i < n) {
    while (i < n && (str[i] === ',' || str[i] === ' ')) i++;
    const eq = str.indexOf('=', i);
    if (eq < 0) break;
    const key = str.slice(i, eq).trim();
    i = eq + 1;
    let val = '';
    if (str[i] === "'" || str[i] === '"') {
      const q = str[i];
      i++;
      let buf = '';
      while (i < n) {
        if (str[i] === q) {
          if (str[i + 1] === q) { buf += q; i += 2; continue; }
          i++;
          break;
        }
        buf += str[i++];
      }
      val = buf;
      while (i < n && str[i] !== ',') i++;
    } else {
      const next = str.indexOf(',', i);
      val = next < 0 ? str.slice(i) : str.slice(i, next);
      i = next < 0 ? n : next;
    }
    if (key) props[key] = props[key] === undefined ? val : props[key] + '\n' + val;
  }
  return props;
}

/** Разбор текста одного файла журнала в массив записей */
function parseTechlogText(text, fileHour) {
  const out = [];
  const lines = String(text || '').replace(/^\ufeff/, '').split(/\r?\n/);
  let cur = null;
  const flush = () => {
    if (!cur) return;
    const m = RECORD_START.exec(cur);
    if (m) {
      const rest = cur.slice(m[0].length);
      const frac = m[3].padEnd(6, '0');
      const rec = {
        min: Number(m[1]), sec: Number(m[2]), us: Number(frac),
        durationUs: Number(m[4]), event: m[5].toUpperCase(), level: Number(m[6]),
        props: parseProps(rest.replace(/^,/, '')),
      };
      if (fileHour) rec.hour = fileHour;
      out.push(rec);
    }
    cur = null;
  };
  for (const line of lines) {
    if (RECORD_START.test(line)) { flush(); cur = line; }
    else if (cur !== null) cur += '\n' + line;
  }
  flush();
  return out;
}

function shorten(s, n) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
}

/**
 * Сводка по записям журнала.
 * @param files массив { name, text } (name вида «1cv8c_1234/26120310.log»)
 */
function summarizeTechlog(files) {
  const recs = [];
  for (const f of files || []) {
    const hm = /(\d{8})\.log$/i.exec(f.name || '');
    for (const r of parseTechlogText(f.text, hm ? hm[1] : null)) {
      r.file = f.name;
      recs.push(r);
    }
  }
  const byEvent = {};
  for (const r of recs) {
    const e = byEvent[r.event] || (byEvent[r.event] = { count: 0, totalMs: 0, maxMs: 0 });
    e.count++;
    const ms = r.durationUs / 1000;
    e.totalMs += ms;
    e.maxMs = Math.max(e.maxMs, ms);
  }
  for (const k of Object.keys(byEvent)) { byEvent[k].totalMs = Math.round(byEvent[k].totalMs); byEvent[k].maxMs = Math.round(byEvent[k].maxMs); }

  const where = (r) => shorten(r.props.Context || r.props.Func || r.props.Method || r.props.MName || r.props.Module || r.props.IName || '', 160);
  const slow = (names, limit) => recs.filter((r) => names.includes(r.event))
    .sort((a, b) => b.durationUs - a.durationUs).slice(0, limit)
    .map((r) => ({ event: r.event, ms: Math.round(r.durationUs / 1000), where: where(r), sql: shorten(r.props.Sql || r.props.Sdbl || r.props.Query || '', 200), file: r.file }));

  const exc = {};
  for (const r of recs.filter((x) => x.event === 'EXCP' || x.event === 'QERR')) {
    const d = shorten(r.props.Descr || r.props.Txt || r.props.Exception || 'без описания', 220);
    exc[d] = (exc[d] || 0) + 1;
  }
  const lic = recs.filter((r) => r.event === 'LIC');
  const licText = lic.map((r) => shorten(r.props.Txt || r.props.Res || r.props.Descr || '', 200)).filter(Boolean);
  const http = recs.filter((r) => r.event === 'VRSREQUEST' || r.event === 'VRSRESPONSE');

  return {
    records: recs.length,
    files: (files || []).length,
    byEvent,
    serverCalls: { count: (byEvent.SCALL || {}).count || 0, totalMs: (byEvent.SCALL || {}).totalMs || 0 },
    dbMs: ((byEvent.DBV8DBENG || {}).totalMs || 0) + ((byEvent.SDBL || {}).totalMs || 0),
    slowCalls: slow(['SCALL', 'CALL'], 6),
    slowQueries: slow(['DBV8DBENG', 'SDBL'], 6),
    exceptions: Object.entries(exc).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([descr, count]) => ({ descr, count })),
    exceptionCount: Object.values(exc).reduce((a, b) => a + b, 0),
    license: { count: lic.length, totalMs: Math.round(lic.reduce((a, r) => a + r.durationUs, 0) / 1000), maxMs: Math.round(Math.max(0, ...lic.map((r) => r.durationUs)) / 1000), texts: [...new Set(licText)].slice(0, 5) },
    http: { count: http.length, totalMs: Math.round(http.reduce((a, r) => a + r.durationUs, 0) / 1000) },
  };
}

module.exports = { parseProps, parseTechlogText, summarizeTechlog };
