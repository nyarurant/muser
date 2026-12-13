'use strict';
// agent.spawn's `model`: a parallel agent started by Muse runs on another /model provider
// (a local OpenAI-compatible model here, against tests/stub-openai-server.js; engines take the
// same per-worker route through Agent.providerOf). agent.wait hands Muse the agent's running
// account (`updates`: thinking, progress, tool calls, messages) besides its final reply.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {EventEmitter} = require('node:events');

const {Agent, preamble} = require('../src/agent');
const sessions = require('../src/sessions');
const {startStub} = require('./stub-openai-server');

function tmpdir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muser-spawn-model-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}
function withProviders(t, list) {
  const f = path.join(tmpdir(t), 'providers.json');
  fs.writeFileSync(f, JSON.stringify({providers: list}));
  const prev = process.env.MUSER_PROVIDERS_FILE;
  process.env.MUSER_PROVIDERS_FILE = f;
  t.after(() => { if (prev === undefined) delete process.env.MUSER_PROVIDERS_FILE; else process.env.MUSER_PROVIDERS_FILE = prev; });
}
function museClient() {
  const c = new EventEmitter();
  c.status = 'connected'; c.ws = {readyState: 1};
  c.calls = {history: 0, cancel: 0};
  c.history = async () => { c.calls.history++; return {chat_events: []}; };
  c.request = async () => ({session: {status: 'working'}});
  c.subscribeAgent = async () => {};
  c.closeAgentSubscription = () => {};
  c.cancel = async () => { c.calls.cancel++; };
  c.disconnect = () => {};
  return c;
}
function makeAgent(t, opts = {}) {
  const cwd = tmpdir(t);
  const client = museClient();
  const a = new Agent({client, auth: {saved: {}, vm: async () => { throw new Error('no vm in tests'); }}, cwd, session: sessions.create(cwd), focusEnabled: false, ...opts});
  a.approver = async () => ({allow: true});
  t.after(() => { try { a.close(); } catch {} });
  a.main.turn = {controller: new AbortController(), baseline: new Set(), messages: new Map(), sources: new Map(), started: Date.now(), toolCalls: 0};
  return {a, client, cwd};
}
const stubEntry = stub => ({id: 'stub', kind: 'openai', label: 'Stub', baseURL: stub.baseURL, model: 'stub-model', contextLimit: 32768});

test('Muse spawns an agent on a local model: the turn goes to that model, not to Muse, and agent.wait returns its reply, model and updates', async (t) => {
  const stub = await startStub([
    {text: 'Reading the file first.', toolCalls: [{name: 'code.read', arguments: {path: 'note.txt', agent: 'a1'}}], usage: {prompt: 500, completion: 10}},
    {text: 'The note says hello.', usage: {prompt: 600, completion: 6}},
  ]);
  t.after(() => stub.close());
  withProviders(t, [stubEntry(stub)]);
  const {a, client, cwd} = makeAgent(t);
  fs.writeFileSync(path.join(cwd, 'note.txt'), 'hello\n');
  assert.equal(a.local, false, 'the window itself is on Muse');

  const spawned = await a.executeAgentTool(a.main, 'agent.spawn', {task: 'What does note.txt say?', model: 'stub'});
  assert.equal(spawned.ok, true, spawned.error);
  assert.equal(spawned.payload.model, 'Stubのstub-model');
  const w = a.workers.get(spawned.payload.tag);
  assert.equal(a.localFor(w), true);
  assert.equal(a.localFor(a.main), false);

  const r = await a.executeAgentTool(a.main, 'agent.wait', {timeout_s: 10});
  assert.equal(r.ok, true);
  const got = r.payload.agents.find(x => x.tag === w.tag);
  assert.equal(got.state, 'done');
  assert.equal(got.result, 'The note says hello.');
  assert.equal(got.model, 'Stubのstub-model');
  assert.deepEqual(got.updates.map(u => u.kind), ['message', 'tool'], JSON.stringify(got.updates));
  assert.equal(got.updates[0].text, 'Reading the file first.');
  assert.match(got.updates[1].text, /^read note\.txt/);
  assert.ok(!got.updates.some(u => u.text === 'The note says hello.'), 'the final reply is not repeated as an update');

  // The model got the parallel-agent preamble and muser's tools; Muse was never asked.
  assert.equal(stub.requests.length, 2);
  assert.match(stub.requests[0].messages[1].content, /You are parallel agent "a1"/);
  assert.ok(stub.requests[0].tools.some(x => x.function.name === 'web.fetch'), 'a local model gets the web tools even under a Muse window');
  assert.equal(client.calls.history, 0, 'no Muse history fetch for this worker');
  assert.equal(a.usagePool, null, 'another model\'s tokens do not pool into the Muse turn total');
});

test('updates: thinking and progress reports reach agent.wait once; the next wait has none', async (t) => {
  withProviders(t, []);
  const {a} = makeAgent(t);
  const w = {tag: 'a9', title: 'x', main: false, state: 'working', turn: {controller: new AbortController(), calls: []}, starting: false, feed: [], feedDropped: 0, result: '', text: '', session: {id: 's9'}, update() {}};
  a.workers.set('a9', w);
  a.engineThinking(w, 't1', 'half a thought', false);
  a.engineThinking(w, 't1', 'The bug is in the parser.', true);
  a.reportProgress(w, {message: 'Found the parser bug, writing the fix.'}, 'p1');
  const r1 = await a.executeAgentTool(a.main, 'agent.wait', {tags: 'a9', timeout_s: 0});
  assert.deepEqual(r1.payload.agents[0].updates, [{kind: 'thinking', text: 'The bug is in the parser.'}, {kind: 'progress', text: 'Found the parser bug, writing the fix.'}]);
  const r2 = await a.executeAgentTool(a.main, 'agent.wait', {tags: 'a9', timeout_s: 0});
  assert.equal(r2.payload.agents[0].updates, undefined);
});

test('spawn model: unknown / ambiguous names are refused with the choices; another Muse account is refused; muse itself is fine', (t) => {
  withProviders(t, [
    {id: 'qwen-a', kind: 'openai', label: 'A', baseURL: 'http://127.0.0.1:1/v1', model: 'm'},
    {id: 'qwen-b', kind: 'openai', label: 'B', baseURL: 'http://127.0.0.1:1/v1', model: 'm'},
  ]);
  const {a} = makeAgent(t);
  assert.throws(() => a.spawnModel('nothing-like-this'), /qwen-a/);
  assert.throws(() => a.spawnModel('qwen'), /qwen-a.*qwen-b|qwen-b.*qwen-a/);
  assert.throws(() => a.spawnModel('muse:someone-else'), /someone-else/);
  assert.deepEqual(a.spawnModel('muse'), {provider: null, label: 'Muse'});
  assert.equal(a.spawnModel(''), undefined);
  assert.equal(a.spawnModel('qwen-a').provider.id, 'qwen-a');
});

test('spawn model: a window on a local model cannot start a Muse agent', (t) => {
  withProviders(t, [{id: 'loc', kind: 'openai', label: 'L', baseURL: 'http://127.0.0.1:1/v1', model: 'm'}]);
  const {a} = makeAgent(t, {provider: {id: 'loc', kind: 'openai', label: 'L', baseURL: 'http://127.0.0.1:1/v1', model: 'm', contextLimit: 32768}});
  assert.equal(a.local, true);
  assert.throws(() => a.spawnModel('muse'), /Muse/);
});

test('the main preamble lists the models agent.spawn may name; a parallel agent\'s does not', (t) => {
  withProviders(t, [{id: 'qwen4u', kind: 'openai', label: 'Q', baseURL: 'http://127.0.0.1:1/v1', model: 'm'}]);
  const cwd = tmpdir(t);
  assert.match(preamble(cwd, [], {limits: {concurrent: 6, perTurn: 0}}), /pass model = one of [^\n]*qwen4u/);
  assert.doesNotMatch(preamble(cwd, [], {tag: 'a1', by: 'muse', typeName: 'general'}), /pass model = /);
});

test('Muse spawns an agent on an engine (fake agy): agy runs it, the sub-agent framing goes in, thinking and the tool call come back as updates', async (t) => {
  const agy = require('../src/engines/agy'), engines = require('../src/engines');
  const log = path.join(tmpdir(t), 'agy.log');
  const vars = {MUSER_AGY_FAKE: path.join(__dirname, 'fixtures', 'fake-agy-acp.js'), FAKE_AGY_LOG: log, MUSER_ENGINES: undefined};
  const prev = {};
  for (const [k, v] of Object.entries(vars)) { prev[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  agy.resetHost(); engines.resetDetection();
  t.after(() => { for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } agy.resetHost(); engines.resetDetection(); });
  withProviders(t, []);
  const {a, client} = makeAgent(t);
  const spawned = await a.executeAgentTool(a.main, 'agent.spawn', {task: 'say hi', model: 'agy', type: 'explore'});
  assert.equal(spawned.ok, true, spawned.error);
  const r = await a.executeAgentTool(a.main, 'agent.wait', {timeout_s: 20});
  const got = r.payload.agents[0];
  assert.equal(got.state, 'done', JSON.stringify(got));
  assert.equal(got.result, 'done');
  assert.ok(got.updates.some(u => u.kind === 'thinking' && u.text === 'thinking'), JSON.stringify(got.updates));
  assert.ok(got.updates.some(u => u.kind === 'tool'), JSON.stringify(got.updates));
  const lines = fs.readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  const prompt = JSON.stringify(lines.find(l => l.method === 'session/prompt')?.params || {});
  assert.match(prompt, /You are a sub-agent/);
  assert.match(prompt, /read-only/);
  assert.match(prompt, /say hi/);
  assert.equal(client.calls.history, 0, 'Muse was not asked');
  assert.equal(a.main.session.provider, undefined, 'the window stays on Muse');
});

test('spawn model: an engine model /model has not learnt yet is taken as <engine>.<model id>; agy models are read from `agy models`', async (t) => {
  const agy = require('../src/engines/agy'), engines = require('../src/engines');
  const {AgyAcpHost} = require('../src/engines/agy-acp-host');
  const prev = process.env.MUSER_AGY_FAKE, prevEngines = process.env.MUSER_ENGINES;
  process.env.MUSER_AGY_FAKE = path.join(__dirname, 'fixtures', 'fake-agy-acp.js'); delete process.env.MUSER_ENGINES;
  agy.resetHost(); engines.resetDetection();
  t.after(() => { if (prev === undefined) delete process.env.MUSER_AGY_FAKE; else process.env.MUSER_AGY_FAKE = prev; if (prevEngines !== undefined) process.env.MUSER_ENGINES = prevEngines; agy.resetHost(); engines.resetDetection(); });
  withProviders(t, []);
  const {a} = makeAgent(t);
  const got = a.spawnModel('agy.gemini-4-neon-low');
  assert.equal(got.provider.kind, 'agy');
  assert.equal(got.provider.modelId, 'gemini-4-neon-low');
  assert.equal(got.label, 'agyのgemini-4-neon-low');
  assert.throws(() => a.spawnModel('agy.has space'), /知らないモデル|Unknown model/);
  assert.throws(() => a.spawnModel('nosuchengine.model'), /知らないモデル|Unknown model/);

  const stdout = 'Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\r\ngemini-4-neon-low\tGemini 4 Neon (Low)\n';
  const host = new AgyAcpHost({runtime: {localAppData: 'x', userHome: os.tmpdir()}, buildEnv: () => ({}), resolveAgy: () => 'agy', execFileFn: (cmd, args, opts, cb) => { assert.deepEqual(args, ['models']); cb(null, stdout); }});
  assert.deepEqual(await host.models(), [{id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)'}, {id: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)'}]);
});

// 2026-12-11, the user: muser and its GUI stop running another frontier model (Codex / Claude /
// agy) as the main agent; they stay as parallel agents, and the phone app asks for them (engines).
test('main model choices: engines are left out for muser\'s own windows, kept for the phone and for agent.spawn', async (t) => {
  const agy = require('../src/engines/agy'), engines = require('../src/engines'), providers = require('../src/providers');
  const prev = process.env.MUSER_AGY_FAKE, prevEngines = process.env.MUSER_ENGINES;
  process.env.MUSER_AGY_FAKE = path.join(__dirname, 'fixtures', 'fake-agy-acp.js'); delete process.env.MUSER_ENGINES;
  agy.resetHost(); engines.resetDetection();
  t.after(() => { if (prev === undefined) delete process.env.MUSER_AGY_FAKE; else process.env.MUSER_AGY_FAKE = prev; if (prevEngines !== undefined) process.env.MUSER_ENGINES = prevEngines; agy.resetHost(); engines.resetDetection(); });
  withProviders(t, []);
  const all = providers.choices().choices;
  assert.ok(all.some(c => c.provider?.engine && c.kind === 'agy'), 'the fake agy is detected');
  assert.ok(!providers.mainChoices().choices.some(c => c.provider?.engine), 'no engine for a main window');
  assert.ok(providers.mainChoices({}, {engines: true}).choices.some(c => c.kind === 'agy'), 'the phone still gets them');
  assert.ok(providers.mainChoices().choices.some(c => c.kind === 'muse'));
  const {a} = makeAgent(t);
  assert.equal(a.spawnModel('agy')?.provider?.kind, 'agy', 'still a sub-agent model');
  const {Controller} = await import('../src/ui/controller.mjs');
  const ctrl = {agent: {providerKey: () => 'muse:default', accountId: 'default'}, demoGui: () => false};
  assert.ok(!Controller.prototype.apiModels.call(ctrl).models.some(m => m.kind === 'engine'));
  assert.ok(Controller.prototype.apiModels.call(ctrl, {engines: true}).models.some(m => m.kind === 'engine'));
  const refused = await Controller.prototype.apiModelSwitch.call(ctrl, 'agy');
  assert.equal(refused.ok, false);
  assert.equal(refused.status, 404);
});
