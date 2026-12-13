'use strict';
// agy (Google Antigravity CLI) as a /model engine (src/engines/index.js).
//
// muser is only the skin here: agy runs its own loop, tools, approvals and history (its own
// store, ~/.gemini/antigravity-cli). A turn is one `agy acp` session/prompt (src/engines/
// agy-acp-host.js); its session/update stream is drawn through the hooks a local turn uses —
// agent.localText / localDone for the reply, agent.toolStart / toolEnd for each tool call,
// agent.engineThinking for agy's thoughts, 'todos' for its plan — and its permission requests
// go to the same approval box (agent.approver), the answer back to agy.
//
// One muser conversation = one agy session: the link is kept in <data>/engine-links/<id>.agy.json (src/engines/link.js).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const {spawn} = require('node:child_process');
const store = require('../secure-store');
const {AgyAcpHost} = require('./agy-acp-host');

// muser's approval modes (shift+tab) -> agy's own permission modes. In bypass agy runs
// everything without asking; in the others agy asks, and the ask shows in muser's approval box.
const MODE_TO_AGY = {default: 'default', 'auto-edit': 'accept-edits', plan: 'plan', bypass: 'auto'};
const OUTPUT_TAIL = 8;

function runtime() {
  return {localAppData: process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), userHome: os.homedir()};
}

let hostCache = null;
function host() {
  if (hostCache) return hostCache;
  // MUSER_AGY_FAKE: a node script standing in for `agy acp` (tests/fixtures/fake-agy-acp.js).
  const fake = process.env.MUSER_AGY_FAKE;
  hostCache = new AgyAcpHost({
    runtime: runtime(),
    buildEnv: () => ({...process.env}),
    ...(fake ? {spawnProcess: (cmd, args, opts) => spawn(process.execPath, [fake, ...args], opts), resolveAgy: () => 'agy-fake'} : {}),
  });
  return hostCache;
}
function resetHost() { hostCache = null; }

// agy is listed only when its CLI is here and has signed in once (its store exists).
function available() {
  try { return host().available(); } catch { return false; }
}

// --- the muser conversation <-> agy session link -------------------------------------------
// The link per conversation and engine: src/engines/link.js.
function loadLink(muserSessionId, account = null) { return require('./link').load(muserSessionId, 'agy', account)?.id ?? null; }
function saveLink(muserSessionId, agySessionId, account = null) { require('./link').save(muserSessionId, 'agy', {id: agySessionId}, account); }

// --- agy's update shapes -> muser's ----------------------------------------------------------
function chunkText(update) {
  const content = update?.content;
  if (typeof content?.text === 'string') return content.text;
  if (Array.isArray(content)) return content.map(part => (typeof part?.text === 'string' ? part.text : '')).join('');
  return '';
}
function oneLine(s, max = 300) { const v = String(s ?? '').replace(/\s+/g, ' ').trim(); return v.length > max ? v.slice(0, max - 1) + '…' : v; }
// A tool update's text output: content blocks of type 'content' carrying text.
function toolOutputText(update) {
  const list = Array.isArray(update?.content) ? update.content : [];
  return list.map(part => {
    if (part?.type === 'content' && typeof part.content?.text === 'string') return part.content.text;
    if (typeof part?.text === 'string') return part.text;
    return '';
  }).join('');
}
function argsOf(raw) { return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}; }
function commandOf(args) {
  return typeof args.command === 'string' ? args.command : typeof args.CommandLine === 'string' ? args.CommandLine : typeof args.cmd === 'string' ? args.cmd : '';
}
function fileOf(args) {
  return [args.Path, args.path, args.file_path, args.AbsolutePath, args.TargetFile].find(v => typeof v === 'string' && v) || '';
}
// An agy tool (its kind, title and raw input) as a muser call record — the fields the tool
// renderers (src/ui/fs/draw/entries/tool.mjs, view.mjs Tool) and the approval box read.
function toCall(tool, w) {
  const args = argsOf(tool.rawInput || tool.args);
  const title = oneLine(tool.title || tool.name || 'agy tool', 200);
  const command = commandOf(args);
  const base = {id: String(tool.toolCallId || crypto.randomUUID()), agent: w?.tag || 'main', engine: 'agy'};
  if (tool.kind === 'execute' || command) return {...base, command: 'system.run', kind: 'exec', params: {command: command || title}, summary: oneLine(command || title)};
  const file = fileOf(args);
  if (tool.kind === 'edit' && file) return {...base, command: 'code.write', kind: 'edit', params: {path: file}, summary: file};
  if (tool.kind === 'read' && file) return {...base, command: 'code.read', kind: 'read', params: {path: file}, summary: file};
  const name = {search: 'Search', fetch: 'Fetch', delete: 'Delete', move: 'Move', think: 'Think', read: 'Read', edit: 'Edit'}[tool.kind] || title.split(' ')[0] || 'Tool';
  const rest = title.startsWith(name) ? title.slice(name.length).trim() : title;
  return {...base, command: name, kind: 'read', params: args, summary: oneLine(rest)};
}
// The finished call: its output's tail (and exit code, for a command) on call.view.
function finishCall(call, output, failed) {
  let lines = String(output || '').replace(/\s+$/, '').split(/\r?\n/).filter(l => l.trim());
  const done = {...call};
  if (call.kind === 'exec') {
    // agy's run output starts "Command exited with code N." / "Command output:"; muser shows
    // the exit code itself, under the output.
    let exit = 0;
    const head = /^Command exited with code (-?\d+)\.?$/.exec(lines[0] || '');
    if (head) { exit = Number(head[1]); lines = lines.slice(1); }
    if (/^Command output:?$/.test(lines[0] || '')) lines = lines.slice(1);
    done.view = {tail: lines.slice(-OUTPUT_TAIL), ...(exit ? {exit} : {})};
  } else if (call.kind === 'read') done.view = {lines: lines.length};
  else done.view = {};
  // payload.output is what /output and ctrl+o show in full (agent.js outputText).
  return {call: done, result: failed ? {ok: false, error: lines.slice(-20).join('\n') || 'failed'} : {ok: true, payload: {output: lines.join('\n')}}};
}
// agy's plan -> muser's todo list.
function todosOf(update) {
  const entries = Array.isArray(update?.entries) ? update.entries : [];
  const status = s => (s === 'in_progress' || s === 'completed' || s === 'pending' ? s : 'pending');
  return entries.filter(e => e && typeof e.content === 'string').map(e => ({content: e.content, status: status(e.status)}));
}

// One turn. Returns what runLocal returns: {text, messageIds}. onStarted fires once, when agy
// has accepted the prompt (its first update, or the end of a turn that sent none).
async function runTurn({agent, w, turn, body, attachments = [], onStarted, hostImpl}) {
  const h = hostImpl || host();
  const signal = turn.controller.signal;
  signal.throwIfAborted();
  const cwd = w.ctx?.cwd || agent.cwd;
  const mode = MODE_TO_AGY[agent.modeFor ? agent.modeFor(w) : agent.mode] || 'default';
  const modelId = (agent.providerOf ? agent.providerOf(w) : agent.provider)?.modelId;
  const settings = {mode, ...(modelId ? {model: modelId} : {})};
  const account = (agent.providerOf ? agent.providerOf(w) : agent.provider)?.account || null;
  let sessionId = loadLink(w.session.id, account);
  if (!sessionId) {
    const created = await h.stream({op: 'new', cwd, settings}, () => {});
    // agy's model menu (configOptions 'model'), kept for /model (src/engines/index.js).
    const menu = (created.configOptions || []).find(o => o && o.id === 'model');
    if (menu) require('./index').rememberModels('agy', (menu.options || []).map(o => ({id: o.value, label: o.name || o.value})));
    sessionId = created.sessionId;
    saveLink(w.session.id, sessionId, account);
  }
  signal.throwIfAborted();
  const input = [{type: 'text', text: String(body ?? '')}, ...attachments.filter(a => a && typeof a.path === 'string').map(a => ({type: 'localImage', path: a.path}))];

  let started = false;
  const start = () => { if (!started) { started = true; onStarted?.(); } };
  let msg = null, thought = null, reply = '', drawError = null;
  const ids = [];
  const tools = new Map(); // toolCallId -> {call, output, ended}
  const closeThought = () => {
    if (thought && thought.text.trim()) agent.engineThinking(w, thought.id, thought.text, true);
    thought = null;
  };
  const closeMsg = () => {
    if (msg && msg.text) { agent.localDone(w, msg.id, msg.text); ids.push(msg.id); reply = msg.text; }
    msg = null;
  };
  const endTool = (rec, failed) => {
    if (rec.ended) return;
    rec.ended = true;
    const {call, result} = finishCall(rec.call, rec.output, failed);
    agent.toolEnd(w, call, result);
  };
  const onUpdate = u => {
    const kind = u?.sessionUpdate;
    if (kind === 'agent_message_chunk') {
      closeThought();
      if (!msg) { msg = {id: 'agy-' + crypto.randomUUID(), text: ''}; turn.segmentIds?.add(msg.id); }
      msg.text += chunkText(u);
      agent.localText(w, msg.id, msg.text);
    } else if (kind === 'agent_thought_chunk') {
      closeMsg();
      if (!thought) thought = {id: 'agy-think-' + crypto.randomUUID(), text: ''};
      thought.text += chunkText(u);
      agent.engineThinking(w, thought.id, thought.text, false);
    } else if (kind === 'tool_call' || kind === 'tool_call_update') {
      closeThought(); closeMsg();
      const id = String(u.toolCallId || '');
      let rec = id ? tools.get(id) : null;
      if (!rec) {
        rec = {call: toCall(u, w), output: '', ended: false};
        if (id) tools.set(id, rec);
        agent.toolStart(w, rec.call);
      } else if (u.title || u.rawInput) {
        const fresh = toCall({...u, title: u.title, rawInput: u.rawInput || rec.call.params}, w);
        rec.call = {...rec.call, ...fresh, id: rec.call.id};
      }
      const out = toolOutputText(u);
      if (out) rec.output = out;
      if (u.status === 'completed') endTool(rec, false);
      else if (u.status === 'failed') endTool(rec, true);
    } else if (kind === 'plan') {
      const todos = todosOf(u);
      if (w.ctx) w.ctx.todos = todos;
      if (w.main) agent.emit('todos', todos); else agent.update(w);
    }
  };
  const onPermission = async ({requestId, params}) => {
    const tool = params?.toolCall || {};
    const call = toCall(tool, w);
    call.id = 'agy-permission-' + requestId;
    Object.defineProperty(call, 'abortSignal', {value: signal, enumerable: false});
    let decision = 'decline';
    try {
      const answer = await agent.approver(call);
      // "Always" is agy's to remember, for this session only: muser's own allow list (the
      // per-folder permissions file) is for muser's tools and is not written for agy's.
      if (answer?.allow) decision = answer.always ? 'acceptForSession' : 'accept';
    } catch {}
    if (signal.aborted) return;
    try { h.respond({sessionId, requestId, decision}); } catch {}
  };
  const onAbort = () => { try { h.stop(sessionId); } catch {} };
  signal.addEventListener('abort', onAbort, {once: true});
  let result;
  try {
    // The host calls this from agy's stdout handler, which swallows throws: a drawing error
    // is kept and rethrown when the turn ends, never lost.
    result = await h.runTurn({sessionId, cwd, input, settings, autoApprove: mode === 'auto'}, ev => {
      try {
        start();
        if (ev?.update) onUpdate(ev.update);
        else if (ev?.permission) onPermission(ev.permission);
      } catch (e) { drawError ||= e; }
    });
  } finally {
    signal.removeEventListener('abort', onAbort);
    closeThought(); closeMsg();
    for (const rec of tools.values()) endTool(rec, signal.aborted);
  }
  start();
  refreshUsage();
  signal.throwIfAborted();
  if (drawError) throw drawError;
  if (result?.stopReason === 'cancelled') throw Object.assign(new Error('agy stopped the turn'), {name: 'AbortError'});
  return {text: reply, messageIds: ids, ...(ids.length ? {} : {silent: true})};
}

// How much of agy's plan is used, for /usage (src/engines/usage.js). agy does not say it during a
// turn, so after one `agy -p /usage` is read in the background — at most every 5 minutes, and
// never holding anything up.
const USAGE_EVERY_MS = 5 * 60 * 1000;
let usageAt = 0, usageRunning = null;
function refreshUsage({hostImpl = null, force = false} = {}) {
  if (usageRunning) return usageRunning;
  if (!force && Date.now() - usageAt < USAGE_EVERY_MS) return Promise.resolve(false);
  usageAt = Date.now();
  usageRunning = (async () => {
    try {
      const r = await (hostImpl || host()).usage();
      const u = require('./usage');
      u.remember('agy', null, u.fromAgyUsage(r?.data));
      return true;
    } catch { return false; }
  })().finally(() => { usageRunning = null; });
  return usageRunning;
}

// agy's models before any agy turn in muser (the turn learns them from configOptions): `agy models`
// once in the background, so /model and agent.spawn's list name them. Never holds anything up.
let modelsRunning = null, modelsTried = false;
function learnModels({hostImpl = null} = {}) {
  if (modelsRunning) return modelsRunning;
  if (modelsTried || require('./index').models('agy').length) return Promise.resolve(false);
  modelsTried = true;
  modelsRunning = (async () => {
    try { require('./index').rememberModels('agy', await (hostImpl || host()).models()); return true; }
    catch { return false; }
  })().finally(() => { modelsRunning = null; });
  return modelsRunning;
}

module.exports = {available, runTurn, toCall, finishCall, todosOf, loadLink, saveLink, resetHost, refreshUsage, learnModels, MODE_TO_AGY};
