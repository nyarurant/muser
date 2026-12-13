'use strict';
// /model: providers.json, the OpenAI-compatible stream client, the local agent loop, and the
// Agent running whole turns on a local provider — against tests/stub-openai-server.js (no model).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {EventEmitter} = require('node:events');

const providers = require('../src/providers');
const {streamChat, ProviderError} = require('../src/core/openai-chat');
const {toolSchemas, fitToContext, repair, loadChat, OMITTED, estimate, viewOf, compactCut} = require('../src/local-turn');
const {Agent} = require('../src/agent');
const sessions = require('../src/sessions');
const {startStub} = require('./stub-openai-server');

function tmpdir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muser-provider-test-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}
function withProvidersFile(t, content) {
  const f = path.join(tmpdir(t), 'providers.json');
  if (content !== undefined) fs.writeFileSync(f, typeof content === 'string' ? content : JSON.stringify(content));
  const prev = process.env.MUSER_PROVIDERS_FILE;
  process.env.MUSER_PROVIDERS_FILE = f;
  t.after(() => { if (prev === undefined) delete process.env.MUSER_PROVIDERS_FILE; else process.env.MUSER_PROVIDERS_FILE = prev; });
  return f;
}
const ACCOUNTS = [{id: 'default', label: 'main'}, {id: 'sub', label: 'sub'}];

// ---------- providers.json ----------

test('providers: with no file, Muse alone is listed, one choice per account, as "Museの<account>"', (t) => {
  withProvidersFile(t);
  const {choices, problems} = providers.choices({accounts: ACCOUNTS});
  assert.deepEqual(problems, []);
  assert.deepEqual(choices.map(c => [c.key, c.label]), [['muse:default', 'Museのmain'], ['muse:sub', 'Museのsub']]);
});

test('providers: openai entries read as "<label>の<model>", bad entries are skipped with a reason, Muse stays first', (t) => {
  withProvidersFile(t, {providers: [
    {id: 'runpod', kind: 'openai', label: 'RunPod', baseURL: 'https://example:8000/v1/', apiKeyEnv: 'RUNPOD_VLLM_KEY', model: 'coder-next', contextLimit: 262144, timeoutSeconds: 1800},
    {id: 'muse-main', kind: 'muse', label: 'Muse'},
    {id: 'home', kind: 'openai', label: '自宅', baseURL: 'http://192.0.2.1:8080/v1', model: 'qwen3-27b', apiKey: 'sk-should-not-be-here'},
    {id: 'nourl', kind: 'openai', model: 'x'},
    {id: 'bad id!', kind: 'openai', baseURL: 'http://x', model: 'y'},
    {id: 'other', kind: 'anthropic'},
  ]});
  const {choices, problems} = providers.choices({accounts: ACCOUNTS});
  assert.deepEqual(choices.map(c => c.label), ['Museのmain', 'Museのsub', 'RunPodのcoder-next', '自宅のqwen3-27b']);
  const runpod = choices.find(c => c.key === 'runpod').provider;
  assert.equal(runpod.baseURL, 'https://example:8000/v1', 'trailing slash dropped');
  assert.equal(runpod.contextLimit, 262144);
  assert.equal(runpod.timeoutMs, 1800000);
  assert.equal(choices.find(c => c.key === 'home').provider.contextLimit, providers.DEFAULT_CONTEXT_LIMIT);
  assert.equal('apiKey' in choices.find(c => c.key === 'home').provider, false, 'a key written in the file is never used');
  assert.ok(problems.some(p => /home: apiKey in the file is ignored/.test(p)));
  assert.ok(problems.some(p => /nourl: baseURL/.test(p)));
  assert.ok(problems.some(p => /invalid id/.test(p)));
  assert.ok(problems.some(p => /unknown kind/.test(p)));
});

test('providers: compactAt is read when it is between 0.5 and 0.99, otherwise left to the default', (t) => {
  withProvidersFile(t, {providers: [
    {id: 'a', kind: 'openai', baseURL: 'http://h/v1', model: 'm', compactAt: 0.99},
    {id: 'b', kind: 'openai', baseURL: 'http://h/v1', model: 'm', compactAt: 1.5},
    {id: 'c', kind: 'openai', baseURL: 'http://h/v1', model: 'm'},
  ]});
  const all = providers.load().providers;
  assert.equal(all.find(x => x.id === 'a').compactAt, 0.99);
  assert.equal(all.find(x => x.id === 'b').compactAt, undefined);
  assert.equal(all.find(x => x.id === 'c').compactAt, undefined);
});

test('providers: a price table is read when all three rates are numbers >= 0; a bad one is dropped with a reason, the provider stays', (t) => {
  withProvidersFile(t, {providers: [
    {id: 'ok', kind: 'openai', baseURL: 'http://h/v1', model: 'm', price: {input: 0.28, cachedInput: 0.007, output: 1.12}},
    {id: 'free', kind: 'openai', baseURL: 'http://h/v1', model: 'm', price: {input: 0, cachedInput: 0, output: 0}},
    {id: 'neg', kind: 'openai', baseURL: 'http://h/v1', model: 'm', price: {input: -1, cachedInput: 0, output: 0}},
    {id: 'str', kind: 'openai', baseURL: 'http://h/v1', model: 'm', price: {input: '0.28', cachedInput: 0.007, output: 1.12}},
    {id: 'part', kind: 'openai', baseURL: 'http://h/v1', model: 'm', price: {input: 0.28, output: 1.12}},
    {id: 'none', kind: 'openai', baseURL: 'http://h/v1', model: 'm'},
  ]});
  const {providers: all, problems} = providers.load();
  assert.deepEqual(all.find(x => x.id === 'ok').price, {input: 0.28, cachedInput: 0.007, output: 1.12});
  assert.deepEqual(all.find(x => x.id === 'free').price, {input: 0, cachedInput: 0, output: 0});
  for (const id of ['neg', 'str', 'part']) {
    assert.equal(all.find(x => x.id === id).price, undefined, id + ': bad price dropped');
    assert.ok(problems.some(p => p.startsWith(id + ': price is ignored')), id + ': reason reported');
  }
  assert.equal(all.find(x => x.id === 'none').price, undefined);
  assert.equal(problems.some(p => p.startsWith('none:')), false, 'no price is no problem');
});

test('providers: a broken file reports the problem and keeps Muse', (t) => {
  withProvidersFile(t, '{not json');
  const {choices, problems} = providers.choices({accounts: ACCOUNTS});
  assert.deepEqual(choices.map(c => c.key), ['muse:default', 'muse:sub']);
  assert.equal(problems.length, 1);
});

test('providers: /model <ref> resolves by key, provider id, label or unambiguous prefix', (t) => {
  withProvidersFile(t, {providers: [
    {id: 'runpod', kind: 'openai', label: 'RunPod', baseURL: 'https://e/v1', model: 'coder-next'},
    {id: 'runpod2', kind: 'openai', label: 'RunPod', baseURL: 'https://e2/v1', model: 'coder-small'},
  ]});
  const opts = {accounts: ACCOUNTS};
  assert.equal(providers.resolve('runpod', opts).choice.key, 'runpod');
  assert.equal(providers.resolve('RunPodのcoder-small', opts).choice.key, 'runpod2');
  assert.equal(providers.resolve('muse:sub', opts).choice.accountId, 'sub');
  assert.equal(providers.resolve('Museのmain', opts).choice.accountId, 'default');
  assert.equal(providers.resolve('RunPodのcoder', opts).status, 'ambiguous');
  assert.equal(providers.resolve('nothing', opts).status, 'not-found');
});

test('providers: the API key comes from the environment variable apiKeyEnv names', () => {
  assert.equal(providers.apiKey({id: 'p', apiKeyEnv: 'X_KEY'}, {X_KEY: ' secret '}), 'secret');
  assert.equal(providers.apiKey({id: 'never-saved-provider'}, {}), '');
});

// ---------- the stream client ----------

test('streamChat: streamed text reaches onText as it grows; tool-call fragments are joined; usage is read', async (t) => {
  const stub = await startStub([{text: 'Hello there, world', toolCalls: [{name: 'code.read', arguments: {path: 'a.txt'}}], usage: {prompt: 120, completion: 9}}], {apiKey: 'k1'});
  t.after(() => stub.close());
  const seen = [];
  const r = await streamChat({baseURL: stub.baseURL, apiKey: 'k1', model: 'm', messages: [{role: 'user', content: 'hi'}], tools: [{type: 'function', function: {name: 'code.read', parameters: {type: 'object', properties: {}}}}], onText: x => seen.push(x)});
  assert.equal(r.content, 'Hello there, world');
  assert.equal(seen.at(-1), 'Hello there, world');
  assert.ok(seen.length > 1, 'the text arrived in several deltas');
  assert.equal(r.toolCalls.length, 1);
  assert.equal(r.toolCalls[0].name, 'code.read');
  assert.deepEqual(JSON.parse(r.toolCalls[0].arguments), {path: 'a.txt'});
  assert.deepEqual(r.usage, {inputTokens: 120, outputTokens: 9});
  assert.equal(stub.requests[0].stream, true);
  assert.equal(stub.requests[0].tool_choice, 'auto');
});

test('streamChat: cached tokens and cost ride along when the server reports them, in each server spelling; absent stays absent', async (t) => {
  const stub = await startStub([
    {text: 'a', usage: {prompt: 25843, completion: 6, cached: 25805, created: 0, cost: 0.00019799}}, // OpenAI spelling
    {text: 'b', usage: {raw: {prompt_tokens: 1000, completion_tokens: 5, prompt_cache_hit_tokens: 900, prompt_cache_miss_tokens: 100}}}, // DeepSeek: a miss is not a creation count
    {text: 'c', usage: {raw: {prompt_tokens: 1000, completion_tokens: 5, cache_read_input_tokens: 800, cache_creation_input_tokens: 200}}}, // Anthropic-style relay
    {text: 'd', usage: {prompt: 100, completion: 5, cached: 0, created: 100, cost: 0}}, // reported zeros are kept
    {text: 'e', usage: {raw: {prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: {cached_tokens: null, created_cache_tokens: null}, cost: null}}}, // null is not 0
    {text: 'f', usage: {prompt: 100, completion: 5}}, // reports neither
  ]);
  t.after(() => stub.close());
  const ask = () => streamChat({baseURL: stub.baseURL, model: 'm', messages: [{role: 'user', content: 'hi'}]});
  assert.deepEqual((await ask()).usage, {inputTokens: 25843, outputTokens: 6, cachedTokens: 25805, cacheCreatedTokens: 0, cost: 0.00019799});
  assert.deepEqual((await ask()).usage, {inputTokens: 1000, outputTokens: 5, cachedTokens: 900});
  assert.deepEqual((await ask()).usage, {inputTokens: 1000, outputTokens: 5, cachedTokens: 800, cacheCreatedTokens: 200});
  assert.deepEqual((await ask()).usage, {inputTokens: 100, outputTokens: 5, cachedTokens: 0, cacheCreatedTokens: 100, cost: 0});
  assert.deepEqual((await ask()).usage, {inputTokens: 100, outputTokens: 5}, 'null cached/cost read as not reported');
  assert.deepEqual((await ask()).usage, {inputTokens: 100, outputTokens: 5});
});

test('streamChat: an HTTP error becomes a ProviderError with the server\'s message; a wrong key is refused', async (t) => {
  const stub = await startStub([{status: 503, error: 'model is loading'}], {apiKey: 'right'});
  t.after(() => stub.close());
  await assert.rejects(streamChat({baseURL: stub.baseURL, apiKey: 'wrong', model: 'm', messages: []}), e => e instanceof ProviderError && e.status === 401 && /bad key/.test(e.message));
  await assert.rejects(streamChat({baseURL: stub.baseURL, apiKey: 'right', model: 'm', messages: []}), e => e instanceof ProviderError && e.status === 503 && /model is loading/.test(e.message));
});

test('streamChat: an unreachable server and an abort are told apart', async (t) => {
  await assert.rejects(streamChat({baseURL: 'http://127.0.0.1:9/v1', model: 'm', messages: []}), e => e instanceof ProviderError && /could not reach/.test(e.message));
  const stub = await startStub([{text: 'slow'.repeat(50), chunkDelayMs: 30}]);
  t.after(() => stub.close());
  const ctl = new AbortController();
  const p = streamChat({baseURL: stub.baseURL, model: 'm', messages: [], signal: ctl.signal, onText: () => ctl.abort()});
  await assert.rejects(p, e => e.name === 'AbortError');
});

test('streamChat: a server that ignores stream:true and answers plain JSON still works', async (t) => {
  const stub = await startStub([{plain: true, text: 'plain answer', toolCalls: [{name: 'code.glob', arguments: {pattern: '*'}}]}]);
  t.after(() => stub.close());
  const r = await streamChat({baseURL: stub.baseURL, model: 'm', messages: []});
  assert.equal(r.content, 'plain answer');
  assert.equal(r.toolCalls[0].name, 'code.glob');
});

// ---------- local loop pieces ----------

test('toolSchemas: Muse definitions become OpenAI functions; the agent tag is left out; safe names map back', () => {
  const defs = {'code.read': {description: 'Read', required: {path: {type: 'string'}}, optional: {limit: {type: 'integer'}, agent: {type: 'string'}}}, 'x.list': {description: 'L', required: {}, optional: {items: {type: 'array'}}}};
  const native = toolSchemas(defs);
  assert.equal(native.tools[0].function.name, 'code.read');
  assert.deepEqual(native.tools[0].function.parameters, {type: 'object', properties: {path: {type: 'string'}, limit: {type: 'integer'}}, required: ['path']});
  assert.deepEqual(native.tools[1].function.parameters.properties.items, {type: 'array', items: {}});
  const safe = toolSchemas(defs, {style: 'safe'});
  assert.equal(safe.tools[0].function.name, 'code__read');
  assert.equal(safe.names.get('code__read'), 'code.read');
  assert.equal(native.names.get('code__read'), 'code.read', 'a sanitised name from the model still maps back');
});

test('repair: a call left without its result (a stopped turn) gets a "stopped" result right after it', () => {
  const msgs = [
    {role: 'user', content: 'go'},
    {role: 'assistant', content: null, tool_calls: [{id: 'a', type: 'function', function: {name: 'x', arguments: '{}'}}, {id: 'b', type: 'function', function: {name: 'y', arguments: '{}'}}]},
    {role: 'tool', tool_call_id: 'a', content: '{"ok":true}'},
    {role: 'user', content: 'next'},
  ];
  const out = repair(msgs);
  assert.deepEqual(out.map(m => m.role + (m.tool_call_id ? ':' + m.tool_call_id : '')), ['user', 'assistant', 'tool:a', 'tool:b', 'user']);
  assert.match(out[3].content, /stopped/);
});

test('fitToContext: old tool outputs are shortened first, then old exchanges dropped; the first user message stays', () => {
  const big = 'x'.repeat(8000);
  const msgs = [{role: 'system', content: 's'}, {role: 'user', content: 'preamble + first'}];
  for (let i = 0; i < 6; i++) msgs.push({role: 'assistant', content: null, tool_calls: [{id: 'c' + i, type: 'function', function: {name: 'code.read', arguments: '{}'}}]}, {role: 'tool', tool_call_id: 'c' + i, content: big}, {role: 'assistant', content: 'ok ' + i}, {role: 'user', content: 'more ' + i});
  const roomy = fitToContext(msgs, {limit: 1000000});
  assert.equal(roomy.trimmed, 0);
  const tight = fitToContext(msgs, {limit: 6000, reserve: 1000});
  assert.ok(tight.trimmed > 0);
  assert.equal(tight.messages[1].content, 'preamble + first');
  assert.ok(tight.messages.some(m => m.content === OMITTED));
  assert.equal(tight.messages.at(-1).content, 'more 5', 'the newest user message is kept');
  // Every tool result still follows its call.
  const out = repair(tight.messages);
  assert.equal(out.length, tight.messages.length);
  assert.equal(msgs[3].content, big, 'the stored conversation is not changed');
});

test('fitToContext: one long turn (no later user message) still fits — its older tool outputs go, the last 3 stay', () => {
  const big = 'x'.repeat(8000);
  const msgs = [{role: 'system', content: 's'}, {role: 'user', content: 'do the whole task'}];
  for (let i = 0; i < 8; i++) msgs.push({role: 'assistant', content: '', tool_calls: [{id: 'c' + i, type: 'function', function: {name: 'code.read', arguments: '{}'}}]}, {role: 'tool', tool_call_id: 'c' + i, content: big});
  const fit = fitToContext(msgs, {limit: 8000, reserve: 1000});
  assert.ok(fit.trimmed > 0);
  assert.equal(fit.messages.length, msgs.length, 'nothing is dropped, only shortened');
  const tools = fit.messages.filter(m => m.role === 'tool');
  assert.deepEqual(tools.slice(-3).map(m => m.content), [big, big, big], 'the newest 3 results stay whole');
  assert.ok(tools.slice(0, 5).every(m => m.content === OMITTED));
  assert.equal(repair(fit.messages).length, fit.messages.length);
});

// ---------- the Agent on a local provider ----------

function stubMuseClient() {
  const c = new EventEmitter();
  c.status = 'connected'; c.ws = {readyState: 1};
  c.calls = {history: 0, cancel: 0, disconnect: 0, request: 0};
  c.history = async () => { c.calls.history++; return {chat_events: []}; };
  c.request = async () => { c.calls.request++; return {session: {status: 'working'}}; };
  c.subscribeAgent = async () => {};
  c.closeAgentSubscription = () => {};
  c.cancel = async () => { c.calls.cancel++; };
  c.disconnect = () => { c.calls.disconnect++; };
  return c;
}
function localProvider(stub, over = {}) {
  return {id: 'stub', kind: 'openai', label: 'Stub', baseURL: stub.baseURL, model: 'stub-model', contextLimit: 32768, toolNames: 'native', ...over};
}
function makeLocalAgent(t, stub, opts = {}) {
  const cwd = opts.cwd || tmpdir(t);
  const client = stubMuseClient();
  const a = new Agent({client, auth: {saved: {}, vm: async () => { throw new Error('no vm in tests'); }}, cwd, session: sessions.create(cwd), focusEnabled: false, provider: localProvider(stub), ...opts});
  a.approver = async () => ({allow: true});
  t.after(() => { try { a.close(); } catch {} });
  return {a, client, cwd};
}

test('Agent on a local provider: a turn streams text, runs a tool through execute, feeds the result back and ends', async (t) => {
  const stub = await startStub([
    {text: 'Let me read it.', toolCalls: [{name: 'code.read', arguments: {path: 'hello.txt'}}], usage: {prompt: 900, completion: 20}},
    {text: 'The file says hi.', usage: {prompt: 1000, completion: 8}},
  ]);
  t.after(() => stub.close());
  const {a, client, cwd} = makeLocalAgent(t, stub);
  fs.writeFileSync(path.join(cwd, 'hello.txt'), 'hi from the file\n');
  const texts = [], tools = [], ends = [], contexts = [];
  a.on('text', e => texts.push(e.text));
  a.on('tool-end', e => tools.push(e));
  a.on('turn-end', e => ends.push(e));
  a.on('context', c => contexts.push(c));
  const reply = await a.send('what does hello.txt say?');
  assert.equal(reply.text, 'The file says hi.');
  assert.ok(texts.includes('Let me read it.') && texts.includes('The file says hi.'));
  assert.equal(tools.length, 1);
  assert.equal(tools[0].command, 'code.read');
  assert.equal(tools[0].ok, true);
  assert.equal(ends.length, 1);
  assert.equal(ends[0].ok, true);
  assert.deepEqual(ends[0].usage && [ends[0].usage.inputTokens, ends[0].usage.outputTokens], [1900, 28]);
  assert.deepEqual(contexts.at(-1), {used: 1008, limit: 32768, estimated: false, trimmed: 0});
  // What the stub was sent: the preamble in the first user message, muser's tools, then the tool result.
  assert.equal(stub.requests.length, 2);
  const first = stub.requests[0];
  assert.equal(first.model, 'stub-model');
  assert.equal(first.messages[0].role, 'system');
  assert.match(first.messages[1].content, /\[muser: a terminal coding session/);
  assert.match(first.messages[1].content, /what does hello\.txt say\?/);
  const names = first.tools.map(x => x.function.name);
  for (const n of ['code.read', 'code.edit', 'system.run', 'focus.plan', 'agent.spawn']) assert.ok(names.includes(n), n);
  assert.ok(!('agent' in first.tools.find(x => x.function.name === 'code.read').function.parameters.properties));
  const toolMsg = stub.requests[1].messages.find(m => m.role === 'tool');
  assert.match(toolMsg.content, /hi from the file/);
  assert.equal(stub.requests[1].messages.find(m => m.tool_calls).tool_calls[0].id, toolMsg.tool_call_id);
  // Kept locally: the model conversation, the transcript line, the session's provider.
  const kept = loadChat(a.session.id);
  assert.deepEqual(kept.map(m => m.role), ['system', 'user', 'assistant', 'tool', 'assistant']);
  assert.equal(a.session.provider, 'stub');
  assert.equal(a.session.turns, 1);
  const tr = sessions.transcript(a.session.id);
  assert.equal(tr.length, 1);
  assert.equal(tr[0].reply, 'The file says hi.');
  assert.deepEqual(tr[0].tools.map(x => x.command), ['code.read']);
  // Muse was never asked anything.
  assert.deepEqual(client.calls, {history: 0, cancel: 0, disconnect: 0, request: 0});
});

test('Agent on a local provider: cached tokens and cost sum over the turn, show on the end line and land in the transcript', async (t) => {
  const stub = await startStub([
    {toolCalls: [{name: 'code.glob', arguments: {pattern: '*.txt'}}], usage: {prompt: 10000, completion: 10, cached: 9000, created: 1000, cost: 0.001}},
    {toolCalls: [{name: 'code.glob', arguments: {pattern: '*.md'}}], usage: {prompt: 11000, completion: 10, cached: 10500, created: 500, cost: 0.002}},
    {text: 'done', usage: {prompt: 12000, completion: 5, cached: 11500, created: 0, cost: 0.003}},
    // Second turn: one request reports no cached count and the other no created
    // count, so both sums are partial; cost is reported both times and stays exact.
    {toolCalls: [{name: 'code.glob', arguments: {pattern: '*.js'}}], usage: {prompt: 13000, completion: 10, created: 13000, cost: 0.004}},
    {text: 'done again', usage: {prompt: 14000, completion: 5, cached: 13000, cost: 0.005}},
  ]);
  t.after(() => stub.close());
  const {a} = makeLocalAgent(t, stub);
  const ends = [], providerUsages = [], turnUsages = [];
  a.on('turn-end', e => ends.push(e));
  a.on('provider-usage', e => providerUsages.push(e));
  a.on('turn-usage', e => turnUsages.push(e));
  await a.send('look around');
  // One provider-usage per reply (not per request), and none of it is Muse usage.
  assert.equal(providerUsages.length, 1);
  assert.deepEqual(providerUsages[0].provider, {id: 'stub', label: 'Stub', model: 'stub-model'});
  assert.equal(providerUsages[0].usage.inputTokens, 33000);
  assert.equal(providerUsages[0].usage.cachedTokens, 31000);
  assert.equal(providerUsages[0].usage.cacheCreatedTokens, 1500);
  assert.equal(turnUsages.length, 0, 'own-model tokens never enter the Muse tally');

  assert.equal(ends[0].usage.inputTokens, 33000);
  assert.equal(ends[0].usage.cachedTokens, 31000);
  assert.ok(Math.abs(ends[0].usage.cost - 0.006) < 1e-12);
  assert.equal(ends[0].usage.partial, undefined);
  assert.equal(ends[0].usage.cacheCreatedTokens, 1500);
  assert.equal(ends[0].usage.formatted, '33k 入（キャッシュ 31k・作成 1.5k）/ 25 出 · $0.006');
  const tr = sessions.transcript(a.session.id);
  assert.equal(tr[0].usage.cachedTokens, 31000, 'transcript keeps the cached count');
  assert.equal(tr[0].usage.cacheCreatedTokens, 1500, 'transcript keeps the created count');
  assert.ok(Math.abs(tr[0].usage.cost - 0.006) < 1e-12, 'transcript keeps the cost');
  await a.send('look again');
  assert.equal(ends[1].usage.cachedTokens, 13000);
  assert.equal(ends[1].usage.cachedPartial, true);
  assert.equal(ends[1].usage.cacheCreatedTokens, 13000);
  assert.equal(ends[1].usage.cacheCreatedPartial, true);
  assert.equal(ends[1].usage.costPartial, undefined, 'cost was reported every time');
  assert.equal(ends[1].usage.partial, true);
  assert.equal(ends[1].usage.formatted, '27k 入（キャッシュ 13k 以上・作成 13k 以上）/ 15 出 · $0.009');
  assert.equal(providerUsages.length, 2, 'the second reply tallies once more, partial flags riding along');
  assert.equal(providerUsages[1].usage.cachedPartial, true);
  assert.equal(providerUsages[1].usage.cacheCreatedPartial, true);
});

test('Agent on a local provider: with a price table and no reported cost, the cost is estimated and marked', async (t) => {
  const stub = await startStub([{text: 'hi', usage: {prompt: 100000, completion: 1000, cached: 90000}}]);
  t.after(() => stub.close());
  const {a} = makeLocalAgent(t, stub, {provider: localProvider(stub, {price: {input: 0.28, cachedInput: 0.007, output: 1.12}})});
  const ends = [];
  a.on('turn-end', e => ends.push(e));
  await a.send('hello');
  // (10000 x 0.28 + 90000 x 0.007 + 1000 x 1.12) / 1M = $0.00455
  assert.ok(Math.abs(ends[0].usage.cost - 0.00455) < 1e-12, 'estimated from the price table: ' + ends[0].usage.cost);
  assert.equal(ends[0].usage.costEstimated, true);
  assert.match(ends[0].usage.formatted, /約\$0\.00[45]$/);
  const tr = sessions.transcript(a.session.id);
  assert.equal(tr[0].usage.costEstimated, true, 'the estimate mark is recorded too');
});

test('Agent on a local provider: the next turn carries the whole conversation so far', async (t) => {
  const stub = await startStub([{text: 'first answer'}, {text: 'second answer'}]);
  t.after(() => stub.close());
  const {a} = makeLocalAgent(t, stub);
  await a.send('one');
  await a.send('two');
  const second = stub.requests[1].messages;
  assert.deepEqual(second.map(m => m.role), ['system', 'user', 'assistant', 'user']);
  assert.equal(second[2].content, 'first answer');
  assert.match(second[3].content, /two$/);
  assert.doesNotMatch(second[3].content, /a terminal coding session/, 'the preamble rides the first turn only');
});

test('Agent on a local provider: approvals still apply — a declined write never runs', async (t) => {
  const stub = await startStub([
    {toolCalls: [{name: 'code.write', arguments: {path: 'out.txt', content: 'x'}}]},
    {text: 'ok, not written'},
  ]);
  t.after(() => stub.close());
  const {a, cwd} = makeLocalAgent(t, stub);
  const asked = [];
  a.approver = async call => { asked.push(call.command); return {allow: false}; };
  await a.send('write out.txt');
  assert.deepEqual(asked, ['code.write']);
  assert.equal(fs.existsSync(path.join(cwd, 'out.txt')), false);
  assert.match(stub.requests[1].messages.find(m => m.role === 'tool').content, /declined/);
});

test('Agent on a local provider: esc stops the request; Muse is not asked to cancel; the next turn works', async (t) => {
  const stub = await startStub([{text: 'working '.repeat(100), chunkDelayMs: 20}, {text: 'after stop'}]);
  t.after(() => stub.close());
  const {a, client} = makeLocalAgent(t, stub);
  const ends = [];
  a.on('turn-end', e => ends.push(e));
  let started = false;
  a.on('text', () => { if (!started) { started = true; a.interrupt(); } });
  await assert.rejects(a.send('long job'), e => e.name === 'AbortError');
  assert.equal(ends.at(-1).aborted, true);
  assert.equal(client.calls.cancel, 0);
  const reply = await a.send('again');
  assert.equal(reply.text, 'after stop');
});

test('Agent on a local provider: an image attachment is refused with a clear message instead of vanishing', async (t) => {
  const stub = await startStub([]);
  t.after(() => stub.close());
  const {a} = makeLocalAgent(t, stub);
  await assert.rejects(a.send('look', {attachments: [{path: 'x.png'}]}), /画像を送れません/);
  assert.equal(stub.requests.length, 0);
});

test('Agent on a local provider: a server error ends the turn with the server\'s words', async (t) => {
  const stub = await startStub([{status: 500, error: 'CUDA out of memory'}]);
  t.after(() => stub.close());
  const {a} = makeLocalAgent(t, stub);
  await assert.rejects(a.send('hi'), /CUDA out of memory/);
  assert.equal(a.busy, false);
});

test('Agent on a local provider: a "context too long" refusal is sent again with more cut, not the end of the turn', async (t) => {
  const stub = await startStub([
    {status: 400, error: 'request (131129 tokens) exceeds the available context size (131072 tokens), try increasing it'},
    {text: 'Done anyway.'},
  ]);
  t.after(() => stub.close());
  const {a} = makeLocalAgent(t, stub);
  const reply = await a.send('hi');
  assert.equal(reply.text, 'Done anyway.');
  assert.equal(stub.requests.length, 2);
});

test('Agent on a local provider: a "context too long" refusal three times in a row ends the turn with the server words', async (t) => {
  const e = {status: 400, error: 'request (9000 tokens) exceeds the available context size (8192 tokens)'};
  const stub = await startStub([e, e, e, {text: 'never'}]);
  t.after(() => stub.close());
  const {a} = makeLocalAgent(t, stub);
  await assert.rejects(a.send('hi'), /exceeds the available context size/);
  assert.equal(stub.requests.length, 3);
});

test('viewOf: after a compaction marker the model sees system, the first user message, the marker and the tail', () => {
  const msgs = [{role: 'system', content: 's'}, {role: 'user', content: 'preamble'},
    {role: 'assistant', content: '', tool_calls: [{id: 'a', type: 'function', function: {name: 'code.read', arguments: '{}'}}]}, {role: 'tool', tool_call_id: 'a', content: 'old'},
    {role: 'user', content: 'SUMMARY', muserCompact: true},
    {role: 'assistant', content: 'kept'}, {role: 'user', content: 'next'}];
  const v = viewOf(msgs);
  assert.deepEqual(v.map(m => m.role + ':' + m.content), ['system:s', 'user:preamble', 'user:SUMMARY', 'assistant:kept', 'user:next']);
  assert.ok(!('muserCompact' in v[2]), 'the marker flag is not sent');
  assert.equal(viewOf(msgs.filter(m => !m.muserCompact)).length, 6, 'no marker: everything is sent');
});

test('Agent on a local provider: near the limit the model summarises the older part; what is sent shrinks, the stored chat keeps everything', async (t) => {
  const lines = n => Array.from({length: n}, (_, i) => 'line ' + i + ' of a long file with some words in it').join(String.fromCharCode(10));
  const stub = await startStub([
    {toolCalls: [{name: 'code.read', arguments: {path: 'a.txt'}}]},
    {toolCalls: [{name: 'code.read', arguments: {path: 'b.txt'}}]},
    {text: 'ok'},
    {text: 'SUMMARY OF THE WORK SO FAR', usage: {prompt: 5000, completion: 100, cached: 4000, cost: 0.001}},
    {text: 'continued', usage: {prompt: 6000, completion: 10, cached: 5500, cost: 0.002}},
  ]);
  t.after(() => stub.close());
  const {a, cwd} = makeLocalAgent(t, stub);
  fs.writeFileSync(path.join(cwd, 'a.txt'), lines(1500));
  fs.writeFileSync(path.join(cwd, 'b.txt'), lines(1500));
  assert.equal((await a.send('read both files')).text, 'ok');
  const tools = stub.requests[0].tools;
  const est = estimate(viewOf(loadChat(a.session.id)), tools) + 50;
  const bigTool = loadChat(a.session.id).filter(m => m.role === 'tool').map(m => m.content.length / 4);
  assert.ok(Math.min(...bigTool) > est * 1.25 * 0.2, 'the test files must be big enough for a cut (' + bigTool + ' vs ' + est + ')');
  a.provider.contextLimit = Math.floor(est * 1.25);
  const progress = [], ends = [];
  a.on('progress', p => progress.push(p.message));
  a.on('turn-end', e => ends.push(e));
  assert.equal((await a.send('go on')).text, 'continued');
  // The summary request's tokens, cache and cost are part of the turn's total.
  assert.deepEqual([ends.at(-1).usage.inputTokens, ends.at(-1).usage.outputTokens, ends.at(-1).usage.cachedTokens], [11000, 110, 9500]);
  assert.ok(Math.abs(ends.at(-1).usage.cost - 0.003) < 1e-12);
  assert.equal(stub.requests.length, 5);
  const summaryReq = stub.requests[3];
  assert.equal(summaryReq.tools, undefined, 'the summary request offers no tools');
  assert.match(summaryReq.messages.at(-1).content, /compaction request/);
  const next = stub.requests[4];
  const sent = JSON.stringify(next.messages);
  assert.match(sent, /SUMMARY OF THE WORK SO FAR/);
  assert.match(next.messages[1].content, /a terminal coding session/, 'the preamble is still sent');
  assert.ok(sent.length < JSON.stringify(stub.requests[2].messages).length, 'less is sent after the compaction');
  assert.ok(progress.some(m => /要約|summar/i.test(m)));
  const kept = loadChat(a.session.id);
  assert.equal(kept.filter(m => m.muserCompact).length, 1);
  assert.equal(kept.filter(m => m.role === 'tool').length, 2, 'the stored conversation keeps both tool outputs');
  assert.equal(repair(viewOf(kept)).length, viewOf(kept).length, 'every tool result sent still follows its call');
});

test('Agent on a local provider: a Focus task plans, reads, checkpoints with evidence and completes', async (t) => {
  const stub = await startStub([
    {text: 'Planning.', toolCalls: [{name: 'focus.plan', arguments: {criteria: JSON.stringify([{text: 'hello.txt contains hi', kind: 'inspection'}])}}]},
    {toolCalls: [{name: 'code.read', arguments: {path: 'hello.txt'}}]},
    body => {
      const result = JSON.parse(body.messages.filter(m => m.role === 'tool').at(-1).content);
      const id = result.payload?.muser_evidence_id;
      return {toolCalls: [{name: 'focus.checkpoint', arguments: {checks: JSON.stringify([{id: 'c1', status: id ? 'met' : 'unknown', evidence: id ? [id] : [], reason: 'read the file: it says hi'}])}}]};
    },
    {text: 'Verified: hello.txt says hi.'},
  ]);
  t.after(() => stub.close());
  const {a, cwd} = makeLocalAgent(t, stub, {focusEnabled: true});
  fs.writeFileSync(path.join(cwd, 'hello.txt'), 'hi\n');
  const ends = [];
  a.on('turn-end', e => ends.push(e));
  const reply = await a.send('check that hello.txt says hi');
  assert.equal(reply.text, 'Verified: hello.txt says hi.');
  assert.equal(ends.length, 1);
  assert.equal(ends[0].ok, true);
  assert.equal(ends[0].focus?.status, 'complete', JSON.stringify(ends[0].focus));
  const checkpointResult = JSON.parse(stub.requests[3].messages.filter(m => m.role === 'tool').at(-1).content);
  assert.equal(checkpointResult.ok, true, JSON.stringify(checkpointResult));
  assert.match(stub.requests[0].messages[1].content, /automatic task control/, 'Focus instructions ride the turn as with Muse');
});

test('Agent on a local provider: a parallel agent runs its own local conversation with its own tag', async (t) => {
  // One script for both conversations (they run at the same time): the worker is told it is
  // parallel agent "a1" in its first message; main spawns, waits, then answers.
  const stub = await startStub([], {fallbackScript: body => {
    const first = body.messages[1]?.content || '', last = body.messages.at(-1);
    if (/parallel agent "a1"/.test(first)) return last.role === 'tool' ? {text: 'a1 found files'} : {toolCalls: [{name: 'code.glob', arguments: {pattern: '*'}}]};
    if (last.role === 'user') return {toolCalls: [{name: 'agent.spawn', arguments: {task: 'list the folder', title: 'lister'}}]};
    if (/a1 found files/.test(last.content)) return {text: 'main: the agent said it found files'};
    return {toolCalls: [{name: 'agent.wait', arguments: {tags: 'a1', timeout_s: 10}}]};
  }});
  t.after(() => stub.close());
  const {a, cwd} = makeLocalAgent(t, stub);
  fs.writeFileSync(path.join(cwd, 'f.txt'), '1');
  const agentTools = [];
  a.on('agent-tool', e => agentTools.push(e));
  const reply = await a.send('use an agent to list the folder');
  assert.equal(reply.text, 'main: the agent said it found files');
  assert.ok(agentTools.some(e => e.agent === 'a1' && e.command === 'code.glob' && e.ok), JSON.stringify(agentTools));
  const worker = [...a.workers.values()].find(w => w.tag === 'a1');
  if (worker) assert.equal(loadChat(worker.session.id).filter(m => m.role === 'tool').length, 1);
});

test('useProvider: leaving Muse drops its links and starts a provider-stamped chat; coming back starts a Muse chat', async (t) => {
  const stub = await startStub([{text: 'local hi'}]);
  t.after(() => stub.close());
  const cwd = tmpdir(t);
  const client = stubMuseClient();
  const a = new Agent({client, auth: {saved: {}, vm: async () => { throw new Error('no vm in tests'); }}, cwd, session: sessions.create(cwd), focusEnabled: false, accountId: 'default'});
  t.after(() => { try { a.close(); } catch {} });
  let deviceDown = 0;
  a.device = {connected: true, disconnect: () => { deviceDown++; }};
  const museSession = a.session;
  assert.equal(a.local, false);
  assert.equal(a.providerKey(), 'muse:default');
  const events = [];
  a.on('provider', e => events.push(e));
  assert.equal(await a.useProvider(localProvider(stub)), true);
  assert.equal(a.local, true);
  assert.equal(a.providerKey(), 'stub');
  assert.equal(deviceDown, 1);
  assert.equal(client.calls.disconnect, 1);
  assert.notEqual(a.session.id, museSession.id);
  assert.equal(a.session.provider, 'stub');
  assert.equal(a.session.account, undefined);
  assert.equal(events.at(-1).id, 'stub');
  assert.equal((await a.send('hi')).text, 'local hi');
  // The same provider again is no switch.
  assert.equal(await a.useProvider(localProvider(stub)), false);
  // /account is refused while local.
  await assert.rejects(a.switchAccount({client: {}, auth: {}, web: {}, account: {id: 'sub'}}), /自前のモデル/);
  // Back to Muse: a fresh chat on the account, no provider stamp.
  const localSession = a.session;
  assert.equal(await a.useProvider(null), true);
  assert.equal(a.local, false);
  assert.notEqual(a.session.id, localSession.id);
  assert.equal(a.session.provider, undefined);
  assert.equal(a.session.account, 'default');
  assert.equal(events.at(-1).id, null);
});

test('useProvider: refused while a turn runs', async (t) => {
  const stub = await startStub([]);
  t.after(() => stub.close());
  const {a} = makeLocalAgent(t, stub);
  a.main.starting = true;
  await assert.rejects(a.useProvider(null), /作業中はモデルを切り替えられません/);
  a.main.starting = false;
});

// ---------- /model in the Controller ----------

async function makeCtrlWithAgent(t, stub) {
  withProvidersFile(t, {providers: [{id: 'stub', kind: 'openai', label: 'Stub', baseURL: stub.baseURL, model: 'stub-model', contextLimit: 8192}]});
  const cwd = tmpdir(t);
  const client = stubMuseClient();
  const a = new Agent({client, auth: {saved: {}, vm: async () => { throw new Error('no vm in tests'); }}, cwd, session: sessions.create(cwd), focusEnabled: false, accountId: 'default'});
  a.device = {connected: true, disconnect() {}};
  t.after(() => { try { a.close(); } catch {} });
  const {Controller} = await import('../src/ui/controller.mjs');
  const ctrl = new Controller({agent: a, museName: 'm', version: 't', onExit() {}});
  a.approver = async () => ({allow: true});
  return {ctrl, a};
}
const notesOf = ctrl => ctrl.get().entries.filter(e => e.type === 'note').map(e => e.lines.join('\n'));
const tick = ms => new Promise(r => setTimeout(r, ms));

test('/model is a listed slash command (↑↓ candidates and the GUI completion read the same table)', async () => {
  const {COMMANDS} = await import('../src/ui/controller.mjs');
  assert.ok(COMMANDS.some(([n]) => n === '/model'));
});

test('/model lists Muse accounts and local models as "<provider>の<model>", marks the current one, and switches on a pick', async (t) => {
  const stub = await startStub([{text: 'hello from the stub', usage: {prompt: 400, completion: 10}}]);
  t.after(() => stub.close());
  const {ctrl, a} = await makeCtrlWithAgent(t, stub);
  await ctrl.slash('/model');
  const menu = ctrl.get().menu;
  assert.ok(menu, 'a menu opens');
  const labels = menu.options.map(o => o.label);
  assert.ok(labels.includes('● Museのdefault'), JSON.stringify(labels));
  assert.ok(labels.includes('○ Stubのstub-model'), JSON.stringify(labels));
  await menu.pick('stub');
  await tick(20);
  assert.equal(a.local, true);
  assert.deepEqual(ctrl.get().provider, {id: 'stub', label: 'Stubのstub-model', limit: 8192});
  assert.equal(ctrl.get().deviceOk, true, 'the footer dot does not turn red for the Muse link a local model does not use');
  assert.ok(notesOf(ctrl).some(n => n.includes('モデルを Stubのstub-model に切り替えました')));
  // A turn on it: the footer's context use follows the server's count.
  await a.send('hi');
  assert.deepEqual(ctrl.get().context, {used: 410, limit: 8192, estimated: false, trimmed: 0});
  assert.equal(providers.contextText(ctrl.get().context), 'ctx 5%（410/8K）');
  // Back by name.
  await ctrl.slash('/model Museのdefault');
  await tick(20);
  assert.equal(a.local, false);
  assert.equal(ctrl.get().provider, null);
});

test('/model refuses to switch while working, and names an unknown model', async (t) => {
  const stub = await startStub([]);
  t.after(() => stub.close());
  const {ctrl, a} = await makeCtrlWithAgent(t, stub);
  ctrl.set({busy: true});
  await ctrl.slash('/model stub');
  assert.equal(a.local, false);
  assert.ok(notesOf(ctrl).some(n => n.includes('作業中はモデルを切り替えられません')));
  ctrl.set({busy: false});
  await ctrl.slash('/model nope');
  assert.ok(notesOf(ctrl).some(n => n.includes('モデルが見つかりません: nope')));
});

test('/resume of a local model\'s chat from Muse (and the reverse) says which model holds it instead of mixing them', async (t) => {
  const stub = await startStub([]);
  t.after(() => stub.close());
  const {ctrl, a} = await makeCtrlWithAgent(t, stub);
  const localChat = {...sessions.create(a.cwd), provider: 'stub', turns: 1};
  const before = a.session.id;
  await ctrl.showResumed(localChat);
  assert.equal(a.session.id, before);
  assert.ok(notesOf(ctrl).some(n => n.includes('この会話は Stubのstub-model のものです')));
  await ctrl.slash('/model stub');
  await tick(20);
  const museChat = {...sessions.create(a.cwd), account: 'default', turns: 1};
  const onLocal = a.session.id;
  await ctrl.showResumed(museChat);
  assert.equal(a.session.id, onLocal);
  assert.ok(notesOf(ctrl).some(n => n.includes('この会話は Museのdefault のものです')));
});
