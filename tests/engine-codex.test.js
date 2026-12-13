'use strict';
// Codex as a /model engine (src/engines/codex.js): muser is the skin, `codex app-server` runs the
// turn. Driven against tests/fixtures/fake-codex.js through the real Agent path.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {EventEmitter} = require('node:events');

const FAKE = path.join(__dirname, 'fixtures', 'fake-codex.js');
const codex = require('../src/engines/codex');
const engines = require('../src/engines');
const providers = require('../src/providers');
const {Agent} = require('../src/agent');
const sessions = require('../src/sessions');

function tmpdir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muser-engine-codex-test-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}
function fakeCodex(t) {
  const log = path.join(tmpdir(t), 'codex.log');
  const vars = {MUSER_CODEX_FAKE: FAKE, FAKE_CODEX_LOG: log, MUSER_ENGINES: undefined, MUSER_AGY_FAKE: undefined, MUSER_CLAUDE_FAKE: undefined, MUSER_PROVIDERS_FILE: path.join(tmpdir(t), 'providers.json')};
  const prev = {};
  for (const [k, v] of Object.entries(vars)) { prev[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  engines.resetDetection();
  t.after(() => { for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } engines.resetDetection(); });
  return () => { try { return fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };
}
function stubMuseClient() {
  const c = new EventEmitter();
  c.status = 'connected'; c.ws = {readyState: 1};
  c.history = async () => ({chat_events: []}); c.request = async () => ({session: {status: 'working'}});
  c.subscribe = async () => {}; c.subscribeAgent = async () => {}; c.closeAgentSubscription = () => {};
  c.cancel = async () => {}; c.disconnect = () => {};
  return c;
}
const CODEX = {id: 'codex', kind: 'codex', label: 'Codex', model: '既定のモデル', engine: true};
function makeAgent(t, {mode = 'default'} = {}) {
  const cwd = tmpdir(t);
  const a = new Agent({client: stubMuseClient(), auth: {saved: {}, vm: async () => { throw new Error('no vm in tests'); }}, cwd, mode, session: sessions.create(cwd), focusEnabled: false, provider: CODEX});
  a.approver = async () => ({allow: true});
  t.after(() => { try { a.close(); } catch {} });
  return {a, cwd};
}
function record(a) {
  const ev = [];
  for (const name of ['text', 'message-done', 'tool-start', 'tool-end', 'thinking', 'todos']) a.on(name, e => ev.push([name, e]));
  return ev;
}

test('Codex items become muser call records', () => {
  assert.equal(codex.toCall({id: 'c', type: 'commandExecution', command: 'ls -la'}).params.command, 'ls -la');
  const fc = codex.toCall({id: 'f', type: 'fileChange', changes: [{path: 'a.txt'}, {path: 'b.txt'}]});
  assert.equal(fc.kind, 'edit'); assert.equal(fc.params.path, 'a.txt'); assert.equal(fc.summary, 'a.txt, b.txt');
  const {call, result} = codex.finishCall(codex.toCall({id: 'c', type: 'commandExecution', command: 'x'}), {type: 'commandExecution', status: 'completed', aggregatedOutput: 'a\nb\n', exitCode: 3});
  assert.deepEqual(call.view, {tail: ['a', 'b'], exit: 3}); assert.equal(result.payload.output, 'a\nb');
  assert.deepEqual(codex.todosOf([{step: 'x', status: 'inProgress'}, {step: 'y', status: 'completed'}]), [{content: 'x', status: 'in_progress'}, {content: 'y', status: 'completed'}]);
});

test('/model lists Codex when it is installed', (t) => {
  fakeCodex(t);
  assert.ok(providers.choices().choices.some(c => c.label === 'Codexの既定のモデル'));
});

test('a turn on Codex: thinking, the command, the edit, the plan and the reply; the thread is resumed next time', async (t) => {
  const log = fakeCodex(t);
  const {a} = makeAgent(t);
  const ev = record(a);
  await a.send('hello');
  const th = ev.filter(e => e[0] === 'thinking');
  assert.equal(th.at(-1)[1].done, true); assert.equal(th.at(-1)[1].text, 'Plan the change.');
  const ends = ev.filter(e => e[0] === 'tool-end').map(e => e[1]);
  assert.equal(ends[0].command, 'system.run'); assert.equal(ends[0].output, 'hi');
  assert.equal(ends[1].command, 'code.write'); assert.equal(ends[1].params.path, 'C:\\x\\a.txt');
  assert.deepEqual(ev.find(e => e[0] === 'todos')[1], [{content: 'run it', status: 'completed'}, {content: 'edit it', status: 'in_progress'}]);
  assert.deepEqual(ev.filter(e => e[0] === 'message-done').map(e => e[1].text), ['Running.', 'All done.']);
  assert.equal(codex.loadLink(a.session.id), 'thr_fake_1');
  const start = log().find(m => m.method === 'turn/start').params;
  assert.equal(start.approvalPolicy, 'untrusted'); assert.equal(start.input[0].text, 'hello');
  await a.send('again');
  assert.equal(log().filter(m => m.method === 'thread/start').length, 1);
  assert.equal(log().filter(m => m.method === 'thread/resume').at(-1).params.threadId, 'thr_fake_1');
});

test('Codex approval requests go to muser\'s approval box; the decision goes back', async (t) => {
  const log = fakeCodex(t);
  const {a} = makeAgent(t);
  const asked = [];
  const texts = [];
  a.on('message-done', e => texts.push(e.text));
  for (const answer of [{allow: true}, {allow: true, always: 'k'}, {allow: false}]) {
    a.approver = async call => { asked.push(call); return answer; };
    await a.send('permission please');
  }
  assert.equal(asked[0].command, 'system.run'); assert.equal(asked[0].params.command, 'rm -rf build'); assert.equal(asked[0].engine, 'codex');
  assert.deepEqual(texts, ['decision=accept', 'decision=acceptForSession', 'decision=decline']);
  assert.equal(log().filter(m => m.result?.decision).length, 3);
});

test('bypass uses never + full access; a failed turn reports its error; Esc interrupts', async (t) => {
  const log = fakeCodex(t);
  const {a} = makeAgent(t, {mode: 'bypass'});
  await a.send('hello');
  assert.equal(log().find(m => m.method === 'turn/start').params.approvalPolicy, 'never');
  const ends = [];
  a.on('turn-end', e => ends.push(e));
  await a.send('fail please').catch(() => {});
  assert.equal(ends.at(-1).ok, false); assert.match(ends.at(-1).error, /stream disconnected/);
  const sent = a.send('wait for me');
  for (let i = 0; i < 100 && !log().some(m => m.method === 'turn/start' && m.params.input[0].text === 'wait for me'); i++) await new Promise(r => setTimeout(r, 20));
  await new Promise(r => setTimeout(r, 100));
  await a.interrupt();
  await sent.catch(() => {});
  assert.ok(log().some(m => m.method === 'turn/interrupt'), 'Codex was told to interrupt');
  assert.equal(a.busy, false);
});

test('/model offers the models Codex listed during a turn; the picked one goes to turn/start', async (t) => {
  const log = fakeCodex(t);
  const {a} = makeAgent(t);
  await a.send('hello');
  await new Promise(r => setTimeout(r, 100));
  const c = providers.resolve('codex.gpt-5.5-mini').choice;
  assert.ok(c, 'the model is listed'); assert.equal(c.label, 'CodexのGPT-5.5 mini');
  await a.useProvider(c.provider);
  await a.send('hello again');
  assert.equal(log().filter(m => m.method === 'turn/start').at(-1).params.model, 'gpt-5.5-mini');
  // A model switch keeps the conversation (src/agent.js useProvider): the same thread goes on, on the new model.
  assert.equal(log().filter(m => m.method === 'thread/start').length, 1);
  assert.equal(log().filter(m => m.method === 'thread/resume').at(-1).params.threadId, 'thr_fake_1');
});

test('Codex: the plan usage read during a turn is kept for /usage and the models API', async (t) => {
  fakeCodex(t);
  const {a} = makeAgent(t);
  await a.send('hello');
  await new Promise(r => setTimeout(r, 100));
  const u = require('../src/engines/usage');
  assert.deepEqual(u.snapshot().codex.windows.map(w => [w.name, w.usedPercent]), [['five_hour', 12], ['seven_day', 40]]);
});

test('Codex: another signed-in home under ~/.codex-accounts is another account in /model; it runs with its CODEX_HOME, not on the shared server', async (t) => {
  const log = fakeCodex(t);
  const root = tmpdir(t), home = path.join(root, 'codex2');
  fs.mkdirSync(home, {recursive: true}); fs.writeFileSync(path.join(home, 'auth.json'), '{}');
  fs.mkdirSync(path.join(root, 'codex3')); // no auth.json: not an account
  const prev = process.env.MUSER_CODEX_ACCOUNTS_DIR; process.env.MUSER_CODEX_ACCOUNTS_DIR = root; engines.resetDetection();
  t.after(() => { if (prev === undefined) delete process.env.MUSER_CODEX_ACCOUNTS_DIR; else process.env.MUSER_CODEX_ACCOUNTS_DIR = prev; engines.resetDetection(); });
  assert.deepEqual(codex.profiles(), ['codex2']);
  const c = providers.resolve('codex@codex2').choice;
  assert.ok(c); assert.equal(c.label, 'Codex（codex2）の既定のモデル');
  assert.ok(!providers.resolve('codex@codex3').choice);
  const {a} = makeAgent(t);
  await a.useProvider(c.provider);
  await a.send('hello');
  assert.equal(log().filter(r => 'codexHome' in r).at(-1).codexHome, home);
  await new Promise(r => setTimeout(r, 100));
  assert.ok(require('../src/engines/usage').snapshot()['codex@codex2'], "that account's usage is kept apart");
});
