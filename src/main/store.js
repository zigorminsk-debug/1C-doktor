'use strict';
/** Простое JSON-хранилище истории замеров */
const fs = require('fs');
const path = require('path');

function createStore(dir, name = 'history.json') {
  const file = path.join(dir, name);
  return {
    file,
    load() {
      try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return []; }
    },
    save(list) {
      fs.mkdirSync(dir, { recursive: true });
      const tmp = file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(list, null, 1), 'utf8');
      fs.renameSync(tmp, file);
    },
  };
}

function createResultStore(dir) {
  const file = (id) => path.join(dir, String(id).replace(/[^a-z0-9_-]/gi, '') + '.json');
  return {
    save(r) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file(r.id), JSON.stringify(r), 'utf8');
    },
    load(id) {
      try { return JSON.parse(fs.readFileSync(file(id), 'utf8')); } catch (e) { return null; }
    },
    remove(id) {
      try { fs.unlinkSync(file(id)); } catch (e) { /* ignore */ }
    },
  };
}

module.exports = { createStore, createResultStore };
