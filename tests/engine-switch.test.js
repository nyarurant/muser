'use strict';
// /model between engines keeps the conversation (src/agent.js useProvider): each engine account
// keeps its own session for it (src/engines/link.js), and the turns the others had go once to
// the engine that speaks next (src/engines/handoff.js). Driven against the fake Claude and Codex.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {EventEmitter} = require('node:events');

const engines = require('../src/engines');
const link = require('../src/engines/link');
const handoff = require('../src/engines/handoff');
const claude = require('../src/engines/claude');
const codex = require('../src/engines/codex');
const {Agent} = require('../src/agent');
const sessions = require('../src/sessions');
const store = require('../src/secure-store');

function tmpdir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muser-engine-switch-test-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}
function fakes(t) {
  const dir = tmpdir(t);
  const logs = {claude: path.join(dir, 'claude.log'), codex: path.join(dir, 'codex.log')};
  const vars = {
    MUSER_CLAUDE_FAKE: path.join(__dirname, 'fixtures', 'fake-claude.js'), FAKE_CLAUDE_LOG: logs.claude,
    MUSER_CODEX_FAKE: path.join(__dirname, 'fixtures', 'fake-codex.js'), FAKE_CODEX_LOG: logs.codex,
    MUSER_ENGINES: undefined, MUSER_AGY_FAKE: undefined, MUSER_PROVIDERS_FILE: path.join(dir, 'providers.json'),
  };
  const prev = {};
  for (const [k, v] of Object.entries(vars)) { prev[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  engines.resetDetection();
  t.after(() => { for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } engines.resetDetection(); });
  const read = f => { try { return fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };
  return {claude: () => read(logs.claude), codex: () => read(logs.codex)};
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
const CODEX = {id: 'codex', kind: 'codex', label: 'Codex', model: '既定のモデル', engine: true};
const claudeText = log => log().filter(r => r.stdin?.type === 'user').map(r => r.stdin.message.content[0].text);
const codexText = log => log().filter(m => m.method === 'turn/start').map(m => m.params.input[0].text);

test('links: one per conversation and engine account; the old one-file link still counts for its engine', () => {
  const id = 'sess-' + Date.now();
  link.save(id, 'claude', {id: 'c-1', started: true});
  link.save(id, 'codex', {id: 'thr-1'});
  link.save(id, 'claude', {id: 'c-2', started: false}, 'second');
  assert.equal(link.load(id, 'claude').id, 'c-1');
  assert.equal(link.load(id, 'codex').id, 'thr-1');
  assert.equal(link.load(id, 'claude', 'second').id, 'c-2');
  assert.equal(link.load(id, 'agy'), null);
  assert.equal(link.sessionFor('codex', 'thr-1'), id);
  assert.equal(link.sessionFor('claude', 'c-2'), id);
  const old = 'old-' + Date.now();
  fs.mkdirSync(store.file('engine-links'), {recursive: true});
  fs.writeFileSync(link.legacyFile(old), JSON.stringify({v: 1, engine: 'codex', id: 'thr-old'}));
  assert.equal(codex.loadLink(old), 'thr-old');
  assert.equal(claude.loadLink(old), null, 'the old file names one engine only');
  assert.equal(link.sessionFor('codex', 'thr-old'), old);
});

test('handoff: the turns other engines had since this one last spoke; nothing when there are none', () => {
  const turns = [
    {engine: 'claude', user: 'q1', reply: 'a1'},
    {engine: 'codex', user: 'q2', reply: 'a2', tools: [{command: 'system.run'}, {command: 'system.run'}, {command: 'code.write'}]},
    {engine: 'claude@second', user: 'q3', reply: 'a3'},
  ];
  const forClaude = handoff.build({turns, engine: 'claude', hasLink: true});
  assert.ok(!forClaude.includes('q1'), 'its own turn is not sent back');
  assert.match(forClaude, /--- Codex\nUser: q2\n\(tools: system\.run ×2, code\.write\)\nAssistant: a2/);
  assert.match(forClaude, /--- Claude（second）\nUser: q3/);
  const forCodex = handoff.build({turns, engine: 'codex', hasLink: true});
  assert.ok(!forCodex.includes('q2') && forCodex.includes('q3'));
  assert.equal(handoff.build({turns: turns.slice(0, 1), engine: 'claude', hasLink: true}), null);
  // A new engine on a conversation gets everything; untagged (older) turns count as another's
  // unless the engine already has a session (then it saw them).
  assert.match(handoff.build({turns, engine: 'agy', hasLink: false}), /q1[\s\S]*q2[\s\S]*q3/);
  assert.match(handoff.build({turns: [{user: 'old', reply: 'x'}], engine: 'codex', hasLink: false}), /--- Muse\nUser: old/);
  assert.equal(handoff.build({turns: [{user: 'old', reply: 'x'}], engine: 'codex', hasLink: true}), null);
  // Over the limit the newest turns stay.
  const many = Array.from({length: 50}, (_, i) => ({engine: 'codex', user: 'u' + i + 'x'.repeat(900), reply: 'r'}));
  const cut = handoff.build({turns: many, engine: 'claude', hasLink: false, maxChars: 5000});
  assert.match(cut, /older turn\(s\) left out/);
  assert.ok(cut.includes('u49') && !cut.includes('u0x'));
});

test('Claude -> Codex -> Claude: one conversation; each engine resumes its own session and hears the other', async (t) => {
  const log = fakes(t);
  // The copy path: no summaries here (they have tests of their own below).
  const realC = claude.handoffSummary, realX = codex.handoffSummary;
  claude.handoffSummary = async () => null; codex.handoffSummary = async () => null;
  t.after(() => { claude.handoffSummary = realC; codex.handoffSummary = realX; });
  const cwd = tmpdir(t);
  const a = new Agent({client: stubMuseClient(), auth: {saved: {}, vm: async () => { throw new Error('no vm'); }}, cwd, mode: 'default', session: sessions.create(cwd), focusEnabled: false, provider: CLAUDE});
  a.approver = async () => ({allow: true});
  t.after(() => { try { a.close(); } catch {} });
  const events = [];
  a.on('provider', e => events.push(e));
  const sid = a.session.id;

  await a.send('hello');
  assert.equal(claudeText(log.claude)[0], 'hello', 'the first engine gets just the words');
  const claudeSession = claude.loadLink(sid).id;

  assert.equal(await a.useProvider(CODEX), true);
  assert.equal(a.session.id, sid, 'the conversation stays');
  assert.equal(events.at(-1).kept, true);
  assert.equal(a.session.provider, 'codex', 'a later resume opens it on the engine it is on now');
  await a.send('your turn');
  const toCodex = codexText(log.codex)[0];
  assert.match(toCodex, /continues from another engine \(Claude\)/);
  assert.match(toCodex, /--- Claude\nUser: hello/);
  assert.match(toCodex, /All done\./, "Claude's reply rides along");
  assert.ok(toCodex.endsWith('your turn'));
  await a.send('more');
  assert.equal(codexText(log.codex)[1], 'more', 'only once: the next Codex turn is just the words');

  assert.equal(await a.useProvider(CLAUDE), true);
  await a.send('back');
  const back = claudeText(log.claude).at(-1);
  assert.match(back, /--- Codex\nUser: your turn[\s\S]*--- Codex\nUser: more/);
  assert.ok(!back.includes('User: hello'), 'Claude already has its own turn');
  assert.ok(back.endsWith('back'));
  const args = log.claude().filter(r => r.args).at(-1).args;
  assert.equal(args[args.indexOf('--resume') + 1], claudeSession, 'the same Claude session goes on');
  assert.deepEqual(sessions.transcript(sid).map(x => [x.engine, x.user]), [['claude', 'hello'], ['codex', 'your turn'], ['codex', 'more'], ['claude', 'back']]);
});

test('to or from Muse the conversation starts anew, as before', async (t) => {
  fakes(t);
  const cwd = tmpdir(t);
  const a = new Agent({client: stubMuseClient(), auth: {saved: {}, vm: async () => { throw new Error('no vm'); }}, cwd, mode: 'default', session: sessions.create(cwd), focusEnabled: false, provider: CLAUDE});
  t.after(() => { try { a.close(); } catch {} });
  const sid = a.session.id;
  const events = [];
  a.on('provider', e => events.push(e));
  await a.useProvider(null);
  assert.notEqual(a.session.id, sid);
  assert.ok(!events.at(-1).kept);
});

test('handoff: real work since the engine last spoke asks for a summary by the engine that did it; a short chat goes as a copy', () => {
  const chat = [{engine: 'codex', user: 'hi', reply: 'hello'}];
  assert.equal(handoff.wantsSummary({turns: chat, engine: 'claude', hasLink: false}), null, 'one short exchange: a copy');
  assert.equal(handoff.wantsSummary({turns: [{engine: 'codex', user: 'fix it', reply: 'done', tools: [{command: 'code.write'}]}], engine: 'claude', hasLink: false}), 'codex', 'tool work');
  assert.equal(handoff.wantsSummary({turns: [1, 2, 3].map(i => ({engine: 'codex@work', user: 'q' + i, reply: 'a'})), engine: 'claude', hasLink: false}), 'codex@work', 'more than two exchanges; the account is kept');
  assert.equal(handoff.wantsSummary({turns: [{user: 'x'.repeat(9000), reply: 'y'}], engine: 'claude', hasLink: false}), null, 'untagged (Muse / older) turns have nobody to summarise them');
  assert.match(handoff.fromSummary({summary: 'S', source: 'codex'}), /another engine \(Codex\)[\s\S]*\n\nS\n\n\[muser: end of the summary/);
});

test('Claude: the compaction summary is read from the session transcript', (t) => {
  const prev = process.env.CLAUDE_CONFIG_DIR; delete process.env.CLAUDE_CONFIG_DIR;
  t.after(() => { if (prev !== undefined) process.env.CLAUDE_CONFIG_DIR = prev; });
  const id = 'c-sum-' + Date.now();
  const dir = path.join(os.homedir(), '.claude', 'projects', 'C--work');
  fs.mkdirSync(dir, {recursive: true});
  t.after(() => fs.rmSync(path.join(os.homedir(), '.claude'), {recursive: true, force: true}));
  fs.writeFileSync(path.join(dir, id + '.jsonl'), [
    JSON.stringify({type: 'user', message: {role: 'user', content: 'hi'}}),
    JSON.stringify({type: 'system', subtype: 'compact_boundary'}),
    JSON.stringify({type: 'user', isCompactSummary: true, message: {role: 'user', content: [{type: 'text', text: 'This session is being continued. Summary: did X.'}]}}),
  ].join('\n') + '\n');
  assert.equal(claude.compactSummary(id), 'This session is being continued. Summary: did X.');
  assert.equal(claude.compactSummary('nope'), null);
});

test('Codex -> Claude after real work: Codex summarises at the switch and Claude gets the summary, not a copy', async (t) => {
  const log = fakes(t);
  const asked = [];
  const real = codex.handoffSummary;
  codex.handoffSummary = async opts => { asked.push(opts); return 'SUMMARY: Codex ran echo hi and edited a.txt.'; };
  t.after(() => { codex.handoffSummary = real; });
  const cwd = tmpdir(t);
  const a = new Agent({client: stubMuseClient(), auth: {saved: {}, vm: async () => { throw new Error('no vm'); }}, cwd, mode: 'default', session: sessions.create(cwd), focusEnabled: false, provider: CODEX});
  a.approver = async () => ({allow: true});
  t.after(() => { try { a.close(); } catch {} });
  const events = [];
  a.on('provider', e => events.push(e));
  await a.send('hello'); // the fake Codex runs a command and edits a file: real work
  await a.useProvider(CLAUDE);
  assert.equal(events.at(-1).summarizing, 'Codex');
  assert.equal(asked.length, 1); assert.equal(asked[0].muserSessionId, a.session.id); assert.equal(asked[0].account, null);
  await a.send('go on');
  const sent = claudeText(log.claude).at(-1);
  assert.match(sent, /another engine \(Codex\)\. It wrote this summary/);
  assert.match(sent, /SUMMARY: Codex ran echo hi and edited a\.txt\./);
  assert.ok(!sent.includes('User: hello'), 'no copy on top of the summary');
  assert.ok(sent.endsWith('go on'));
});

test('no summary (it failed): the copy goes instead', async (t) => {
  const log = fakes(t);
  const real = codex.handoffSummary;
  codex.handoffSummary = async () => null;
  t.after(() => { codex.handoffSummary = real; });
  const cwd = tmpdir(t);
  const a = new Agent({client: stubMuseClient(), auth: {saved: {}, vm: async () => { throw new Error('no vm'); }}, cwd, mode: 'default', session: sessions.create(cwd), focusEnabled: false, provider: CODEX});
  a.approver = async () => ({allow: true});
  t.after(() => { try { a.close(); } catch {} });
  await a.send('hello');
  await a.useProvider(CLAUDE);
  await a.send('go on');
  assert.match(claudeText(log.claude).at(-1), /--- Codex\nUser: hello/);
});
