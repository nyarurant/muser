'use strict';
// 2026-12-04: muse.ai's login cookie (hatch_sess) lasts 30 days from the login, so every
// account lapsed monthly and needed `muser login` by hand. The account's Edge profile still
// offers a one-tap login; muser now takes it again headless (login.js silentLogin) before it
// fails over to another account or reports the lapsed login.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const login = require('../src/login');

test('silentLogin: a failed attempt is remembered for a while, a success or an old failure is not', () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'muser-silent-'));
  const stamp = profile + '.silent-login.json';
  try {
    assert.equal(login.silentRecentlyFailed(profile), false, 'no stamp');
    fs.writeFileSync(stamp, JSON.stringify({at: Date.now(), ok: false}));
    assert.equal(login.silentRecentlyFailed(profile), true);
    fs.writeFileSync(stamp, JSON.stringify({at: Date.now() - login.SILENT_RETRY_MS - 1000, ok: false}));
    assert.equal(login.silentRecentlyFailed(profile), false, 'an old failure is retried');
    fs.writeFileSync(stamp, JSON.stringify({at: Date.now(), ok: true}));
    assert.equal(login.silentRecentlyFailed(profile), false);
    fs.writeFileSync(stamp, 'garbage');
    assert.equal(login.silentRecentlyFailed(profile), false);
  } finally { fs.rmSync(profile, {recursive: true, force: true}); try { fs.unlinkSync(stamp); } catch {} }
});

test('silentLogin: a profile that never logged in is not opened (no Edge started)', async () => {
  const profile = path.join(os.tmpdir(), 'muser-silent-missing-' + process.pid);
  const r = await login.silentLogin({profile, jarFile: 'unused.enc', force: true});
  assert.equal(r.ok, false);
  assert.ok(['no-profile', 'edge-missing'].includes(r.reason), r.reason);
  try { fs.unlinkSync(profile + '.silent-login.json'); } catch {}
});

function agentWith({silentOk, connects}) {
  const {Agent} = require('../src/agent');
  const a = new Agent({client: {on() {}, status: 'auth_required', disconnect() {}}, auth: {snapshot: () => ({phase: 'authenticated'})}, cwd: process.cwd(), web: {jar: []},
    accountId: 'default', accountLabel: 'default', accountFiles: {web: 'web.enc', browser: '/no/such/profile'}, accountPool: {next: async () => null, drop() {}}});
  const calls = {silent: 0, connect: 0};
  a.silentRelogin = async () => { calls.silent++; return silentOk; };
  a.connectCurrent = async () => { calls.connect++; if (calls.connect <= connects) throw Object.assign(new Error('Muse のログインが必要です'), {loginExpired: true}); return 'ok'; };
  return {a, calls};
}

test('agent: a lapsed login is taken again on the same account before any failover', async () => {
  const {a, calls} = agentWith({silentOk: true, connects: 1});
  assert.equal(await a.ensureConnected(), 'ok');
  assert.deepEqual(calls, {silent: 1, connect: 2});
  a.close();
});

test('agent: when the silent login fails, the lapsed login is still reported', async () => {
  const {a, calls} = agentWith({silentOk: false, connects: 99});
  await assert.rejects(a.ensureConnected(), /ログインが必要/);
  assert.equal(calls.silent, 1);
  assert.equal(calls.connect, 1, 'no reconnect without a new login');
  a.close();
});
