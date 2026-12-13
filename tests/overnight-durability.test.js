'use strict';
// No real Muse, git working tree, credentials or queue: exercise the
// process boundaries through a temporary on-disk queue and injected I/O.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {EventEmitter} = require('node:events');
const os = require('node:os');
const path = require('node:path');
const Q = require('../src/overnight/queue');
const R = require('../src/overnight/run');
const {overnightCli} = require('../src/overnight/cli');

function setup(t, prompts = ['first']) {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'muser-night-durability-'));
  t.after(() => fs.rmSync(baseDir, {recursive: true, force: true}));
  const opts = {baseDir, statusesFn: async () => [], checkPower: () => null,
    runGit: () => ({ok: true, stdout: '', stderr: ''})};
  const queue = {version: 1, items: []};
  for (const prompt of prompts) Q.addItem(queue, {prompt, cwd: baseDir, runGit: opts.runGit});
  Q.saveQueue(queue, opts);
  return opts;
}

test('overnight start: a mistyped approval never overrides confirm-all or recovers the queue (real CLI)', t => {
  const {spawnSync} = require('node:child_process');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'muser-overnight-policy-'));
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  const env = {...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: home, APPDATA: home,
    MUSER_ENGINES: 'off', MUSER_NO_UPDATE_CHECK: '1', MUSER_LANG: 'ja'};
  const run = (...words) => spawnSync(process.execPath, [path.resolve(__dirname, '../bin/muser.js'), 'overnight', ...words],
    {cwd: home, env, windowsHide: true, encoding: 'utf8', timeout: 15000});
  const opts = {baseDir: path.join(home, 'muser', 'overnight')};
  Q.saveQueue({version: 1, items: [{id: 'old', prompt: 'verify only', cwd: home, status: 'running'}]}, opts);
  const before = fs.readFileSync(Q.queueFile(opts));
  assert.equal(run('config', 'approval=confirm-all').status, 0);
  const result = run('start', 'approval=confirm-al');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /approval=.*confirm-all/);
  assert.deepEqual(fs.readFileSync(Q.queueFile(opts)), before);
  assert.equal(fs.existsSync(Q.reportsDir(opts)), false);
});

test('overnight: unsafe or inherited approval values are rejected before any work', async t => {
  const opts = setup(t);
  let ran = false;
  for (const approval of ['confirm-al', 'constructor', 'toString', '', null]) {
    await assert.rejects(R.runOvernight({...opts, approval, runner: async () => { ran = true; }}), /approval=/);
  }
  assert.equal(ran, false);
  assert.equal(Q.loadQueue(opts).items[0].status, 'queued');
  assert.equal(fs.existsSync(Q.reportsDir(opts)), false);
  const seen = [];
  const report = await R.runOvernight({...opts, approval: 'confirm-all', runner: async ({mode}) => { seen.push(mode); return {ok: true}; }});
  assert.deepEqual(seen, ['default']);
  assert.equal(report.mode, 'default');
});

test('overnight: reject dropped, conflicting and misplaced options without touching disk or settings', async t => {
  const opts = setup(t, []);
  let changed = false;
  const inj = {...opts, run: opts, settings: {numberValue: () => 0, overnightApproval: () => 'confirm-all',
    setOvernightApproval: () => { changed = true; }}};
  for (const words of [
    ['start', 'at='], ['start', 'wait=maybe'], ['start', 'account= '], ['start', 'cwd=other'],
    ['start', 'approval=confirm-all', 'approval=edit-auto'], ['add', 'cwd=', 'verify'], ['add', 'at=22:00', 'verify'],
    ['config', 'approval=typo'], ['config', 'approval=confirm-all', 'max-tasks=1'],
  ]) await assert.rejects(overnightCli(words, inj), /=/);
  assert.equal(changed, false);
  assert.deepEqual(Q.loadQueue(opts).items, []);
  assert.equal(fs.existsSync(Q.reportsDir(opts)), false);
  const {report} = await overnightCli(['start', 'wait=0'], inj);
  assert.equal(report.mode, 'default');
});

test('overnight remove: an empty selector never names the only queued task', async t => {
  const opts = setup(t);
  const original = fs.readFileSync(Q.queueFile(opts));
  for (const ref of ['', '   ']) {
    await assert.rejects(overnightCli(['remove', ref], opts), /使い方|Usage/);
    assert.deepEqual(fs.readFileSync(Q.queueFile(opts)), original);
  }
  const queue = Q.loadQueue(opts);
  for (const ref of ['', ' ', undefined, null, false, 0]) assert.equal(Q.removeItem(queue, ref), null);
  assert.equal(queue.items.length, 1);
  await overnightCli(['remove', queue.items[0].id.slice(0, 8)], opts);
  assert.deepEqual(Q.loadQueue(opts).items, []);
});

test('overnight add: reject overlong prompts whole, leaving the existing queue untouched', async t => {
  const opts = setup(t);
  const before = fs.readFileSync(Q.queueFile(opts));
  let checks = 0;
  for (const prompt of ['x'.repeat(4000) + '!', 'あ'.repeat(3999) + '🌟' + '末尾の条件']) {
    await assert.rejects(overnightCli(['add', prompt], {...opts, cwd: opts.baseDir,
      runGit() { checks++; return opts.runGit(); }}), /4000/);
    assert.deepEqual(fs.readFileSync(Q.queueFile(opts)), before);
    assert.equal(fs.existsSync(Q.queueLockFile(opts)), false);
  }
  assert.equal(checks, 0);
});

test('overnight add: 4000 code points including a final emoji survive persistence and dispatch', async t => {
  const opts = setup(t, []);
  const prompt = 'あ'.repeat(3999) + '🌟';
  await overnightCli(['add', prompt], {...opts, cwd: opts.baseDir});
  assert.equal(Q.loadQueue(opts).items[0].prompt, prompt);
  const dispatched = [];
  await R.runOvernight({...opts, runner: async ({item}) => { dispatched.push(item.prompt); return {ok: true}; }});
  assert.deepEqual(dispatched, [prompt]);
});

test('overnight add: cwd is fixed at registration, not relative to a later start', async t => {
  const opts = setup(t, []);
  const from = path.join(opts.baseDir, 'a'), other = path.join(opts.baseDir, 'b');
  const target = path.join(from, 'repo');
  for (const folder of [from, other]) fs.mkdirSync(path.join(folder, 'repo'), {recursive: true});
  const seen = [];
  const runGit = (args, cwd) => {
    if (args[0] === 'rev-parse' || args[0] === 'worktree') seen.push(path.resolve(cwd));
    return opts.runGit();
  };
  const inj = {baseDir: opts.baseDir, runGit, settings: {numberValue: () => 0, overnightApproval: () => 'edit-auto'},
    run: {...opts, runGit, runner: async () => ({ok: true})}};
  const original = process.cwd();
  try {
    process.chdir(from);
    await overnightCli(['add', 'cwd=repo', 'verify'], inj);
    process.chdir(other);
    const {report} = await overnightCli(['start'], inj);
    assert.equal(report.items[0].status, 'done');
    assert.deepEqual(seen, [target, target, target, target], 'check, recheck, add and remove all address the same repo');
    assert.equal(Q.loadQueue(opts).items[0].cwd, target);
  } finally { process.chdir(original); }
});

test('overnight add: relative cwd uses the command or chat folder, and aliases cannot queue twice', async t => {
  const opts = setup(t, []);
  const inj = {...opts, cwd: path.join(opts.baseDir, 'chat')};
  const target = path.join(inj.cwd, 'repo');
  await overnightCli(['add', 'cwd=repo', 'verify'], inj);
  assert.equal(Q.loadQueue(opts).items[0].cwd, target);
  await assert.rejects(overnightCli(['add', 'cwd=' + target, 'verify'], inj), /二重登録|already queued/);
});

test('overnight start: legacy unanchored targets stay on hold without spending an attempt or touching git', async t => {
  const opts = setup(t, ['legacy', 'independent']);
  Q.updateQueue(q => { q.items[0].cwd = 'repo'; }, opts);
  const repos = [], ran = [];
  const report = await R.runOvernight({...opts, maxTasks: 1, runGit: (args, cwd) => {
    if (args[0] === 'rev-parse') repos.push(cwd);
    return opts.runGit();
  }, runner: async ({item}) => { ran.push(item.prompt); return {ok: true}; }});
  assert.deepEqual(ran, ['independent']);
  assert.deepEqual(repos, [opts.baseDir]);
  assert.deepEqual(report.items.map(i => i.status), ['blocked', 'done']);
  assert.match(report.items[0].note, /積み直し|add it again/);
  const held = Q.loadQueue(opts).items[0];
  assert.equal(held.status, 'blocked');
  assert.equal(held.cwd, 'repo');
  assert.equal(held.note, report.items[0].note);
});

test('overnight: read errors do not replace a queue with an empty one', t => {
  const opts = setup(t);
  const file = Q.queueFile(opts);
  const before = fs.readFileSync(file);
  const read = fs.readFileSync;
  const fail = t.mock.method(fs, 'readFileSync', (p, ...args) => {
    if (p === file) throw Object.assign(new Error('transient read failure'), {code: 'EACCES'});
    return read(p, ...args);
  });
  assert.throws(() => Q.updateQueue(q => { q.items = []; }, opts), {code: 'EACCES'});
  fail.mock.restore();
  assert.deepEqual(fs.readFileSync(file), before);
});

test('overnight: a failed locked claim never falls back to an unlocked write or dispatch', async t => {
  const opts = setup(t);
  const before = Q.loadQueue(opts);
  t.mock.method(Q, 'updateQueue', () => { throw new Error('queue lock unavailable'); });
  let runs = 0, gitCalls = 0;
  await assert.rejects(R.runOvernight({...opts, runGit: () => { gitCalls++; return {ok: true}; },
    runner: async () => { runs++; return {ok: true}; }}), /queue lock unavailable/);
  assert.equal(runs, 0);
  assert.equal(gitCalls, 0);
  assert.deepEqual(Q.loadQueue(opts), before);
  assert.equal(fs.existsSync(Q.runLockFile(opts)), false);
});

test('overnight: a lost final save cannot replay edits, consume a cap or stop other queued work', async t => {
  const opts = setup(t, ['first', 'second']);
  const update = Q.updateQueue;
  let failSave = false;
  const broken = t.mock.method(Q, 'updateQueue', (...args) => {
    if (failSave) throw new Error('disk full');
    return update(...args);
  });
  let saved;
  const ran = [];
  const runner = async ({item, cwd}) => {
    ran.push(item.prompt);
    saved = Q.loadQueue(opts).items[0];
    fs.mkdirSync(cwd, {recursive: true});
    fs.writeFileSync(path.join(cwd, 'result.txt'), 'partial');
    failSave = true;
    throw new Error('interrupted');
  };
  await assert.rejects(R.runOvernight({...opts, runner}), /disk full/);
  broken.mock.restore();
  assert.equal(saved.status, 'running');
  assert.match(saved.runId, /^run-/);
  assert.match(saved.branch, /^overnight\//);
  assert.equal(path.basename(path.dirname(saved.worktree)), saved.runId);
  assert.deepEqual(Q.loadQueue(opts).items[0], saved);
  const resumed = {...opts, maxTasks: 1, runner: async ({item}) => { ran.push(item.prompt); return {ok: true}; }};
  const report = await R.runOvernight(resumed);
  assert.deepEqual(report.items.map(i => i.status), ['blocked', 'done']);
  assert.equal(report.recovered, 1);
  for (const key of ['runId', 'branch', 'worktree']) assert.equal(report.items[0][key], saved[key]);
  assert.equal(fs.readFileSync(path.join(saved.worktree, 'result.txt'), 'utf8'), 'partial');
  assert.match(R.formatReport(report).join('\n'), /再実行せず保留|without retrying/);
  assert.equal((await R.runOvernight(resumed)).items.length, 0);
  assert.deepEqual(ran, ['first', 'second']);
});

test('overnight: removing a task while waiting for quota cancels its claim without spending a task', async t => {
  const opts = setup(t, ['first', 'second']);
  let wall = 1000;
  const ran = [];
  const report = await R.runOvernight({...opts, now: () => wall, waitForReset: true, maxTasks: 1,
    statusesFn: async () => wall < 2000 ? [{id: 'a', available: true, percentUsed: 100, plan: {resetsAt: 2000}}] : [{id: 'a', available: true, percentUsed: 0}],
    sleep: async ms => { wall += ms; Q.updateQueue(q => { q.items.shift(); }, opts); },
    runner: async ({item}) => { ran.push(item.prompt); return {ok: true}; }});
  assert.deepEqual(report.items.map(i => i.status), ['skipped', 'done']);
  assert.deepEqual(ran, ['second']);
});

test('overnight: the current account and branch are durable before each attempt', async t => {
  const opts = setup(t);
  const attempts = [];
  const report = await R.runOvernight({...opts,
    statusesFn: async () => [{id: 'a', available: true, percentUsed: 5}, {id: 'b', available: true, percentUsed: 10}],
    runner: async ({cwd, account}) => {
      attempts.push({cwd, account, saved: Q.loadQueue(opts).items[0]});
      return account === 'a' ? {ok: false, beforeStart: true, error: 'HTTP 502'} : {ok: true, session: 'finished'};
    }});
  assert.deepEqual(attempts.map(a => a.account), ['a', 'b']);
  for (const {cwd, account, saved} of attempts) {
    assert.equal(saved.account, account);
    assert.equal(saved.worktree, cwd);
    assert.equal(saved.branch, report.items[0].branch);
    assert.equal(saved.runId, report.runId);
  }
  assert.equal(Q.loadQueue(opts).items[0].session, 'finished');
});

test('overnight: a partial git worktree is still discoverable when creation fails', async t => {
  const opts = setup(t);
  const report = await R.runOvernight({...opts, runGit: args => {
    if (args[0] !== 'worktree') return {ok: true};
    fs.mkdirSync(args[4], {recursive: true});
    return {ok: false, stderr: 'checkout interrupted'};
  }, runner: async () => { throw new Error('unexpected dispatch'); }});
  const item = Q.loadQueue(opts).items[0];
  assert.equal(item.status, 'failed');
  assert.match(item.error, /checkout interrupted/);
  assert.equal(report.items[0].worktree, item.worktree);
  assert.equal(fs.existsSync(item.worktree), true);
});

const input = {item: {prompt: 'test'}, cwd: '.', mode: 'auto-edit'};
function fakeExec(onSpawn, options = {}) {
  return R.makeExecRunner({...options, spawnFn: () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    onSpawn(child);
    return child;
  }});
}
function execEvents(chunks, code, signal = null, options = {}) {
  return fakeExec(child => setImmediate(() => {
    for (const chunk of chunks) child.stdout.emit('data', chunk);
    child.emit('close', code, signal);
  }), options);
}

test('overnight exec: split UTF-8, final unterminated result and bounded declined tool list', async () => {
  const line = Buffer.from(JSON.stringify({type: 'result', ok: true, reply: '解決した', session: 's'}));
  const split = line.indexOf('解') + 1;
  const tool = JSON.stringify({type: 'tool', declined: true, command: 'npm test'}) + '\r\n';
  const r = await execEvents([tool.repeat(1000), line.subarray(0, split), line.subarray(split)], 0)(input);
  assert.equal(r.reply, '解決した');
  assert.equal(r.session, 's');
  assert.equal(r.needsConfirmation, true);
  assert.equal(r.declinedCommands.length, 20);
  assert.equal(r.ok, true);
});

test('overnight exec: a lost oversized JSON line cannot be silently treated as success', async () => {
  const r = await execEvents(['{"type":"tool","summary":"', 'x'.repeat(1000), '"}\n',
    '{"type":"result","ok":true,"session":"s"}\n'], 0, null, {maxLineChars: 64})(input);
  assert.equal(r.ok, false);
  assert.match(r.error, /line too long/);
  assert.equal(r.session, 's', 'the next line is still parsed');
});

test('overnight exec: abnormal exit overrides result.ok; exit 2 is reserved for incomplete Focus', async () => {
  for (const [code, signal] of [[1, null], [2, null], [9, null], [null, 'SIGTERM']]) {
    const r = await execEvents(['{"type":"result","ok":true}\n'], code, signal)(input);
    assert.equal(r.ok, false);
    assert.ok(r.error.includes(String(signal || code)));
  }
  const incomplete = await execEvents(['{"type":"result","ok":true,"completed":false}\n'], 2)(input);
  assert.equal(incomplete.ok, true);
  assert.equal(incomplete.focusStatus, 'incomplete');
});

test('overnight exec: no cross-account retry after a start, tool, session, or missing result', async t => {
  const failure = '{"type":"result","ok":false,"error":"HTTP 502"}\n';
  assert.equal((await execEvents([failure], 1)(input)).beforeStart, true);
  for (const events of [
    ['{"type":"start","session":"s"}\n', failure],
    ['{"type":"tool","ok":true}\n', failure],
    ['{"type":"result","session":"s","ok":false,"error":"ECONNRESET"}\n'],
    ['{"type":"start","session":"s"}\n'],
  ]) {
    const opts = setup(t);
    const calls = [];
    const runner = execEvents(events, 1);
    const report = await R.runOvernight({...opts,
      statusesFn: async () => [{id: 'a', available: true, percentUsed: 5}, {id: 'b', available: true, percentUsed: 10}],
      runner: args => { calls.push(args.account); return runner(args); }});
    assert.deepEqual(calls, ['a']);
    assert.equal(report.items[0].status, 'failed');
  }
});

test('overnight exec: missing close after timeout retains worktree and proceeds to next task', {timeout: 5000}, async t => {
  const opts = setup(t, ['hung', 'healthy']);
  const signals = [], snapshots = [];
  let detached = false;
  const hung = fakeExec(child => {
    child.kill = (signal = 'SIGTERM') => { signals.push(signal); throw new Error('cannot terminate'); };
    child.unref = () => { detached = true; };
    setImmediate(() => child.stdout.emit('data', '{"type":"start","session":"partial"}\n'));
  }, {timeoutMs: 50, killGraceMs: 10});
  const report = await R.runOvernight({...opts, runGit: (args, cwd) => {
    if (args[0] === 'status' || args[1] === 'remove') snapshots.push(args[1] === 'remove' ? args.at(-1) : cwd);
    return {ok: true, stdout: ''};
  }, runner: async args => args.item.prompt === 'hung' ? hung(args) : {ok: true}});
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(detached, true);
  assert.deepEqual(report.items.map(i => i.status), ['failed', 'done']);
  assert.match(report.items[0].error, /timed out/);
  assert.ok(report.items[0].worktree);
  assert.ok(!snapshots.includes(report.items[0].worktree));
  assert.equal(report.items[0].session, 'partial');
});

test('overnight recheck: a later task changed to blocked during an earlier task cannot run', async t => {
  const opts = setup(t, ['first', 'cancelled', 'third']);
  const ran = [];
  const report = await R.runOvernight({...opts, maxTasks: 2, runner: async ({item}) => {
    ran.push(item.prompt);
    if (item.prompt === 'first') Q.updateQueue(q => { q.items[1].status = 'blocked'; }, opts);
    return {ok: true};
  }});
  assert.deepEqual(ran, ['first', 'third']);
  assert.deepEqual(report.items.map(i => i.status), ['done', 'skipped', 'done']);
  assert.equal(Q.loadQueue(opts).items[1].status, 'blocked');
});

test('overnight recheck: failed account-switch checkpoint cannot overwrite a concurrent edit', async t => {
  const opts = setup(t);
  const calls = [];
  await assert.rejects(R.runOvernight({...opts,
    statusesFn: async () => [{id: 'a', available: true, percentUsed: 5}, {id: 'b', available: true, percentUsed: 10}],
    runner: async ({account}) => {
      calls.push(account);
      Q.updateQueue(q => { q.items[0].note = 'changed by operator'; }, opts);
      return {ok: false, beforeStart: true, error: 'HTTP 502'};
    }}), /キューの内容が変わりました|queue changed/);
  assert.deepEqual(calls, ['a']);
  const item = Q.loadQueue(opts).items[0];
  assert.equal(item.note, 'changed by operator');
  assert.equal(item.account, 'a');
});

test('overnight recheck: a refused worktree removal never force-deletes late edits or prunes other trees', async t => {
  const opts = setup(t);
  const calls = [];
  const report = await R.runOvernight({...opts, runGit: args => {
    calls.push(args);
    if (args[1] === 'remove') return {ok: false, stderr: 'worktree contains changes'};
    return {ok: true, stdout: ''};
  }, runner: async ({cwd}) => {
    fs.mkdirSync(cwd, {recursive: true});
    fs.writeFileSync(path.join(cwd, 'late.txt'), 'keep me');
    return {ok: true};
  }});
  assert.ok(!calls.some(args => args.includes('--force') || args.includes('prune')));
  const item = Q.loadQueue(opts).items[0];
  assert.equal(item.status, 'failed');
  assert.equal(report.items[0].worktree, item.worktree);
  assert.equal(fs.readFileSync(path.join(item.worktree, 'late.txt'), 'utf8'), 'keep me');
});

// The outer guard makes a regression a bounded failure, not a stuck suite.
async function bounded(promise) {
  let handle;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      handle = setTimeout(() => reject(new Error('unbounded lookup')), 1000);
    })]);
  } finally { clearTimeout(handle); }
}
const available = [{id: 'a', available: true, percentUsed: 1}];
const never = () => new Promise(() => {});

test('overnight lookup: a hanging CLI start is bounded and cannot run on the default account', async t => {
  const opts = setup(t);
  let runs = 0, reads = 0;
  const out = await bounded(overnightCli(['start'], {baseDir: opts.baseDir,
    settings: {numberValue: () => 0, overnightApproval: () => 'edit-auto'},
    statusesFn: () => { reads++; return never(); },
    run: {runGit: opts.runGit, checkPower: opts.checkPower, statusesTimeoutMs: 15,
      runner: async () => { runs++; return {ok: true}; }}}));
  assert.equal(runs, 0);
  assert.equal(reads, 1);
  assert.equal(out.report.stoppedReason, 'accounts-unavailable');
  assert.equal(out.report.unrunCount, 1);
  assert.equal(Q.loadQueue(opts).items[0].status, 'queued');
  assert.equal(fs.existsSync(Q.runLockFile(opts)), false);
});

test('overnight lookup: a rejected inventory is not a successful empty account pool', async t => {
  const opts = setup(t);
  let runs = 0;
  const report = await R.runOvernight({...opts, statusesFn: async () => { throw new Error('lookup failed'); },
    runner: async () => { runs++; return {ok: true}; }});
  assert.equal(runs, 0);
  assert.equal(report.stoppedReason, 'accounts-unavailable');
  assert.equal(report.unrunCount, 1);
});

test('overnight lookup: a hanging refresh never reuses an old allowance', async t => {
  const opts = setup(t, ['first', 'second']);
  let reads = 0;
  const runs = [];
  const report = await bounded(R.runOvernight({...opts, statusesTimeoutMs: 15,
    statusesFn: () => ++reads === 1 ? available : never(),
    runner: async ({item}) => { runs.push(item.prompt); return {ok: true}; }}));
  assert.deepEqual(runs, ['first']);
  assert.equal(report.stoppedReason, 'accounts-unavailable');
  assert.deepEqual(Q.loadQueue(opts).items.map(i => i.status), ['done', 'queued']);
});

test('overnight lookup: no final refresh holds the completed report hostage', async t => {
  const opts = setup(t);
  let reads = 0;
  const report = await bounded(R.runOvernight({...opts, statusesTimeoutMs: 15,
    statusesFn: () => ++reads === 1 ? available : never(), runner: async () => ({ok: true})}));
  assert.equal(reads, 1);
  assert.equal(report.items[0].status, 'done');
  assert.equal(report.stoppedReason, null);
});

test('overnight lookup: a failed reset recheck does not launch or reuse a stale plan', async t => {
  const opts = setup(t);
  let wall = 5000, runs = 0;
  const report = await bounded(R.runOvernight({...opts, statusesTimeoutMs: 15,
    now: () => wall, waitForReset: true, sleep: async ms => { wall += ms; },
    statusesFn: () => wall < 6000 ? [{id: 'a', available: true, percentUsed: 100, plan: {resetsAt: 6000}}] : never(),
    runner: async () => { runs++; return {ok: true}; }}));
  assert.equal(runs, 0);
  assert.equal(report.stoppedReason, 'accounts-unavailable');
  assert.equal(Q.loadQueue(opts).items[0].status, 'queued');
});

test('overnight lookup: standalone estimate also bounds the inventory and reports an outage', async t => {
  const opts = setup(t);
  await assert.rejects(bounded(overnightCli(['estimate'], {baseDir: opts.baseDir,
    settings: {numberValue: () => 0}, statusesFn: never, statusesTimeoutMs: 15})), /アカウント候補|account choices/);
});

for (const kind of ['queue', 'run']) {
  test('overnight lock: ' + kind + ' stale-lock rename failure respects the deadline', t => {
    const opts = setup(t);
    const lock = kind === 'queue' ? Q.queueLockFile(opts) : Q.runLockFile(opts);
    fs.writeFileSync(lock, 'old:0');
    fs.utimesSync(lock, new Date(0), new Date(0));
    let clock = Date.now(), attempts = 0;
    const rename = fs.renameSync;
    t.mock.method(Date, 'now', () => (clock += 10000));
    t.mock.method(fs, 'renameSync', (from, to) => {
      // Stop injecting after five attempts so the former spin loop fails
      // the assertion instead of hanging this process indefinitely.
      if (from === lock && ++attempts <= 5) throw Object.assign(new Error('rename denied'), {code: 'EACCES'});
      return rename(from, to);
    });
    assert.throws(() => {
      if (kind === 'queue') Q.updateQueue(() => {}, opts);
      else Q.acquireRunLock(opts)();
    }, /rename denied|使用中|in use|already running|実行中/);
    assert.equal(attempts, 1);
    assert.equal(fs.readFileSync(lock, 'utf8'), 'old:0');
  });
}

test('overnight lock: an unreadable run lock is not proof its owner died', t => {
  const opts = setup(t);
  const lock = Q.runLockFile(opts);
  fs.writeFileSync(lock, 'active:' + process.pid);
  let clock = Date.now();
  const read = fs.readFileSync;
  t.mock.method(Date, 'now', () => (clock += 10000));
  const denied = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === lock) throw Object.assign(new Error('lock unreadable'), {code: 'EACCES'});
    return read(file, ...args);
  });
  assert.throws(() => Q.acquireRunLock(opts)(), /lock unreadable|already running|実行中/);
  denied.mock.restore();
  assert.equal(fs.readFileSync(lock, 'utf8'), 'active:' + process.pid);
});

test('overnight named: a pinned exhausted account must not run or switch to another with allowance', async t => {
  const opts = setup(t);
  let runs = 0;
  const report = await R.runOvernight({...opts, account: 'primary', now: () => 1000,
    statusesFn: async () => [{id: 'a', label: 'Primary', available: true, percentUsed: 100, resetsAt: 2000},
      {id: 'b', label: 'Ready', available: true, percentUsed: 1}],
    runner: async () => { runs++; return {ok: true}; }});
  assert.equal(runs, 0);
  assert.equal(report.stoppedReason, 'accounts-exhausted');
  assert.equal(report.earliestReset, 2000);
  assert.equal(Q.loadQueue(opts).items[0].status, 'queued');
});

test('overnight named: unavailable, missing, or ambiguous accounts never bypass inventory checks', async t => {
  for (const ref of ['offline', 'missing', 'shared']) {
    const opts = setup(t);
    Q.updateQueue(q => { q.items[0].account = ref; }, opts);
    let runs = 0;
    const report = await R.runOvernight({...opts, statusesFn: async () => [
      {id: 'offline', available: false, hasLogin: false},
      {id: 'a', label: 'Shared A', available: true, percentUsed: 0},
      {id: 'b', label: 'Shared B', available: true, percentUsed: 0},
    ], runner: async () => { runs++; return {ok: true}; }});
    assert.equal(runs, 0, ref);
    assert.equal(report.stoppedReason, 'accounts-unavailable');
    // Reported with its reason instead of as merely unrun, and still queued.
    assert.equal(report.items.length, 1, ref);
    assert.equal(report.items[0].status, 'deferred', ref);
    assert.ok(report.items[0].note, ref);
    assert.equal(Q.loadQueue(opts).items[0].status, 'queued', ref);
  }
});

test('overnight named: a quota wait pins the resolved ID even when labels change', async t => {
  const opts = setup(t);
  let wall = 1000;
  const seen = [];
  await R.runOvernight({...opts, account: 'prim', now: () => wall, waitForReset: true,
    sleep: async ms => { wall += ms; },
    statusesFn: async () => wall < 2000
      ? [{id: 'a', label: 'Primary', available: true, percentUsed: 100, resetsAt: 2000}]
      : [{id: 'a', label: 'Renamed', available: true, percentUsed: 50}, {id: 'b', label: 'Primary', available: true, percentUsed: 0}],
    runner: async ({account}) => { seen.push({account, wall}); return {ok: true}; }});
  assert.deepEqual(seen, [{account: 'a', wall: 2000}]);
});

test('overnight report: valid JSON of the wrong shape cannot hide or break a previous report', t => {
  const opts = setup(t);
  const good = {runId: 'run-intact', startedAt: 1, endedAt: 2, items: [{prompt: 'kept', status: 'done'}]};
  R.saveReport(good, opts);
  const dir = Q.reportsDir(opts);
  for (const bad of [null, [], {}, {runId: 'run-broken', items: {}},
    {runId: 'run-broken', items: [null]}, {runId: 'run-broken', items: [{questions: [null]}]},
    {runId: 'run-broken', items: [], unrun: [null]}]) {
    const body = JSON.stringify(!bad || Array.isArray(bad) ? bad : {...bad, startedAt: 100});
    fs.writeFileSync(path.join(dir, 'latest.json'), body);
    fs.writeFileSync(path.join(dir, 'run-broken.json'), body);
    const loaded = R.loadLatestReport(opts);
    assert.deepEqual(loaded, good);
    assert.match(R.formatReport(loaded).join('\n'), /kept/);
  }
});

test('overnight report: an interrupted latest replacement cannot hide a newer saved run', async t => {
  const opts = setup(t);
  const latest = path.join(Q.reportsDir(opts), 'latest.json');
  const previous = {runId: 'run-z', startedAt: 1000, items: [{prompt: 'older work'}]};
  const current = {runId: 'run-a', startedAt: new Date(2000).toISOString(), items: [{prompt: 'recover this', worktree: 'kept-repo'}]};
  R.saveReport(previous, opts);
  const before = fs.readFileSync(latest);
  const rename = fs.renameSync;
  const fail = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === latest) throw Object.assign(new Error('latest not replaced'), {code: 'EIO'});
    return rename(from, to);
  });
  assert.throws(() => R.saveReport(current, opts), /latest not replaced/);
  fail.mock.restore();
  R.saveReport({runId: 'run-empty', startedAt: 3000, items: []}, {...opts, updateLatest: false});
  const lines = (await overnightCli(['report'], opts)).lines.join('\n');
  assert.match(lines, /recover this/);
  assert.match(lines, /kept-repo/);
  assert.doesNotMatch(lines, /older work/);
  assert.deepEqual(fs.readFileSync(latest), before, 'a report read never rewrites the cache');
});

test('overnight report: corrupt and future-dated runs cannot displace a sound latest', t => {
  const opts = setup(t);
  const current = {runId: 'run-current', startedAt: 2000, items: [{prompt: 'recover'}]};
  R.saveReport(current, opts);
  for (const report of [
    {runId: 'run-malformed', startedAt: 3000, items: [null]},
    {runId: 'run-undated', items: [{prompt: 'unknown'}]},
    {runId: 'run-clock-skew', startedAt: Date.now() + 86400000, items: [{prompt: 'old clock'}]},
  ]) R.saveReport(report, {...opts, updateLatest: false});
  assert.deepEqual(R.loadLatestReport(opts), current);
});

test('overnight report: prefer latest on a tie, then the run name when latest is absent', t => {
  const opts = setup(t);
  const latest = path.join(Q.reportsDir(opts), 'latest.json');
  const earlier = {runId: 'run-z', startedAt: 1000, items: [{prompt: 'first'}]};
  const later = {runId: 'run-a', startedAt: new Date(1000).toISOString(), items: [{prompt: 'second'}]};
  R.saveReport(earlier, opts);
  R.saveReport(later, opts);
  assert.deepEqual(R.loadLatestReport(opts), later);
  fs.unlinkSync(latest);
  assert.deepEqual(R.loadLatestReport(opts), earlier);
});

test('overnight report: losing latest after an empty start still reveals interrupted work', async t => {
  const opts = setup(t, ['interrupted-task']);
  const worktree = path.join(opts.baseDir, 'kept-worktree');
  Q.updateQueue(q => { Object.assign(q.items[0], {status: 'running', runId: 'run-old', worktree}); }, opts);
  let now = 1000, dispatches = 0;
  const inj = {baseDir: opts.baseDir, settings: {numberValue: () => 0, overnightApproval: () => 'edit-auto'},
    run: {...opts, now: () => now, runner: async () => { dispatches++; return {ok: true}; }}};
  const first = await overnightCli(['start'], inj);
  assert.equal(first.report.recovered, 1);
  now += 1000;
  const empty = await overnightCli(['start'], inj);
  assert.equal(empty.report.items.length, 0);
  assert.equal(dispatches, 0);
  const report = async () => (await overnightCli(['report'], inj)).lines;
  const expected = await report();
  assert.ok(expected.some(line => line.includes('interrupted-task')));
  assert.ok(expected.some(line => line.includes(worktree)));
  const latest = path.join(Q.reportsDir(opts), 'latest.json');
  fs.unlinkSync(latest);
  assert.deepEqual(await report(), expected);
  fs.writeFileSync(latest, '{unfinished');
  assert.deepEqual(await report(), expected);
});

test('overnight named: one task pinned to an exhausted or unknown account does not stop the independent tasks after it', async t => {
  for (const ref of ['primary', 'missing']) {
    const opts = setup(t, ['pinned task', 'free task']);
    Q.updateQueue(q => { q.items[0].account = ref; }, opts);
    const ran = [];
    const report = await R.runOvernight({...opts, now: () => 1000,
      statusesFn: async () => [{id: 'a', label: 'Primary', available: true, percentUsed: 100, resetsAt: 2000},
        {id: 'b', label: 'Ready', available: true, percentUsed: 1}],
      runner: async ({item, account}) => { ran.push([item.prompt, account]); return {ok: true}; }});
    assert.deepEqual(ran, [['free task', 'b']], ref + ': the unpinned task still runs on an account with allowance');
    assert.equal(report.stoppedReason, null, ref);
    const pinned = report.items.find(i => i.prompt === 'pinned task');
    assert.ok(pinned && pinned.status === 'deferred' && pinned.note, ref + ': the pinned task is reported with its reason');
    const stored = Q.loadQueue(opts).items.find(i => i.prompt === 'pinned task');
    assert.equal(stored.status, 'queued', ref + ': the pinned task stays queued for a later night');
    if (ref === 'primary') assert.equal(report.earliestReset, 2000);
  }
});

test('overnight named: a run-wide account pin still stops the night when that account is exhausted', async t => {
  const opts = setup(t, ['one', 'two']);
  let runs = 0;
  const report = await R.runOvernight({...opts, account: 'primary', now: () => 1000,
    statusesFn: async () => [{id: 'a', label: 'Primary', available: true, percentUsed: 100, resetsAt: 2000},
      {id: 'b', label: 'Ready', available: true, percentUsed: 1}],
    runner: async () => { runs++; return {ok: true}; }});
  assert.equal(runs, 0);
  assert.equal(report.stoppedReason, 'accounts-exhausted');
});
