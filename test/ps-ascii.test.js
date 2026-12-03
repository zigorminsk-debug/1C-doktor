'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

test('PowerShell-скрипты содержат только ASCII (совместимость с PowerShell 5.1)', () => {
  const dir = path.join(__dirname, '..', 'src', 'ps');
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.ps1'))) {
    const text = fs.readFileSync(path.join(dir, f), 'utf8');
    const bad = text.split(/\n/).findIndex((l) => /[^\x00-\x7F]/.test(l));
    assert.strictEqual(bad, -1, `${f}: не-ASCII символ в строке ${bad + 1}`);
  }
});
