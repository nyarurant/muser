'use strict';
// Never use a real server, account or discovery directory in this suite.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const {execFile} = require('node:child_process');
const {restartServer} = require('../src/server/restart');

const old = {pid: 41, startedAt: 500, port: 9000, token: 'fixture'};
const fresh = {pid: 42, startedAt: 600, port: 9001, token: 'replacement'};
const confirmation = {confirmLegacyIdle: true, expectPid: '41', expectStartedAt: '500'};
const summary = {pid: 41, startedAt: 500, version: '0.3.9', protocol: 6, setup: {phase: 'done'},
  sessions: [{id: 'a', busy: false, approval: false}]};
const idle = {busy: false, approval: null, approvalQueue: 0, question: null, queue: [], shells: [], agents: [], live: {}};

function fake({legacy = false, state = idle, patch = {}, stop = 200, staysAlive = false, replacement = fresh} = {}) {
  const live = {...summary, ...(!legacy && {canStopForUpdate: true}), ...patch};
  const posts = [];
  let starts = 0, record = old, alive = true;
  const discovery = {
    serverFile: () => 'unused',
    readServer: () => record,
    pidAlive: pid => pid === old.pid ? alive : true,
    probeServer: async info => info === old ? live : {...summary, ...replacement},
    request: async (info, method, route, body) => {
      if (method === 'GET') {
        assert.equal(route, '/api/s/a/state');
        return {status: 200, json: state};
      }
      posts.push({route, body});
      if (stop === 200 && !staysAlive) alive = false;
      return {status: stop, json: {ok: stop === 200}};
    },
  };
  const ensure = async () => {
    starts++;
    record = replacement;
    return {status: 'ready', info: record, live: {...summary, ...record}};
  };
  return {discovery, ensure, sleep: async () => {}, posts, starts: () => starts};
}

test('restart requests one conditional stop and confirms the replacement identity', async () => {
  const f = fake();
  const r = await restartServer({}, f);
  assert.deepEqual([r.ok, r.reason, r.previousPid, r.pid, r.startedAt], [true, 'restarted', 41, 42, 600]);
  assert.deepEqual(f.posts, [{route: '/api/server/stop-if-idle', body: {pid: 41, startedAt: 500}}]);
  assert.equal(f.starts(), 1);
  assert.doesNotMatch(JSON.stringify(r), /fixture|replacement/);
});

test('only an absent discovery record permits a first start; a stale confirmation never starts one', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'muser-first-start-'));
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  const file = path.join(home, '.muser', 'server.json');
  const f = fake();
  f.discovery.serverFile = () => file;
  f.discovery.readServer = () => f.starts() ? fresh : null;
  assert.equal((await restartServer(confirmation, f)).reason, 'changed');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, 'broken');
  assert.equal((await restartServer({}, f)).reason, 'unknown-state');
  assert.equal(f.starts(), 0);
  fs.unlinkSync(file);
  fs.rmdirSync(path.dirname(file));
  assert.equal((await restartServer({}, f)).reason, 'started');
  assert.ok(fs.existsSync(path.dirname(file)));
  assert.equal(f.posts.length, 0);
});

test('a race or ambiguous shutdown never escalates to manual stop or a second start', async () => {
  for (const [opts, reason] of [[{stop: 409}, 'busy'], [{stop: 404}, 'stop-failed'], [{staysAlive: true}, 'stop-failed']]) {
    const f = fake(opts);
    assert.equal((await restartServer({}, f)).reason, reason);
    assert.equal(f.posts.length, 1);
    assert.equal(f.starts(), 0);
  }
  const same = fake({replacement: {...fresh, pid: 41}});
  assert.equal((await restartServer({}, same)).reason, 'start-failed');
});

test('legacy confirmation is limited to the reviewed process and cannot override a newer refusal', async () => {
  const f = fake({legacy: true});
  const prompt = await restartServer({}, f);
  assert.deepEqual([prompt.reason, prompt.pid, prompt.startedAt], ['legacy-confirmation-required', 41, 500]);
  for (const opts of [{confirmLegacyIdle: true}, {...confirmation, expectPid: '99'}, {...confirmation, expectStartedAt: '499'}]) {
    assert.equal((await restartServer(opts, f)).ok, false);
  }
  assert.equal(f.posts.length, 0);
  assert.equal((await restartServer(confirmation, f)).reason, 'restarted');
  assert.deepEqual(f.posts, [{route: '/api/server/stop', body: {pid: 41, startedAt: 500}}]);
  for (const patch of [{canStopForUpdate: false}, {canStopForUpdate: 'true'}, {protocol: 5}, {service: true}, {sessions: undefined}]) {
    const unsafe = fake({patch});
    assert.equal((await restartServer(confirmation, unsafe)).ok, false);
    assert.equal(unsafe.posts.length, 0);
  }
});

test('legacy state must be readable and idle even when the operator confirmed', async () => {
  for (const patch of [{question: {}}, {busy: true}, {approval: {}}, {approvalQueue: 1}, {queue: ['later']},
    {shells: [{running: true}]}, {agents: [{state: 'working'}]}, {live: {bangRunning: {}}},
    {menu: {}}, {prompt: {}}, {reasonFor: true}, {limitInput: {}}, {focus: {status: 'needs_input'}}, {queue: undefined}]) {
    const f = fake({legacy: true, state: {...idle, ...patch}});
    assert.equal((await restartServer(confirmation, f)).ok, false);
    assert.equal(f.posts.length, 0);
  }
  const missing = fake({legacy: true, state: null});
  assert.equal((await restartServer(confirmation, missing)).reason, 'unknown-state');
  assert.equal(missing.posts.length, 0);
});

test('a new process or conversation appearing during legacy checks cancels the stop', async () => {
  const f = fake({legacy: true});
  let reads = 0;
  f.discovery.probeServer = async () => ++reads === 1 ? summary : {...summary, sessions: []};
  assert.equal((await restartServer(confirmation, f)).reason, 'changed');
  assert.equal(f.posts.length, 0);
  const g = fake();
  let targets = 0;
  g.discovery.readServer = () => ++targets === 1 ? old : fresh;
  assert.equal((await restartServer({}, g)).reason, 'changed');
  assert.equal(g.posts.length, 0);
});

test('bin entry: one JSON line, bound legacy confirmation, and no real shutdown', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'muser-restart-'));
  const file = path.join(home, 'server.json');
  const env = {...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: home, MUSER_SERVER_FILE: file,
    MUSER_GUI_FILE: path.join(home, 'gui.json'), MUSER_LANG: 'ja', MUSER_ENGINES: 'off'};
  const posts = [];
  let live = {...summary, pid: process.pid};
  const srv = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.method === 'POST') {
      posts.push(req.url);
      res.writeHead(409);
      return res.end('{}');
    }
    return res.end(JSON.stringify(req.url === '/api/server' ? live : idle));
  });
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => { srv.close(); fs.rmSync(home, {recursive: true, force: true}); });
  fs.writeFileSync(file, JSON.stringify({...old, pid: process.pid, port: srv.address().port}));
  const run = (...args) => new Promise((resolve, reject) => {
    execFile(process.execPath, [path.resolve(__dirname, '../bin/muser.js'), 'server', 'restart', '--json', ...args],
      {env, cwd: home, timeout: 12000, windowsHide: true}, (error, stdout, stderr) => {
        try { resolve([error?.code || 0, JSON.parse(stdout)]); }
        catch { reject(new Error('invalid output: ' + stdout + stderr)); }
      });
  });
  const [code, prompt] = await run();
  assert.deepEqual([code, prompt.reason, prompt.pid, prompt.startedAt], [2, 'legacy-confirmation-required', process.pid, 500]);
  assert.equal((await run('--confirm-legacy-idle'))[0], 1);
  assert.equal((await run('--expect-pid', String(process.pid), '--expect-started-at', '501'))[1].reason, 'changed');
  assert.equal(posts.length, 0);
  const confirmed = await run('--confirm-legacy-idle', '--expect-pid', String(prompt.pid), '--expect-started-at', String(prompt.startedAt));
  assert.deepEqual([confirmed[0], confirmed[1].reason], [2, 'busy']);
  live = {...live, canStopForUpdate: true};
  assert.equal((await run())[0], 2);
  assert.deepEqual(posts, ['/api/server/stop', '/api/server/stop-if-idle']);
});

test('legacy: work that starts after the first state check but before the stop cancels the stop', async () => {
  // A question, a queued message or a shell leaves the summary's busy/approval false,
  // so only the conversation state read again right before the stop can see it.
  for (const late of [{question: {}}, {queue: ['later']}, {shells: [{running: true}]}]) {
    const f = fake({legacy: true});
    let reads = 0;
    const request = f.discovery.request;
    f.discovery.request = async (info, method, route, body) =>
      method === 'GET' ? {status: 200, json: ++reads === 1 ? idle : {...idle, ...late}} : request(info, method, route, body);
    const r = await restartServer(confirmation, f);
    assert.equal(r.reason, 'busy', JSON.stringify(late));
    assert.equal(f.posts.length, 0, 'no unconditional stop was sent');
    assert.equal(reads, 2, 'the state was read again right before the stop');
  }
});
