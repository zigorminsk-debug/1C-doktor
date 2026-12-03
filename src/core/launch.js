'use strict';
const { compareVersions, versionMatches } = require('./parsers');

/** Экранирование значения параметра командной строки 1С: кавычки удваиваются */
function q(v) {
  return '"' + String(v).replace(/"/g, '""') + '"';
}

/** Выбор платформы для базы: маска версии из списка баз + разрядность, иначе самая новая x64 */
function pickInstall(installs, base, preferArch) {
  const list = (installs || []).slice().sort((a, b) => compareVersions(b.version, a.version));
  if (!list.length) return null;
  const mask = base && base.version;
  let cands = list.filter((i) => versionMatches(i.version, mask));
  if (!cands.length) cands = list;
  let arch = preferArch;
  if (!arch && base && base.appArch) arch = /86_64|x64/i.test(base.appArch) ? 'x64' : /x86/i.test(base.appArch) ? 'x86' : null;
  if (arch) {
    const byArch = cands.filter((i) => i.arch === arch);
    if (byArch.length) cands = byArch;
  } else {
    const x64 = cands.filter((i) => i.arch === 'x64');
    if (x64.length) cands = x64;
  }
  return cands[0];
}

/** Тип клиента по умолчанию для базы */
function defaultClient(base, install) {
  if (base && base.type === 'web') return 'thin';
  const app = String((base && base.app) || '').toLowerCase();
  if (app === 'thickclient') return install && install.thick ? 'thick' : 'thin';
  if (app === 'thinclient') return 'thin';
  if (install && !install.thin && install.thick) return 'thick';
  return 'thin';
}

/**
 * Формирует команду запуска клиента 1С в режиме ENTERPRISE.
 * Возвращает { exe, args } где args — готовая строка (передаётся verbatim).
 */
function buildLaunch({ install, base, client, user, password, extraArgs }) {
  if (!install) throw new Error('Не выбрана платформа 1С');
  if (!base) throw new Error('Не выбрана информационная база');
  let exe = client === 'thick' ? install.thick : install.thin;
  if (!exe) exe = install.thin || install.thick;
  if (!exe) throw new Error('В выбранной платформе нет исполняемых файлов клиента');
  if (base.type === 'web' && /1cv8\.exe$/i.test(exe)) {
    if (!install.thin) throw new Error('Для веб-базы нужен тонкий клиент');
    exe = install.thin;
  }
  const parts = ['ENTERPRISE'];
  if (base.type === 'file') parts.push('/F' + q(base.path));
  else if (base.type === 'server') parts.push('/S' + q(base.server + '\\' + base.ref));
  else if (base.type === 'web') parts.push('/WS' + q(base.url));
  else throw new Error('Неизвестный тип информационной базы');
  if (user) {
    parts.push('/N' + q(user));
    parts.push('/P' + q(password || ''));
    parts.push('/DisableStartupDialogs');
  }
  parts.push('/DisableStartupMessages');
  if (extraArgs) parts.push(String(extraArgs));
  return { exe, args: parts.join(' '), display: parts.map((p) => (/^\/P"/.test(p) ? '/P"***"' : p)).join(' ') };
}

module.exports = { buildLaunch, pickInstall, defaultClient, quoteArg: q };
