'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { nextVersion } = require('../scripts/next-version');

test('nextVersion: увеличение патча от последнего тега', () => {
  assert.strictEqual(nextVersion([], '1.0.0'), '1.0.0');
  assert.strictEqual(nextVersion(['v1.0.0'], '1.0.0'), '1.0.1');
  assert.strictEqual(nextVersion(['v1.0.0', 'v1.0.10', 'v1.0.9', 'junk', 'v1.0.2-beta'], '1.0.0'), '1.0.11');
});

test('nextVersion: ручное повышение версии в package.json', () => {
  assert.strictEqual(nextVersion(['v1.0.7'], '1.1.0'), '1.1.0');
  assert.strictEqual(nextVersion(['v1.1.0'], '1.1.0'), '1.1.1');
  assert.strictEqual(nextVersion(['v2.0.3'], '1.5.0'), '2.0.4');
});
