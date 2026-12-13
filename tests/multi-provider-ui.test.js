'use strict';
// /model follow-up fixes: the provider switch's ordering and orphan summaries, the
// connect race, the relay/reconnect guards, runLocal consuming nothing before the
// model answers, and the Controller / bin surfaces (account-switch refusal, pending
// answers expiring, context resets, /status and resume labels). Same stub server and
// construction patterns as tests/multi-provider.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {EventEmitter} = require('node:events');

const providers = require('../src/providers');
const {Agent} = require('../src/agent');
const sessions = require('../src/sessions');
const usage = require('../src/usage');
const {startStub} = require('./stub-openai-server');

function tmpdir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muser-provider-ui-test-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}
function withProvidersFile(t, content) {
  const f = path.join(tmpdir(t), 'providers.json');
  if (content !== undefined) fs.writeFileSync(f, typeof content === 'string' ? content : JSON.stringify(content));
  const prev = process.env.MUSER_PROVIDERS_FILE;
  process.env.MUSER_PROVIDERS_FILE = f;
  t.after(() => { if (prev === undefined) delete process.env.MUSER_PROVIDERS_FILE; else process.env.MUSER_PROVIDERS_FILE = prev; });
  return f;
}
function stubMuseClient() {
  const c = new EventEmitter();
  c.status = 'connected'; c.ws = {readyState: 1};
  c.calls = {history: 0, cancel: 0, disconnect: 0, request: 0, subscribe: 0};
  c.history = async () => { c.calls.history++; return {chat_events: []}; };
  c.request = async () => { c.calls.request++; return {session: {status: 'working'}}; };
  c.subscribe = async () => { c.calls.subscribe++; };
  c.subscribeAgent = async () => {};
  c.closeAgentSubscription = () => {};
  c.cancel = async () => { c.calls.cancel++; };
  c.disconnect = () => { c.calls.disconnect++; };
  return c;
}
function localProvider(stub, over = {}) {
  return {id: 'stub', kind: 'openai', label: 'Stub', baseURL: stub.baseURL, model: 'stub-model', contextLimit: 32768, toolNames: 'native', ...over};
}
function makeAgent(t, {client = stubMuseClient(), auth, provider, accountId} = {}) {
  const cwd = tmpdir(t);
  const a = new Agent({client, auth: auth || {saved: {}, vm: async () => { throw new Error('no vm in tests'); }}, cwd, session: sessions.create(cwd), focusEnabled: false, ...(provider ? {provider} : {}), ...(accountId ? {accountId} : {})});
  a.approver = async () => ({allow: true});
  t.after(() => { try { a.close(); } catch {} });
  return {a, client, cwd};
}
const tick = ms => new Promise(r => setTimeout(r, ms));

// ---------- 1: useProvider ordering + orphans ----------

test('useProvider: the provider is set before unpairOwnNode runs, and uncollected worker results ride the event', async (t) => {
  const {a} = makeAgent(t, {accountId: 'default'});
  a.workers.set('a1', {tag: 'a1', main: false, turn: null, starting: false, collected: false, state: 'done', result: 'found things', error: '', title: 'lister'});
  let localAtUnpair = null;
  a.unpairOwnNode = async () => { localAtUnpair = a.local; return false; };
  const events = [];
  a.on('provider', ev => events.push(ev));
  const ok = await a.useProvider(localProvider({baseURL: 'http://127.0.0.1:9/v1'}));
  assert.equal(ok, true);
  assert.equal(localAtUnpair, true, 'during the unpair await the window already reads as local');
  assert.equal(events.length, 1);
  assert.equal(events[0].orphans?.length, 1, 'the dropped worker result rides the provider event');
  assert.equal(events[0].orphans[0].result, 'found things');
  assert.deepEqual((a.lastSwitchOrphans || []).map(o => o.tag), ['a1']);
});

test('useProvider: a throwing provider listener does not skip the reconnect back to Muse', async (t) => {
  const stub = await startStub([]);
  t.after(() => stub.close());
  const {a} = makeAgent(t, {provider: localProvider(stub)});
  let ensured = 0;
  a.ensureConnected = async () => { ensured++; };
  a.on('provider', () => { throw new Error('listener boom'); });
  const ok = await a.useProvider(null);
  assert.equal(ok, true);
  assert.equal(a.local, false);
  assert.equal(ensured, 1, 'ensureConnected still ran after the throwing listener');
});

// ---------- 2: connectCurrent racing a switch to local ----------

test('connectCurrent: a run started before the switch to a local model leaves nothing connected', async (t) => {
  const client = stubMuseClient();
  client.status = 'disconnected'; client.ws = undefined;
  let resolveConnect = null;
  client.connect = () => new Promise(r => { resolveConnect = () => { client.status = 'connected'; client.ws = {readyState: 1}; r(); }; });
  const {a} = makeAgent(t, {client, accountId: 'default'});
  a.connectDevice = async () => { a.device = {connected: true, disconnect() { this.connected = false; }}; };
  const p = a.connectCurrent();
  await tick(10);
  assert.ok(resolveConnect, 'the connect is in flight');
  await a.useProvider(localProvider({baseURL: 'http://127.0.0.1:9/v1'}));
  assert.equal(a.local, true);
  resolveConnect();
  await assert.rejects(p, /switched to a local model/);
  assert.equal(a.device, null, 'no device link was resurrected');
  assert.equal(client.calls.subscribe, 0, 'the subscribe after the switch never ran');
});

// ---------- 3: reconnectDevice / relay guards ----------

test('reconnectDevice: a no-op on a local provider, still connects on Muse', async (t) => {
  const stub = await startStub([]);
  t.after(() => stub.close());
  const {a} = makeAgent(t, {provider: localProvider(stub)});
  let calls = 0;
  a.connectDevice = async () => { calls++; };
  await a.reconnectDevice();
  assert.equal(calls, 0);
  const m = makeAgent(t, {accountId: 'default'});
  m.a.connectDevice = async () => { calls++; };
  await m.a.reconnectDevice();
  assert.equal(calls, 1);
});

test('connectDevice: the relay takes no forwarded calls while local, and takes them on Muse', async (t) => {
  const dir = tmpdir(t);
  const prev = process.env.MUSER_RELAY_DIR;
  process.env.MUSER_RELAY_DIR = dir;
  t.after(() => { if (prev === undefined) delete process.env.MUSER_RELAY_DIR; else process.env.MUSER_RELAY_DIR = prev; });
  const stub = await startStub([]);
  t.after(() => stub.close());
  const setup = (opts) => {
    const {a} = makeAgent(t, {auth: {saved: {nodeId: 'base-x'}, vm: async () => ({})}, ...opts});
    a.nodeSlot = {base: 'base-x', slot: 1, nodeId: 'node-x', release() {}};
    a.route = () => ({tag: 'main'});
    return a;
  };
  // The vm stub carries no credentials, so the device connect itself refuses —
  // but the relay is created before it, which is what this test reads.
  const local = setup({provider: localProvider(stub)});
  await assert.rejects(local.connectDevice());
  assert.ok(local.relay, 'the relay was created');
  assert.equal(local.relay.takes({}), false, 'a local window takes no forwarded calls');
  const muse = setup({accountId: 'default'});
  await assert.rejects(muse.connectDevice());
  assert.ok(muse.relay, 'the relay was created');
  assert.equal(muse.relay.takes({}), true, 'a Muse window still takes forwarded calls it routes');
});

// ---------- 4: runLocal consumes nothing before the model answers ----------

test('runLocal: a retryable first failure (503) consumes nothing, is marked turnRetryable, and a later success consumes', async (t) => {
  const stub = await startStub([{status: 503, error: 'model is loading'}]);
  t.after(() => stub.close());
  const {a} = makeAgent(t, {provider: localProvider(stub)});
  a.pendingHandoff = 'HANDOFF NOTE';
  a.pendingTell = [{from: {sessionId: 'peer-1', name: 'peer'}, text: 'do x'}];
  await assert.rejects(a.send('hi'), e => /model is loading/.test(e.message) && e.turnRetryable === true);
  assert.equal(a.pendingHandoff, 'HANDOFF NOTE', 'the handoff is kept');
  assert.equal(a.pendingTell.length, 1, 'the tell note is kept');
  assert.equal(a.session.turns || 0, 0, 'the turn is not counted');
  stub.push({text: 'ok now', usage: {prompt: 10, completion: 2}});
  await a.send('again');
  assert.equal(a.pendingHandoff, null, 'the handoff is consumed once a turn really starts');
  assert.equal(a.pendingTell.length, 0, 'the tell note is consumed once a turn really starts');
  assert.equal(a.session.turns, 1, 'the successful turn is counted');
});

test('runLocal: a non-retryable first failure (401) is not marked turnRetryable and consumes nothing', async (t) => {
  const stub = await startStub([{text: 'x'}], {apiKey: 'right-key'});
  t.after(() => stub.close());
  const {a} = makeAgent(t, {provider: localProvider(stub)});
  a.pendingHandoff = 'HANDOFF NOTE';
  a.pendingTell = [{from: {sessionId: 'peer-1', name: 'peer'}, text: 'do x'}];
  await assert.rejects(a.send('hi'), e => !e.turnRetryable);
  assert.equal(a.pendingHandoff, 'HANDOFF NOTE');
  assert.equal(a.pendingTell.length, 1);
  assert.equal(a.session.turns || 0, 0);
});

// ---------- the Controller ----------

async function makeCtrl(t, stub, {local = false} = {}) {
  withProvidersFile(t, {providers: [{id: 'stub', kind: 'openai', label: 'Stub', baseURL: stub.baseURL, model: 'stub-model', contextLimit: 8192}]});
  const {a, cwd} = makeAgent(t, {accountId: 'default', ...(local ? {provider: localProvider(stub)} : {})});
  a.device = {connected: true, disconnect() {}};
  const {Controller} = await import('../src/ui/controller.mjs');
  const ctrl = new Controller({agent: a, museName: 'm', version: 't', onExit() {}});
  return {ctrl, a, cwd};
}
const notesOf = ctrl => ctrl.get().entries.filter(e => e.type === 'note').map(e => e.lines.join('\n'));

test('a one-round local reply is shown once: turn-start comes before the streamed text', async (t) => {
  // 2026-11-19 against a real Ollama endpoint: "hello!" got its reply printed twice. turn-start
  // fired only after the first reply had streamed, reset the terminal's sawText, and turn-end's
  // safety net printed the reply again.
  const stub = await startStub([{text: 'Hello once!', usage: {prompt: 10, completion: 3}}]);
  t.after(() => stub.close());
  const {ctrl, a} = await makeCtrl(t, stub, {local: true});
  const order = [];
  for (const ev of ['turn-start', 'text']) a.on(ev, () => { if (order.at(-1) !== ev) order.push(ev); });
  await a.send('hello!');
  await tick(20);
  assert.deepEqual(order, ['turn-start', 'text']);
  const shown = ctrl.get().entries.filter(e => e.type === 'md' && /Hello once!/.test(e.src || ''));
  assert.equal(shown.length, 1, 'the reply is printed once');
});

// ---------- 5: account switch refused while local ----------

test('requestAccountSwitch: on a local model it notes the refusal and reserves nothing, idle or busy', async (t) => {
  const stub = await startStub([]);
  t.after(() => stub.close());
  const {ctrl} = await makeCtrl(t, stub, {local: true});
  ctrl.requestAccountSwitch({id: 'sub', label: 'sub'}, null);
  ctrl.set({busy: true});
  ctrl.requestAccountSwitch({id: 'sub', label: 'sub'}, null);
  const notes = notesOf(ctrl).filter(n => n.includes('自前のモデルを使っている間はアカウントを切り替えられません'));
  assert.equal(notes.length, 2, 'both attempts are refused with the note');
  assert.equal(ctrl.accountSwitchReservation, null, 'no reservation is left to fail at every turn end');
  assert.ok(!ctrl.get().accountReserved, 'the footer shows no reserved account');
});

// ---------- 6: a provider switch expires pending answers ----------

test('provider switch: pending answers of the chat being left are expired like on an account switch', async (t) => {
  const stub = await startStub([]);
  t.after(() => stub.close());
  const {ctrl, a} = await makeCtrl(t, stub);
  const req = {done: false, resolved: null, resolve(v) { this.resolved = v; }};
  ctrl.set({approval: req, question: {id: 'q1'}});
  await ctrl.slash('/model stub');
  await tick(20);
  assert.equal(a.local, true);
  assert.deepEqual(req.resolved, {allow: false, expired: true});
  assert.equal(ctrl.get().approval, null);
  assert.equal(ctrl.get().question, null);
});

// ---------- 7: context resets + refreshPlan guard ----------

test('/new, /clear and a successful resume reset the footer context', async (t) => {
  const stub = await startStub([]);
  t.after(() => stub.close());
  const {ctrl, a} = await makeCtrl(t, stub);
  ctrl.set({context: {used: 10, limit: 100}});
  await ctrl.slash('/new');
  assert.equal(ctrl.get().context, null, '/new clears the previous chat context use');
  ctrl.set({context: {used: 10, limit: 100}});
  await ctrl.slash('/clear');
  assert.equal(ctrl.get().context, null, '/clear clears it too');
  ctrl.set({context: {used: 10, limit: 100}});
  await ctrl.showResumed({...sessions.create(a.cwd), account: 'default'});
  assert.equal(ctrl.get().context, null, 'a resumed chat starts with no context use of the previous one');
});

test('refreshPlan: a plan that lands after the window switched to a local model is not shown', async (t) => {
  const stub = await startStub([]);
  t.after(() => stub.close());
  const {ctrl, a} = await makeCtrl(t, stub);
  const orig = usage.plan;
  let resolvePlan = null;
  usage.plan = () => new Promise(r => { resolvePlan = r; });
  try {
    ctrl.planLoading = null; // disregard any startup refresh still in flight
    const p = ctrl.refreshPlan();
    assert.ok(resolvePlan, 'the plan request started');
    a.provider = localProvider(stub); // the switch landed meanwhile (assignment only)
    resolvePlan({percentUsed: 77, stubPlan: true});
    await p;
    assert.notEqual(ctrl.get().plan?.stubPlan, true, 'the Muse plan of the chat being left is not set');
  } finally { usage.plan = orig; }
});

// ---------- 9: resume lists name the model ----------

test('/resume list: a local model chat names its model, a removed provider shows its id, Muse chats are unchanged', async (t) => {
  const stub = await startStub([]);
  t.after(() => stub.close());
  const {ctrl, a} = await makeCtrl(t, stub);
  const mk = (title, over = {}) => { const s = sessions.create(a.cwd); Object.assign(s, over); sessions.touch(s, title); return s; };
  const sLocal = mk('local chat title', {provider: 'stub'});
  const sGone = mk('vanished chat title', {provider: 'gone-provider-xyz'});
  const sClaude = mk('muse chat title');
  await ctrl.slash('/resume');
  const menu = ctrl.get().menu;
  assert.ok(menu, 'the resume menu opens');
  const opt = id => menu.options.find(o => o.value === id);
  assert.ok(opt(sLocal.id)?.desc.includes('Stubのstub-model'), opt(sLocal.id)?.desc);
  assert.ok(opt(sGone.id)?.desc.includes('gone-provider-xyz'), opt(sGone.id)?.desc);
  assert.ok(opt(sClaude.id), 'the Muse chat is listed');
  assert.ok(!opt(sClaude.id).desc.includes('Stubのstub-model') && !opt(sClaude.id).desc.includes('アカウント'), opt(sClaude.id).desc);
});

test('bin resume list: a local model chat names its model, a removed provider shows its id, Muse chats are unchanged', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'muser-bin-home-'));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'muser-bin-data-'));
  t.after(() => { fs.rmSync(home, {recursive: true, force: true}); fs.rmSync(data, {recursive: true, force: true}); });
  const dir = path.join(data, 'muser');
  fs.mkdirSync(dir, {recursive: true});
  const providersFile = path.join(dir, 'providers.json');
  fs.writeFileSync(providersFile, JSON.stringify({providers: [{id: 'stub', kind: 'openai', label: 'Stub', baseURL: 'http://127.0.0.1:9/v1', model: 'stub-model'}]}));
  const entry = (id, over) => ({id, cwd: 'C:\\work', title: '', created: 0, updated: 0, turns: 2, ...over});
  fs.writeFileSync(path.join(dir, 'sessions.json'), JSON.stringify([
    entry('provstub0001', {updated: 3000, title: 'local model chat', provider: 'stub'}),
    entry('provgone0001', {updated: 2500, title: 'vanished model chat', provider: 'gone-provider-xyz'}),
    entry('musechat0001', {updated: 2000, title: 'plain muse chat'}),
  ]));
  const env = {...process.env, MUSER_LANG: 'ja', MUSER_CLIENT: '', MUSER_NO_UPDATE_CHECK: '1', USERPROFILE: home, HOME: home, LOCALAPPDATA: data, MUSER_PROVIDERS_FILE: providersFile};
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'muser.js'), 'resume'], {encoding: 'utf8', timeout: 30000, env});
  assert.equal(r.status, 0, 'the list exits cleanly: ' + r.stdout + r.stderr);
  const line = title => r.stdout.split('\n').find(l => l.includes(title)) || '';
  assert.ok(line('local model chat').includes('Stubのstub-model'), line('local model chat'));
  assert.ok(line('vanished model chat').includes('gone-provider-xyz'), line('vanished model chat'));
  assert.ok(!line('plain muse chat').includes('Stub'), line('plain muse chat'));
});

// ---------- 8: /status on a local model (fullscreen draw) ----------

test('/status rows: a local model leads, the Muse rows read as not used instead of disconnected', async () => {
  const {drawStatus} = await import('../src/ui/fs/draw/entries/status.mjs');
  class FakeAgent { constructor(over) { Object.assign(this, over); } }
  FakeAgent.DEVICE = 'test-pc';
  const base = {client: {status: 'disconnected'}, session: {id: 'sess-1', title: 'chat'}, cwd: 'C:\\work', mode: 'default', device: {connected: false}, nodeSlot: null};
  const local = new FakeAgent({...base, local: true, provider: {id: 'stub', kind: 'openai', label: 'Stub', baseURL: 'http://127.0.0.1:9/v1', model: 'stub-model'}, providerContext: {used: 410, limit: 8192, estimated: false}});
  const text = drawStatus({}, {ctrl: {agent: local, museName: 'muse'}, W: 80, cols: 80}).join('\n');
  assert.ok(text.includes('Stubのstub-model'), text);
  assert.ok(text.includes('http://127.0.0.1:9/v1'), text);
  assert.ok(text.includes('ctx 5%'), text);
  assert.ok(text.includes('この会話では使いません'), text);
  assert.ok(!text.includes('未接続'), text);
  const muse = new FakeAgent({...base});
  const mtext = drawStatus({}, {ctrl: {agent: muse, museName: 'muse'}, W: 80, cols: 80}).join('\n');
  assert.ok(mtext.includes('未接続'), mtext);
  assert.ok(!mtext.includes('この会話では使いません'), mtext);
});
