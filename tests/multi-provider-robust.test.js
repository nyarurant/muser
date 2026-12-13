'use strict';
// /model robustness: servers that mislabel bodies, split tool calls without an index,
// repeat names, send object arguments, or answer empty — against tests/stub-openai-server.js.
// Run: node --import ./tests/setup.mjs --test tests/multi-provider-robust.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const {streamChat, ProviderError} = require('../src/core/openai-chat');
const {runLocalTurn, repair, loadChat} = require('../src/local-turn');
const store = require('../src/secure-store');
const {startStub} = require('./stub-openai-server');

const TOOLS = [{type: 'function', function: {name: 'code.read', parameters: {type: 'object', properties: {}}}}];

// A minimal fake agent for runLocalTurn tests: execute counts the call itself,
// as the real agent.execute does through its per-turn budget.
function localTurnArgs(stub, {maxToolCalls = 250, onStarted, sessionId} = {}) {
  const turn = {controller: new AbortController(), segmentIds: new Set(), toolCalls: 0};
  const executed = [];
  const agent = {
    commands: () => ({'code.read': {description: 'r', required: {path: {type: 'string'}}, optional: {}}}),
    execute: async (cmd, params) => { turn.toolCalls++; executed.push({cmd, params}); return {ok: true, payload: {echo: params}}; },
    localText() {}, localDone() {}, maxToolCallsPerTurn: maxToolCalls,
  };
  const id = sessionId || 'robust-' + crypto.randomUUID();
  const w = {tag: 'main', session: {id}, type: null};
  const provider = {id: 'stub', baseURL: stub.baseURL, model: 'm', contextLimit: 32768, toolNames: 'native'};
  return {agent, w, turn, provider, executed, sessionId: id, args: {agent, w, turn, body: 'hi', provider, ...(onStarted ? {onStarted} : {})}};
}

test('1a streamChat: tool-call deltas without index still join into one call per id', async (t) => {
  const stub = await startStub([{toolCalls: [{name: 'code.read', arguments: {path: 'a.txt'}}, {name: 'code.read', arguments: {path: 'b.txt'}}], noIndex: true}]);
  t.after(() => stub.close());
  const r = await streamChat({baseURL: stub.baseURL, model: 'm', messages: [{role: 'user', content: 'hi'}], tools: TOOLS});
  assert.equal(r.toolCalls.length, 2, 'a fragment with a different id starts a new call, the rest join the last one');
  assert.equal(r.toolCalls[0].name, 'code.read');
  assert.deepEqual(JSON.parse(r.toolCalls[0].arguments), {path: 'a.txt'});
  assert.deepEqual(JSON.parse(r.toolCalls[1].arguments), {path: 'b.txt'});
});

test('1b streamChat: a full name repeated in every fragment is not appended', async (t) => {
  const stub = await startStub([{toolCalls: [{name: 'code.read', arguments: {path: 'a.txt'}}], repeatName: true}]);
  t.after(() => stub.close());
  const r = await streamChat({baseURL: stub.baseURL, model: 'm', messages: [{role: 'user', content: 'hi'}], tools: TOOLS});
  assert.equal(r.toolCalls.length, 1);
  assert.equal(r.toolCalls[0].name, 'code.read');
  assert.deepEqual(JSON.parse(r.toolCalls[0].arguments), {path: 'a.txt'});
});

test('1c streamChat: function.arguments sent as an object is stringified, plain path', async (t) => {
  const stub = await startStub([{plain: true, toolCalls: [{name: 'code.read', arguments: {path: 'a.txt'}}], argsObject: true}]);
  t.after(() => stub.close());
  const r = await streamChat({baseURL: stub.baseURL, model: 'm', messages: []});
  assert.equal(r.toolCalls.length, 1);
  assert.equal(r.toolCalls[0].name, 'code.read');
  assert.deepEqual(JSON.parse(r.toolCalls[0].arguments), {path: 'a.txt'});
});

test('2b streamChat: an SSE body sent as application/json is still read as SSE', async (t) => {
  const stub = await startStub([{text: 'SSE with a JSON label', mislabel: 'json'}]);
  t.after(() => stub.close());
  const r = await streamChat({baseURL: stub.baseURL, model: 'm', messages: []});
  assert.equal(r.content, 'SSE with a JSON label');
});

test('2b streamChat: a plain JSON body sent as text/event-stream is still read as JSON', async (t) => {
  const stub = await startStub([{plain: true, text: 'JSON with an SSE label', toolCalls: [{name: 'code.read', arguments: {path: 'a.txt'}}], mislabel: 'sse'}]);
  t.after(() => stub.close());
  const r = await streamChat({baseURL: stub.baseURL, model: 'm', messages: []});
  assert.equal(r.content, 'JSON with an SSE label');
  assert.equal(r.toolCalls.length, 1);
  assert.equal(r.toolCalls[0].name, 'code.read');
  assert.deepEqual(JSON.parse(r.toolCalls[0].arguments), {path: 'a.txt'});
});

test('2b streamChat: a body that is neither JSON nor SSE becomes a ProviderError, never a SyntaxError', async (t) => {
  const fetchImpl = async () => new Response('this is not json {{{', {status: 200, headers: {'content-type': 'application/json'}});
  await assert.rejects(
    streamChat({baseURL: 'http://127.0.0.1:9/v1', model: 'm', messages: [], fetchImpl}),
    e => e instanceof ProviderError && e.name === 'ProviderError' && /neither JSON nor an event stream: this is not json/.test(e.message));
});

test('2c streamChat: parallel_tool_calls is sent whenever tools are sent', async (t) => {
  const stub = await startStub([{text: 'ok'}]);
  t.after(() => stub.close());
  await streamChat({baseURL: stub.baseURL, model: 'm', messages: [], tools: TOOLS});
  assert.equal(stub.requests[0].parallel_tool_calls, true);
  assert.equal(stub.requests[0].tool_choice, 'auto');
});

test('3 ProviderError.retryable: true for 503 and unreachable, false for 401', async (t) => {
  const stub = await startStub([{status: 503, error: 'model is loading'}], {apiKey: 'right'});
  t.after(() => stub.close());
  await assert.rejects(
    streamChat({baseURL: stub.baseURL, apiKey: 'wrong', model: 'm', messages: []}),
    e => e instanceof ProviderError && e.status === 401 && e.retryable === false && /bad key/.test(e.message));
  await assert.rejects(
    streamChat({baseURL: stub.baseURL, apiKey: 'right', model: 'm', messages: []}),
    e => e instanceof ProviderError && e.status === 503 && e.retryable === true && /model is loading/.test(e.message));
  await assert.rejects(
    streamChat({baseURL: 'http://127.0.0.1:9/v1', model: 'm', messages: []}),
    e => e instanceof ProviderError && e.retryable === true && /could not reach/.test(e.message));
});

test('4 runLocalTurn: a failed first request leaves the stored conversation unchanged and does not call onStarted; a retry does not duplicate the user message', async (t) => {
  const stub = await startStub([{status: 503, error: 'model is loading'}]);
  t.after(() => stub.close());
  const sessionId = 'robust-' + crypto.randomUUID();
  let started = 0;
  const onStarted = () => { started++; };
  assert.deepEqual(loadChat(sessionId), []);
  const first = localTurnArgs(stub, {sessionId, onStarted});
  let err;
  try { await runLocalTurn(first.args); } catch (e) { err = e; }
  assert.ok(err instanceof ProviderError && err.name === 'ProviderError' && err.status === 503 && err.retryable === true && /model is loading/.test(err.message), 'the error is rethrown unchanged: ' + String(err));
  assert.equal(started, 0, 'onStarted is not called when the first request fails');
  assert.deepEqual(loadChat(sessionId), [], 'nothing was persisted');
  stub.push({text: 'second try ok'});
  const second = localTurnArgs(stub, {sessionId, onStarted});
  const r = await runLocalTurn(second.args);
  assert.equal(r.text, 'second try ok');
  assert.equal(started, 1, 'onStarted is called exactly once, on success');
  assert.deepEqual(loadChat(sessionId).map(m => m.role), ['system', 'user', 'assistant'], 'the user message is stored once');
});

test('5a runLocalTurn: an empty reply gets one nudge round, then ends silent', async (t) => {
  const stub = await startStub([{empty: true}, {empty: true}]);
  t.after(() => stub.close());
  const a = localTurnArgs(stub);
  const r = await runLocalTurn(a.args);
  assert.equal(r.text, '');
  assert.equal(r.silent, true);
  assert.deepEqual(r.messageIds, []);
  assert.equal(stub.requests.length, 2);
  assert.deepEqual(stub.requests[1].messages.at(-1), {role: 'user', content: '[muser: your last reply was empty. Answer the user now, or call a function.]'});
  assert.ok(!loadChat(a.sessionId).some(m => typeof m.content === 'string' && m.content.includes('your last reply was empty')), 'the nudge is not stored');
});

test('5b runLocalTurn: at the per-turn tool limit the next request carries no tools, and further calls are answered, not run', async (t) => {
  const stub = await startStub([
    {text: 'Let me read it.', toolCalls: [{name: 'code.read', arguments: {path: 'a.txt'}}]},
    {toolCalls: [{name: 'code.read', arguments: {path: 'b.txt'}}]},
  ]);
  t.after(() => stub.close());
  const a = localTurnArgs(stub, {maxToolCalls: 1});
  const r = await runLocalTurn(a.args);
  assert.equal(r.text, '(muser: stopped at the per-turn tool limit)');
  assert.equal(a.executed.length, 1, 'only the first call ran');
  assert.equal(a.executed[0].params.path, 'a.txt');
  assert.equal(stub.requests.length, 2);
  assert.equal(stub.requests[0].parallel_tool_calls, true);
  assert.equal(stub.requests[1].tools, undefined);
  assert.equal(stub.requests[1].tool_choice, undefined);
  assert.equal(stub.requests[1].parallel_tool_calls, undefined);
  const tools = loadChat(a.sessionId).filter(m => m.role === 'tool');
  assert.equal(tools.length, 2);
  assert.match(tools[1].content, /per-turn tool limit/i);
  assert.equal(r.messageIds.length, 1, 'the text round counts; the stopped round has no message');
});

test('6 repair: later and out-of-order results are moved up, missing ones filled, orphans and duplicates dropped', () => {
  const tool = (id, content = '{"ok":true}') => ({role: 'tool', tool_call_id: id, content});
  const call = id => ({id, type: 'function', function: {name: 'x', arguments: '{}'}});
  const msgs = [
    {role: 'user', content: 'go'},
    {role: 'assistant', content: null, tool_calls: [call('a'), call('b')]},
    tool('b'),
    {role: 'user', content: 'next'},
    tool('a'),
    tool('z'),
    tool('a', 'duplicate'),
    {role: 'assistant', content: null, tool_calls: [call('c')]},
  ];
  const out = repair(msgs);
  assert.deepEqual(out.map(m => m.role + (m.tool_call_id ? ':' + m.tool_call_id : '')), ['user', 'assistant', 'tool:b', 'tool:a', 'user', 'assistant', 'tool:c']);
  assert.match(out.at(-1).content, /may or may not have run/);
  assert.match(out.at(-1).content, /stopped/);
});

test('7 runLocalTurn: duplicate tool-call ids in one reply get a unique suffix before storage', async (t) => {
  const stub = await startStub([
    {toolCalls: [{id: 'dup', name: 'code.read', arguments: {path: 'a.txt'}}, {id: 'dup', name: 'code.read', arguments: {path: 'b.txt'}}]},
    {text: 'done'},
  ]);
  t.after(() => stub.close());
  const a = localTurnArgs(stub);
  const r = await runLocalTurn(a.args);
  assert.equal(r.text, 'done');
  assert.equal(a.executed.length, 2);
  assert.deepEqual(a.executed.map(e => e.params.path), ['a.txt', 'b.txt']);
  const kept = loadChat(a.sessionId);
  const assistant = kept.find(m => m.tool_calls);
  assert.deepEqual(assistant.tool_calls.map(c => c.id), ['dup', 'dup_2']);
  assert.deepEqual(kept.filter(m => m.role === 'tool').map(m => m.tool_call_id), ['dup', 'dup_2']);
});

test('8 runLocalTurn: a conversation that cannot be saved fails visibly instead of losing history silently', async (t) => {
  const stub = await startStub([{text: 'hi'}]);
  t.after(() => stub.close());
  // Block the local-chats folder itself: a file where the directory should be.
  const chatsDir = path.join(store.DIR, 'local-chats');
  fs.mkdirSync(store.DIR, {recursive: true});
  fs.rmSync(chatsDir, {recursive: true, force: true});
  fs.writeFileSync(chatsDir, 'not a directory');
  let started = 0;
  const a = localTurnArgs(stub, {onStarted: () => { started++; }});
  try {
    await assert.rejects(runLocalTurn(a.args), /could not save the local conversation/);
    assert.equal(started, 0, 'the turn never started when its first save failed');
  } finally {
    try { fs.unlinkSync(chatsDir); } catch {}
  }
});

test('CRLF streamChat: CRLF event separators still parse', async (t) => {
  const stub = await startStub([{text: 'CRLF works', toolCalls: [{name: 'code.read', arguments: {path: 'a.txt'}}], crlf: true}]);
  t.after(() => stub.close());
  const r = await streamChat({baseURL: stub.baseURL, model: 'm', messages: [], tools: TOOLS});
  assert.equal(r.content, 'CRLF works');
  assert.equal(r.toolCalls.length, 1);
  assert.deepEqual(JSON.parse(r.toolCalls[0].arguments), {path: 'a.txt'});
});
