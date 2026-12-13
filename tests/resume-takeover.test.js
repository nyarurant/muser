'use strict';
// 2026-12-12: a /resume in one conversation of the Server takes the chat over from the other
// conversations of the Server that are on it and idle (they are closed); one that is working
// keeps it, and the resume still says where the chat is open.
const test = require('node:test');
const assert = require('node:assert');
const {EventEmitter} = require('node:events');
const {SessionsHost} = require('../src/server/sessions-host');

let seq = 0;
class FakeAgent extends EventEmitter {
  constructor() { super(); seq++; this.cwd = 'C:\\work'; this.mode = 'default'; this.session = {id: 'rt-' + seq, turns: 0}; this.accountId = 'default'; this.busy = false; this.closed = 0; }
  close() { this.closed++; }
}
class FakeController {
  constructor(agent) { this.agent = agent; this.s = {entries: [], busy: false, queue: [], approval: null, mode: 'default', shells: [], agents: []}; }
  subscribe = () => () => {};
  get = () => this.s;
}
const pair = () => { const agent = new FakeAgent(); return {agent, controller: new FakeController(agent), museName: 'm'}; };
function makeHost(t) {
  const host = new SessionsHost({create: async () => pair(), findSession: () => null, idleMs: 0});
  t.after(async () => { await host.closeAll(); });
  return host;
}

test('host: releaseFor closes the idle conversations on a chat, never the asker, and keeps a busy one', async t => {
  const host = makeHost(t);
  const a = host.addPrepared({...pair(), isDefault: true});
  const b = host.addPrepared(pair());
  const c = host.addPrepared(pair());
  const events = [];
  host.on?.('event', e => events.push(e));
  b.agent.session = {id: 'chat-x', turns: 3};
  c.agent.session = {id: 'chat-x', turns: 3};
  c.controller.s.busy = true;
  assert.equal(await a.controller.hostRelease('chat-x'), 1, 'one closed');
  assert.equal(host.entries.has(b.id), false, 'the idle one is closed');
  assert.equal(b.agent.closed, 1);
  assert.equal(host.entries.has(c.id), true, 'the working one stays');
  assert.deepEqual(a.controller.hostHolders('chat-x').map(h => h.kind), ['conversation'], 'the working one still holds it');
  c.controller.s.busy = false;
  a.agent.session = {id: 'chat-x', turns: 3};
  assert.equal(await c.controller.hostRelease('chat-x'), 1, 'the asker is never closed; a is');
  assert.equal(host.entries.has(c.id), true);
  assert.equal(await c.controller.hostRelease(null), 0);
});

test('controller: /resume goes ahead once the other screens let the chat go', async () => {
  const {Controller} = await import('../src/ui/controller.mjs');
  const transcript = require('../src/transcript');
  const agent = new FakeAgent();
  agent.session = {id: 'here', turns: 0};
  agent.ctx = {readFiles: new Set(), todos: []};
  const ctrl = new Controller({agent, museName: 'm', version: 't', onExit() {}});
  let holding = true;
  ctrl.hostHolders = id => (id === 'chat-y' && holding) ? [{kind: 'conversation', pid: 1, title: null}] : [];
  ctrl.hostRelease = async id => { if (id === 'chat-y') holding = false; return 1; };
  const orig = transcript.forResume;
  let loaded = 0;
  transcript.forResume = async () => { loaded++; return {turns: [], from: 'local'}; };
  try {
    await ctrl.showResumed({id: 'chat-y', title: 'y', turns: 0});
    const notes = ctrl.get().entries.filter(e => e.type === 'note').flatMap(e => e.lines || []).join('\n');
    assert.doesNotMatch(notes, /別の画面/, 'no "close it there first"');
    assert.equal(loaded, 1, 'the chat was loaded');
    assert.equal(agent.session.id, 'chat-y', 'this conversation is on the chat now');
    agent.session = {id: 'here', turns: 0};
    holding = true;
    ctrl.hostRelease = async () => 0; // the other one is working: it keeps the chat
    await ctrl.showResumed({id: 'chat-y', title: 'y', turns: 0});
    const notes2 = ctrl.get().entries.filter(e => e.type === 'note').flatMap(e => e.lines || []).join('\n');
    assert.match(notes2, /別の画面/, 'a working holder still refuses, saying where');
  } finally { transcript.forResume = orig; }
});
