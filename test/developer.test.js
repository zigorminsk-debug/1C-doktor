'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('О программе: блок разработчика с кликабельными контактами csl.by', () => {
  const html = read('src/renderer/index.html');
  const i = html.indexOf('id="devCard"');
  assert.ok(i > 0, 'блок разработчика есть');
  const card = html.slice(i, html.indexOf('</section>', i));
  for (const href of ['tel:+375293371412', 'mailto:info@csl.by', 'https://csl.by', 'https://csl.by/services/administration/', 'https://yandex.by/maps/']) {
    assert.ok(card.includes(`href="${href}`), 'ссылка ' + href);
  }
  assert.match(card, /ООО «Компьютерная безопасность»/);
  assert.match(card, /ООО «КБ Траст»/);
  assert.ok(!/ГК|Группа компаний/i.test(card), 'без «ГК»');
  assert.match(card, /Фабрициуса, 9/);
  assert.match(card, /337-14-12/);
  // все контакты — ссылки
  for (const text of ['+375 29 337-14-12', 'info@csl.by', 'csl.by', 'ул. Фабрициуса, 9']) {
    const at = card.indexOf(text);
    const open = card.lastIndexOf('<a ', at);
    const close = card.lastIndexOf('</a>', at);
    assert.ok(open > close, `«${text}» внутри ссылки`);
  }
});

test('ссылки открываются через api.openExternal; main разрешает только http(s), mailto, tel', () => {
  const app = read('src/renderer/app.js');
  assert.match(app, /closest\('a\[href\]'\)/);
  assert.match(app, /api\.openExternal\(href\)/);
  const main = read('src/main/main.js');
  const m = /function openExternalSafe[\s\S]*?\n}/.exec(main);
  assert.ok(m, 'openExternalSafe');
  const re = /\/\^\(https\?:\\\/\\\/\|mailto:\|tel:\)\/i/;
  assert.match(m[0], re);
  const allowed = new RegExp('^(https?:\\/\\/|mailto:|tel:)', 'i');
  for (const ok of ['https://csl.by', 'mailto:info@csl.by', 'tel:+375293371412']) assert.ok(allowed.test(ok));
  for (const bad of ['file:///C:/Windows/System32/calc.exe', 'javascript:alert(1)', 'ms-settings:', 'smb://x']) assert.ok(!allowed.test(bad));
  assert.ok(!/if \(\/\^https\?:\/i\.test\(url\)\) shell\.openExternal/.test(main), 'старые проверки заменены');
});

test('отчёты содержат подвал с контактами разработчика', () => {
  const { buildReport } = require('../src/core/report');
  const html = buildReport({ id: 'x', finishedAt: Date.now(), discover: {}, collect: {}, context: {}, analysis: { score: 90, grade: 'good', findings: [], params: [], categories: {}, counts: {} } }, '1.4.0');
  assert.match(html, /href="tel:\+375293371412"/);
  assert.match(html, /href="mailto:info@csl\.by"/);
  assert.match(html, /href="https:\/\/csl\.by"/);
});

test('package.json: автор — разработчик (издатель в «Программы и компоненты»)', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.strictEqual(pkg.author.email, 'info@csl.by');
  assert.strictEqual(pkg.author.url, 'https://csl.by');
  assert.match(pkg.build.copyright, /csl\.by/);
});
