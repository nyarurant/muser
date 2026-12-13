'use strict';
// bg-done (2026-11-07, ported to this branch 2026-11-10): a background /
// foreground command whose main process has exited must be finished even when
// a grandchild it spawned (a Gradle daemon is the real-world case) inherited
// its stdout/stderr and keeps the pipes open. Before the fix both
// Shells.track and runOnce waited for the child 'close' event, which Node
// only fires once every inherited pipe closes — so a build that had finished
// looked "running" for as long as the daemon lived.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {EventEmitter} = require('node:events');
const {PassThrough} = require('node:stream');
const {Shells, runOnce} = require('../src/shells');

const clip = (s, n) => (s.length > n ? s.slice(0, n) : s);
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

// A parent script that starts a grandchild inheriting its stdio (so the
// grandchild holds the very pipes muser reads), reports the grandchild's pid
// to a file, prints, and exits 3. The grandchild lives 30 s unless the test
// cleans it up — every test here must (and does) kill it.
// The grandchild is spawned detached: true so that it SURVIVES the parent's
// exit, which is the whole point (a Gradle daemon does the same by breaking
// away from its launcher). Verified on this Windows box: a plain
// non-detached Node grandchild is killed together with the parent by the
// Windows job object and can never hold the pipe; a detached one stays
// alive, the parent's 'exit' fires at once, and its 'close' / stdout 'end'
// only fire when the grandchild is killed. On posix a detached grandchild
// inheriting the fds behaves the same way.
function makeParent(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muser-bgd-'));
  const parent = path.join(dir, 'parent.js');
  const pidFile = path.join(dir, 'grandchild.pid');
  fs.writeFileSync(parent, [
    "const {spawn} = require('node:child_process');",
    "const fs = require('node:fs');",
    "const gc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {stdio: 'inherit', detached: true});",
    'try { fs.writeFileSync(process.argv[2], String(gc.pid)); } catch {}',
    "console.log('parent-done');",
    'setTimeout(() => process.exit(3), 150);',
    '',
  ].join('\n'));
  const cleanup = () => {
    try { const pid = Number(fs.readFileSync(pidFile, 'utf8')); if (pid) process.kill(pid); } catch {}
    try { fs.rmSync(dir, {recursive: true, force: true}); } catch {}
  };
  if (t) t.after(cleanup);
  return {dir, parent, pidFile, cleanup};
}
function grandchildPid(pidFile) { try { return Number(fs.readFileSync(pidFile, 'utf8')); } catch { return 0; } }
function waitFinished(shells, id, ms = 10000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('shell ' + id + ' did not finish within ' + ms + ' ms (the grandchild is still holding its output open)')), ms);
    shells.on('finished', s => { if (s.id === id) { clearTimeout(timer); resolve(s); } });
  });
}

test('bg: track() finishes on the main process exit while a grandchild holds the pipes, and does not kill the grandchild', async t => {
  const {parent, pidFile} = makeParent(t);
  const shells = new Shells();
  const child = spawn(process.execPath, [parent, pidFile], {stdio: ['ignore', 'pipe', 'pipe']});
  const s = shells.track(child, {command: 'parent', cwd: process.cwd()});
  const done = await waitFinished(shells, s.id);
  assert.equal(done.exit, 3, 'the main process exit code is the verdict');
  assert.equal(done.status, 'failed');
  assert.equal(s.running, false, 'Focus / GUI / list no longer see it running');
  assert.match(s.out, /parent-done/);
  assert.match(s.out, /終了後も.+残っています（出力の口を握ったまま）/, 'one leftover note line is added to the output');
  const gc = grandchildPid(pidFile);
  assert.ok(gc && alive(gc), 'the grandchild was NOT killed: pid ' + gc);
});

test('bg: system.run-style start (cmd) finishes on the main process exit while a grandchild holds the pipes', async t => {
  const {parent, pidFile} = makeParent(t);
  const shells = new Shells();
  const cmd = '"' + process.execPath + '" "' + parent + '" "' + pidFile + '"';
  const s = shells.start(cmd, {shell: 'cmd', cwd: process.cwd()});
  const done = await waitFinished(shells, s.id);
  assert.equal(done.exit, 3);
  assert.equal(s.running, false);
  assert.match(s.out, /parent-done/);
  assert.match(s.out, /終了後も.+残っています（出力の口を握ったまま）/);
  const gc = grandchildPid(pidFile);
  assert.ok(gc && alive(gc), 'the grandchild was NOT killed: pid ' + gc);
});

test('bg: exit without close (fake child) finishes after the grace period with the leftover note', async () => {
  const shells = new Shells();
  const child = new EventEmitter();
  child.pid = 424242; child.exitCode = null;
  child.stdout = new PassThrough(); child.stderr = new PassThrough();
  const s = shells.track(child, {command: 'fake', cwd: process.cwd()});
  child.stdout.write('hello\n');
  child.exitCode = 0; child.emit('exit', 0, null); // the pipes never close: a grandchild holds them
  const t0 = Date.now();
  while (s.running && Date.now() - t0 < 10000) await new Promise(r => setTimeout(r, 100));
  assert.equal(s.running, false, 'finished without a close event');
  assert.equal(s.exit, 0);
  assert.ok(Date.now() - t0 < 8000, 'finished shortly after the exit, not when the pipes close');
  assert.match(s.out, /hello/);
  assert.match(s.out, /終了後も.+残っています（出力の口を握ったまま）/);
});

test('fg: runOnce resolves on the main process exit while a grandchild holds the pipes', async t => {
  const {parent, pidFile} = makeParent(t);
  const cmd = '"' + process.execPath + '" "' + parent + '" "' + pidFile + '"';
  const t0 = Date.now();
  const r = await runOnce(cmd, {shell: 'cmd', cwd: process.cwd(), timeout: 20000, maxOut: 60000, clip});
  assert.ok(Date.now() - t0 < 15000, 'resolved shortly after the main exit, took ' + (Date.now() - t0) + 'ms');
  assert.equal(r.code, 3, 'the main process exit code, not a timeout verdict');
  assert.ok(!r.killed, 'not reported as killed/timeout: ' + JSON.stringify(r).slice(0, 200));
  assert.equal(r.leftover, true);
  assert.match(r.stdout + r.stderr, /parent-done/);
  assert.match(r.stderr, /終了後も.+残っています（出力の口を握ったまま）/);
  const gc = grandchildPid(pidFile);
  assert.ok(gc && alive(gc), 'the grandchild was NOT killed: pid ' + gc);
});

test('bg: a shell with no grandchild still finishes by close, promptly and with no leftover note', async () => {
  const shells = new Shells();
  const s = shells.start('Write-Output quick', {cwd: process.cwd()});
  const done = await waitFinished(shells, s.id);
  assert.equal(done.exit, 0);
  assert.equal(done.status, 'completed');
  assert.ok(!/残っています（出力の口/.test(s.out), 'no leftover note for a clean exit: ' + JSON.stringify(s.out));
});
