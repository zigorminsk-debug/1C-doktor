'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { analyze } = require('../src/core/analyzer');

const PLATFORM = 'C:\\Program Files\\1cv8\\8.3.24.1548';

function scenario({ cMedia = 'HDD', dMedia = 'SSD', profile = 'D:\\Users\\ivan', real = profile, appData } = {}) {
  const roaming = appData || profile + '\\AppData\\Roaming';
  const realRoaming = appData || real + '\\AppData\\Roaming';
  const collect = {
    systemDrive: 'C',
    disks: [
      { letter: 'C', type: 'local', media: cMedia, sizeGB: 500, freeGB: 100 },
      { letter: 'D', type: 'local', media: dMedia, sizeGB: 500, freeGB: 300 },
    ],
    caches: [
      { root: roaming + '\\1C\\1cv8', real: realRoaming + '\\1C\\1cv8', dirs: [] },
      { root: profile + '\\AppData\\Local\\1C\\1cv8', real: real + '\\AppData\\Local\\1C\\1cv8', dirs: [] },
    ],
    temp: { path: profile + '\\AppData\\Local\\Temp', real: real + '\\AppData\\Local\\Temp', bytes: 1, files: 1 },
    locations: { platform: [{ path: PLATFORM, real: PLATFORM }] },
  };
  const discover = { installs: [{ version: '8.3.24.1548', path: PLATFORM, bin: PLATFORM + '\\bin', arch: 'x64' }] };
  return analyze({ discover, collect, measurement: null, context: {}, bases: [] });
}
const byId = (r, id) => r.findings.find((f) => f.id === id);
const paramVal = (r, name) => (r.params.find((p) => p.name === name) || {}).value || '';

test('профиль на SSD D: — кэш не считается лежащим на HDD C:', () => {
  const r = scenario();
  const f = byId(r, 'disk.system_hdd');
  assert.ok(f, 'системный HDD всё равно отмечен');
  assert.match(f.details, /Уже на SSD: Кэш конфигураций 1С — D:\\Users\\ivan/);
  assert.match(f.details, /На жёстком диске также находятся: Платформа 1С/);
  assert.doesNotMatch(f.details, /кэш конфигураций и временные файлы находятся на медленном/i);
  assert.match(f.recommendation, /переустановите платформу 1С на SSD-диск D:/);
  assert.doesNotMatch(f.recommendation, /профиль/);
  assert.match(paramVal(r, 'Расположение: Кэш конфигураций 1С'), /диск D: SSD/);
});

test('профиль перенесён ссылкой (junction) — используется настоящий путь', () => {
  const r = scenario({ profile: 'C:\\Users\\ivan', real: 'D:\\Users\\ivan' });
  assert.match(paramVal(r, 'Расположение: Временные файлы (TEMP)'), /^D:\\Users\\ivan\\AppData\\Local\\Temp \(ссылка из C:/);
  assert.match(byId(r, 'disk.system_hdd').details, /Уже на SSD: .*Временные файлы \(TEMP\)/);
});

test('C: SSD, а профиль на HDD D: — отдельное предупреждение', () => {
  const r = scenario({ cMedia: 'SSD', dMedia: 'HDD' });
  assert.ok(byId(r, 'disk.system_ssd'));
  const f = byId(r, 'disk.onec_hdd');
  assert.ok(f, 'disk.onec_hdd');
  assert.match(f.title, /D:/);
  assert.match(f.recommendation, /профиль пользователя/);
  assert.match(f.recommendation, /TEMP/);
});

test('всё на SSD — дисковых предупреждений нет', () => {
  const r = scenario({ cMedia: 'SSD', dMedia: 'SSD' });
  assert.ok(!r.findings.some((f) => f.category === 'disk' && f.severity !== 'ok'));
});

test('перенаправленный в сеть AppData — предупреждение о сетевом профиле', () => {
  const r = scenario({ cMedia: 'SSD', dMedia: 'SSD', appData: '\\\\fs01\\profiles\\ivan\\AppData\\Roaming' });
  const f = byId(r, 'disk.onec_network');
  assert.ok(f, 'disk.onec_network');
  assert.match(f.details, /\\\\fs01\\profiles/);
});

test('короткое имя 8.3 (RUNNER~1) не считается переносом', () => {
  const r = scenario({ cMedia: 'SSD', dMedia: 'SSD', profile: 'C:\\Users\\IVANOV~1', real: 'C:\\Users\\ivanov.ivan' });
  assert.doesNotMatch(paramVal(r, 'Расположение: Временные файлы (TEMP)'), /ссылка/);
});
