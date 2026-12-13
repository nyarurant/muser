'use strict';
// agy as a /model engine (src/engines/agy.js + agy-acp-host.js): muser is the skin, agy runs the
// turn. Driven against tests/fixtures/fake-agy-acp.js (the session/update shapes of agy 1.5.18,
// same fixture as the dashboard's tests) through the real Agent and Controller paths.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {EventEmitter} = require('node:events');

const FAKE = path.join(__dirname, 'fixtures', 'fake-agy-acp.js');
const agy = require('../src/engines/agy');
const engines = require('../src/engines');
const providers = require('../src/providers');
const {Agent} = require('../src/agent');
const sessions = require('../src/sessions');

function tmpdir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muser-engine-agy-test-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}
function withEnv(t, vars) {
  const prev = {};
  for (const [k, v] of Object.entries(vars)) { prev[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  agy.resetHost(); engines.resetDetection();
  t.after(() => { for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } agy.resetHost(); engines.resetDetection(); });
}
// The fake agy writes one JSON line per request it got into FAKE_AGY_LOG.
function fakeAgy(t) {
  const log = path.join(tmpdir(t), 'agy.log');
  withEnv(t, {MUSER_AGY_FAKE: FAKE, FAKE_AGY_LOG: log, MUSER_ENGINES: undefined, MUSER_PROVIDERS_FILE: path.join(tmpdir(t), 'providers.json')});
  return () => { try { return fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };
}
function stubMuseClient() {
  const c = new EventEmitter();
  c.status = 'connected'; c.ws = {readyState: 1};
  c.history = async () => ({chat_events: []});
  c.request = async () => ({session: {status: 'working'}});
  c.subscribe = async () => {}; c.subscribeAgent = async () => {}; c.closeAgentSubscription = () => {};
  c.cancel = async () => {}; c.disconnect = () => {};
  return c;
}
const AGY = {id: 'agy', kind: 'agy', label: 'agy', model: '既定のモデル', engine: true};
function makeAgent(t, {mode = 'default'} = {}) {
  const cwd = tmpdir(t);
  const a = new Agent({client: stubMuseClient(), auth: {saved: {}, vm: async () => { throw new Error('no vm in tests'); }}, cwd, mode, session: sessions.create(cwd), focusEnabled: false, provider: AGY});
  a.approver = async () => ({allow: true});
  t.after(() => { try { a.close(); } catch {} });
  return {a, cwd};
}
function record(a) {
  const ev = [];
  for (const name of ['text', 'message-done', 'tool-start', 'tool-end', 'thinking', 'todos']) a.on(name, e => ev.push([name, e]));
  return ev;
}

// ---------- mapping ----------

test('toCall: agy commands, edits and reads become muser call records', () => {
  const run = agy.toCall({toolCallId: 'c1', kind: 'execute', title: 'echo hi', rawInput: {CommandLine: 'echo hi'}});
  assert.equal(run.command, 'system.run'); assert.equal(run.kind, 'exec'); assert.equal(run.params.command, 'echo hi'); assert.equal(run.engine, 'agy');
  const edit = agy.toCall({toolCallId: 'c2', kind: 'edit', title: 'Write notes.txt', rawInput: {Path: 'notes.txt'}});
  assert.equal(edit.command, 'code.write'); assert.equal(edit.params.path, 'notes.txt');
  const other = agy.toCall({toolCallId: 'c3', kind: 'search', title: 'Search foo in src'});
  assert.equal(other.command, 'Search'); assert.equal(other.summary, 'foo in src');
});

test('finishCall: the exit code line is taken out of the output and the tail kept', () => {
  const call = agy.toCall({toolCallId: 'c1', kind: 'execute', rawInput: {command: 'npm test'}});
  const {call: done, result} = agy.finishCall(call, 'Command exited with code 2.\nCommand output:\na\nb\n', false);
  assert.deepEqual(done.view, {tail: ['a', 'b'], exit: 2});
  assert.deepEqual(result, {ok: true, payload: {output: 'a\nb'}});
  assert.equal(agy.finishCall(call, 'boom', true).result.ok, false);
});

test('todosOf: agy plan entries become muser todos', () => {
  assert.deepEqual(agy.todosOf({entries: [{content: 'a', status: 'in_progress', priority: 'high'}, {content: 'b', status: 'weird'}, {nope: 1}]}),
    [{content: 'a', status: 'in_progress'}, {content: 'b', status: 'pending'}]);
});

// ---------- /model ----------

test('/model lists agy only when it is installed (and never with MUSER_ENGINES=off)', (t) => {
  fakeAgy(t);
  const labels = () => providers.choices().choices.map(c => c.label);
  assert.ok(labels().includes('agyの既定のモデル'));
  assert.equal(providers.resolve('agy').choice.kind, 'agy');
  process.env.MUSER_ENGINES = 'off'; engines.resetDetection();
  assert.ok(!labels().some(l => l.startsWith('agy')));
});

test('/model: agy is not listed on a PC without agy', (t) => {
  // tests/setup.mjs points HOME and LOCALAPPDATA at empty folders: no agy.exe, no agy store.
  withEnv(t, {MUSER_AGY_FAKE: undefined, MUSER_ENGINES: undefined, PATH: ''});
  assert.equal(agy.available(), false);
  assert.deepEqual(engines.detected({fresh: true}), []);
});

// ---------- a whole turn through Agent.send ----------

test('a turn on agy: thinking, reply text, the tool call and the end reach the screen events', async (t) => {
  const log = fakeAgy(t);
  const {a} = makeAgent(t);
  assert.equal(a.local, true); assert.ok(a.engine);
  const ev = record(a);
  await a.send('hello');
  const names = ev.map(e => e[0]);
  const thinking = ev.filter(e => e[0] === 'thinking');
  assert.equal(thinking.at(-1)[1].done, true); assert.equal(thinking.at(-1)[1].text, 'thinking');
  assert.ok(names.indexOf('thinking') < names.indexOf('text'), 'thinking comes before the reply');
  const start = ev.find(e => e[0] === 'tool-start')[1], end = ev.find(e => e[0] === 'tool-end')[1];
  assert.equal(start.command, 'system.run'); assert.equal(start.params.command, 'echo hi');
  assert.equal(end.ok, true); assert.equal(end.output, 'hi'); assert.deepEqual(end.view.tail, ['hi']);
  const done = ev.filter(e => e[0] === 'message-done').map(e => e[1].text);
  assert.deepEqual(done, ['Running ', 'done'], 'the text before the tool and after it are two messages');
  // A new muser chat made a new agy session, and the link was kept.
  assert.equal(log().filter(r => r.method === 'session/new').length, 1);
  assert.equal(agy.loadLink(a.session.id), 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
  // The next turn resumes the same agy session.
  await a.send('again');
  assert.equal(log().filter(r => r.method === 'session/new').length, 1);
  const resumes = log().filter(r => r.method === 'session/resume');
  assert.equal(resumes.at(-1).params.sessionId, 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
  const modes = log().filter(r => r.method === 'session/set_config_option' && r.params.configId === 'mode').map(r => r.params.value);
  assert.ok(modes.length && modes.every(m => m === 'default'), 'muser default mode = agy default mode');
});

test('agy permission requests go to muser\'s approval box; the answer goes back to agy', async (t) => {
  fakeAgy(t);
  const {a} = makeAgent(t);
  const asked = [];
  const outcomes = [];
  a.on('message-done', e => outcomes.push(e.text));
  for (const answer of [{allow: true}, {allow: true, always: 'x'}, {allow: false}]) {
    a.approver = async call => { asked.push(call); return answer; };
    await a.send('permission please');
  }
  assert.equal(asked.length, 3);
  assert.equal(asked[0].command, 'code.write'); assert.equal(asked[0].params.path, 'notes.txt'); assert.equal(asked[0].engine, 'agy');
  assert.deepEqual(outcomes.map(o => JSON.parse(o.replace('outcome=', '')).optionId), ['allow', 'always', 'deny']);
});

test('bypass mode lets agy run without asking', async (t) => {
  const log = fakeAgy(t);
  const {a} = makeAgent(t, {mode: 'bypass'});
  let asked = 0;
  a.approver = async () => { asked++; return {allow: false}; };
  const texts = [];
  a.on('message-done', e => texts.push(e.text));
  await a.send('permission please');
  assert.equal(asked, 0);
  assert.match(texts.at(-1), /"optionId":"allow"/);
  assert.equal(log().find(r => r.method === 'session/set_config_option' && r.params.configId === 'mode').params.value, 'auto');
});

test('Esc stops the agy turn (session/cancel) and the turn ends as stopped', async (t) => {
  const log = fakeAgy(t);
  const {a} = makeAgent(t);
  const sent = a.send('wait for me');
  for (let i = 0; i < 100 && !log().some(r => r.method === 'session/prompt'); i++) await new Promise(r => setTimeout(r, 20));
  await a.interrupt();
  await sent.catch(() => {});
  assert.ok(log().some(r => r.method === 'session/cancel'), 'agy was told to cancel');
  assert.equal(a.busy, false);
});

// ---------- the screen ----------

test('Controller: the thinking is one folded entry, the tool and the reply are drawn', async (t) => {
  fakeAgy(t);
  const {a} = makeAgent(t);
  a.device = {connected: true, disconnect() {}};
  const {Controller} = await import('../src/ui/controller.mjs');
  const ctrl = new Controller({agent: a, museName: 'm', version: 't', onExit() {}});
  await a.send('hello');
  await new Promise(r => setTimeout(r, 30));
  const entries = ctrl.get().entries;
  const types = entries.map(e => e.type);
  assert.ok(types.includes('thinking')); assert.ok(types.includes('tool'));
  assert.equal(entries.find(e => e.type === 'thinking').text, 'thinking');
  assert.ok(types.indexOf('thinking') < types.indexOf('tool'));
  assert.ok(entries.some(e => e.type === 'md' && /done/.test(e.src || '')));
  const {drawEntry} = await import('../src/ui/fs/draw/index.mjs');
  const lines = drawEntry({type: 'thinking', text: 'one\ntwo\nthree\nfour\nfive'}, {cols: 60, W: 59});
  const plain = lines.map(l => l.replace(/\x1b\[[0-9;]*m/g, ''));
  assert.equal(plain[0], '✻ 考えたこと');
  assert.deepEqual(plain.slice(1, 4), ['  one', '  two', '  three']);
  assert.match(plain[4], /ほか 2 行/);
});

test('/model offers agy\'s own models after its first conversation; the picked one is set on the session', async (t) => {
  const log = fakeAgy(t);
  const {a} = makeAgent(t);
  await a.send('hello');
  const c = providers.resolve('agy.gemini-4-neon').choice;
  assert.ok(c); assert.equal(c.label, 'agyのGemini 4 Neon');
  await a.useProvider(c.provider);
  await a.send('hello again');
  const models = log().filter(r => r.method === 'session/set_config_option' && r.params.configId === 'model').map(r => r.params.value);
  // A model switch keeps the conversation (src/agent.js useProvider): the same agy session goes on,
  // with the picked model set for the turn.
  assert.equal(models.at(-1), 'gemini-4-neon', 'set on the turn');
  assert.equal(log().filter(r => r.method === 'session/new').length, 1, 'no new agy session');
});

test('agy: its plan use is read after a turn (agy -p /usage) and kept for /usage', async () => {
  const agyEngine = require('../src/engines/agy');
  const u = require('../src/engines/usage');
  const data = {groups: [
    {name: 'Claude models', buckets: [{window: '5h', remaining_fraction: 0.1, reset_time: '2026-12-09T10:00:00Z'}]},
    {name: 'Gemini models', buckets: [
      {window: '5h', remaining_fraction: 0.75, reset_time: '2026-12-09T10:00:00Z'},
      {window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z'},
    ]},
  ]};
  assert.deepEqual(u.fromAgyUsage(data).map(w => [w.name, w.usedPercent, w.resetsAt]), [['five_hour', 25, Date.parse('2026-12-09T10:00:00Z')], ['seven_day', 0, null]]);
  let asked = 0;
  const ok = await agyEngine.refreshUsage({hostImpl: {usage: async () => { asked++; return {data}; }}, force: true});
  assert.equal(ok, true);
  assert.equal(asked, 1);
  assert.deepEqual(u.snapshot().agy.windows.map(w => [w.name, w.usedPercent]), [['five_hour', 25], ['seven_day', 0]]);
  // Not again within 5 minutes.
  assert.equal(await agyEngine.refreshUsage({hostImpl: {usage: async () => { asked++; return {data}; }}}), false);
  assert.equal(asked, 1);
});
