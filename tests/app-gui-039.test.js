'use strict';
// 0.3.9 catch-up for the app and the GUI: a conversation is found by the chat its agent is
// on now (a /resume inside it moves it), a /resume does not take a chat another muser holds,
// and GET /api/sessions?q= searches every stored conversation.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {EventEmitter} = require('node:events');
const {GuiServer} = require('../src/gui-server');
const {SessionsHost} = require('../src/server/sessions-host');
const holders = require('../src/session-holders');

let seq = 0;
class FakeAgent extends EventEmitter {
  constructor(cwd) { super(); seq++; this.cwd = cwd || 'C:\\work'; this.mode = 'default'; this.session = {id: 'g39-' + seq, turns: 0}; this.accountId = 'default'; this.accountLabel = null; this.busy = false; }
  close() {}
}
class FakeController {
  constructor(agent) { this.agent = agent; this.museName = 'kaguya'; this.listeners = new Set(); this.s = {entries: [], busy: false, queue: [], approval: null, mode: 'default', shells: [], agents: []}; }
  subscribe = fn => { this.listeners.add(fn); return () => this.listeners.delete(fn); };
  get = () => this.s;
}
function makePair(cwd) { const agent = new FakeAgent(cwd); return {agent, controller: new FakeController(agent), museName: 'kaguya'}; }
function makeHost(t) {
  const made = [], stored = new Map();
  const host = new SessionsHost({
    create: async ({cwd, session}) => { const pair = makePair(cwd); if (session && typeof session === 'object') pair.agent.session = {...session}; made.push(pair); return pair; },
    findSession: ref => stored.get(ref) || null,
    idleMs: 0,
  });
  t.after(async () => { await host.closeAll(); });
  return {host, made, stored};
}
const AUTH = {authorization: 'Bearer test-token'};
async function startServer(t, host, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muser-g39-'));
  const server = new GuiServer({host, token: 'test-token', port: 0, discoveryFile: path.join(dir, 'gui.json'), serverDiscoveryFile: path.join(dir, 'server.json'), accountsProvider: () => [], recentProvider: () => [], ...extra});
  t.after(async () => { await server.close(); fs.rmSync(dir, {recursive: true, force: true}); });
  await server.start();
  return server;
}
const get = (server, p) => fetch('http://127.0.0.1:' + server.port + p, {headers: AUTH}).then(r => r.json());

test('host: entryOn finds a conversation whose agent moved to the chat by /resume', async t => {
  const {host} = makeHost(t);
  const def = host.addPrepared({...makePair('C:\\a'), isDefault: true});
  assert.equal(host.entryOn(def.id), def);
  def.agent.session = {id: 'moved-to', turns: 2};
  assert.equal(host.entryOn('moved-to'), def, 'found by the chat it is on now');
  assert.equal(host.entryOn(def.id), null, 'no longer on the chat it was opened with');
  assert.equal(host.list()[0].storedId, 'moved-to');
});

test('host: opening a chat another conversation already moved onto returns that conversation', async t => {
  const {host, made, stored} = makeHost(t);
  const def = host.addPrepared({...makePair('C:\\a'), isDefault: true});
  stored.set('moved-to', {id: 'moved-to', cwd: 'C:\\a', turns: 2});
  def.agent.session = {id: 'moved-to', turns: 2};
  const opened = await host.openExisting('moved-to');
  assert.equal(opened, def);
  assert.equal(made.length, 0, 'no second conversation (a second device) on the chat');
});

test('host: holdersOf names the other conversations on a chat, never the asker; addPrepared hands it to the controller', async t => {
  const {host} = makeHost(t);
  const a = host.addPrepared({...makePair('C:\\a'), isDefault: true});
  const b = host.addPrepared(makePair('C:\\b'));
  b.agent.session = {id: a.id, turns: 1, title: 'shared'};
  assert.deepEqual(a.controller.hostHolders(a.id).map(h => h.kind), ['conversation'], 'b is on a\'s chat');
  assert.deepEqual(b.controller.hostHolders(a.id).map(h => h.kind), ['conversation'], 'a is on it too');
  assert.deepEqual(a.controller.hostHolders('nobody'), []);
  b.agent.session = {id: 'elsewhere', turns: 1};
  assert.deepEqual(a.controller.hostHolders(a.id), [], 'the asker itself is never its own holder');
});

test('holders: a Server conversation counts by the chat it is on now (storedId)', async () => {
  const servers = [{pid: 999999, sessions: [{id: 'opened-as', storedId: 'now-on'}]}];
  const opts = {readWindows: () => [], readExecs: () => [], gatherServers: async () => servers};
  assert.deepEqual((await holders.allHolders('now-on', opts)).map(h => h.kind), ['server']);
  assert.deepEqual(await holders.allHolders('opened-as', opts), []);
  assert.match(holders.holderText({kind: 'conversation', pid: 1}), /Server/);
});

test('controller: /resume refuses a chat another muser holds and leaves the conversation where it was', async () => {
  const {Controller} = await import('../src/ui/controller.mjs');
  const transcript = require('../src/transcript');
  const agent = new FakeAgent(process.cwd());
  agent.session = {id: 'here', turns: 0};
  const ctrl = new Controller({agent, museName: 'm', version: 't', onExit() {}});
  ctrl.hostHolders = id => id === 'held-chat' ? [{kind: 'conversation', pid: 1, title: null}] : [];
  const orig = transcript.forResume;
  let loaded = 0;
  transcript.forResume = async () => { loaded++; return {turns: [], from: 'local'}; };
  try {
    await ctrl.showResumed({id: 'held-chat', title: 'x', turns: 0});
    assert.equal(agent.session.id, 'here', 'the conversation stays on its chat');
    assert.equal(loaded, 0, 'the held chat was not loaded');
    const notes = ctrl.get().entries.filter(e => e.type === 'note').flatMap(e => e.lines).join('\n');
    assert.match(notes, /別の画面/);
    assert.deepEqual(await ctrl.resumeHolders('free-chat'), [], 'a chat nobody holds is free to resume');
    ctrl.hostHolders = () => { throw new Error('broken'); };
    assert.deepEqual(await ctrl.resumeHolders('held-chat'), [], 'a check that cannot run never blocks the resume');
  } finally { transcript.forResume = orig; }
});

test('GET /api/sessions?q= searches every stored conversation and says where it matched', async t => {
  const {host} = makeHost(t);
  host.addPrepared({...makePair('C:\\a'), isDefault: true});
  const seen = [];
  const hits = [
    {session: {id: 'old-1', cwd: 'C:\\x', title: 'webhook の直し', turns: 4, updated: 5}, matchedIn: 'title', snippet: ''},
    {session: {id: 'old-2', cwd: 'C:\\y', title: 'misc', turns: 9, updated: 3}, matchedIn: 'body', snippet: '…二重の webhook を…'},
  ];
  const server = await startServer(t, host, {searchProvider: (q, opts) => { seen.push({q, ...opts}); return hits; }, recentProvider: () => { throw new Error('the plain list is not read for a search'); }});
  const res = await get(server, '/api/sessions?q=' + encodeURIComponent(' webhook ') + '&limit=30');
  assert.deepEqual(seen, [{q: 'webhook', cwd: undefined, limit: 30}]);
  assert.deepEqual(res.sessions.map(s => [s.id, s.matchedIn, s.snippet]), [['old-1', 'title', ''], ['old-2', 'body', '…二重の webhook を…']]);
  assert.equal(res.sessions[1].title, 'misc');
});

test('GET /api/sessions without q is the plain list, without search fields; open follows the chat an agent is on', async t => {
  const {host} = makeHost(t);
  const def = host.addPrepared({...makePair('C:\\a'), isDefault: true});
  def.agent.session = {id: 'moved-to', turns: 1};
  const server = await startServer(t, host, {recentProvider: () => [{id: 'moved-to', cwd: 'C:\\a', title: 't', turns: 1}, {id: def.id, cwd: 'C:\\a', title: 'u', turns: 1}]});
  const res = await get(server, '/api/sessions');
  assert.equal('matchedIn' in res.sessions[0], false);
  assert.deepEqual(res.sessions.map(s => [s.id, s.open]), [['moved-to', true], [def.id, false]]);
});

// 200 conversations took 5.5 s: every row read all the windows' and exec runs' status files
// again. The list hands the holders check one shared reader, so each is read once per list.
test('GET /api/sessions reads the holders status once for the whole list', async t => {
  const {host} = makeHost(t);
  host.addPrepared({...makePair('C:\a'), isDefault: true});
  const opts = [];
  host.holders = (id, o) => { opts.push(o); return id === 's2' ? [{kind: 'window', pid: 7}] : []; };
  const rows = [1, 2, 3].map(n => ({id: 's' + n, cwd: 'C:\a', title: 't' + n, turns: 1}));
  const server = await startServer(t, host, {recentProvider: () => rows});
  const res = await get(server, '/api/sessions');
  assert.deepEqual(res.sessions.map(s => s.heldBy || null), [null, [{kind: 'window', pid: 7}], null]);
  assert.equal(opts.length, 3);
  assert.ok(opts.every(o => o === opts[0] && typeof o.readWindows === 'function' && typeof o.readExecs === 'function'), 'one shared reader for the whole list');
});
