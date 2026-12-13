'use strict';
// Claude Code as a /model engine (src/engines/claude.js): muser is the skin, `claude --print`
// with stream-json runs the turn. Driven against tests/fixtures/fake-claude.js through the real
// Agent and Controller paths.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {EventEmitter} = require('node:events');

const FAKE = path.join(__dirname, 'fixtures', 'fake-claude.js');
const claude = require('../src/engines/claude');
const engines = require('../src/engines');
const providers = require('../src/providers');
const {Agent} = require('../src/agent');
const sessions = require('../src/sessions');

function tmpdir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muser-engine-claude-test-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}
function withEnv(t, vars) {
  const prev = {};
  for (const [k, v] of Object.entries(vars)) { prev[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  engines.resetDetection();
  t.after(() => { for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } engines.resetDetection(); });
}
function fakeClaude(t) {
  const log = path.join(tmpdir(t), 'claude.log');
  withEnv(t, {MUSER_CLAUDE_FAKE: FAKE, FAKE_CLAUDE_LOG: log, MUSER_ENGINES: undefined, MUSER_AGY_FAKE: undefined, MUSER_PROVIDERS_FILE: path.join(tmpdir(t), 'providers.json')});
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
const CLAUDE = {id: 'claude', kind: 'claude', label: 'Claude', model: '既定のモデル', engine: true};
function makeAgent(t, {mode = 'default'} = {}) {
  const cwd = tmpdir(t);
  const a = new Agent({client: stubMuseClient(), auth: {saved: {}, vm: async () => { throw new Error('no vm in tests'); }}, cwd, mode, session: sessions.create(cwd), focusEnabled: false, provider: CLAUDE});
  a.approver = async () => ({allow: true});
  t.after(() => { try { a.close(); } catch {} });
  return {a, cwd};
}
function record(a) {
  const ev = [];
  for (const name of ['text', 'message-done', 'tool-start', 'tool-end', 'thinking', 'todos']) a.on(name, e => ev.push([name, e]));
  return ev;
}
const argsOf = log => log().filter(r => r.args).map(r => r.args);

test('toCall: Claude Code tools become muser call records', () => {
  assert.deepEqual(claude.toCall({id: 't1', name: 'Bash', input: {command: 'ls', description: 'List'}}).params, {command: 'ls', shell: 'bash'});
  const edit = claude.toCall({id: 't2', name: 'Edit', input: {file_path: 'C:\\a.txt'}});
  assert.equal(edit.command, 'code.write'); assert.equal(edit.params.path, 'C:\\a.txt'); assert.equal(edit.engine, 'claude');
  const mcp = claude.toCall({id: 't3', name: 'mcp__github__create_issue', input: {}});
  assert.equal(mcp.kind, 'mcp'); assert.deepEqual(mcp.mcp, {server: 'github', tool: 'create_issue'});
  assert.equal(claude.toCall({id: 't4', name: 'Grep', input: {pattern: 'foo'}}).summary, 'foo');
});

test('/model lists Claude when the CLI is here', (t) => {
  fakeClaude(t);
  assert.ok(providers.choices().choices.some(c => c.label === 'Claudeの既定のモデル'));
});

test('a turn on Claude: thinking, the command, todos and the reply; the next turn resumes the session', async (t) => {
  const log = fakeClaude(t);
  const {a} = makeAgent(t);
  const ev = record(a);
  const turnEnds = [];
  a.on('turn-end', e => turnEnds.push(e));
  await a.send('hello');
  const thinking = ev.filter(e => e[0] === 'thinking');
  assert.equal(thinking.at(-1)[1].done, true); assert.equal(thinking.at(-1)[1].text, 'Let me look first.');
  const starts = ev.filter(e => e[0] === 'tool-start').map(e => e[1]);
  assert.equal(starts[0].command, 'system.run'); assert.equal(starts[0].params.command, 'echo hi');
  const end = ev.find(e => e[0] === 'tool-end')[1];
  assert.equal(end.ok, true); assert.equal(end.output, 'hi');
  assert.deepEqual(ev.find(e => e[0] === 'todos')[1], [{content: 'say hi', status: 'completed'}]);
  assert.deepEqual(ev.filter(e => e[0] === 'message-done').map(e => e[1].text), ['Running it.', 'All done.']);
  assert.equal(turnEnds.at(-1).ok, true);
  const first = argsOf(log)[0];
  const sid = first[first.indexOf('--session-id') + 1];
  assert.match(sid, /^[0-9a-f-]{36}$/);
  assert.ok(first.includes('--permission-prompts') && first[first.indexOf('--permission-prompt-tool') + 1] === 'stdio', 'default mode asks muser over stdio');
  assert.equal(first[first.indexOf('--permission-mode') + 1], 'default', "muser's mode is passed even when it is the default");
  await a.send('again');
  const second = argsOf(log)[1];
  assert.equal(second[second.indexOf('--resume') + 1], sid, 'the same Claude session goes on');
});

test('Claude permission prompts go to muser\'s approval box; allow and deny go back', async (t) => {
  const log = fakeClaude(t);
  const {a} = makeAgent(t);
  const asked = [];
  const texts = [];
  a.on('message-done', e => texts.push(e.text));
  for (const allow of [true, false]) {
    a.approver = async call => { asked.push(call); return {allow}; };
    await a.send('permission please');
  }
  assert.equal(asked.length, 2);
  assert.equal(asked[0].command, 'code.write'); assert.equal(asked[0].params.path, 'C:\\x\\notes.txt');
  assert.deepEqual(texts.filter(x => x.startsWith('behavior=')), ['behavior=allow', 'behavior=deny']);
  const answers = log().filter(r => r.stdin?.type === 'control_response').map(r => r.stdin.response);
  assert.equal(answers[0].request_id, 'req-1'); assert.equal(answers[0].response.behavior, 'allow');
  assert.equal(answers[1].response.behavior, 'deny');
});

test('bypass: Claude runs without asking (bypassPermissions, no host prompts)', async (t) => {
  const log = fakeClaude(t);
  const {a} = makeAgent(t, {mode: 'bypass'});
  await a.send('hello');
  const args = argsOf(log)[0];
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'bypassPermissions');
  assert.ok(!args.includes('--permission-prompts'));
});

test('a failed Claude turn ends with its error; Esc kills a running one', async (t) => {
  fakeClaude(t);
  const {a} = makeAgent(t);
  const ends = [];
  a.on('turn-end', e => ends.push(e));
  await a.send('fail now').catch(() => {});
  assert.equal(ends.at(-1).ok, false); assert.match(ends.at(-1).error, /overloaded/);
  const sent = a.send('wait for me');
  await new Promise(r => setTimeout(r, 400));
  await a.interrupt();
  await sent.catch(() => {});
  assert.equal(a.busy, false);
});

test('/model lists the Claude models; the picked one goes to --model', async (t) => {
  const log = fakeClaude(t);
  const {a} = makeAgent(t);
  const c = providers.resolve('claude.claude-sonnet-5-5').choice;
  assert.equal(c.label, 'ClaudeのClaude Sonnet 5.5');
  await a.useProvider(c.provider);
  await a.send('hello');
  const args = argsOf(log).at(-1);
  assert.equal(args[args.indexOf('--model') + 1], 'claude-sonnet-5-5');
});

test('Claude: the usage it reports during a turn is kept for /usage; other accounts run with their config folder', async (t) => {
  const log = fakeClaude(t);
  const {a} = makeAgent(t);
  await a.send('hello');
  const u = require('../src/engines/usage');
  assert.deepEqual(u.snapshot().claude.windows.map(w => [w.name, w.usedPercent]), [['five_hour', 31], ['seven_day', 37.5]]);
  assert.match(u.formatLines(1796700000000).join('\n'), /Claude: 5時間 31% .*1週間 37.5%/);
  // ~/.claude-profiles/<name> with credentials = another account in /model.
  const dir = path.join(os.homedir(), '.claude-profiles', 'second');
  fs.mkdirSync(dir, {recursive: true}); fs.writeFileSync(path.join(dir, '.credentials.json'), '{}');
  t.after(() => fs.rmSync(path.join(os.homedir(), '.claude-profiles'), {recursive: true, force: true}));
  const c = providers.resolve('claude@second').choice;
  assert.ok(c); assert.equal(c.label, 'Claude（second）の既定のモデル');
  await a.useProvider(c.provider);
  await a.send('hello');
  assert.equal(log().filter(r => r.args).at(-1).configDir, dir);
  assert.ok(u.snapshot()['claude@second'], 'that account\'s usage is kept apart');
});
