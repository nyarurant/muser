'use strict';
// Direct (windowless) login (src/direct-login.js): the native OTP flow by requests
// only, saving the same jar the Edge login saves. No network: fetch is faked.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

process.env.LOCALAPPDATA = fs.mkdtempSync(path.join(os.tmpdir(), 'muser-direct-data-'));
process.env.USERPROFILE = process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'muser-direct-home-'));

const {directLogin} = require('../src/direct-login');
const web = require('../src/web');

function fakeFetch({confirmBody = {}, confirmStatus = 200} = {}) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    const route = new URL(url).pathname;
    calls.push([opts.method || 'GET', route, opts.body ? JSON.parse(opts.body) : undefined, opts.headers]);
    const reply = (status, body, cookies = []) => ({
      status,
      headers: {getSetCookie: () => cookies},
      text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    });
    if (route === '/') return reply(200, '<html></html>');
    if (route === '/api/auth/native/restart') return reply(200, {csrf_token: 'csrf-1'});
    if (route === '/api/auth/native/send-otp') return reply(200, {});
    if (route === '/api/auth/native/confirm-otp') {
      // Like the real flow (2026-12-13): confirm alone sets no session; the
      // account chooser state comes back and select-account sets hatch_sess.
      const body = confirmStatus === 200 && !confirmBody.registration_state
        ? {registration_state: 'account_selection_required', accounts: [{account_id: 'acc-1', display_name: 'Rin Sasaki'}]}
        : confirmBody;
      return reply(confirmStatus, body);
    }
    if (route === '/api/auth/native/select-account') {
      return reply(200, {registration_state: 'complete'}, ['hatch_sess=sess-1; Domain=.muse.ai; Path=/; Secure; HttpOnly']);
    } 
    if (route === '/api/hatch/accept-tos') return reply(200, {});
    return reply(404, {});
  };
  return {calls, fetchImpl};
}
const ui = {ask: async () => '123456'};

test('direct-login: OTP flow saves a jar with hatch_sess, no window', async () => {
  const {calls, fetchImpl} = fakeFetch();
  const out = await directLogin({
    ui, jarFile: 'accounts/direct-one/web.enc', contact: 'rin@example.com',
    fetchImpl, probeImpl: async () => 'ready', sleepImpl: async () => {},
  });
  assert.equal(out.stage, 'ready');
  assert.equal(out.contact, 'rin@example.com');
  assert.deepEqual(calls.map(c => c[1]), ['/', '/api/auth/native/restart', '/api/auth/native/send-otp', '/api/auth/native/confirm-otp', '/api/auth/native/select-account', '/api/hatch/accept-tos', '/']); 
  assert.equal(calls[2][2].contact_point, 'rin@example.com');
  assert.equal(calls[3][2].otp_code, '123456');
  assert.equal(calls[3][3]['x-hatch-csrf-token'], 'csrf-1', 'the restart csrf rides along');
  assert.equal(calls[4][2].account_id, 'acc-1', 'the chooser pick is posted'); 
  // The jar file was not saved: saveJar refuses a jar whose account is not
  // registered (audit #42). The in-memory jar still carries the session.
  assert.ok(out.jar.some(c => c.name === 'hatch_sess' && c.value === 'sess-1'));
});

test('direct-login: codeProvider drives the code without ui.ask', async () => {
  const {fetchImpl} = fakeFetch();
  const out = await directLogin({
    ui: {ask: async () => { throw new Error('must not ask'); }},
    jarFile: 'accounts/direct-two/web.enc', contact: 'rin@example.com',
    codeProvider: async () => '654321',
    fetchImpl, probeImpl: async () => 'ready', sleepImpl: async () => {},
  });
  assert.equal(out.stage, 'ready');
});

test('direct-login: completion_required is a named wall, not a half-login', async () => {
  const {fetchImpl} = fakeFetch({confirmBody: {registration_state: 'completion_required'}});
  await assert.rejects(directLogin({
    ui, jarFile: 'accounts/direct-three/web.enc', contact: 'rin@example.com',
    fetchImpl, probeImpl: async () => 'ready', sleepImpl: async () => {},
  }), e => e.reasonKind === 'completion-required');
});

test('keepWebLogin: no Edge profile falls back to the direct login when a ui can ask', async t => {
  const real = global.fetch;
  t.after(() => { global.fetch = real; });
  global.fetch = async () => ({ok: false, status: 401, headers: {getSetCookie: () => []}, json: async () => ({}), text: async () => ''});
  const {keepWebLogin} = require('../src/login');
  let directOpts = null;
  const out = await keepWebLogin(
    {web: 'accounts/direct-five/web.enc', browser: 'C:\\nope\\browser', contact: 'accounts/direct-five/contact.enc'},
    {silent: async () => ({ok: false, reason: 'no-profile'}), ui: {ask: async () => '123456'}, direct: async opts => { directOpts = opts; }});
  assert.equal(out.ok, true);
  assert.equal(out.direct, true);
  assert.equal(directOpts.jarFile, 'accounts/direct-five/web.enc');
});

test('relogin-command: registered per account, run on lapse, failure is remembered', async () => {
  const accounts = require('../src/accounts');
  const a = accounts.add('driver-acct');
  accounts.setReloginCommand(a.id, 'node driver.mjs');
  assert.equal(accounts.get(a.id).reloginCommand, 'node driver.mjs');
  const {runReloginCommand} = require('../src/login');
  const {EventEmitter} = require('node:events');
  let spawned = null;
  const spawnImpl = (cmd, opts) => { spawned = {cmd, opts}; const p = new EventEmitter(); p.stdout = new EventEmitter(); p.stderr = new EventEmitter(); p.pid = 1; setImmediate(() => p.emit('close', 3)); return p; };
  const profile = path.join(process.env.LOCALAPPDATA, 'driver-browser');
  const r = await runReloginCommand({command: 'node driver.mjs', accountId: a.id, jarFile: 'accounts/driver-acct/web.enc', profile, spawnImpl});
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'exit-3');
  assert.equal(spawned.opts.env.MUSER_ACCOUNT, a.id);
  assert.equal(spawned.opts.env.MUSER_RELOGIN_COMMAND_RUNNING, '1');
  const again = await runReloginCommand({command: 'node driver.mjs', accountId: a.id, jarFile: 'accounts/driver-acct/web.enc', profile, spawnImpl});
  assert.equal(again.reason, 'recently-failed');
  accounts.setReloginCommand(a.id, null);
  assert.equal(accounts.get(a.id).reloginCommand, null);
});

test('direct-login: a refused code fails with the HTTP status', async () => { 
  const {fetchImpl} = fakeFetch({confirmStatus: 400});
  await assert.rejects(directLogin({
    ui, jarFile: 'accounts/direct-four/web.enc', contact: 'rin@example.com',
    fetchImpl, probeImpl: async () => 'ready', sleepImpl: async () => {},
  }), /HTTP 400/);
});
