'use strict';
// A Codex chat in a terminal shared with muser through the shared Codex app-server
// (src/engines/codex-shared.js, src/server/codex-live-host.js, the shared path of
// src/engines/codex.js), against a stand-in server on a loopback WebSocket.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {EventEmitter} = require('node:events');
const {WebSocketServer} = require('ws');

const codexShared = require('../src/engines/codex-shared');
const codex = require('../src/engines/codex');
const engines = require('../src/engines');
const {Agent} = require('../src/agent');
const sessions = require('../src/sessions');
const {CodexLiveHost, linkedSession, isChat} = require('../src/server/codex-live-host');

const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 4000) { const end = Date.now() + ms; while (Date.now() < end) { const v = fn(); if (v) return v; await wait(20); } throw new Error('timed out'); }
function tmpdir(t) { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'muser-codex-live-test-')); t.after(() => fs.rmSync(d, {recursive: true, force: true})); return d; }

// The stand-in: answers the calls muser makes and lets the test push notifications to everyone.
async function fakeShared(t, token = 'secret-token') {
  const calls = [], sockets = new Set();
  const wss = new WebSocketServer({port: 0, host: '127.0.0.1', verifyClient: info => info.req.headers.authorization === 'Bearer ' + token});
  wss.on('connection', ws => {
    sockets.add(ws);
    ws.on('close', () => sockets.delete(ws));
    ws.on('message', data => {
      const m = JSON.parse(String(data));
      if (m.id == null) { calls.push([m.method, m.params]); return; }
      if (m.result !== undefined || m.error) { calls.push(['response', m]); return; }
      calls.push([m.method, m.params]);
      const reply = result => ws.send(JSON.stringify({jsonrpc: '2.0', id: m.id, result}));
      if (m.method === 'thread/start') return reply({thread: {id: 'thread-new'}});
      if (m.method === 'turn/start') {
        reply({turn: {id: 'turn-1'}});
        const tid = m.params.threadId;
        setTimeout(() => {
          const all = n => { for (const s of sockets) s.send(JSON.stringify({jsonrpc: '2.0', ...n})); };
          all({method: 'turn/started', params: {threadId: tid, turn: {id: 'turn-1'}}});
          ws.send(JSON.stringify({jsonrpc: '2.0', id: 900, method: 'item/commandExecution/requestApproval', params: {threadId: tid, itemId: 'c1', command: 'ls'}}));
        }, 20);
        return;
      }
      if (m.method === 'thread/loaded/list') return reply({data: []});
      return reply({});
    });
  });
  await new Promise(r => wss.on('listening', r));
  t.after(() => { for (const s of sockets) s.terminate(); wss.close(); });
  const push = n => { for (const s of sockets) s.send(JSON.stringify({jsonrpc: '2.0', ...n})); };
  return {url: 'ws://127.0.0.1:' + wss.address().port, token, calls, push};
}
function useShared(t, srv) {
  const prev = process.env.MUSER_CODEX_SHARED, prevFake = process.env.MUSER_CODEX_FAKE;
  process.env.MUSER_CODEX_SHARED = srv.url + '|' + srv.token; delete process.env.MUSER_CODEX_FAKE;
  codexShared.resetEndpoint(); engines.resetDetection();
  t.after(async () => {
    const c = codexShared.current(); if (c) c.close();
    if (prev === undefined) delete process.env.MUSER_CODEX_SHARED; else process.env.MUSER_CODEX_SHARED = prev;
    if (prevFake !== undefined) process.env.MUSER_CODEX_FAKE = prevFake;
    codexShared.resetEndpoint(); engines.resetDetection();
    await wait(20);
  });
}
function stubMuseClient() {
  const cl = new EventEmitter();
  cl.status = 'connected'; cl.ws = {readyState: 1};
  cl.history = async () => ({chat_events: []}); cl.request = async () => ({session: {status: 'working'}});
  cl.subscribe = async () => {}; cl.subscribeAgent = async () => {}; cl.closeAgentSubscription = () => {};
  cl.cancel = async () => {}; cl.disconnect = () => {};
  return cl;
}
function codexAgent(t) {
  const cwd = tmpdir(t);
  const a = new Agent({client: stubMuseClient(), auth: {saved: {}, vm: async () => { throw new Error('no vm'); }}, cwd, mode: 'default', session: sessions.create(cwd), focusEnabled: false, provider: {id: 'codex', kind: 'codex', label: 'Codex', engine: true}});
  t.after(() => { try { a.close(); } catch {} });
  const ev = [];
  for (const name of ['text', 'message-done', 'tool-start', 'tool-end', 'turn-end']) a.on(name, e => ev.push([name, e]));
  return {a, ev};
}

test('only chats count as threads to share (not the helper threads the server makes)', () => {
  assert.ok(isChat({id: 't', environments: [{cwd: 'C:\\w'}]}));
  assert.ok(!isChat({id: 't', environments: []}));
  assert.ok(!isChat({id: 't', environments: [{cwd: 'x'}], parentThreadId: 'p'}));
});

test('with a shared server, a muser Codex turn runs there (no stdio app-server) and answers its own approval', async (t) => {
  const srv = await fakeShared(t);
  useShared(t, srv);
  const {a, ev} = codexAgent(t);
  a.approver = async () => ({allow: true});
  const sent = a.send('hello codex');
  await until(() => srv.calls.find(c => c[0] === 'turn/start'));
  assert.ok(srv.calls.find(c => c[0] === 'thread/start'));
  assert.equal(codex.loadLink(a.session.id), 'thread-new');
  const answer = await until(() => srv.calls.find(c => c[0] === 'response' && c[1].id === 900));
  assert.equal(answer[1].result.decision, 'accept');
  // Another thread's news never reaches this turn.
  srv.push({method: 'item/agentMessage/delta', params: {threadId: 'someone-else', itemId: 'x', delta: 'NOT MINE'}});
  srv.push({method: 'item/completed', params: {threadId: 'thread-new', item: {type: 'agentMessage', id: 'm1', text: 'Hi from Codex.'}}});
  srv.push({method: 'turn/completed', params: {threadId: 'thread-new', turn: {id: 'turn-1', status: 'completed'}}});
  const reply = await sent;
  assert.equal(reply.text, 'Hi from Codex.');
  assert.ok(!ev.some(e => e[0] === 'text' && /NOT MINE/.test(e[1].text)));
});

test('a thread and a turn started in the terminal show in muser', async (t) => {
  const srv = await fakeShared(t);
  useShared(t, srv);
  const observed = [];
  const fakeCtrl = {s: {busy: false}, observeEngineTurn: async (text, where) => { observed.push([text, where]); return true; }};
  const host = new CodexLiveHost({host: {openExisting: async id => ({id, controller: fakeCtrl})}, adoptDelayMs: 10});
  t.after(() => host.stop());
  await host.start();
  srv.push({method: 'thread/started', params: {thread: {id: 'cli-thread', preview: 'from the terminal', environments: [{cwd: tmpdir(t)}]}}});
  const id = await until(() => linkedSession('codex', 'cli-thread'));
  assert.equal(sessions.find(id).provider, 'codex');
  assert.equal(sessions.find(id).origin, 'codex-cli');
  await until(() => srv.calls.find(c => c[0] === 'thread/resume' && c[1].threadId === 'cli-thread'));
  srv.push({method: 'turn/started', params: {threadId: 'cli-thread', turn: {id: 'tt'}}});
  srv.push({method: 'item/completed', params: {threadId: 'cli-thread', item: {type: 'userMessage', id: 'u1', content: [{type: 'text', text: 'typed in codex'}]}}});
  await until(() => observed.length);
  assert.equal(observed[0][0], 'typed in codex');
  assert.equal(observed[0][1].codexThreadId, 'cli-thread');
  // muser draws that turn from the notifications since its turn/started.
  const {a} = codexAgent(t);
  codex.saveLink(a.session.id, 'cli-thread');
  a.liveObserve = {text: 'typed in codex', ...observed[0][1]};
  srv.push({method: 'item/completed', params: {threadId: 'cli-thread', item: {type: 'agentMessage', id: 'm9', text: 'Answer in the terminal.'}}});
  await wait(50);
  const turn = a.runTurn(a.main, 'typed in codex');
  await wait(50);
  srv.push({method: 'turn/completed', params: {threadId: 'cli-thread', turn: {id: 'tt', status: 'completed'}}});
  const reply = await turn;
  assert.equal(reply.text, 'Answer in the terminal.');
  assert.ok(!srv.calls.some(c => c[0] === 'turn/start' && c[1].threadId === 'cli-thread'), 'nothing was sent');
});
