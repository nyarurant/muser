'use strict';
// A Claude Code in a terminal shared live with muser (src/engines/claude-live.js,
// src/server/claude-live-host.js, the live path of src/engines/claude.js): the CLI's channel
// plugin registers, muser types into it through the plugin's port and draws the turn from the
// CLI's transcript; a prompt typed in the terminal shows as a turn in muser.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const {EventEmitter} = require('node:events');

const live = require('../src/engines/claude-live');
const claude = require('../src/engines/claude');
const engines = require('../src/engines');
const {Agent} = require('../src/agent');
const sessions = require('../src/sessions');
const {ClaudeLiveHost, muserSessionFor, providerIdFor} = require('../src/server/claude-live-host');

function tmpdir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muser-claude-live-test-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}
const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 4000) { const end = Date.now() + ms; while (Date.now() < end) { const v = fn(); if (v) return v; await wait(20); } throw new Error('timed out'); }

// A stand-in for the channel plugin's loopback port: records what muser typed / answered.
async function fakeBridge(t, token) {
  const got = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      if (req.headers.authorization !== 'Bearer ' + token) { res.writeHead(403); return res.end('{"ok":false}'); }
      got.push({path: req.url, body: JSON.parse(body || '{}')});
      res.writeHead(200, {'content-type': 'application/json'}); res.end('{"ok":true}');
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  return {port: server.address().port, got};
}
// One CLI: a transcript file under <home>/.claude/projects and a registry that tails it.
async function cli(t) {
  const home = tmpdir(t);
  const sessionId = crypto.randomUUID(), liveId = crypto.randomUUID(), token = crypto.randomBytes(24).toString('hex');
  const dir = path.join(home, '.claude', 'projects', 'C--work');
  fs.mkdirSync(dir, {recursive: true});
  const file = path.join(dir, sessionId + '.jsonl');
  fs.writeFileSync(file, JSON.stringify({type: 'user', message: {role: 'user', content: 'old prompt'}}) + '\n' + JSON.stringify({type: 'system', subtype: 'turn_duration'}) + '\n'); // a finished turn: history
  const bridge = await fakeBridge(t, token);
  const registry = new live.ClaudeLive({home});
  t.after(() => registry.stop());
  registry.register({liveId, token, port: bridge.port, sessionId, cwd: home});
  registry.tail(registry.entries.get(liveId)); // the first read only takes the end: old lines are history
  const write = v => fs.appendFileSync(file, JSON.stringify(v) + '\n');
  return {home, sessionId, liveId, token, bridge, registry, write, entry: registry.entries.get(liveId), pump: () => registry.tail(registry.entries.get(liveId))};
}
const channel = (text, sender) => ({type: 'user', isMeta: true, origin: {kind: 'channel'}, message: {role: 'user', content: `<channel source="plugin:codex-remote:codex-remote" sender="${sender}">\n${text}\n</channel>`}});
const assistant = (id, content) => ({type: 'assistant', uuid: crypto.randomUUID(), message: {id, role: 'assistant', content}});

test('prompt records: typed text, channel messages unwrapped with their sender, tool results are not prompts', () => {
  assert.equal(live.promptText({type: 'user', message: {content: 'hi there'}}), 'hi there');
  assert.equal(live.promptText(channel('from phone', 'phone')), 'from phone');
  assert.equal(live.channelSender(channel('x', 'muser')), 'muser');
  assert.equal(live.promptText({type: 'user', message: {content: [{type: 'tool_result', tool_use_id: 't', content: 'out'}]}}), '');
  assert.ok(live.isTurnEnd({type: 'system', subtype: 'turn_duration'}));
  assert.ok(live.isCommand({type: 'user'}, '<command-name>/clear</command-name>'));
});

test('the registry tails only what is new and keeps recent records for a late turn', async (t) => {
  const c = await cli(t);
  const seen = [];
  c.registry.on('record', (e, v, seq) => seen.push([seq, live.promptText(v)]));
  c.write({type: 'user', message: {content: 'new prompt'}});
  c.pump();
  assert.deepEqual(seen, [[1, 'new prompt']]);
  assert.equal(c.registry.since(c.entry, 0).length, 1);
  assert.equal(c.registry.bySession(c.sessionId), c.entry);
  assert.throws(() => c.registry.register({liveId: c.liveId, token: 'f'.repeat(48), port: c.bridge.port}), /already registered/);
});

function stubMuseClient() {
  const cl = new EventEmitter();
  cl.status = 'connected'; cl.ws = {readyState: 1};
  cl.history = async () => ({chat_events: []}); cl.request = async () => ({session: {status: 'working'}});
  cl.subscribe = async () => {}; cl.subscribeAgent = async () => {}; cl.closeAgentSubscription = () => {};
  cl.cancel = async () => {}; cl.disconnect = () => {};
  return cl;
}
function liveAgent(t, c) {
  const a = new Agent({client: stubMuseClient(), auth: {saved: {}, vm: async () => { throw new Error('no vm'); }}, cwd: c.home, mode: 'default', session: sessions.create(c.home), focusEnabled: false, provider: {id: 'claude', kind: 'claude', label: 'Claude', engine: true}});
  t.after(() => { try { a.close(); } catch {} });
  claude.saveLink(a.session.id, c.sessionId, true);
  const ev = [];
  for (const name of ['text', 'message-done', 'tool-start', 'tool-end', 'thinking', 'turn-end']) a.on(name, e => ev.push([name, e]));
  return {a, ev};
}
function useRegistry(t, registry) {
  const orig = live.instance;
  live.instance = () => registry;
  t.after(() => { live.instance = orig; });
  process.env.MUSER_CLAUDE_FAKE = path.join(__dirname, 'fixtures', 'fake-claude.js'); engines.resetDetection();
  t.after(() => { delete process.env.MUSER_CLAUDE_FAKE; engines.resetDetection(); });
}

test('a message from muser goes into the CLI and the turn is drawn from its transcript', async (t) => {
  const c = await cli(t);
  useRegistry(t, c.registry);
  const {a, ev} = liveAgent(t, c);
  a.approver = async () => ({allow: true});
  const sent = a.send('please list files');
  await until(() => c.bridge.got.find(g => g.path === '/send'));
  assert.equal(c.bridge.got[0].body.content, 'please list files');
  assert.equal(c.bridge.got[0].body.meta.sender, 'muser');
  // Before the CLI records muser's prompt, nothing it writes belongs to this turn.
  c.write(assistant('m0', [{type: 'text', text: 'an earlier reply'}]));
  c.write(channel('please list files', 'muser'));
  c.write(assistant('m1', [{type: 'thinking', thinking: 'let me look'}]));
  c.write(assistant('m1', [{type: 'tool_use', id: 'tu1', name: 'Bash', input: {command: 'ls'}}]));
  c.pump();
  // The CLI asks; muser's approval box answers through the plugin's port.
  c.registry.permissionRequest({liveId: c.liveId, token: c.token, requestId: 'abcde', toolName: 'Bash', description: 'List files', inputPreview: '{"command":"ls"}'});
  await until(() => c.bridge.got.find(g => g.path === '/permission'));
  assert.deepEqual(c.bridge.got.find(g => g.path === '/permission').body, {requestId: 'abcde', behavior: 'allow'});
  c.write({type: 'user', message: {role: 'user', content: [{type: 'tool_result', tool_use_id: 'tu1', content: 'a.txt\nb.txt'}]}});
  c.write(assistant('m2', [{type: 'text', text: 'Two files.'}]));
  c.write({type: 'system', subtype: 'turn_duration', durationMs: 10});
  c.pump();
  const reply = await sent;
  assert.equal(reply.text, 'Two files.');
  const names = ev.map(e => e[0]);
  assert.ok(names.includes('thinking'));
  assert.ok(names.includes('tool-start') && names.includes('tool-end'));
  assert.ok(!ev.some(e => e[0] === 'text' && e[1].text === 'an earlier reply'));
  assert.equal(ev.find(e => e[0] === 'tool-end')[1].view.tail.join(','), 'a.txt,b.txt');
});

test('a prompt typed in the terminal opens a turn in the linked muser conversation', async (t) => {
  const c = await cli(t);
  useRegistry(t, c.registry);
  const {a, ev} = liveAgent(t, c);
  // What the host does on a typed prompt: the controller's observe path, here on the agent.
  c.write({type: 'user', message: {role: 'user', content: 'typed in the CLI'}});
  let seq = 0;
  c.registry.once('record', (e, v, s) => { seq = s; });
  c.pump();
  c.write(assistant('m9', [{type: 'text', text: 'Answer from the CLI.'}]));
  c.pump(); // drawn before the turn even started: the turn replays it from `seq`
  a.liveObserve = {text: 'typed in the CLI', liveId: c.liveId, seq};
  const turn = a.runTurn(a.main, 'typed in the CLI');
  await wait(50);
  c.write({type: 'system', subtype: 'turn_duration'});
  c.pump();
  const reply = await turn;
  assert.equal(reply.text, 'Answer from the CLI.');
  assert.equal(c.bridge.got.filter(g => g.path === '/send').length, 0, 'nothing is typed into the CLI');
  assert.ok(ev.some(e => e[0] === 'turn-end' && e[1].ok));
});

test('a compact summary in the transcript does not open a turn; the next typed prompt does', async (t) => {
  const c = await cli(t);
  const observed = [];
  const controller = {observeEngineTurn: async text => { observed.push(text); }};
  new ClaudeLiveHost({host: {openExisting: async id => ({id, controller})}, registry: c.registry});
  c.write({type: 'user', isCompactSummary: true, message: {role: 'user', content: 'This session is being continued from a previous conversation that ran out of context.'}});
  c.pump();
  c.write({type: 'user', message: {role: 'user', content: 'next prompt'}});
  c.pump();
  await until(() => observed.length);
  await wait(30);
  assert.deepEqual(observed, ['next prompt']);
});

// A CLI whose transcript already holds `records` when it registers with a fresh registry (as
// after muser serve restarted while the CLI kept running).
async function registerAgain(t, home, sessionId, records) {
  const liveId = crypto.randomUUID(), token = crypto.randomBytes(24).toString('hex');
  const dir = path.join(home, '.claude', 'projects', 'C--work');
  fs.mkdirSync(dir, {recursive: true});
  const file = path.join(dir, sessionId + '.jsonl');
  if (records) fs.writeFileSync(file, records.map(r => JSON.stringify(r) + '\n').join(''));
  const bridge = await fakeBridge(t, token);
  const registry = new live.ClaudeLive({home});
  t.after(() => registry.stop());
  const resumed = [];
  registry.on('resume', (e, r) => resumed.push(r));
  registry.register({liveId, token, port: bridge.port, sessionId, cwd: home});
  const entry = registry.entries.get(liveId);
  registry.tail(entry);
  return {registry, entry, resumed, liveId, write: v => fs.appendFileSync(file, JSON.stringify(v) + '\n'), pump: () => registry.tail(entry)};
}
const prompt = (uuid, text) => ({type: 'user', uuid, message: {role: 'user', content: text}});
const turnEnd = {type: 'system', subtype: 'turn_duration'};

test('registering again picks up a turn still running, and not finished history', async (t) => {
  const home = tmpdir(t), sessionId = crypto.randomUUID();
  const running = await registerAgain(t, home, sessionId, [prompt('u1', 'old'), assistant('m1', [{type: 'text', text: 'old answer'}]), turnEnd, prompt('u2', 'still working?'), assistant('m2', [{type: 'text', text: 'halfway'}])]);
  assert.deepEqual(running.resumed.map(r => [r.text, r.ended]), [['still working?', false]]);
  assert.ok(running.registry.since(running.entry, running.resumed[0].seq).some(r => r.value.message?.id === 'm2'), 'what it said before is kept to draw');
  // Never drawn anything of this session and the last turn ended: history, not picked up.
  const home2 = tmpdir(t);
  const ended = await registerAgain(t, home2, crypto.randomUUID(), [prompt('u1', 'old'), turnEnd, {type: 'user', isCompactSummary: true, message: {role: 'user', content: 'This session is being continued'}}]);
  assert.deepEqual(ended.resumed, []);
});

test('a turn cut by a restart is drawn again from its prompt; once drawn it is not drawn twice', async (t) => {
  const home = tmpdir(t), sessionId = crypto.randomUUID();
  // An earlier turn muser drew to its end.
  const first = await registerAgain(t, home, sessionId, [prompt('u1', 'first')]);
  first.registry.markDrawn(first.entry, 'u1');
  // muser serve restarts while the CLI works on the next prompt; it finishes while muser is away.
  first.write(turnEnd); first.write(prompt('u2', 'next')); first.write(assistant('m2', [{type: 'text', text: 'Done while you were away.'}])); first.write(turnEnd);
  const again = await registerAgain(t, home, sessionId, null);
  assert.deepEqual(again.resumed.map(r => [r.text, r.ended]), [['next', true]]);
  useRegistry(t, again.registry);
  const {a, ev} = liveAgent(t, {home, sessionId});
  a.liveObserve = {text: 'next', liveId: again.liveId, seq: again.resumed[0].seq};
  const reply = await a.runTurn(a.main, 'next');
  assert.equal(reply.text, 'Done while you were away.');
  assert.ok(ev.some(e => e[0] === 'turn-end' && e[1].ok));
  assert.equal(again.registry.drawnOf(sessionId).uuid, 'u2', 'marked drawn when the CLI ended it');
  const third = await registerAgain(t, home, sessionId, null);
  assert.deepEqual(third.resumed, [], 'drawn already: not again');
});

test('the host draws a resumed turn in the linked conversation', async (t) => {
  const home = tmpdir(t), sessionId = crypto.randomUUID();
  const liveId = crypto.randomUUID(), token = crypto.randomBytes(24).toString('hex');
  const dir = path.join(home, '.claude', 'projects', 'C--work');
  fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(path.join(dir, sessionId + '.jsonl'), JSON.stringify(prompt('u9', 'cut off')) + '\n');
  const bridge = await fakeBridge(t, token);
  const registry = new live.ClaudeLive({home});
  t.after(() => registry.stop());
  const observed = [];
  const controller = {observeEngineTurn: async (text, where) => { observed.push([text, where.liveId]); }};
  new ClaudeLiveHost({host: {openExisting: async id => ({id, controller})}, registry});
  registry.register({liveId, token, port: bridge.port, sessionId, cwd: home});
  registry.tail(registry.entries.get(liveId));
  await until(() => observed.length);
  assert.deepEqual(observed, [['cut off', liveId]]);
});

test('the host makes one muser conversation per Claude session, on the right account', async (t) => {
  assert.equal(providerIdFor(''), 'claude');
  assert.equal(providerIdFor(path.join(os.homedir(), '.claude-profiles', 'second')), 'claude@second');
  const c = await cli(t);
  const opened = [];
  const host = new ClaudeLiveHost({host: {openExisting: async id => { opened.push(id); return {id, controller: null}; }}, registry: c.registry});
  await host.ensure(c.entry);
  const id = muserSessionFor(c.sessionId);
  assert.ok(id);
  assert.equal(sessions.find(id).provider, 'claude');
  assert.equal(sessions.find(id).origin, 'claude-cli');
  await wait(10);
  await host.ensure(c.entry);
  assert.deepEqual(opened, [id, id], 'found again, not made twice');
});

test('the caveat Claude Code writes around a local command is not a prompt: no turn, no title', async (t) => {
  assert.equal(live.turnPrompt({type: 'user', isMeta: true, message: {role: 'user', content: '<local-command-caveat>Caveat: The messages below were generated by the user while running local commands.</local-command-caveat>'}}), '');
  assert.equal(live.turnPrompt({type: 'user', isCompactSummary: true, message: {role: 'user', content: 'This session is being continued'}}), '');
  assert.equal(live.turnPrompt({type: 'user', message: {role: 'user', content: 'a real prompt'}}), 'a real prompt');
});

test('provider and model are joined in the window language', (t) => {
  const i18n = require('../src/i18n');
  const providers = require('../src/providers');
  assert.equal(providers.display('Claude', 'Claude Sonnet 5.5'), 'ClaudeのClaude Sonnet 5.5');
  i18n.setLang('en', {save: false});
  try { assert.equal(providers.display('Claude', 'default model'), 'Claude · default model'); }
  finally { i18n.setLang('ja', {save: false}); }
});
