'use strict';
// Opt-in login sharing (muser server share-login): with sharing on, secret files
// are written with LocalMachine DPAPI behind a marker so a Server running as a
// second Windows account (a boot-time service account) can read them. Default
// stays CurrentUser; reading picks the scope from the marker, so both load.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const store = require('../src/secure-store');
const MARK = Buffer.from('MUSERLM1\n', 'ascii');
const isShared = (name) => fs.readFileSync(store.file(name)).subarray(0, MARK.length).equals(MARK);

test('default is CurrentUser; share-login rewrites every file, new saves follow, unshare-login goes back', {skip: process.platform !== 'win32'}, () => {
  store.setSharing(false);
  store.save('share-test/web.enc', {cookie: 'one'});
  store.save('share-test/accounts/a1/session.enc', {token: 'two'});
  assert.equal(store.sharingEnabled(), false);
  assert.equal(isShared('share-test/web.enc'), false);

  const on = store.setSharing(true);
  assert.equal(store.sharingEnabled(), true);
  assert.ok(on.changed.includes('share-test/web.enc'));
  assert.ok(on.changed.includes('share-test/accounts/a1/session.enc'));
  assert.deepEqual(on.failed, []);
  assert.equal(isShared('share-test/web.enc'), true);
  assert.equal(isShared('share-test/accounts/a1/session.enc'), true);
  assert.deepEqual(store.load('share-test/web.enc'), {cookie: 'one'});
  assert.deepEqual(store.load('share-test/accounts/a1/session.enc'), {token: 'two'});

  store.save('share-test/new.enc', {fresh: true});
  assert.equal(isShared('share-test/new.enc'), true);
  assert.deepEqual(store.load('share-test/new.enc'), {fresh: true});

  // A second switch-on touches nothing.
  const again = store.setSharing(true);
  assert.deepEqual(again.changed, []);

  const off = store.setSharing(false);
  assert.equal(store.sharingEnabled(), false);
  assert.ok(off.changed.includes('share-test/new.enc'));
  assert.equal(isShared('share-test/web.enc'), false);
  assert.equal(isShared('share-test/new.enc'), false);
  assert.deepEqual(store.load('share-test/new.enc'), {fresh: true});
  assert.deepEqual(store.load('share-test/accounts/a1/session.enc'), {token: 'two'});
});

test('preload decrypts a mix of shared and per-user files in one call', {skip: process.platform !== 'win32'}, () => {
  store.setSharing(false);
  store.save('mix/u.enc', {k: 'user'});
  // Turn sharing on WITHOUT rewriting (as an older file left behind would be):
  fs.writeFileSync(store.file('secret-sharing.json'), JSON.stringify({scope: 'machine'}));
  store.save('mix/m.enc', {k: 'machine'});
  assert.equal(isShared('mix/u.enc'), false);
  assert.equal(isShared('mix/m.enc'), true);
  store.preload(['mix/u.enc', 'mix/m.enc']);
  assert.deepEqual(store.load('mix/u.enc'), {k: 'user'});
  assert.deepEqual(store.load('mix/m.enc'), {k: 'machine'});
  store.setSharing(false);
});

test('unwrap tells the scope from the marker only', () => {
  assert.equal(store.unwrap(Buffer.from([1, 0, 0, 0, 0xd0, 0x8c])).scope, 'CurrentUser');
  const shared = store.unwrap(Buffer.concat([MARK, Buffer.from([1, 2, 3])]));
  assert.equal(shared.scope, 'LocalMachine');
  assert.deepEqual([...shared.blob], [1, 2, 3]);
  assert.equal(store.unwrap(MARK).scope, 'CurrentUser'); // marker alone is not a shared file
});
