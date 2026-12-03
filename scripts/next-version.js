'use strict';
/**
 * Вычисляет номер следующего выпуска.
 *  - берётся последний тег вида vX.Y.Z и увеличивается последняя цифра (патч);
 *  - если в package.json указана версия больше последнего тега (ручное повышение
 *    мажорной/минорной версии), используется она.
 *
 *   node scripts/next-version.js            -> печатает версию (например 1.0.1)
 *   git tag | node scripts/next-version.js --stdin
 */
const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

function parse(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(v).trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function cmp(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

function nextVersion(tags, pkgVersion) {
  const parsed = tags.map(parse).filter(Boolean).sort(cmp);
  const pkg = parse(pkgVersion) || [1, 0, 0];
  if (!parsed.length) return pkg.join('.');
  const last = parsed[parsed.length - 1];
  if (cmp(pkg, last) > 0) return pkg.join('.');
  return [last[0], last[1], last[2] + 1].join('.');
}

if (require.main === module) {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  let tags;
  if (process.argv.includes('--stdin')) tags = fs.readFileSync(0, 'utf8').split(/\r?\n/);
  else tags = execSync('git tag --list "v*"', { encoding: 'utf8' }).split(/\r?\n/);
  process.stdout.write(nextVersion(tags, pkg.version) + '\n');
}

module.exports = { nextVersion };
