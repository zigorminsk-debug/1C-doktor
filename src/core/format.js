'use strict';

function fmtBytes(b) {
  b = Number(b) || 0;
  const u = ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'];
  let i = 0;
  while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
  return (i === 0 ? b : b.toFixed(b >= 100 ? 0 : 1).replace('.', ',')) + ' ' + u[i];
}

function fmtMs(ms) {
  if (ms === null || ms === undefined || isNaN(ms)) return '—';
  if (ms < 1000) return Math.round(ms) + ' мс';
  const s = ms / 1000;
  if (s < 60) return s.toFixed(1).replace('.', ',') + ' с';
  const m = Math.floor(s / 60);
  return m + ' мин ' + Math.round(s - m * 60) + ' с';
}

function fmtMB(mb) {
  mb = Number(mb) || 0;
  return mb >= 1024 ? (mb / 1024).toFixed(1).replace('.', ',') + ' ГБ' : Math.round(mb) + ' МБ';
}

/** Контакты разработчика (для подвала HTML-отчётов) */
const DEVELOPER = {
  name: 'ООО «Компьютерная безопасность» и ООО «КБ Траст»',
  site: 'https://csl.by', phone: '+375 29 337-14-12', tel: '+375293371412', email: 'info@csl.by',
  address: 'г. Минск, ул. Фабрициуса, 9',
};
function developerFooterHtml() {
  const d = DEVELOPER;
  return `<p class="muted" style="margin-top:28px;padding-top:10px;border-top:1px solid rgba(128,128,128,.35);font-size:12px">Отчёт подготовлен программой 1С-Доктор · разработчик: ${d.name} · `
    + `<a href="${d.site}">csl.by</a> · <a href="tel:${d.tel}">${d.phone}</a> · <a href="mailto:${d.email}">${d.email}</a> · ${d.address}</p>`;
}

module.exports = { fmtBytes, fmtMs, fmtMB, DEVELOPER, developerFooterHtml };
