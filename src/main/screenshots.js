'use strict';
/**
 * Автоматическая съёмка скриншотов интерфейса для README (демо-режим).
 * Запуск: DOKTOR_SCREENSHOTS=docs/screenshots electron .
 */
const fs = require('fs');
const path = require('path');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function run(win, dir) {
  fs.mkdirSync(dir, { recursive: true });
  const js = (code) => win.webContents.executeJavaScript(code, true);
  const waitFor = async (cond, timeoutMs = 120000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if (await js(`!!(${cond})`)) return;
      await sleep(250);
    }
    throw new Error('timeout: ' + cond);
  };
  const shot = async (name) => {
    await js(`document.getElementById('envBadge').classList.add('hidden'); document.querySelector('.main').scrollTop = document.querySelector('.main').scrollTop; true`);
    await sleep(700);
    const img = await win.webContents.capturePage();
    fs.writeFileSync(path.join(dir, name + '.png'), img.toPNG());
    console.log('saved', name);
  };
  const click = (sel) => js(`document.querySelector(${JSON.stringify(sel)}).click(); true`);
  const scrollTo = (sel) => js(`(function(){const m=document.querySelector('.main');const el=document.querySelector(${JSON.stringify(sel)});m.scrollTop = el ? el.offsetTop - 20 : 0;return true;})()`);

  // 1. Главный экран
  await waitFor(`!document.getElementById('startBtn').disabled`);
  await js(`document.getElementById('user').value = 'Бухгалтер'; document.getElementById('closeAfter').checked = true; true`);
  await shot('01-home');

  // 2. Мониторинг во время запуска 1С
  await click('#startBtn');
  await waitFor(`document.querySelectorAll('#eventLog li').length >= 6`);
  await sleep(9000);
  await shot('02-monitor');

  // 3. Результаты
  await waitFor(`document.getElementById('view-results').classList.contains('active')`, 180000);
  await sleep(1500);
  await shot('03-results');
  await scrollTo('.action-bar');
  await shot('04-findings');

  // 4. Применение исправлений
  await js(`document.querySelector('.main').scrollTop = 0; true`);
  await click('#applyAllBtn');
  await sleep(500);
  await shot('05-apply');
  await click('#modalOk');
  await waitFor(`document.querySelectorAll('.state.ok').length > 0`);
  await sleep(1000);

  // 5. Повторный замер — эффект
  await click('#rerunBtn');
  await waitFor(`document.getElementById('view-monitor').classList.contains('active')`);
  await waitFor(`document.getElementById('view-results').classList.contains('active')`, 180000);
  await sleep(1500);
  await js(`document.querySelector('.main').scrollTop = 0; true`);
  await shot('06-after');

  // 6. История
  await click('.nav-item[data-view="history"]');
  await sleep(1200);
  await shot('07-history');
  await scrollTo('#changesCard');
  await sleep(300);
  await shot('13-changes');
  await js(`document.querySelector('.main').scrollTop = 0; true`);

  // 7. Фоновое наблюдение (демо-данные за неделю)
  // за последние сутки демо-событий может не быть (вечер, выходные) — сразу берём неделю
  await click('.nav-item[data-view="watch"]');
  await waitFor(`document.querySelector('#wPeriod button[data-d="7"]')`, 30000);
  await click('#wPeriod button[data-d="7"]');
  await waitFor(`document.querySelectorAll('#wEvents li').length > 1`, 30000);
  await sleep(2500);
  await shot('08-watch');

  // 8. Сервер 1С и СУБД (демо: сервер 1С + MS SQL)
  await click('.nav-item[data-view="server"]');
  await sleep(500);
  await click('#srvRun');
  await waitFor(`!document.getElementById('srvBody').classList.contains('hidden') && !document.getElementById('srvRun').disabled`, 60000);
  await sleep(1200);
  await js(`document.querySelector('.main').scrollTop = 0; true`);
  await shot('09-server');
  await scrollTo('#srvFindings');
  await shot('10-server-findings');

  // 9. Сводный отчёт по нескольким компьютерам
  await click('.nav-item[data-view="fleet"]');
  await sleep(500);
  await click('#fleetDemo');
  await waitFor(`!document.getElementById('fleetBody').classList.contains('hidden')`, 60000);
  await sleep(1200);
  await js(`document.querySelector('.main').scrollTop = 0; true`);
  await shot('11-fleet');

  // 10. О программе и разработчик
  await click('.nav-item[data-view="about"]');
  await sleep(500);
  await scrollTo('#devCard');
  await shot('12-developer');
}

module.exports = { run };
