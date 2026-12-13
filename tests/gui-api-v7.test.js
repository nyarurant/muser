'use strict';
// GUI protocol v7 (docs/gui-protocol.md): accounts / models as data instead of
// the "/account as a chat message, scrape the menu" detour, this conversation's
// own changed files (session + changesSeq), and the demo serving A and B.
// Nothing here touches muse.ai: the Controller runs on fake agents (and the
// scripted DemoAgent), the account registry is the isolated test one (only the
// built-in default account, no login files, so statuses() reads no network),
// and providers come from a throwaway MUSER_PROVIDERS_FILE.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {EventEmitter} = require('node:events');

// Self-isolation guard, the same pattern as tests/controller.test.js: a bare
// `node --test tests/gui-api-v7.test.js` (no tests/setup.mjs) must not read or
// write the user's real ~/.muser either.
process.env.LOCALAPPDATA = fs.mkdtempSync(path.join(os.tmpdir(), 'muser-v7-data-'));
process.env.USERPROFILE = process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'muser-v7-home-'));

const {GuiServer} = require('../src/gui-server');
const AUTH = {authorization: 'Bearer test-token'};
function call(server, method, p, {headers = {}, body} = {}) {
  return fetch('http://127.0.0.1:' + server.port + p, {method, headers: {...headers, ...(body !== undefined ? {'content-type': 'application/json'} : {})}, body: body !== undefined ? JSON.stringify(body) : undefined});
}
function tmpdir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}

// ---------- GuiServer routing, with a fake Controller that has the v7 methods ----------

class FakeAgent extends EventEmitter {
  constructor(cwd) {
    super();
    this.cwd = cwd; this.mode = 'default'; this.session = {id: 'sess-1', turns: 0};
    this.client = {status: 'connected'}; this.device = {connected: true}; this.nodeSlot = {slot: 1};
    this.accountId = 'default'; this.local = false;
    this.shells = {kill: () => ({killed: true})};
  }
  async interrupt() {}
}
FakeAgent.DEVICE = 'fake-device';

class FakeController {
  constructor(agent) {
    this.agent = agent; this.museName = 'm'; this.listeners = new Set();
    this.s = {entries: [], busy: false, queue: [], approval: null, mode: 'default', shells: [], todos: [], agents: []};
    this.pending = []; this.outputs = [];
    this.accountSwitchReservation = null;
    this.plansSeen = [];
  }
  subscribe = fn => { this.listeners.add(fn); return () => this.listeners.delete(fn); };
  get = () => this.s;
  set(patch) { this.s = {...this.s, ...patch}; for (const fn of this.listeners) fn(); }
  async apiAccounts({plans}) {
    this.plansSeen.push(plans);
    return {accounts: [{id: 'default', label: 'default', current: true, hasLogin: true, device: true, percentUsed: plans ? 42 : null, resetsAt: null, available: true}], reserved: null, local: false};
  }
  async apiAccountSwitch(body) {
    if (body.cancel === true) return {ok: true, result: 'cancelled'};
    if (body.id === 'sub') return {ok: true, result: 'reserved'};
    if (body.id === 'nologin') return {ok: false, status: 400, error: 'ログインしていません'};
    return {ok: false, status: 404, error: 'アカウントが見つかりません: ' + body.id};
  }
  async apiModels() { return {models: [{key: 'muse:default', label: 'Museのdefault', kind: 'muse', current: true}], problems: []}; }
  async apiModelSwitch(key) {
    if (key === 'busy-one') return {ok: false, status: 409, error: '作業中はモデルを切り替えられません'};
    return {ok: true, result: 'switched'};
  }
  sessionChangesSnapshot() { return {files: ['src/a.js', 'b.txt'], seq: 5}; }
}

function makeFakeServer(t) {
  const dir = tmpdir(t, 'muser-v7-srv-');
  const agent = new FakeAgent(dir), controller = new FakeController(agent);
  const server = new GuiServer({controller, agent, token: 'test-token', port: 0, discoveryFile: path.join(dir, 'gui.json')});
  t.after(async () => { await server.close(); });
  return {server, agent, controller, dir};
}

test('v7 routes keep the Bearer auth, on both the prefixed and unprefixed forms', async t => {
  const {server} = makeFakeServer(t);
  await server.start();
  for (const [m, p] of [['GET', '/api/s/sess-1/accounts'], ['GET', '/api/s/sess-1/models'], ['POST', '/api/s/sess-1/account'], ['POST', '/api/s/sess-1/model'], ['GET', '/api/models'], ['POST', '/api/model']])
    assert.equal((await call(server, m, p, {body: m === 'POST' ? {} : undefined})).status, 401, m + ' ' + p);
  assert.equal((await call(server, 'GET', '/api/s/nope/accounts', {headers: AUTH})).status, 404, 'an unknown conversation is 404');
});

test('GET accounts (per-conversation) passes ?plans=0 through and returns the v7 shape', async t => {
  const {server, controller} = makeFakeServer(t);
  await server.start();
  const fast = await (await call(server, 'GET', '/api/s/sess-1/accounts?plans=0', {headers: AUTH})).json();
  assert.deepEqual(controller.plansSeen, [false]);
  assert.equal(fast.accounts[0].percentUsed, null, 'plans=0 answers without usage');
  assert.equal(fast.reserved, null); assert.equal(fast.local, false);
  const full = await (await call(server, 'GET', '/api/s/sess-1/accounts', {headers: AUTH})).json();
  assert.deepEqual(controller.plansSeen, [false, true]);
  assert.equal(full.accounts[0].percentUsed, 42);
  assert.equal(full.accounts[0].current, true);
});

test('POST account / model answer the switch outcome, and refusals keep their status and words', async t => {
  const {server} = makeFakeServer(t);
  await server.start();
  const reserved = await call(server, 'POST', '/api/s/sess-1/account', {headers: AUTH, body: {id: 'sub', wait: true}});
  assert.equal(reserved.status, 200); assert.deepEqual(await reserved.json(), {ok: true, result: 'reserved'});
  const cancelled = await call(server, 'POST', '/api/account', {headers: AUTH, body: {cancel: true}});
  assert.equal(cancelled.status, 200); assert.deepEqual(await cancelled.json(), {ok: true, result: 'cancelled'});
  const refused = await call(server, 'POST', '/api/account', {headers: AUTH, body: {id: 'nologin', wait: true}});
  assert.equal(refused.status, 400); assert.match((await refused.json()).error, /ログインしていません/);
  assert.equal((await call(server, 'POST', '/api/account', {headers: AUTH, body: {id: 'ghost', wait: true}})).status, 404);
  assert.equal((await call(server, 'POST', '/api/account', {headers: AUTH, body: {}})).status, 400, 'neither id, cancel nor add is a 400');
  const models = await (await call(server, 'GET', '/api/models', {headers: AUTH})).json();
  assert.deepEqual(models, {models: [{key: 'muse:default', label: 'Museのdefault', kind: 'muse', current: true}], problems: []});
  const busy = await call(server, 'POST', '/api/model', {headers: AUTH, body: {key: 'busy-one'}});
  assert.equal(busy.status, 409, 'a busy model switch is a 409 with the reason');
  assert.match((await busy.json()).error, /作業中/);
  assert.equal((await call(server, 'POST', '/api/model', {headers: AUTH, body: {}})).status, 400, 'key is required');
  const switched = await call(server, 'POST', '/api/s/sess-1/model', {headers: AUTH, body: {key: 'muse:default'}});
  assert.equal(switched.status, 200); assert.deepEqual(await switched.json(), {ok: true, result: 'switched'});
});

test('snapshot carries changesSeq; /changes carries the session list even outside a repo', async t => {
  const {server} = makeFakeServer(t);
  await server.start();
  const snap = await (await call(server, 'GET', '/api/state', {headers: AUTH})).json();
  assert.equal(snap.changesSeq, 5);
  const changes = await (await call(server, 'GET', '/api/changes', {headers: AUTH})).json();
  assert.deepEqual(changes, {repo: false, session: ['src/a.js', 'b.txt']});
});

test('the unprefixed admin GET /api/accounts gains current / reserved / local, its own fields unchanged', async t => {
  const dir = tmpdir(t, 'muser-v7-admin-');
  const agent = new FakeAgent(dir), controller = new FakeController(agent);
  const list = [{id: 'default', label: 'default'}, {id: 'sub', label: 'sub'}];
  const admin = {
    accounts: {DEFAULT_ID: 'default', list: () => list, get: id => list.find(a => a.id === id) || null, activeId: () => 'default', threshold: () => 90, setActive() {}, rename() {}, remove: () => ({})},
    pool: {autoEnabled: () => false, statuses: async () => list.map(a => ({id: a.id, label: a.label, hasLogin: true, device: true, available: true, percentUsed: a.id === 'default' ? 42 : 7, plan: {resetsAt: 123}}))},
    setAuto() {},
  };
  const server = new GuiServer({controller, agent, token: 'test-token', port: 0, discoveryFile: path.join(dir, 'gui.json'), accountsAdmin: admin});
  t.after(async () => { await server.close(); });
  await server.start();
  const body = await (await call(server, 'GET', '/api/accounts', {headers: AUTH})).json();
  assert.equal(body.defaultId, 'default'); assert.equal(body.auto, false); assert.equal(body.threshold, 90);
  assert.deepEqual(body.accounts.map(a => [a.id, a.current, a.percentUsed, a.resetsAt]), [['default', true, 42, 123], ['sub', false, 7, 123]]);
  assert.equal(body.reserved, null); assert.equal(body.local, false);
});

// ---------- The real Controller: switch judgements as values ----------

class CtrlFakeAgent extends EventEmitter {
  constructor(cwd, over = {}) {
    super();
    Object.assign(this, {mode: 'default', cwd, session: {id: 'ctrl-1', turns: 0}, ctx: {readFiles: new Set(), todos: []}, client: {status: 'connected'}, allowAlways: new Set(), device: {connected: true}, accountId: 'default', accountLabel: 'default', local: false, busy: false}, over);
  }
  providerKey() { return this.local ? this.provider.id : 'muse:' + (this.accountId || 'default'); }
  async useProvider(p) { this.provider = p; this.local = !!p; this.emit('provider', {provider: p}); }
}
async function makeController(t, agent) {
  const {Controller} = await import('../src/ui/controller.mjs');
  const ctrl = new Controller({agent, museName: 'm', version: 't', onExit() {}});
  t.after(() => { try { clearTimeout(ctrl.flashTimer); } catch {} });
  return ctrl;
}

test('requestAccountSwitch reports its judgements as values (no login, no device, same, reserved, cancelled)', async t => {
  const dir = tmpdir(t, 'muser-v7-ctrl-');
  const agent = new CtrlFakeAgent(dir);
  const ctrl = await makeController(t, agent);
  assert.deepEqual(await ctrl.requestAccountSwitch({id: 'sub', label: 'sub'}, {hasLogin: false, device: true}), {ok: false, status: 400, error: 'sub はログインしていません。`/account login sub` でログインしてください。'});
  const noDevice = await ctrl.requestAccountSwitch({id: 'sub', label: 'sub'}, {hasLogin: true, device: false});
  assert.equal(noDevice.ok, false); assert.equal(noDevice.status, 400); assert.match(noDevice.error, /未登録/);
  assert.deepEqual(await ctrl.requestAccountSwitch({id: 'default', label: 'default'}, null), {ok: true, result: 'same'});
  ctrl.set({busy: true});
  assert.deepEqual(await ctrl.requestAccountSwitch({id: 'sub', label: 'sub'}, {hasLogin: true, device: true}), {ok: true, result: 'reserved'});
  assert.deepEqual(ctrl.accountSwitchReservation, {id: 'sub', label: 'sub', auto: false});
  assert.deepEqual(await ctrl.apiAccountSwitch({cancel: true}), {ok: true, result: 'cancelled'});
  assert.equal(ctrl.accountSwitchReservation, null);
  // Picking the current account while a switch is reserved cancels it too.
  await ctrl.requestAccountSwitch({id: 'sub', label: 'sub'}, {hasLogin: true, device: true});
  assert.deepEqual(await ctrl.requestAccountSwitch({id: 'default', label: 'default'}, null), {ok: true, result: 'cancelled'});
});

test('apiAccounts / apiAccountSwitch against the isolated registry (default account only, no network)', async t => {
  const dir = tmpdir(t, 'muser-v7-ctrl-');
  const agent = new CtrlFakeAgent(dir);
  const ctrl = await makeController(t, agent);
  const r = await ctrl.apiAccounts({plans: true});
  assert.equal(r.accounts.length, 1);
  assert.deepEqual(r.accounts[0], {id: 'default', label: 'default', current: true, hasLogin: false, device: false, percentUsed: null, resetsAt: null, available: false, muse: r.accounts[0].muse, avatar: false});
  assert.equal(typeof r.accounts[0].muse, 'string', 'v8: each account names its Muse');
  assert.equal(r.reserved, null); assert.equal(r.local, false);
  assert.deepEqual(await ctrl.apiAccountSwitch({id: 'default'}), {ok: true, result: 'same'});
  const ghost = await ctrl.apiAccountSwitch({id: 'ghost'});
  assert.equal(ghost.ok, false); assert.equal(ghost.status, 404);
});

test('apiModels / apiModelSwitch with a throwaway providers file (muse + one local model)', async t => {
  const dir = tmpdir(t, 'muser-v7-ctrl-');
  const pf = path.join(dir, 'providers.json');
  fs.writeFileSync(pf, JSON.stringify({providers: [{id: 'stub', kind: 'openai', label: 'Stub', baseURL: 'http://127.0.0.1:9/v1', model: 'stub-model', contextLimit: 65536}]}));
  const prev = process.env.MUSER_PROVIDERS_FILE;
  process.env.MUSER_PROVIDERS_FILE = pf;
  t.after(() => { if (prev === undefined) delete process.env.MUSER_PROVIDERS_FILE; else process.env.MUSER_PROVIDERS_FILE = prev; });
  const agent = new CtrlFakeAgent(dir);
  const ctrl = await makeController(t, agent);
  const {models, problems} = ctrl.apiModels();
  assert.deepEqual(problems, []);
  assert.deepEqual(models, [
    {key: 'muse:default', label: 'Museのdefault', kind: 'muse', current: true, account: 'default', muse: 'Muse'},
    {key: 'stub', label: 'Stubのstub-model', kind: 'local', current: false, provider: 'Stub', model: 'stub-model', baseURL: 'http://127.0.0.1:9/v1', contextLimit: 65536},
  ]);
  assert.deepEqual(await ctrl.apiModelSwitch('stub'), {ok: true, result: 'switched'});
  assert.equal(agent.local, true);
  assert.deepEqual(await ctrl.apiModelSwitch('stub'), {ok: true, result: 'same'});
  ctrl.set({busy: true});
  const busy = await ctrl.apiModelSwitch('muse:default');
  assert.equal(busy.ok, false); assert.equal(busy.status, 409);
  ctrl.set({busy: false});
  assert.deepEqual(await ctrl.apiModelSwitch('muse:default'), {ok: true, result: 'switched'});
  assert.equal(agent.local, false);
  const ghost = await ctrl.apiModelSwitch('nope');
  assert.equal(ghost.ok, false); assert.equal(ghost.status, 404);
});

// ---------- The real Controller: this conversation's changes ----------

test('tool-end edit calls fill the session list and bump the sequence; reads and failures do not', async t => {
  const dir = tmpdir(t, 'muser-v7-changes-');
  const agent = new CtrlFakeAgent(dir);
  const ctrl = await makeController(t, agent);
  const end = call => agent.emit('tool-end', {output: '', ...call});
  end({command: 'code.read', params: {path: 'src/a.js'}, ok: true});
  end({command: 'code.edit', params: {path: 'src/a.js'}, ok: false, error: 'nope'});
  assert.deepEqual(ctrl.sessionChangesSnapshot(), {files: [], seq: 0});
  end({command: 'code.edit', params: {path: 'src/a.js'}, ok: true, view: {diff: []}});
  assert.deepEqual(ctrl.sessionChangesSnapshot(), {files: ['src/a.js'], seq: 1});
  end({command: 'code.write', params: {path: 'src/a.js'}, ok: true, view: {diff: []}});
  assert.deepEqual(ctrl.sessionChangesSnapshot(), {files: ['src/a.js'], seq: 2}, 'the same file again bumps the sequence without duplicating the entry');
  end({command: 'code.apply_patch', params: {patch: '...'}, ok: true, view: {files: [{path: path.join(dir, 'sub', 'b.txt')}, {path: path.join(dir, 'c.txt')}]}});
  assert.deepEqual(ctrl.sessionChangesSnapshot(), {files: ['src/a.js', 'sub/b.txt', 'c.txt'], seq: 4});
  end({command: 'code.write', params: {path: '../outside.txt'}, ok: true, view: {}});
  assert.equal(ctrl.sessionChangesSnapshot().seq, 4, 'a file outside the cwd is not a cwd-relative session change');
  assert.deepEqual(agent.session.changedFiles, ['src/a.js', 'sub/b.txt', 'c.txt'], 'the list rides the session object');
  assert.equal(agent.session.changesSeq, 4);
});

test('a resumed conversation keeps its session changes (they ride the session object)', async t => {
  const dir = tmpdir(t, 'muser-v7-changes-');
  const agent = new CtrlFakeAgent(dir, {session: {id: 'old-1', turns: 3, changedFiles: ['x.js'], changesSeq: 7}});
  const ctrl = await makeController(t, agent);
  assert.deepEqual(ctrl.sessionChangesSnapshot(), {files: ['x.js'], seq: 7});
});

// ---------- Demo: A and B run on the fake accounts / model ----------

test('demo: apiAccounts / apiModels serve the fake accounts and model; switches move state with a note only', async t => {
  const dir = tmpdir(t, 'muser-v7-demo-');
  const agent = new CtrlFakeAgent(dir, {client: {status: 'demo'}, accountId: undefined, accountLabel: undefined});
  const ctrl = await makeController(t, agent);
  const accounts = await ctrl.apiAccounts();
  assert.deepEqual(accounts.accounts.map(a => [a.id, a.percentUsed, a.current]), [['default', 42, true], ['sub', 7, false]]);
  assert.equal(accounts.local, false);
  const fast = await ctrl.apiAccounts({plans: false});
  assert.deepEqual(fast.accounts.map(a => a.percentUsed), [null, null], 'plans=0 answers without usage in demo too');
  assert.deepEqual(await ctrl.apiAccountSwitch({id: 'sub'}), {ok: true, result: 'switched'});
  assert.deepEqual(ctrl.s.account, {id: 'sub', label: 'sub'});
  assert.deepEqual(await ctrl.apiAccountSwitch({id: 'sub'}), {ok: true, result: 'same'});
  const {models} = ctrl.apiModels();
  assert.deepEqual(models.map(m => [m.key, m.kind, m.current]), [['muse:default', 'muse', false], ['muse:sub', 'muse', true], ['demo-local', 'local', false]]);
  assert.deepEqual(await ctrl.apiModelSwitch('demo-local'), {ok: true, result: 'switched'});
  assert.equal(ctrl.s.provider?.id, 'demo-local');
  assert.equal((await ctrl.apiAccounts()).local, true);
  const whileLocal = await ctrl.apiAccountSwitch({id: 'default'});
  assert.equal(whileLocal.ok, false); assert.equal(whileLocal.status, 400, 'on the local model an account switch is refused, as with a real one');
  ctrl.set({busy: true});
  const busy = await ctrl.apiModelSwitch('muse:default');
  assert.equal(busy.ok, false); assert.equal(busy.status, 409);
  ctrl.set({busy: false});
  assert.deepEqual(await ctrl.apiModelSwitch('muse:default'), {ok: true, result: 'switched'});
  assert.equal(ctrl.s.provider, null);
  assert.deepEqual(ctrl.s.account, {id: 'default', label: 'default'});
});

test('demo end to end over HTTP: accounts, models, switches, and the scripted edit in /changes', async t => {
  const {DemoAgent} = await import('../src/ui/demo.mjs');
  const {Controller} = await import('../src/ui/controller.mjs');
  const dir = tmpdir(t, 'muser-v7-demo-http-');
  const agent = new DemoAgent(dir);
  const controller = new Controller({agent, museName: 'Muse (デモ)', version: 't', onExit() {}});
  t.after(() => { try { clearTimeout(controller.flashTimer); } catch {} try { agent.close(); } catch {} });
  const server = new GuiServer({controller, agent, token: 'test-token', port: 0, discoveryFile: path.join(dir, 'gui.json')});
  t.after(async () => { await server.close(); });
  await server.start();
  const sid = agent.session.id;
  const accounts = await (await call(server, 'GET', '/api/s/' + sid + '/accounts', {headers: AUTH})).json();
  assert.deepEqual(accounts.accounts.map(a => [a.id, a.percentUsed, a.current]), [['default', 42, true], ['sub', 7, false]]);
  const sw = await call(server, 'POST', '/api/s/' + sid + '/account', {headers: AUTH, body: {id: 'sub', wait: true}});
  assert.equal(sw.status, 200); assert.deepEqual(await sw.json(), {ok: true, result: 'switched'});
  const models = await (await call(server, 'GET', '/api/models', {headers: AUTH})).json();
  assert.deepEqual(models.models.map(m => m.key), ['muse:default', 'muse:sub', 'demo-local']);
  const ms = await call(server, 'POST', '/api/model', {headers: AUTH, body: {key: 'demo-local'}});
  assert.equal(ms.status, 200); assert.deepEqual(await ms.json(), {ok: true, result: 'switched'});
  let snap = await (await call(server, 'GET', '/api/state', {headers: AUTH})).json();
  assert.equal(snap.provider?.id, 'demo-local');
  assert.equal(snap.changesSeq, 0);
  // The demo script's edit, played the way DemoAgent.tool plays it: a tool-end
  // on the agent. The session list and the sequence move without any real file.
  agent.emit('tool-end', {id: 'd1', command: 'code.edit', params: {path: 'src/webhooks/stripe.ts'}, kind: 'edit', summary: 'src/webhooks/stripe.ts', ok: true, view: {diff: []}, output: ''});
  const changes = await (await call(server, 'GET', '/api/changes', {headers: AUTH})).json();
  assert.deepEqual(changes.session, ['src/webhooks/stripe.ts']);
  snap = await (await call(server, 'GET', '/api/state', {headers: AUTH})).json();
  assert.equal(snap.changesSeq, 1);
});

test('POST account without "wait" still answers 202 at once, as before v7 (older clients time out on a slow switch)', async t => {
  const {server, controller} = makeFakeServer(t);
  await server.start();
  const seen = [];
  controller.accountCommand = id => { seen.push(id); return new Promise(() => {}); }; // a switch that never ends
  const res = await call(server, 'POST', '/api/s/sess-1/account', {headers: AUTH, body: {id: 'sub'}});
  assert.equal(res.status, 202);
  assert.deepEqual(await res.json(), {ok: true});
  assert.deepEqual(seen, ['sub'], 'the old fire-and-forget switch ran');
});

test('POST agent-stop stops a parallel agent by its tag, as the /agents menu pick does', async t => {
  const {server, agent} = makeFakeServer(t);
  const stopped = [];
  agent.agents = () => [{tag: 'a1', state: 'working'}];
  agent.stopAgent = async tag => { stopped.push(tag); };
  await server.start();
  const ok = await call(server, 'POST', '/api/s/sess-1/agent-stop', {headers: AUTH, body: {tag: 'a1'}});
  assert.equal(ok.status, 200);
  assert.deepEqual(stopped, ['a1']);
  assert.equal((await call(server, 'POST', '/api/agent-stop', {headers: AUTH, body: {tag: 'zz'}})).status, 404);
  assert.equal((await call(server, 'POST', '/api/agent-stop', {headers: AUTH, body: {}})).status, 400);
});
