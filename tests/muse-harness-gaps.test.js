'use strict';
// 2026-12-11, three gaps the harness had around Muse's own work:
// 1. a turn Muse started by itself (its scheduler woke it) got every PC call refused
//    ("muser is idle") and its message was never shown → watched as an own-start turn, read-only;
// 2. Focus never accepted what a parallel agent observed → agent.wait hands over its evidence IDs;
// 3. a Codex agent in plan mode asked about every read and, unanswered, read nothing →
//    a pure read runs (planReadable).
// Plus: switching to an account whose login lapsed takes it again headless first.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {EventEmitter} = require('node:events');

const {Agent} = require('../src/agent');
const sessions = require('../src/sessions');

function tmpdir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muser-harness-gaps-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}
function museClient() {
  const c = new EventEmitter();
  c.status = 'connected'; c.ws = {readyState: 1};
  c.events = []; c.status_ = 'working'; c.cancels = 0;
  c.history = async () => ({chat_events: c.events});
  c.request = async () => ({session: {status: c.status_}});
  c.subscribeAgent = async () => {};
  c.closeAgentSubscription = () => {};
  c.cancel = async () => { c.cancels++; };
  c.disconnect = () => {};
  return c;
}
function makeAgent(t) {
  const cwd = tmpdir(t);
  const client = museClient();
  const a = new Agent({client, auth: {saved: {}, vm: async () => { throw new Error('no vm in tests'); }}, cwd, session: sessions.create(cwd), focusEnabled: false});
  a.approver = async () => ({allow: true});
  t.after(() => { try { a.close(); } catch {} });
  return {a, client, cwd};
}
const once = (em, name, ms = 5000) => new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error('no ' + name)), ms); em.once(name, e => { clearTimeout(timer); resolve(e); }); });

test('a call Muse makes in a turn it started by itself is watched as a turn: reads run, changes are refused, the reply is shown', async (t) => {
  const {a, client, cwd} = makeAgent(t);
  fs.writeFileSync(path.join(cwd, 'note.txt'), 'hello\n');
  client.events = [{event: 'message.user', message_id: 'old-u', payload: {content: 'earlier'}}, {event: 'message.assistant', message_id: 'old-a', payload: {content: 'earlier answer'}}];
  const shown = once(a, 'ambient-start');
  const read = await a.execute('code.read', {path: 'note.txt'}, 30000, 'inv-1');
  assert.equal(read.ok, true, read.error);
  await shown;
  assert.equal(a.main.turn?.ambient, true);
  const write = await a.execute('code.write', {path: 'x.txt', content: 'x'}, 30000, 'inv-2');
  assert.equal(write.ok, false);
  assert.match(write.error, /started by Muse itself/);
  assert.equal(fs.existsSync(path.join(cwd, 'x.txt')), false);
  const run = await a.execute('system.run', {command: 'echo hi'}, 30000, 'inv-3');
  assert.equal(run.ok, false);
  // Muse answers and the chat goes idle: the turn ends with that answer, and the old messages stay out of it.
  const ended = once(a, 'turn-end');
  client.events = [...client.events, {event: 'message.assistant', message_id: 'new-a', payload: {content: 'The note says hello.'}}];
  client.status_ = 'completed';
  client.emit('event', {event: 'task.status', payload: {session_id: a.main.session.id, status: 'completed'}});
  const end = await ended;
  assert.equal(end.ok, true);
  assert.equal(end.ambient, true);
  assert.equal(end.text, 'The note says hello.');
  assert.equal(a.main.turn, null);
  assert.equal(client.cancels, 0, 'Muse is never cancelled by the watch');
});

test('an own-start watch that showed nothing makes way for the user\'s send, and is not started right after a turn of ours', async (t) => {
  const {a, client} = makeAgent(t);
  const sid = a.main.session.id;
  a.mainTurnEndedAt = Date.now();
  client.emit('event', {event: 'agent.status', payload: {session_id: sid, activity_code: 'working'}});
  assert.equal(a.main.turn, null, 'a turn of ours just ended: its tail is not a new turn');
  a.mainTurnEndedAt = 0;
  let started = 0; a.on('ambient-start', () => started++);
  client.emit('event', {event: 'agent.status', payload: {session_id: sid, activity_code: 'working'}});
  assert.equal(a.main.turn?.ambient, true, 'Muse working on the main chat while idle starts a watch');
  assert.equal(started, 0, 'nothing shown yet');
  assert.equal(await a.yieldAmbient(a.main), true);
  assert.equal(a.main.turn, null);
  assert.equal(started, 0);
});

test('agent.wait hands over the evidence IDs of the reads a parallel agent made for the current Focus task', async (t) => {
  const {a} = makeAgent(t);
  const {Focus} = require('../src/focus');
  const focus = new Focus({goal: 'read the note', sessionCwd: a.cwd});
  a.main.turn = {controller: new AbortController(), baseline: new Set(), messages: new Map(), sources: new Map(), started: Date.now(), toolCalls: 0, focus};
  a.focusRun = {focus, controller: new AbortController()};
  t.after(() => { a.focusRun = null; });
  const w = {tag: 'a1', main: false, focusTask: focus, turn: null, feed: [], feedDropped: 0, state: 'done', result: 'hello', title: 't', session: {id: 's-a1'}, snapshot() { return {tag: 'a1'}; }};
  a.toolEnd(w, {id: 'c1', agent: 'a1', command: 'code.read', kind: 'read', params: {path: 'note.txt'}, summary: 'note.txt'}, {ok: true, payload: {content: 'hello'}});
  a.toolEnd(w, {id: 'c2', agent: 'a1', command: 'code.write', kind: 'edit', params: {path: 'other.txt'}, summary: 'other.txt'}, {ok: true, payload: {}});
  assert.deepEqual(w.evidenceIds.length, 1, 'only the usable observation is kept');
  const id = w.evidenceIds[0];
  assert.ok(focus.evidence.find(e => e.id === id)?.usable);
  a.workers.set('a1', w);
  const r = await a.executeAgentTool(a.main, 'agent.wait', {tags: ['a1'], timeout_s: 1});
  assert.equal(r.ok, true, r.error);
  const got = r.payload.agents.find(x => x.tag === 'a1');
  assert.deepEqual(got.evidence.map(e => e.id), [id], JSON.stringify(got));
  assert.equal(got.evidence[0].command, 'code.read');
  const again = await a.executeAgentTool(a.main, 'agent.wait', {tags: ['a1'], timeout_s: 1});
  assert.equal(again.payload?.agents?.find(x => x.tag === 'a1')?.evidence, undefined, 'handed over once (a collected agent is gone by now)');
});

test('Codex in plan mode: a pure read runs without asking; a change or a chain still goes to the approver', () => {
  const codex = require('../src/engines/codex');
  assert.equal(codex.planReadable(['C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', '-Command', 'Get-Content a.txt']), true);
  assert.equal(codex.planReadable(['powershell.exe', '-NoProfile', '-Command', 'Get-ChildItem -Filter *.txt | Select-Object Name']), true);
  assert.equal(codex.planReadable('"C:\\x\\powershell.exe" -Command "Get-Content a.txt"'), true);
  assert.equal(codex.planReadable(['bash', '-lc', 'cat a.txt']), true);
  assert.equal(codex.innerScript('"C:\\x\\pwsh.exe" -Command \'Get-Content -LiteralPath a.txt,b.txt\''), 'Get-Content -LiteralPath a.txt,b.txt', 'single-quoted script unwrapped too');
  assert.equal(codex.planReadable(['powershell.exe', '-Command', 'Remove-Item a.txt']), false);
  assert.equal(codex.planReadable(['powershell.exe', '-Command', 'Get-Content a.txt > b.txt']), false);
  assert.equal(codex.planReadable(['powershell.exe', '-NoProfile', '-Command', 'Get-Content a.txt; Remove-Item b']), false);
  assert.equal(codex.planReadable(['powershell.exe', '-EncodedCommand', 'AAAA']), false);
  assert.equal(codex.planReadable(['powershell.exe', '-ExecutionPolicy', 'Bypass', '-Command', 'Get-Content a.txt']), false, 'unknown wrapper flags are not unwrapped');
});

test('switching to an account whose login lapsed takes it again headless, then connects', async (t) => {
  const {a} = makeAgent(t);
  const login = require('../src/login'), web = require('../src/web');
  const realSilent = login.silentLogin, realLoad = web.loadJar;
  t.after(() => { login.silentLogin = realSilent; web.loadJar = realLoad; });
  let silent = 0;
  login.silentLogin = async () => { silent++; return {ok: true}; };
  web.loadJar = () => [{name: 'hatch_sess', value: 'fresh'}];
  const target = new EventEmitter();
  let connects = 0;
  target.status = 'disconnected';
  target.connect = async () => { connects++; if (connects === 1) { target.status = 'auth_required'; throw new Error('Please sign in to Muse.'); } target.status = 'connected'; };
  const next = {client: target, web: {jar: []}, files: {browser: 'b', web: 'w'}};
  assert.equal(await a.silentReloginFor(next), true);
  assert.deepEqual(next.web.jar, [{name: 'hatch_sess', value: 'fresh'}]);
  assert.equal(silent, 1);
  assert.equal(await a.silentReloginFor({client: target, web: {jar: []}, files: {}}), false, 'no profile: nothing to reuse');
});

test('Codex plan mode runs on its Read Only preset only where the read-only sandbox holds', () => {
  const codex = require('../src/engines/codex');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muser-codex-sbx-'));
  try {
    const holds = text => { fs.writeFileSync(path.join(dir, 'config.toml'), text); return codex.sandboxHolds(dir, 'win32'); };
    assert.equal(holds('[windows]\nsandbox = "unelevated"\n'), true);
    assert.equal(holds('model = "x"\n[windows]\nsandbox = \'elevated\'\n'), true);
    assert.equal(holds('[other]\nsandbox = "unelevated"\n'), false, 'only the [windows] table counts');
    assert.equal(holds('[windows]\n# sandbox = "unelevated"\n'), false, 'a commented line does not');
    assert.equal(holds('[windows]\nfoo = 1\n[x]\nsandbox = "elevated"\n'), false);
    fs.rmSync(path.join(dir, 'config.toml'));
    assert.equal(codex.sandboxHolds(dir, 'win32'), false, 'no config: no sandbox on Windows');
    assert.equal(codex.sandboxHolds(dir, 'darwin'), true);
    assert.deepEqual(codex.PLAN_SANDBOXED, {approvalPolicy: 'on-request', sandbox: 'read-only', sandboxPolicy: {type: 'readOnly'}});
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});

test('the address typed into the Meta login page is kept for the PC registration; a password never is', async () => {
  const login = require('../src/login');
  const pcLogin = require('../src/pc-login');
  const store = require('../src/secure-store');
  const inputs = [
    {type: 'text', name: 'email', autocomplete: 'username', id: '', value: ' someone@example.com '},
    {type: 'password', name: 'pass', autocomplete: 'current-password', id: '', value: 'secret-password'},
  ];
  const page = url => ({url: () => url, evaluate: async fn => { const prev = global.document; global.document = {querySelectorAll: () => inputs}; try { return fn(); } finally { global.document = prev; } }});
  const browser = pages => ({contexts: () => [{pages: () => pages}]});
  assert.equal(await login.typedIdentifier(browser([page('https://www.facebook.com/login/')])), 'someone@example.com');
  assert.equal(await login.typedIdentifier(browser([page('https://evil.example.com/login')])), null, 'other sites are not read');
  inputs[0].value = 'not an address';
  assert.equal(await login.typedIdentifier(browser([page('https://auth.meta.com/')])), null, 'only an email / phone shaped value');
  inputs.splice(0, 1);
  assert.equal(await login.typedIdentifier(browser([page('https://auth.meta.com/')])), null, 'the password field is never read');
  // Kept for that account only when nothing is remembered yet.
  const jar = 'accounts/hx/web.enc', contactFile = 'accounts/hx/contact.enc';
  assert.equal(login.rememberLoginContact(jar, 'someone@example.com'), true);
  assert.equal(pcLogin.savedContact(store, contactFile), 'someone@example.com');
  assert.equal(login.rememberLoginContact(jar, 'other@example.com'), false, 'a remembered contact is not replaced');
  assert.equal(pcLogin.savedContact(store, contactFile), 'someone@example.com');
});

test('Meta contact points: emails first, then phones as +digits, each once', () => {
  const {contactsFromText} = require('../src/login');
  assert.deepEqual(contactsFromText('Contact points\nfoo.bar@example.com\nMobile +81 90-1234-5678\nfoo.bar@example.com'), ['foo.bar@example.com', '+819012345678']);
  assert.deepEqual(contactsFromText('nothing here'), []);
});

test('a replayed message before the chat history is in does not show an own-start turn', async (t) => {
  const {a, client} = makeAgent(t);
  let release; client.history = () => new Promise(r => { release = () => r({chat_events: []}); });
  let shown = 0; a.on('ambient-start', () => shown++);
  const sid = a.main.session.id;
  client.emit('event', {event: 'delta.text_append', payload: {session_id: sid, message_id: 'old-1', text: 'old text', seq: 1}});
  assert.equal(a.main.turn?.ambient, true);
  assert.equal(shown, 0, 'not shown while the baseline is still loading');
  release(); await new Promise(r => setTimeout(r, 20));
  client.emit('event', {event: 'delta.text_append', payload: {session_id: sid, message_id: 'new-1', text: 'new text', seq: 1}});
  assert.equal(shown, 1, 'live text after the baseline shows it');
  a.main.turn.controller.abort();
});

test('after the PC registration a dropped web login is taken again headless; a live one is left alone', async () => {
  const login = require('../src/login'), web = require('../src/web');
  const real = web.createWeb;
  let status = 401, silent = 0;
  web.createWeb = () => ({fetchJson: async () => { if (status) throw Object.assign(new Error('x'), {status}); return {vm_id: 'v'}; }});
  try {
    const files = {web: 'accounts/k/web.enc', browser: 'C:\\p'};
    assert.deepEqual(await login.keepWebLogin(files, {silent: async o => { silent++; assert.equal(o.profile, 'C:\\p'); return {ok: true}; }}), {ok: true, relogged: true});
    status = 0;
    assert.deepEqual(await login.keepWebLogin(files, {silent: async () => { silent++; return {ok: true}; }}), {ok: true});
    status = 503;
    assert.equal((await login.keepWebLogin(files, {silent: async () => { silent++; return {ok: true}; }})).reason, 'check-failed', 'a server error is not a lapse');
    assert.equal(silent, 1);
  } finally { web.createWeb = real; }
});

test('rg exit 2 from unreadable folders alone is a search that ran; any other error still fails', () => {
  const {rgPathErrors} = require('../src/tools');
  assert.deepEqual(rgPathErrors('rg: ./a\\deps: アクセスが拒否されました。 (os error 5)\nrg: ./b: Access is denied. (os error 5)\n'), ['./a\\deps', './b']);
  assert.equal(rgPathErrors('regex parse error:\n    (\n    ^\nerror: unclosed group'), null);
  assert.equal(rgPathErrors(''), null);
  assert.equal(rgPathErrors('rg: ./a: denied (os error 5)\nerror: something else'), null);
});
