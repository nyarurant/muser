'use strict';
// Service mode (src/server/service.js, src/server/service-install.ps1): the Muser Server before
// sign-in as a dedicated account, and the handover to the user's own server at sign-in.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const service = require('../src/server/service');
const {GuiServer} = require('../src/gui-server');

test('the start script runs the server on the user\'s profile, marked as the service one', () => {
  const s = service.startScript({home: 'C:\\Users\\someone', node: 'C:\\node\\node.exe', bin: 'C:\\muser\\bin\\muser.js'});
  assert.match(s, /set "USERPROFILE=C:\\Users\\someone"/);
  assert.match(s, /set "MUSER_SERVICE=1"/);
  assert.match(s, /"C:\\node\\node\.exe" "C:\\muser\\bin\\muser\.js" serve/);
  assert.ok(s.includes('\r\n'), 'a .cmd file with CRLF lines');
});

test('status: a task hidden from a non-elevated query still counts as installed; "not found" does not', async () => {
  const fake = (err, stdout, stderr) => ({exec: (cmd, args, opts, cb) => cb(err, stdout, stderr)});
  const fail = new Error('Command failed: schtasks.exe');
  const script = path.join(require('node:os').homedir(), '.muser', 'service-start.cmd');
  fs.mkdirSync(path.dirname(script), {recursive: true});
  fs.writeFileSync(script, '@echo off\r\n');
  try {
    assert.deepEqual(await service.status(fake(fail, '', 'ERROR: The system cannot find the file specified.\r\n')), {installed: false});
    const denied = await service.status(fake(fail, '', 'ERROR: Access is denied.\r\n'));
    assert.equal(denied.installed, true);
    assert.equal(denied.hidden, true);
    assert.equal(denied.state, null);
    const seen = await service.status(fake(null, '"\\muser-service","N/A","Ready"\r\n', ''));
    assert.equal(seen.installed, true);
    assert.equal(seen.state, 'Ready');
  } finally { fs.unlinkSync(script); }
  // Without the start script a refused query is not taken as installed.
  assert.deepEqual(await service.status(fake(fail, '', 'ERROR: Access is denied.\r\n')), {installed: false});
});

test('install / uninstall: one elevated step with the right arguments; a bad account name is refused before UAC', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows only');
  let args = null;
  const elevate = async a => { args = a; return {status: 'installed'}; };
  const r = await service.install({account: 'MuserSvc', elevate});
  assert.equal(r.status, 'installed');
  assert.deepEqual(args.slice(0, 2), ['-Action', 'Install']);
  assert.equal(args[args.indexOf('-Account') + 1], 'MuserSvc');
  assert.ok(fs.existsSync(args[args.indexOf('-StartCmd') + 1]));
  assert.ok(require('../src/secure-store').sharingEnabled(), 'logins are shared with the service account');
  await assert.rejects(service.install({account: 'bad name; rm', elevate}), /invalid account/);
  const u = await service.uninstall({elevate: async a => { args = a; return {status: 'uninstalled'}; }});
  assert.equal(u.status, 'uninstalled');
  assert.deepEqual(args.slice(0, 2), ['-Action', 'Uninstall']);
  require('../src/secure-store').setSharing(false);
});

test('a user\'s serve asks a service-mode server to hand over and waits for it to go', async () => {
  const calls = [];
  let alive = 2;
  const discovery = {
    request: async (info, method, route) => { calls.push([method, route]); return {status: 202}; },
    probeServer: async () => (alive-- > 0 ? {service: true} : null),
  };
  assert.equal(await service.takeOver({port: 1}, {service: true}, {discovery, everyMs: 5}), false, 'unknown service contract');
  assert.equal(await service.takeOver({port: 1}, {service: true, canStopForUpdate: false}, {discovery, everyMs: 5}), true);
  assert.deepEqual(calls, [['POST', '/api/server/handover']]);
  assert.equal(await service.takeOver({port: 1}, {service: false}, {discovery, everyMs: 5}), false, 'an ordinary server is attached to, as before');
});

test('the service-mode server stops for the handover once nothing is in progress', async (t) => {
  const prev = process.env.MUSER_SERVICE;
  process.env.MUSER_SERVICE = '1';
  t.after(() => { if (prev === undefined) delete process.env.MUSER_SERVICE; else process.env.MUSER_SERVICE = prev; });
  let busy = true, stopped = 0;
  const host = {canStopForUpdate: () => !busy, list: () => [{id: 'a', busy, approval: false}], on() {}, removeListener() {}, entries: new Map(), defaultEntry: () => null, get: () => null};
  const server = new GuiServer({host, token: 't'.repeat(64), port: 0, onStop: () => { stopped++; }});
  assert.equal(server.serverInfo().service, true);
  server.handOverWhenIdle(10);
  await new Promise(r => setTimeout(r, 40));
  assert.equal(stopped, 0, 'not while a conversation works');
  busy = false;
  await new Promise(r => setTimeout(r, 40));
  assert.equal(stopped, 1);
  clearInterval(server._handover);
});

test('the installer script parses (PowerShell)', { skip: process.platform !== 'win32' }, async () => {
  const {execFileSync} = require('node:child_process');
  const file = path.join(__dirname, '..', 'src', 'server', 'service-install.ps1');
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$e=$null; [void][System.Management.Automation.Language.Parser]::ParseFile('${file}', [ref]$null, [ref]$e); $e.Count`], {encoding: 'utf8'});
  assert.equal(out.trim(), '0');
});

// 2026-12-11: the service-mode server came up after the user had signed in and kept every window
// on the service account (agy signed out there). These cover the three ways out.
test('userSignedIn reads quser: the profile\'s user listed → true, nobody → false, unreadable → null', () => {
  const out = ' USERNAME              SESSIONNAME        ID  STATE   IDLE TIME  LOGON TIME\r\n>someone               console             2  Active       1:11  2026/12/11 16:29\r\n';
  assert.equal(service.userSignedIn({profile: 'C:\\Users\\someone', platform: 'win32', run: () => out}), true);
  assert.equal(service.userSignedIn({profile: 'C:\\Users\\Someone', platform: 'win32', run: () => out}), true, 'case-insensitive');
  assert.equal(service.userSignedIn({profile: 'C:\\Users\\other', platform: 'win32', run: () => out}), false);
  const none = Object.assign(new Error('exit 1'), {status: 1, stdout: ''});
  assert.equal(service.userSignedIn({profile: 'C:\\Users\\someone', platform: 'win32', run: () => { throw none; }}), false);
  assert.equal(service.userSignedIn({profile: 'C:\\Users\\someone', platform: 'win32', run: () => { throw new Error('ENOENT'); }}), null);
  assert.equal(service.userSignedIn({profile: 'C:\\Users\\someone', platform: 'linux', run: () => out}), null);
});

test('handOverNow: an idle service server is asked to hand over and waited for; a busy one is left running', async () => {
  let asked = 0, alive = 2;
  const discovery = {request: async (info, m, p) => { assert.equal(p, '/api/server/handover'); asked++; }, probeServer: async () => (alive-- > 0 ? {} : null)};
  assert.equal((await service.handOverNow({port: 1}, {service: true, sessions: [{busy: false}]}, {discovery})).reason, 'unsupported');
  assert.deepEqual(await service.handOverNow({port: 1}, {service: true, canStopForUpdate: true, sessions: [{busy: false}]}, {discovery, everyMs: 1}), {handedOver: true});
  assert.equal(asked, 1);
  const busy = await service.handOverNow({port: 1}, {service: true, canStopForUpdate: false, sessions: [{busy: true}]}, {discovery, everyMs: 1});
  assert.equal(busy.reason, 'busy');
  assert.equal(asked, 1, 'a busy server is not asked');
  assert.equal((await service.handOverNow({port: 1}, {service: false, sessions: []}, {discovery})).reason, 'not-service');
});

test('one handover waiter at a time: the lock is held while its owner lives and freed after', () => {
  const file = path.join(require('node:os').tmpdir(), 'muser-handover-test-' + process.pid + '-' + Date.now());
  const unlock = service.lockHandover(file);
  assert.ok(unlock);
  assert.equal(service.lockHandover(file), null, 'held by a live pid');
  let spawned = 0;
  assert.equal(service.handOverInBackground({file, spawnFn: () => { spawned++; return {unref() {}}; }}), false);
  unlock();
  assert.equal(fs.existsSync(file), false);
  assert.equal(service.handOverInBackground({file, spawnFn: (cmd, args, opts) => { spawned++; assert.deepEqual(args.slice(-1), ['serve']); assert.equal(opts.env.MUSER_BACKGROUND, '1'); return {unref() {}}; }}), true);
  assert.equal(spawned, 1);
  fs.writeFileSync(file, JSON.stringify({pid: 999999999, at: 0}));
  const again = service.lockHandover(file);
  assert.ok(again, 'a dead holder\'s lock is taken over');
  again();
});
