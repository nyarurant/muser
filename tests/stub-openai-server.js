'use strict';
// A stub OpenAI-compatible server for the /model tests (no model, no GPU): POST
// /v1/chat/completions answers from a script, streamed as server-sent events the way vLLM /
// llama.cpp do — text in small deltas, tool calls split into fragments, a usage chunk, [DONE].
//
// In tests: const s = await startStub([{text: 'hi'}, {toolCalls: [{name: 'code.read', arguments: {path: 'a'}}]}]);
//   s.baseURL, s.requests (every request body), s.push(step), s.close().
// A step (or a function of the request body that returns one): {text, toolCalls: [{name, arguments (object or string)}],
//   usage: {prompt, completion, cached?, created?, cost?} (cached/created ->
//   prompt_tokens_details.cached_tokens / created_cache_tokens, cost -> usage.cost)
//   or usage: {raw} to send a usage object verbatim (DeepSeek's
//   prompt_cache_hit_tokens and other server spellings),
//   delayMs (before the first byte), chunkDelayMs, status + error (an HTTP error), plain (no SSE),
//   noIndex (tool-call deltas without index), repeatName (full name in every fragment),
//   argsObject (plain path: arguments as an object, not a string), crlf (CRLF event separators),
//   mislabel: 'json' (SSE body sent as application/json) or 'sse' (plain JSON sent as text/event-stream),
//   empty (no content, no calls)}.
// With the script used up, the fallback answers: one code.glob call for a new user message, then
// a short text — enough for a manual check of the tool round trip:
//   node tests/stub-openai-server.js --port 8399
const http = require('node:http');

function sse(res, obj, sep = '\n\n') { res.write('data: ' + (typeof obj === 'string' ? obj : JSON.stringify(obj)) + sep); }
const sleep = ms => new Promise(r => setTimeout(r, ms));

function fallback(body) {
  const last = (body.messages || []).at(-1);
  if (last?.role === 'user') return {text: 'Looking at the folder.', toolCalls: [{name: 'code.glob', arguments: {pattern: '*'}}]};
  const tools = (body.messages || []).filter(m => m.role === 'tool').length;
  return {text: 'Done (stub): ' + tools + ' tool result(s) read.'};
}

async function answer(req, res, body, step, opts) {
  if (step.delayMs) await sleep(step.delayMs);
  if (step.status) { res.writeHead(step.status, {'content-type': 'application/json'}); res.end(JSON.stringify({error: {message: step.error || 'stub error'}})); return; }
  const id = 'chatcmpl-stub-' + Date.now();
  const calls = step.empty ? [] : (step.toolCalls || []).map((c, i) => ({id: c.id || 'call_stub_' + i + '_' + Date.now(), name: c.name, args: typeof c.arguments === 'string' ? c.arguments : JSON.stringify(c.arguments || {}), raw: c.arguments}));
  const details = {...(step.usage?.cached !== undefined ? {cached_tokens: step.usage.cached} : {}), ...(step.usage?.created !== undefined ? {created_cache_tokens: step.usage.created} : {})};
  const usage = step.usage ? (step.usage.raw || {prompt_tokens: step.usage.prompt, completion_tokens: step.usage.completion, total_tokens: step.usage.prompt + step.usage.completion, ...(Object.keys(details).length ? {prompt_tokens_details: details} : {}), ...(step.usage.cost !== undefined ? {cost: step.usage.cost} : {})}) : null;
  if (step.plain) {
    // mislabel 'sse': a plain JSON body sent with an event-stream content-type.
    res.writeHead(200, {'content-type': step.mislabel === 'sse' ? 'text/event-stream' : 'application/json'});
    res.end(JSON.stringify({id, choices: [{index: 0, message: {role: 'assistant', content: step.empty ? null : step.text || null, ...(calls.length ? {tool_calls: calls.map(c => ({id: c.id, type: 'function', function: {name: c.name, arguments: step.argsObject ? (c.raw && typeof c.raw === 'object' ? c.raw : JSON.parse(c.args)) : c.args}}))} : {})}, finish_reason: calls.length ? 'tool_calls' : 'stop'}], ...(usage ? {usage} : {})}));
    return;
  }
  // mislabel 'json': an SSE body sent with a JSON content-type.
  res.writeHead(200, {'content-type': step.mislabel === 'json' ? 'application/json' : 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive'});
  const pause = () => step.chunkDelayMs ? sleep(step.chunkDelayMs) : null;
  const ev = obj => sse(res, obj, step.crlf ? '\r\n\r\n' : '\n\n');
  ev({id, choices: [{index: 0, delta: {role: 'assistant'}, finish_reason: null}]});
  const text = step.empty ? '' : step.text || '';
  for (let i = 0; i < text.length; i += 4) { if (res.destroyed) return; ev({id, choices: [{index: 0, delta: {content: text.slice(i, i + 4)}, finish_reason: null}]}); await pause(); }
  calls.forEach((c, i) => {
    // noIndex: the deltas carry no index at all; repeatName: the full name rides every fragment.
    const idx = step.noIndex ? {} : {index: i};
    const name = step.repeatName ? {name: c.name} : {};
    ev({id, choices: [{index: 0, delta: {tool_calls: [{...idx, id: c.id, type: 'function', function: {name: c.name, arguments: ''}}]}, finish_reason: null}]});
    const half = Math.ceil(c.args.length / 2);
    ev({id, choices: [{index: 0, delta: {tool_calls: [{...idx, function: {...name, arguments: c.args.slice(0, half)}}]}, finish_reason: null}]});
    ev({id, choices: [{index: 0, delta: {tool_calls: [{...idx, function: {...name, arguments: c.args.slice(half)}}]}, finish_reason: null}]});
  });
  ev({id, choices: [{index: 0, delta: {}, finish_reason: calls.length ? 'tool_calls' : 'stop'}]});
  if (usage && body.stream_options?.include_usage) ev({id, choices: [], usage});
  ev('[DONE]');
  res.end();
}

function startStub(script = [], {port = 0, apiKey = null, fallbackScript = fallback} = {}) {
  const queue = [...script], requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      if (req.method !== 'POST' || !/\/chat\/completions$/.test(req.url)) { res.writeHead(404); res.end(); return; }
      if (apiKey && req.headers.authorization !== 'Bearer ' + apiKey) { res.writeHead(401, {'content-type': 'application/json'}); res.end(JSON.stringify({error: {message: 'bad key'}})); return; }
      let body; try { body = JSON.parse(raw); } catch { res.writeHead(400); res.end(); return; }
      requests.push(body);
      const next = queue.length ? queue.shift() : fallbackScript;
      answer(req, res, body, typeof next === 'function' ? next(body) : next).catch(() => { try { res.end(); } catch {} });
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const p = server.address().port;
      resolve({baseURL: 'http://127.0.0.1:' + p + '/v1', port: p, requests, push: step => queue.push(step), close: () => new Promise(r => { server.closeAllConnections?.(); server.close(() => r()); })});
    });
  });
}

module.exports = {startStub};

if (require.main === module) {
  const i = process.argv.indexOf('--port');
  startStub([], {port: i > 0 ? Number(process.argv[i + 1]) : 8399}).then(s => console.log('stub OpenAI server on ' + s.baseURL));
}
