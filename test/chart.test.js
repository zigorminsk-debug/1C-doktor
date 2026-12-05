'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

/** Холст как в браузере: свойство height отражается в атрибут height */
function fakeCanvas(attrHeight) {
  const attrs = { height: String(attrHeight) };
  let w = 300;
  const ctx = new Proxy({}, { get: (t, k) => (k in t ? t[k] : () => ({ width: 10 })), set: (t, k, v) => { t[k] = v; return true; } });
  return {
    clientWidth: 1200,
    parentElement: { clientWidth: 1200 },
    style: {},
    dataset: {},
    getAttribute: (k) => attrs[k],
    get width() { return w; },
    set width(v) { w = v; },
    get height() { return Number(attrs.height); },
    set height(v) { attrs.height = String(v); },
    getContext: () => ctx,
  };
}

function loadCharts(dpr) {
  const window = { devicePixelRatio: dpr };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'chart.js'), 'utf8'), { window, console });
  return window.Charts;
}

test('график не растёт при перерисовке на экране с масштабом 125% и 150%', () => {
  for (const dpr of [1, 1.25, 1.5, 2]) {
    const Charts = loadCharts(dpr);
    const canvas = fakeCanvas(170);
    const chart = new Charts.LineChart(canvas, { series: [{ key: 'cpu', color: '#fff' }] });
    for (let i = 0; i < 10; i++) chart.setData([{ t: i * 1000, cpu: i }, { t: i * 1000 + 500, cpu: 50 }]);
    assert.strictEqual(canvas.style.height, '170px', `dpr ${dpr}: высота в CSS`);
    assert.strictEqual(canvas.height, Math.round(170 * dpr), `dpr ${dpr}: высота буфера`);
  }
});
