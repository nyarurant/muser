'use strict';
// Idle compaction of Claude engine conversations (src/engines/claude-idle-compact.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const {create} = require('../src/engines/claude-idle-compact');

// A fake `claude --print`: records its args and stdin; closes with `code` after `delay` ms.
function fakeSpawn({code = 0, delay = 5, out = '{"is_error":false}'} = {}) {
  const calls = [];
  const spawn = (args, opts) => {
    const child = new EventEmitter();
    const rec = {args, opts, stdin: ''};
    calls.push(rec);
    child.stdout = new EventEmitter();
    child.stdout.setEncoding = () => {};
    child.stdin = {end: s => { rec.stdin += s; setTimeout(() => { child.stdout.emit('data', out); child.emit('close', code); }, delay); }};
    child.kill = () => child.emit('close', null);
    return child;
  };
  return {spawn, calls};
}
const wait = ms => new Promise(r => setTimeout(r, ms));
const job = (over = {}) => ({id: 'sess-1', cwd: 'C:\\work', env: {A: '1'}, model: 'claude-opus-5-5', mode: 'acceptEdits', tokens: 120_000, ...over});

test('after the idle time the conversation is compacted with /compact on its own session, model and mode', async () => {
  const f = fakeSpawn();
  const idle = create({spawn: f.spawn, idleMs: 20});
  assert.equal(idle.arm(job()), true);
  await wait(60);
  assert.equal(f.calls.length, 1);
  const {args, opts, stdin} = f.calls[0];
  assert.equal(stdin, '/compact');
  assert.deepEqual(args.slice(args.indexOf('--resume'), args.indexOf('--resume') + 2), ['--resume', 'sess-1']);
  assert.equal(args[args.indexOf('--model') + 1], 'claude-opus-5-5');
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'acceptEdits');
  assert.ok(args.includes('--print'));
  assert.ok(!args.includes('--dangerously-skip-permissions'));
  assert.equal(opts.cwd, 'C:\\work');
  assert.equal(opts.env.A, '1');
});

test('a small conversation is left alone', async () => {
  const f = fakeSpawn();
  const idle = create({spawn: f.spawn, idleMs: 10});
  assert.equal(idle.arm(job({tokens: 5000})), false);
  assert.equal(idle.arm(job({tokens: undefined})), false);
  await wait(40);
  assert.equal(f.calls.length, 0);
});

test('a new turn before the idle time cancels the compaction', async () => {
  const f = fakeSpawn();
  const idle = create({spawn: f.spawn, idleMs: 30});
  idle.arm(job());
  await wait(5);
  await idle.settle('sess-1');
  assert.equal(idle.armed('sess-1'), false);
  await wait(60);
  assert.equal(f.calls.length, 0);
});

test('a turn that starts during a compaction waits for it to end', async () => {
  const f = fakeSpawn({delay: 50});
  const idle = create({spawn: f.spawn, idleMs: 5});
  idle.arm(job());
  await wait(20); // the compaction is running now
  assert.equal(f.calls.length, 1);
  const t0 = Date.now();
  await idle.settle('sess-1');
  assert.ok(Date.now() - t0 >= 20, 'settle waited for the running compaction');
});

test('bypass mode keeps the same flag; a failed compaction resolves (never throws)', async () => {
  const f = fakeSpawn({code: 1, out: '{"is_error":true}'});
  const idle = create({spawn: f.spawn});
  const r = await idle.compact(job({mode: 'bypassPermissions', model: undefined}));
  assert.equal(r.ok, false);
  assert.ok(f.calls[0].args.includes('--dangerously-skip-permissions'));
  assert.ok(!f.calls[0].args.includes('--model'));
  const g = create({spawn: () => { throw new Error('no claude'); }});
  assert.equal((await g.compact(job())).ok, false);
});

test('a hung compaction is stopped after its time limit', async () => {
  const calls = [];
  const spawn = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stdout.setEncoding = () => {};
    child.stdin = {end: () => {}};
    child.kill = () => { calls.push('kill'); };
    return child;
  };
  const idle = create({spawn, timeoutMs: 20});
  const r = await idle.compact(job());
  assert.deepEqual(r, {ok: false, code: 'timeout'});
  assert.deepEqual(calls, ['kill']);
});
