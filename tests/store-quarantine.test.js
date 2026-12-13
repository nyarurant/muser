'use strict';
// secure-store quarantine: an unreadable stored file is set aside by renaming it beside itself,
// never deleted, and only names inside the store's own folder are accepted (the window's
// "set it aside and sign in again", src/server/setup.js fix()).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const store = require('../src/secure-store');

test('quarantine renames the file beside itself and keeps its bytes', () => {
  const rel = 'accounts/q-test/web.enc';
  const target = store.file(rel);
  fs.mkdirSync(path.dirname(target), {recursive: true});
  fs.writeFileSync(target, 'not readable');
  const moved = store.quarantine(rel);
  assert.equal(fs.existsSync(target), false);
  assert.ok(path.basename(moved).startsWith('web.enc.unreadable-'));
  assert.equal(fs.readFileSync(moved, 'utf8'), 'not readable');
});

test('quarantine refuses names outside the store and non-.enc files', () => {
  for (const bad of ['../web.enc', 'C:/x/web.enc', '/etc/web.enc', 'accounts/../../web.enc', 'config.json', '']) {
    assert.throws(() => store.quarantine(bad), /退避できない|cannot be set aside/, bad);
  }
});
