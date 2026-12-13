'use strict';
// One streamed call to an OpenAI-compatible POST {baseURL}/chat/completions (vLLM, llama.cpp
// server, Ollama, ...). The text arrives as deltas (onText gets the whole text so far), tool calls
// are assembled from their fragments, and the result is the finished assistant message:
//   {content, toolCalls: [{id, name, arguments}], finishReason,
//    usage: {inputTokens, outputTokens, cachedTokens?, cacheCreatedTokens?, cost?} | null}
// cachedTokens (the part of inputTokens served from the server's prompt cache),
// cacheCreatedTokens (the part written into it by this request) and cost
// (this request's price in dollars) ride along only when the server reports them: a server
// that does not say is not a server that cached nothing, so the fields stay absent rather
// than 0 (design: docs/design/provider-cache-usage.md). inputTokens always includes the
// cached part.
// Abort through `signal` (esc): the fetch and the body read both stop.

class ProviderError extends Error {
  constructor(message, {status, body, retryable} = {}) { super(message); this.name = 'ProviderError'; if (status) this.status = status; if (body) this.body = body; this.retryable = retryable === undefined ? false : Boolean(retryable); }
}

// HTTP statuses worth retrying (a 4xx like 400/401/404 is the request's fault, not the server's).
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

// An error body worth showing: the JSON error message when there is one, else the text, cut short.
function errorText(body) {
  try { const j = JSON.parse(body); const m = j?.error?.message || j?.message || j?.detail || j?.error; if (typeof m === 'string' && m) return m.slice(0, 500); } catch {}
  return String(body || '').trim().slice(0, 500);
}

// Server-sent events from a fetch body: yields each event's data (a string), across chunk breaks.
async function* sseData(body, signal) {
  const decoder = new TextDecoder();
  let buf = '';
  let raw = ''; // the body so far, kept only until a data: line shows it really is SSE
  let sawData = false;
  const reader = body.getReader();
  try {
    for (;;) {
      if (signal?.aborted) throw signal.reason ?? Object.assign(new Error('aborted'), {name: 'AbortError'});
      const {done, value} = await reader.read();
      if (done) break;
      const text = decoder.decode(value, {stream: true});
      buf += text;
      if (!sawData) raw += text;
      let at;
      while ((at = buf.search(/\r?\n\r?\n/)) >= 0) {
        const event = buf.slice(0, at); buf = buf.slice(at).replace(/^\r?\n\r?\n/, '');
        const data = event.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).replace(/^ /, '')).join('\n');
        if (data) { sawData = true; raw = ''; yield data; }
      }
    }
    const tail = decoder.decode();
    buf += tail;
    if (!sawData) raw += tail;
    const data = buf.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).replace(/^ /, '')).join('\n');
    if (data) yield data;
    // No data: line at all: the body is probably a plain JSON answer sent with an
    // event-stream content-type — hand it back whole so the caller can read it
    // as JSON instead of seeing an empty reply.
    else if (raw.trim()) yield raw.trim();
  } finally {
    // A server that keeps the body open after [DONE] must not hold the socket:
    // cancel before releasing the lock, whether the stream ended or failed.
    try { await reader.cancel().catch(() => {}); } catch {}
    try { reader.releaseLock(); } catch {}
  }
}

// The data: lines of an SSE body already read as text (a server that sent SSE with
// the wrong content-type): one data string per event.
function sseTextData(text) {
  const out = [];
  for (const event of String(text).split(/\r?\n\r?\n/)) {
    const data = event.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).replace(/^ /, '')).join('\n');
    if (data) out.push(data);
  }
  return out;
}
function looksLikeSse(text) { return String(text).split(/\r?\n/).some(l => l.startsWith('data:')); }

// A reported count or price: a finite number >= 0, or a numeric string some relays send.
// null / '' / false / 'unavailable' are NOT 0 (Number(null) === 0 would invent a free,
// uncached request), so they read as "not reported".
function reported(v) {
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? v : null;
  if (typeof v === 'string' && v.trim() !== '') { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : null; }
  return null;
}
// One usage object in muser's shape. The cached count's name differs per server, so the
// known names are tried in order and the first usable value wins; a name carrying garbage
// does not shadow a good one behind it. Cached is clamped to the input total: it is a part
// of it, and a relay that reports it separately must not make the share exceed the whole
// (or the price estimate in src/local-turn.js go negative).
function readUsage(u) {
  const inputTokens = Math.floor(reported(u?.prompt_tokens) ?? 0);
  const outputTokens = Math.floor(reported(u?.completion_tokens) ?? 0);
  const cached = [u?.prompt_tokens_details?.cached_tokens, u?.prompt_cache_hit_tokens, u?.cache_read_input_tokens]
    .map(reported).find(v => v !== null);
  const created = [u?.prompt_tokens_details?.created_cache_tokens, u?.prompt_tokens_details?.cache_creation_tokens,
    u?.prompt_tokens_details?.cache_write_tokens, u?.cache_creation_input_tokens]
    .map(reported).find(v => v !== null);
  const cost = reported(u?.cost);
  return {
    inputTokens, outputTokens,
    ...(cached !== undefined ? {cachedTokens: Math.min(inputTokens, Math.floor(cached))} : {}),
    ...(created !== undefined ? {cacheCreatedTokens: Math.min(inputTokens, Math.floor(created))} : {}),
    ...(cost !== null ? {cost} : {}),
  };
}

async function streamChat({baseURL, apiKey, model, messages, tools, maxTokens, temperature, signal, onText, onReasoning, fetchImpl = globalThis.fetch, timeoutMs = 600000}) {
  const body = {model, messages, stream: true, stream_options: {include_usage: true}};
  // llama.cpp defaults parallel_tool_calls off, so ask for it whenever tools are sent.
  if (tools && tools.length) { body.tools = tools; body.tool_choice = 'auto'; body.parallel_tool_calls = true; }
  if (maxTokens) body.max_tokens = maxTokens;
  if (temperature !== undefined) body.temperature = temperature;
  const headers = {'content-type': 'application/json', accept: 'text/event-stream'};
  if (apiKey) headers.authorization = 'Bearer ' + apiKey;
  // A server that accepts the connection and then says nothing must not hold the turn forever:
  // the overall timer aborts the request (the caller's own signal still wins for esc).
  const ctl = new AbortController();
  const onAbort = () => ctl.abort(signal.reason);
  if (signal) { if (signal.aborted) ctl.abort(signal.reason); else signal.addEventListener('abort', onAbort, {once: true}); }
  const timer = setTimeout(() => ctl.abort(Object.assign(new Error('timeout'), {name: 'TimeoutError'})), timeoutMs); timer.unref?.();
  try {
    let res;
    try { res = await fetchImpl(baseURL.replace(/\/+$/, '') + '/chat/completions', {method: 'POST', headers, body: JSON.stringify(body), signal: ctl.signal}); }
    catch (e) {
      if (signal?.aborted) throw Object.assign(new Error('aborted'), {name: 'AbortError'});
      if (ctl.signal.aborted) throw new ProviderError('no answer from ' + baseURL + ' within ' + Math.round(timeoutMs / 1000) + ' s', {retryable: true});
      throw new ProviderError('could not reach ' + baseURL + ': ' + (e?.cause?.code || e?.message || e), {retryable: true});
    }
    if (!res.ok) {
      let text = ''; try { text = await res.text(); } catch {}
      throw new ProviderError('HTTP ' + res.status + (errorText(text) ? ': ' + errorText(text) : ''), {status: res.status, body: text.slice(0, 2000), retryable: RETRYABLE_STATUS.has(res.status)});
    }
    let content = '', reasoning = '', finishReason = null, usage = null;
    const calls = []; // by index: {id, name, arguments}
    const argText = a => typeof a === 'string' ? a : a && typeof a === 'object' ? JSON.stringify(a) : '';
    // One chunk, streamed or whole: a delta's fragments are assembled, a complete
    // message's tool calls are each their own entry (they are not fragments).
    const applyChunk = (chunk, complete = false) => {
      if (chunk?.error) throw new ProviderError(errorText(JSON.stringify(chunk)) || 'stream error');
      if (chunk?.usage) usage = readUsage(chunk.usage);
      const choice = chunk?.choices?.[0];
      if (!choice) return;
      const d = choice.delta || choice.message || {};
      if (typeof d.content === 'string' && d.content) { content += d.content; onText?.(content); }
      const think = typeof d.reasoning_content === 'string' ? d.reasoning_content : typeof d.reasoning === 'string' ? d.reasoning : '';
      if (think) { reasoning += think; onReasoning?.(reasoning); }
      for (const tc of d.tool_calls || []) {
        if (complete) { calls.push({id: tc.id || '', name: tc.function?.name || '', arguments: argText(tc.function?.arguments)}); continue; }
        // No index: a fragment of the last call — unless it carries an id different
        // from the last call's, in which case it starts a new call.
        let i;
        if (Number.isInteger(tc.index)) i = tc.index;
        else if (tc.id && calls.length && calls[calls.length - 1].id !== tc.id) i = calls.length;
        else i = calls.length ? calls.length - 1 : 0;
        const c = calls[i] ||= {id: '', name: '', arguments: ''};
        if (tc.id) c.id = tc.id;
        // A server/parser may repeat the full name in every chunk: only a genuinely
        // split name is appended, a repeat of the name already held is ignored.
        const name = tc.function?.name;
        if (name) { if (!c.name) c.name = name; else if (c.name !== name) c.name += name; }
        const args = tc.function?.arguments;
        if (typeof args === 'string') c.arguments += args;
        else if (args && typeof args === 'object') c.arguments = JSON.stringify(args); // an object is whole, not a fragment
      }
      if (choice.finish_reason) finishReason = choice.finish_reason;
    };
    const applyData = data => { if (data.trim() === '[DONE]') return false; let chunk; try { chunk = JSON.parse(data); } catch { return true; } applyChunk(chunk); return true; };
    // The content-type cannot be trusted: a server may send SSE labelled as JSON, or
    // plain JSON labelled as an event stream. Read the body as text when it is not
    // labelled SSE, and let the shape of the body decide how it is parsed.
    if (!String(res.headers.get('content-type') || '').includes('text/event-stream')) {
      const text = await res.text();
      if (looksLikeSse(text)) { for (const data of sseTextData(text)) if (!applyData(data)) break; }
      else {
        let j;
        try { j = JSON.parse(text); }
        catch { throw new ProviderError('the server answered with something that is neither JSON nor an event stream: ' + text.slice(0, 200)); }
        applyChunk(j, true);
      }
    } else {
      for await (const data of sseData(res.body, ctl.signal)) if (!applyData(data)) break;
    }
    return {content, reasoning, toolCalls: calls.filter(Boolean).filter(c => c.name), finishReason, usage};
  } catch (e) {
    if (signal?.aborted) throw Object.assign(new Error('aborted'), {name: 'AbortError'});
    if (e?.name === 'TimeoutError' || (ctl.signal.aborted && !(e instanceof ProviderError))) throw new ProviderError('no answer from ' + baseURL + ' within ' + Math.round(timeoutMs / 1000) + ' s', {retryable: true});
    throw e;
  } finally { clearTimeout(timer); signal?.removeEventListener?.('abort', onAbort); }
}

module.exports = {streamChat, sseData, ProviderError};
