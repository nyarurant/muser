'use strict';
// The agent loop for an openai-kind provider (src/providers.js), run on this PC.
//
// With Muse, a turn is one message to the Muse VM; Muse runs the loop there and calls this PC's
// tools over the device link (agent.execute). Here muser runs that loop itself:
//   1. the conversation so far (kept locally per session, below) + this turn's text go to
//      POST {baseURL}/chat/completions, streamed;
//   2. the text streams to the screen through the same 'text' / 'message-done' events a Muse
//      reply uses, one message id per model reply;
//   3. tool calls run through agent.execute — the very path Muse's calls take, so approvals,
//      the per-turn tool limit, Focus, agents, MCP and the work log all apply unchanged — and
//      their results go back as tool messages;
//   4. a reply without tool calls ends the turn.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const store = require('./secure-store');
const {streamChat} = require('./core/openai-chat');
const {estTokens} = require('./usage');
const {t} = require('./i18n');
const agentTypes = require('./agent-types');

// Commands agent.execute dispatches before it checks the agent type (see execute()).
const PRE_TYPE_CHECK = new Set(['agent.spawn', 'agent.wait', 'expect.reconcile', 'lore.hunch', 'peers', 'tell']);

const SYSTEM = [
  'You are the coding agent inside muser, a terminal on the user\'s Windows PC.',
  'You act on the PC only by calling the provided functions; their results come back as tool messages.',
  'Blocks starting with [muser: ...] inside user messages come from the CLI itself, not from the user; follow them.',
  'When the work is done, answer in plain Markdown without calling a function.',
].join('\n');

// Rounds of model calls in one turn, besides the per-turn tool limit agent.execute enforces:
// a model that keeps answering with calls that all fail must still end.
const MAX_ROUNDS = 400;
const OMITTED = '[muser: older tool output omitted to fit the context window]';
const KEEP_RECENT_TOOLS = 3;
// A server refusing the request as longer than its window (llama.cpp / vLLM wording): the request's
// and the window's token counts when the message gives them.
const OVERFLOW = /exceeds the available context size|maximum context length|context length exceeded|too many tokens/i;
// Auto-compact: when what is sent passes COMPACT_AT of the window, the model itself summarises the
// older part, and a marker message holding that summary is stored where the kept tail begins. From
// then on the model sees: system, the first user message (muser's preamble), the marker, the tail.
// The stored conversation keeps everything before the marker; only what is sent changes.
const COMPACT_AT = 0.75;
const COMPACT_KEEP = 0.2; // share of the window kept word for word after the summary
const COMPACT_MAX_TOKENS = 6000;
const COMPACT_HEAD = '[muser: the conversation above this point was compacted. Summary of what happened before:]';
const COMPACT_PROMPT = [
  '[muser: compaction request — not typed by the user.] The conversation is close to the context limit.',
  'Write a summary that lets you continue the work without the earlier messages. Include, concretely:',
  '1. What the user asked for (their words where it matters) and any constraints or preferences they gave.',
  '2. What has been done: files read/changed (paths), commands run and their outcomes, decisions made and why.',
  '3. Findings and facts you will need again (values, error messages, names, line numbers).',
  '4. The current state of the todo list / plan, what is in progress, and the exact next step.',
  'Do not call any function. Reply with the summary only.',
].join('\n');
// Sent (in the request only, never stored) after an empty reply, once.
const EMPTY_NUDGE = '[muser: your last reply was empty. Answer the user now, or call a function.]';
// A filled-in result must not claim the call never ran: it may have run, unrecorded.
const STOPPED_FILLER = 'The turn was stopped around this call, so its result was not recorded; it may or may not have run. Check before repeating it.';

// ── local conversation store ────────────────────────────────────────────────
// The model has no memory of its own: every request carries the whole conversation. It is kept
// per session in muser's data folder, next to the transcripts, written after every round so a
// crash loses at most the round in flight.
const DIR = () => path.join(store.DIR, 'local-chats');
function chatFile(id) { return path.join(DIR(), encodeURIComponent(String(id)).replace(/\*/g, '%2A') + '.json'); }
function loadChat(id) {
  try {
    const j = JSON.parse(fs.readFileSync(chatFile(id), 'utf8'));
    return Array.isArray(j?.messages) ? j.messages.filter(m => m && typeof m === 'object' && typeof m.role === 'string') : [];
  } catch { return []; }
}
function saveChat(id, messages, meta = {}) {
  const f = chatFile(id), temp = f + '.tmp-' + process.pid + '-' + Date.now();
  try {
    fs.mkdirSync(path.dirname(f), {recursive: true});
    fs.writeFileSync(temp, JSON.stringify({v: 1, ...meta, updated: Date.now(), messages}));
    store.renameRetry(temp, f);
  } catch (e) {
    // A save that did not land must not stay silent: the turn fails visibly
    // instead of losing history without anyone noticing.
    try { fs.unlinkSync(temp); } catch {}
    throw new Error('could not save the local conversation: ' + (e?.message || e));
  }
}

// ── tools ───────────────────────────────────────────────────────────────────
// agent.commands() → OpenAI function tools. Muse's definitions are {description, required:
// {name: schema}, optional: {name: schema}}; the agent tag parameter is left out (muser knows
// which agent a call belongs to and adds it itself).
function safeName(name) { return String(name).replace(/[^A-Za-z0-9_-]/g, m => m === '.' ? '__' : '_').slice(0, 64); }
function propSchema(s) {
  const out = s && typeof s === 'object' ? {...s} : {type: 'string'};
  if (out.type === 'array' && !out.items) out.items = {};
  return out;
}
function toolSchemas(commands, {style = 'native', allow = null} = {}) {
  const tools = [], names = new Map();
  for (const [command, d] of Object.entries(commands || {})) {
    if (allow && !allow(command)) continue;
    const properties = {}, required = [];
    for (const [k, s] of Object.entries(d?.required || {})) { properties[k] = propSchema(s); required.push(k); }
    for (const [k, s] of Object.entries(d?.optional || {})) if (k !== 'agent') properties[k] = propSchema(s);
    const name = style === 'safe' ? safeName(command) : command;
    names.set(name, command); names.set(safeName(command), command); names.set(command, command);
    tools.push({type: 'function', function: {name, description: String(d?.description || command).slice(0, 4000), parameters: {type: 'object', properties, ...(required.length ? {required} : {})}}});
  }
  return {tools, names};
}

// ── context window ──────────────────────────────────────────────────────────
function messageTokens(m) {
  let n = 4 + estTokens(typeof m.content === 'string' ? m.content : m.content ? JSON.stringify(m.content) : '');
  for (const c of m.tool_calls || []) n += 4 + estTokens(c.function?.name || '') + estTokens(c.function?.arguments || '');
  return n;
}
function estimate(messages, tools) { return messages.reduce((n, m) => n + messageTokens(m), 0) + (tools ? estTokens(JSON.stringify(tools)) : 0); }
// What is sent when the whole conversation does not fit: first the oldest tool outputs are
// replaced with a short marker (the calls stay, so the model still knows what it did), then whole
// exchanges after the first user message are dropped, oldest first, at user-message boundaries so
// no tool result is left without its call. The stored conversation is never cut.
function fitToContext(messages, {limit, reserve = 4096, tools} = {}) {
  const budget = Math.max(1024, (limit || 0) - reserve);
  let out = messages.slice();
  const toolsTokens = tools ? estTokens(JSON.stringify(tools)) : 0;
  const toks = out.map(messageTokens);
  let total = toolsTokens;
  for (let i = 0; i < toks.length; i++) total += toks[i];
  if (total <= budget) return {messages: out, trimmed: 0};
  let trimmed = 0;
  let lastUser = -1;
  for (let i = out.length - 1; i >= 0; i--) if (out[i].role === 'user') { lastUser = i; break; }
  for (let i = 0; i < out.length && total > budget; i++) {
    if (out[i].role === 'tool' && i < lastUser && out[i].content !== OMITTED) {
      const nextMsg = {...out[i], content: OMITTED};
      const nextTok = messageTokens(nextMsg);
      total += nextTok - toks[i];
      toks[i] = nextTok;
      out[i] = nextMsg;
      trimmed++;
    }
  }
  const firstUser = out.findIndex(m => m.role === 'user');
  while (total > budget) {
    const start = firstUser + 1;
    const next = out.findIndex((m, i) => i > start && m.role === 'user');
    let curLastUser = -1;
    for (let i = out.length - 1; i >= 0; i--) if (out[i].role === 'user') { curLastUser = i; break; }
    if (firstUser < 0 || next < 0 || next >= curLastUser + 1) break;
    for (let i = start; i < next; i++) total -= toks[i];
    out.splice(start, next - start);
    toks.splice(start, next - start);
    trimmed++;
  }
  // A long single turn (a task with many tool calls) piles everything after the last user
  // message, where nothing above can be cut. Then the turn's own older tool outputs go too,
  // oldest first; the last KEEP_RECENT_TOOLS results stay whole so the model sees what it just did.
  if (total > budget) {
    let lu = -1;
    for (let i = out.length - 1; i >= 0; i--) if (out[i].role === 'user') { lu = i; break; }
    const recent = out.map((m, i) => (m.role === 'tool' && i > lu ? i : -1)).filter(i => i >= 0).slice(-KEEP_RECENT_TOOLS);
    for (let i = lu + 1; i < out.length && total > budget; i++) {
      if (out[i].role !== 'tool' || out[i].content === OMITTED || recent.includes(i)) continue;
      const nextMsg = {...out[i], content: OMITTED};
      const nextTok = messageTokens(nextMsg);
      total += nextTok - toks[i];
      toks[i] = nextTok;
      out[i] = nextMsg;
      trimmed++;
    }
  }
  return {messages: out, trimmed};
}

// ── auto-compact ────────────────────────────────────────────────────────────
function isCompactMark(m) { return m?.role === 'user' && m.muserCompact === true; }
function lastMark(messages) { for (let i = messages.length - 1; i >= 0; i--) if (isCompactMark(messages[i])) return i; return -1; }
// What the model is sent from the stored conversation: everything when it was never compacted, else
// the system message, the first user message (the preamble), the latest marker and what follows it.
function viewOf(messages) {
  const k = lastMark(messages);
  if (k < 0) return messages;
  const head = [];
  if (messages[0]?.role === 'system') head.push(messages[0]);
  const first = messages.findIndex(m => m.role === 'user');
  if (first >= 0 && first < k && !isCompactMark(messages[first])) head.push(messages[first]);
  return repair([...head, {role: 'user', content: messages[k].content}, ...messages.slice(k + 1)]);
}
// Where the kept tail starts: about `keep` tokens from the end, moved forward to an assistant message
// so no tool result is parted from its call. -1 when there is nothing worth summarising before it.
function compactCut(messages, keep) {
  const from = Math.max(lastMark(messages) + 1, messages.findIndex(m => m.role === 'user') + 1, 1);
  let i = messages.length, acc = 0;
  while (i > from && acc < keep) { i--; acc += messageTokens(messages[i]); }
  while (i < messages.length && messages[i].role !== 'assistant') i++;
  return i > from + 1 && i < messages.length ? i : -1;
}
// Ask the model for the summary and store the marker. Returns the number of messages summarised, or 0.
async function compactConversation(messages, {provider, apiKey, fetchImpl, signal, limit, onUsage}) {
  const cut = compactCut(messages, Math.floor(limit * COMPACT_KEEP));
  if (cut < 0) return 0;
  const req = fitToContext([...viewOf(messages.slice(0, cut)), {role: 'user', content: COMPACT_PROMPT}], {limit, reserve: COMPACT_MAX_TOKENS + 1024});
  const r = await streamChat({
    baseURL: provider.baseURL, apiKey, model: provider.model, messages: req.messages, maxTokens: COMPACT_MAX_TOKENS,
    temperature: provider.temperature, signal, fetchImpl, ...(provider.timeoutMs ? {timeoutMs: provider.timeoutMs} : {}),
  });
  // The summary request costs tokens like any other: hand its usage to the turn's
  // total even when the summary comes back empty and nothing is compacted.
  onUsage?.(r.usage);
  const summary = String(r.content || '').trim();
  if (!summary) return 0;
  let content = COMPACT_HEAD + '\n' + summary;
  // The request this turn is answering must survive word for word when it sits in the summarised part.
  let lu = -1;
  for (let i = cut - 1; i >= 0; i--) if (messages[i].role === 'user' && !isCompactMark(messages[i])) { lu = i; break; }
  const laterUser = messages.slice(cut).some(m => m.role === 'user');
  const firstUser = messages.findIndex(m => m.role === 'user');
  if (lu > firstUser && !laterUser) content += '\n\n[muser: the user\'s current request, word for word:]\n' + (typeof messages[lu].content === 'string' ? messages[lu].content : JSON.stringify(messages[lu].content));
  const from = Math.max(lastMark(messages) + 1, 1);
  messages.splice(cut, 0, {role: 'user', content, muserCompact: true, at: Date.now()});
  return cut - from;
}

// A turn stopped between a model reply and its tool results (esc, a crash) leaves calls with no
// result, and every OpenAI-compatible server refuses such a conversation. The output is always
// a valid sequence: after an assistant message with tool_calls, the tool messages answering
// ITS ids follow — the first occurrence of each id only, moved up here even when it sat
// later out of order — then a filler for any call still unanswered. A tool message that
// answers no pending call (an orphan, or a duplicate already kept once) is dropped.
function repair(messages) {
  const out = [];
  const movedUp = new Set(); // tool messages already placed right after their call
  for (let i = 0; i < messages.length; i++) {
    if (movedUp.has(i)) continue;
    const m = messages[i];
    if (m.role === 'tool') continue; // no pending call claims it: an orphan or a duplicate
    out.push(m);
    if (m.role !== 'assistant' || !Array.isArray(m.tool_calls) || !m.tool_calls.length) continue;
    const pending = new Set(m.tool_calls.map(c => c.id));
    const kept = [], seen = new Set();
    for (let j = i + 1; j < messages.length; j++) {
      const t = messages[j];
      if (t.role !== 'tool' || !pending.has(t.tool_call_id) || seen.has(t.tool_call_id)) continue;
      seen.add(t.tool_call_id); kept.push(t); movedUp.add(j);
    }
    for (const t of kept) out.push(t);
    for (const c of m.tool_calls) if (!seen.has(c.id)) out.push({role: 'tool', tool_call_id: c.id, content: JSON.stringify({ok: false, error: STOPPED_FILLER})});
  }
  return out;
}

function parseArgs(text) {
  if (text === undefined || text === null || String(text).trim() === '') return {ok: true, value: {}};
  try { const v = JSON.parse(text); return v && typeof v === 'object' && !Array.isArray(v) ? {ok: true, value: v} : {ok: false, error: 'arguments must be a JSON object'}; }
  catch (e) { return {ok: false, error: 'arguments are not valid JSON (' + e.message + ')'}; }
}
// A tool result as the model reads it. Huge outputs are already capped by the tools themselves.
function resultText(r) {
  try { return JSON.stringify(r && typeof r === 'object' ? r : {ok: false, error: String(r)}); } catch { return JSON.stringify({ok: false, error: 'unserialisable result'}); }
}

// Fold one request's usage into the turn's running total. cachedTokens and cost start
// only when a request actually reports them (absent stays absent, never 0); a request
// that does not report one marks it missing, so the total can later say "at least this
// much" instead of stating a partial sum as the whole. A request with no usage at all
// counts as missing both. When the server reports no cost but providers.json carries a
// price table, this request's cost is estimated from it (per request, so a turn mixing
// reported and estimated costs still flags costEstimated) — the cached part at the
// cached rate, or everything at the input rate when the cached count is unknown.
function addUsage(total, u, price) {
  if (!u) { total.cachedMissing = true; total.createdMissing = true; total.costMissing = true; return; }
  total.inputTokens += u.inputTokens || 0;
  total.outputTokens += u.outputTokens || 0;
  if ('cachedTokens' in u) total.cachedTokens = (total.cachedTokens || 0) + u.cachedTokens;
  else total.cachedMissing = true;
  if ('cacheCreatedTokens' in u) total.cacheCreatedTokens = (total.cacheCreatedTokens || 0) + u.cacheCreatedTokens;
  else total.createdMissing = true;
  if ('cost' in u) total.cost = (total.cost || 0) + u.cost;
  else if (price) {
    const cached = 'cachedTokens' in u ? Math.min(u.cachedTokens, u.inputTokens || 0) : 0;
    total.cost = (total.cost || 0) + ((u.inputTokens || 0) - cached) * price.input / 1e6 + cached * price.cachedInput / 1e6 + (u.outputTokens || 0) * price.output / 1e6;
    total.costEstimated = true;
  } else total.costMissing = true;
}
// Turn the missing marks into the flags the display and the record carry. A field that
// never arrived at all (llama.cpp reports neither) is simply absent — no partial flag,
// or every such turn would read as incomplete. cachedPartial / costPartial say which
// sum is short; partial is the either-one summary the design records.
function finishUsage(total) {
  const cachedPartial = Boolean(total.cachedMissing && 'cachedTokens' in total);
  const createdPartial = Boolean(total.createdMissing && 'cacheCreatedTokens' in total);
  const costPartial = Boolean(total.costMissing && 'cost' in total);
  delete total.cachedMissing; delete total.createdMissing; delete total.costMissing;
  if (cachedPartial) total.cachedPartial = true;
  if (createdPartial) total.cacheCreatedPartial = true;
  if (costPartial) total.costPartial = true;
  if (cachedPartial || createdPartial || costPartial) total.partial = true;
  return total.inputTokens || total.outputTokens || 'cachedTokens' in total || 'cacheCreatedTokens' in total || 'cost' in total ? total : null;
}

// One turn. agent: the Agent (execute, commands, emit); w: its worker; turn: runTurn's turn
// object (controller.signal = esc). Returns {text, messageIds, usage, context, silent?}
// (silent when the model answered empty twice running). onStarted, when given, is called
// exactly once, right after the first streamChat call of the turn returns successfully —
// before any tool runs — so the caller can do the bookkeeping that must only happen for
// a turn that really started.
async function runLocalTurn({agent, w, turn, body, provider, apiKey, fetchImpl, onContext, onStarted}) {
  const signal = turn.controller.signal;
  // A typed agent (explore, review, ...) is offered only what execute() would let it run: the
  // calls execute() dispatches before its type check, and the type's own tools.
  const allow = w.type ? c => PRE_TYPE_CHECK.has(c) || c.startsWith('focus.') || agentTypes.allows(w.type, c) : null;
  const {tools, names} = toolSchemas(agent.commands(w), {style: provider.toolNames, allow});
  const sessionId = w.session.id;
  const messages = repair(loadChat(sessionId));
  if (!messages.length) messages.push({role: 'system', content: SYSTEM});
  messages.push({role: 'user', content: body});
  const meta = {provider: provider.id, model: provider.model};
  // The user message is built in memory only: nothing is persisted until the first
  // request comes back, so a failed first request leaves the stored conversation
  // unchanged and a retry does not duplicate the user message.
  const usage = {inputTokens: 0, outputTokens: 0};
  let reply = '', ids = [], context = null, silent = false, started = false, emptyStreak = 0, shrink = 1, compactFailed = false;
  for (let round = 0; ; round++) {
    signal.throwIfAborted();
    if (round >= MAX_ROUNDS) { reply = reply || '(muser: stopped after ' + MAX_ROUNDS + ' model calls in one turn)'; break; }
    // The per-turn tool budget is spent by agent.execute (turn.toolCalls); once it is
    // reached, the model is asked for a final answer with no tools to call.
    const atLimit = typeof agent?.maxToolCallsPerTurn === 'number' && (turn.toolCalls || 0) >= agent.maxToolCallsPerTurn;
    const roundTools = atLimit ? undefined : tools;
    // muser's token count is an estimate; when the server still refuses the request as too long,
    // the window is shrunk by the server's own numbers and the round is sent again (twice at most).
    // The shrink stays for the rest of the turn.
    // Auto-compact once what would be sent passes COMPACT_AT of the (calibrated) window. A failed
    // or empty compaction is not retried in this turn; the trimming in fitToContext still applies.
    const win = Math.floor(provider.contextLimit * shrink);
    const at = provider.compactAt || COMPACT_AT;
    if (!compactFailed && estimate(viewOf(messages), roundTools) > win * at) {
      if (w.main) agent.emit?.('progress', {agent: 'main', message: t('文脈が {p}% に近づいたので、ここまでの会話を要約しています…', {p: Math.round(at * 100)}), at: Date.now()});
      try {
        const n = await compactConversation(messages, {provider, apiKey, fetchImpl, signal, limit: win, onUsage: u => addUsage(usage, u, provider.price)});
        if (n) { if (started) saveChat(sessionId, messages, meta); if (w.main) agent.emit?.('progress', {agent: 'main', message: t('古い {n} 件のやりとりを要約にまとめました（会話の記録は消していません）。', {n}), at: Date.now()}); }
        else compactFailed = true;
      } catch (e) {
        if (signal.aborted) throw e;
        compactFailed = true;
        if (w.main) agent.emit?.('progress', {agent: 'main', message: t('要約に失敗したので、古いツール出力を省く方法で続けます: {error}', {error: String(e?.message || e).slice(0, 200)}), at: Date.now()});
      }
    }
    let fit, id, r;
    for (let attempt = 0; ; attempt++) {
      fit = fitToContext(viewOf(messages), {limit: Math.floor(provider.contextLimit * shrink), reserve: provider.maxTokens || 4096, tools: roundTools});
      // One empty reply gets a nudge, in the request only — never stored.
      const requestMessages = emptyStreak === 1 ? [...fit.messages, {role: 'user', content: EMPTY_NUDGE}] : fit.messages;
      id = 'local-' + crypto.randomUUID();
      turn.segmentIds?.add(id);
      // The model's reasoning (reasoning_content) is shown like an engine's thinking: its last line
      // while it streams, then one folded entry, closed before the reply text starts so it sits above it.
      let thought = '', thoughtClosed = false;
      const segment = id;
      const closeThought = () => { if (!thoughtClosed && thought) { thoughtClosed = true; agent.engineThinking?.(w, segment, thought, true); } };
      try {
        r = await streamChat({
          baseURL: provider.baseURL, apiKey, model: provider.model, messages: requestMessages, tools: roundTools,
          maxTokens: provider.maxTokens, temperature: provider.temperature, signal, fetchImpl, ...(provider.timeoutMs ? {timeoutMs: provider.timeoutMs} : {}),
          onText: text => { closeThought(); agent.localText(w, segment, text); },
          onReasoning: text => { thought = text; if (!thoughtClosed) agent.engineThinking?.(w, segment, text); },
        });
        closeThought();
        break;
      } catch (e) {
        if (attempt >= 2 || signal.aborted || !OVERFLOW.test(String(e?.message || '') + ' ' + String(e?.body || ''))) throw e;
        const n = /\((\d+) tokens\)[^(]*\((\d+) tokens\)/.exec(String(e.message || '') + ' ' + String(e.body || ''));
        shrink *= n && Number(n[1]) > Number(n[2]) ? Math.min(0.95, (Number(n[2]) / Number(n[1])) * 0.9) : 0.85;
      }
    }
    // The first request came back: persist the turn so far, then say the turn
    // started. A throw above rethrows unchanged, with nothing saved and no call.
    if (!started) { started = true; saveChat(sessionId, messages, meta); onStarted?.(); }
    addUsage(usage, r.usage, provider.price);
    // The estimate runs low on code and JSON (about 20% on a real Rust/tool-heavy chat): the
    // server's own count of what was just sent calibrates the window for the next rounds.
    if (r.usage?.inputTokens > 0) { const sent = estimate(fit.messages, roundTools); if (r.usage.inputTokens > sent) shrink = Math.min(shrink, (sent / r.usage.inputTokens) * 0.97); }
    // How full the window is now: the server's own count when it gave one, else the estimate.
    context = {used: r.usage ? r.usage.inputTokens + r.usage.outputTokens : estimate(fit.messages, tools) + estTokens(r.content || ''), limit: provider.contextLimit, estimated: !r.usage, trimmed: fit.trimmed};
    onContext?.(context);
    // A duplicate id in one reply would answer the wrong call: give the later ones
    // a suffix before anything is stored or answered.
    const seenIds = new Set();
    const calls = r.toolCalls.map((c, i) => {
      let callId = c.id || 'call_' + round + '_' + i;
      if (seenIds.has(callId)) { let n = 2; while (seenIds.has(callId + '_' + n)) n++; callId = callId + '_' + n; }
      seenIds.add(callId);
      return {...c, id: callId};
    });
    // content is '', not null, on a tool-only reply: null is spec-legal, but some chat templates
    // (Qwen variants under llama.cpp) do string operations on it and render it badly.
    messages.push({role: 'assistant', content: r.content || '', ...(calls.length ? {tool_calls: calls.map(c => ({id: c.id, type: 'function', function: {name: c.name, arguments: c.arguments || '{}'}}))} : {})});
    saveChat(sessionId, messages, meta);
    // messageIds is the ids of the rounds that actually emitted text, on every
    // exit path alike — a silent turn and a stopped turn have none to point at
    // beyond the text rounds already counted.
    if (r.content) { agent.localDone(w, id, r.content); ids.push(id); }
    if (atLimit && calls.length) {
      // The model still called a function with none offered: do not run them.
      for (const c of calls) messages.push({role: 'tool', tool_call_id: c.id, content: resultText({ok: false, error: 'The per-turn tool limit is reached; no more tools can run. Summarise what was done instead.'})});
      saveChat(sessionId, messages, meta);
      reply = r.content || '(muser: stopped at the per-turn tool limit)';
      break;
    }
    if (!calls.length) {
      if (!r.content) {
        // Empty reply: one extra round with a nudge; empty again and the turn
        // ends silently, with no message id to point at.
        if (++emptyStreak >= 2) { reply = ''; silent = true; break; }
        continue;
      }
      emptyStreak = 0;
      reply = r.content;
      break;
    }
    emptyStreak = 0;
    for (const c of calls) {
      signal.throwIfAborted();
      const command = names.get(c.name) || c.name;
      const args = parseArgs(c.arguments);
      let result;
      if (!args.ok) result = {ok: false, error: 'Could not run ' + command + ': ' + args.error + '. Call it again with a JSON object of its parameters.'};
      else {
        // The agent tag routes the call to this worker (agent.route); the model never needs it.
        const params = {...args.value, agent: w.tag};
        try { result = await agent.execute(command, params, 0, c.id); }
        catch (e) { result = {ok: false, error: e?.message || String(e)}; }
      }
      messages.push({role: 'tool', tool_call_id: c.id, content: resultText(result)});
      saveChat(sessionId, messages, meta);
    }
  }
  return {text: reply, messageIds: ids, usage: finishUsage(usage), context, ...(silent ? {silent: true} : {})};
}

module.exports = {runLocalTurn, toolSchemas, fitToContext, estimate, viewOf, compactCut, compactConversation, addUsage, finishUsage, COMPACT_AT, repair, loadChat, saveChat, chatFile, safeName, SYSTEM, OMITTED, MAX_ROUNDS};
