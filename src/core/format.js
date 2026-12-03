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

module.exports = { fmtBytes, fmtMs, fmtMB };
