'use strict';
// Claude Code as a /model engine (src/engines/index.js). Same skin as agy (src/engines/agy.js):
// Claude Code runs its own loop, tools, approvals and history (~/.claude/projects); muser draws
// the turn and answers its permission prompts in muser's approval box.
//
// One turn = one `claude --print` with stream-json in and out (the shape the dashboard used,
// lib/interactive-user-agent.js): the user's words go in on stdin; the CLI streams
//   stream_event   partial message deltas — text_delta (the reply), thinking_delta (thinking)
//   assistant      each finished message — its tool_use blocks start tool calls
//   user           tool_result blocks — they end tool calls
//   control_request {subtype: can_use_tool} — a permission prompt (--permission-prompts host),
//                  answered with a control_response on stdin
//   result         the end of the turn; stdin is closed then and the process exits.
// One muser conversation = one Claude session: the first turn passes --session-id <new uuid>,
// later ones --resume it; the link is kept in <data>/engine-links/<id>.claude.json (src/engines/link.js).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const {spawn} = require('node:child_process');
const store = require('../secure-store');

// muser's approval modes (shift+tab) -> Claude Code's permission modes.
const MODE_TO_CLAUDE = {default: 'default', 'auto-edit': 'acceptEdits', plan: 'plan', bypass: 'bypassPermissions'};
const OUTPUT_TAIL = 8;
const STDERR_MAX = 4000;

function onPath(name) {
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const f = path.join(dir, name);
    try { if (fs.statSync(f).isFile()) return f; } catch {}
  }
  return null;
}
// The claude executable: the npm install, the native installer's, or claude.exe on PATH.
function binary() {
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const candidates = [
    path.join(appData, 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'),
    path.join(local, 'Programs', 'claude', 'claude.exe'),
    path.join(os.homedir(), '.local', 'bin', 'claude.exe'),
  ];
  return candidates.find(f => { try { return fs.statSync(f).isFile(); } catch { return false; } }) || onPath(process.platform === 'win32' ? 'claude.exe' : 'claude');
}
// Signed in: Claude Code's credentials file, or a token / key in the environment.
function signedIn() {
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN || process.env.ANTHROPIC_API_KEY) return true;
  const dir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  try { return fs.statSync(path.join(dir, '.credentials.json')).isFile(); } catch { return false; }
}
// The other Claude accounts: config folders under ~/.claude-profiles that have signed in.
function profilesRoot() { return path.join(os.homedir(), '.claude-profiles'); }
function profileDir(name) { return path.join(profilesRoot(), name); }
function profiles() {
  try {
    return fs.readdirSync(profilesRoot(), {withFileTypes: true}).filter(d => d.isDirectory() && /^[A-Za-z0-9][A-Za-z0-9._-]{0,40}$/.test(d.name))
      .map(d => d.name).filter(n => { try { return fs.statSync(path.join(profileDir(n), '.credentials.json')).isFile(); } catch { return false; } }).sort();
  } catch { return []; }
}
function available() {
  if (process.env.MUSER_CLAUDE_FAKE) return true;
  try { return !!binary() && signedIn(); } catch { return false; }
}
// MUSER_CLAUDE_FAKE: a node script standing in for the CLI (tests/fixtures/fake-claude.js).
function spawnClaude(args, opts) {
  const fake = process.env.MUSER_CLAUDE_FAKE;
  if (fake) return spawn(process.execPath, [fake, ...args], opts);
  const bin = binary();
  if (!bin) throw new Error('Claude Code (claude) is not installed');
  return spawn(bin, args, opts);
}

// --- the muser conversation <-> Claude session link -----------------------------------------
// The link per conversation and engine: src/engines/link.js.
function loadLink(muserSessionId, account = null) {
  const j = require('./link').load(muserSessionId, 'claude', account);
  return j ? {id: j.id, started: !!j.started} : null;
}
function saveLink(muserSessionId, claudeSessionId, started, account = null) {
  require('./link').save(muserSessionId, 'claude', {id: claudeSessionId, started: !!started}, account);
}

// --- the handoff summary (src/engines/summary.js) --------------------------------------------
// The conversation goes to another engine: /compact this one's Claude session and return the
// summary Claude Code wrote (the isCompactSummary record of its transcript), or null. Not for a
// session a terminal holds (claude-live): two processes must not run one session.
async function handoffSummary({muserSessionId, account = null, cwd, model = null, mode = 'default'}) {
  const link = loadLink(muserSessionId, account);
  if (!link?.started) return null;
  try { if (require('./claude-live').instance().bySession(link.id)) return null; } catch {}
  const env = {...process.env};
  if (account) env.CLAUDE_CONFIG_DIR = profileDir(account);
  const r = await require('./claude-idle-compact').instance(spawnClaude).compact({id: link.id, cwd, env, model, mode: MODE_TO_CLAUDE[mode] || 'default'});
  if (!r.ok) return null;
  return compactSummary(link.id, account);
}
// The newest compaction summary in this Claude session's transcript, or null.
function compactSummary(claudeSessionId, account = null) {
  const root = path.join(account ? profileDir(account) : (process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')), 'projects');
  let file = null;
  try { for (const d of fs.readdirSync(root)) { const f = path.join(root, d, claudeSessionId + '.jsonl'); if (fs.existsSync(f)) { file = f; break; } } } catch {}
  if (!file) return null;
  let lines = [];
  try { lines = fs.readFileSync(file, 'utf8').split('\n'); } catch { return null; }
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('isCompactSummary')) continue;
    let rec; try { rec = JSON.parse(lines[i]); } catch { continue; }
    if (rec?.isCompactSummary !== true) continue;
    const c = rec.message?.content;
    const text = typeof c === 'string' ? c : Array.isArray(c) ? c.filter(p => p?.type === 'text').map(p => p.text || '').join('\n') : '';
    return text.trim() || null;
  }
  return null;
}

// --- Claude's tool shapes -> muser call records ----------------------------------------------
function oneLine(s, max = 300) { const v = String(s ?? '').replace(/\s+/g, ' ').trim(); return v.length > max ? v.slice(0, max - 1) + '…' : v; }
function toCall(tool, w) {
  const name = String(tool?.name || 'Tool');
  const input = tool?.input && typeof tool.input === 'object' && !Array.isArray(tool.input) ? tool.input : {};
  const base = {id: String(tool?.id || crypto.randomUUID()), agent: w?.tag || 'main', engine: 'claude'};
  const file = typeof input.file_path === 'string' ? input.file_path : typeof input.notebook_path === 'string' ? input.notebook_path : '';
  if (name === 'Bash' || name === 'PowerShell') return {...base, command: 'system.run', kind: 'exec', params: {command: String(input.command || ''), ...(name === 'PowerShell' ? {} : {shell: 'bash'})}, summary: oneLine(input.description || input.command)};
  if ((name === 'Edit' || name === 'Write' || name === 'MultiEdit' || name === 'NotebookEdit') && file) return {...base, command: 'code.write', kind: 'edit', params: {path: file}, summary: file};
  if (name === 'Read' && file) return {...base, command: 'code.read', kind: 'read', params: {path: file}, summary: file};
  if (name === 'Grep' || name === 'Glob') return {...base, command: 'code.' + name.toLowerCase(), kind: 'read', params: input, summary: oneLine(input.pattern)};
  if (name === 'TodoWrite') return {...base, command: 'todo.write', kind: 'read', params: {}, summary: ''};
  if (name.startsWith('mcp__')) {
    const [, server = '', ...rest] = name.split('__');
    return {...base, command: name, kind: 'mcp', mcp: {server, tool: rest.join('__')}, params: input, summary: server + ' · ' + rest.join('__')};
  }
  return {...base, command: name, kind: 'read', params: input, summary: oneLine(input.description || input.prompt || input.url || input.query || input.pattern || '')};
}
function resultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(p => (typeof p?.text === 'string' ? p.text : '')).join('');
  return '';
}
function finishCall(call, output, failed) {
  const lines = String(output || '').replace(/\s+$/, '').split(/\r?\n/).filter(l => l.trim());
  const done = {...call};
  if (call.kind === 'exec') done.view = {tail: lines.slice(-OUTPUT_TAIL)};
  else if (call.kind === 'read') done.view = {lines: lines.length};
  else done.view = {};
  return {call: done, result: failed ? {ok: false, error: lines.slice(-20).join('\n') || 'failed'} : {ok: true, payload: {output: lines.join('\n')}}};
}
function todosOf(input) {
  const list = Array.isArray(input?.todos) ? input.todos : [];
  const status = s => (s === 'in_progress' || s === 'completed' || s === 'pending' ? s : 'pending');
  return list.filter(x => x && typeof x.content === 'string').map(x => ({content: x.content, status: status(x.status)}));
}

// --- a Claude Code running in a terminal (src/engines/claude-live.js) ----------------------------
// The conversation's Claude session is open in a CLI on this PC: the turn goes INTO that CLI
// (its channel) instead of a `claude --print` of its own — two processes on one session would
// fork it — and is drawn from the CLI's transcript until it records the turn's end
// (system/turn_duration). observe: the prompt was typed in the terminal (or sent by the phone);
// nothing is sent, the turn is drawn from the record after `seq`.
async function runLiveTurn({agent, w, turn, body, attachments = [], onStarted, entry, observe}) {
  const live = require('./claude-live');
  const registry = live.instance();
  const signal = turn.controller.signal;
  let msgIds = new Set(), reply = '', resolved = false, waitingPrompt = !observe;
  // The prompt record this turn answers: when the CLI ends the turn, muser marks it drawn
  // (registry.markDrawn), so a later registration does not draw it again.
  let promptUuid = observe ? entry?.recent?.find(r => r.seq === observe.seq)?.value?.uuid || '' : '';
  const markDrawn = () => { try { registry.markDrawn?.(entry, promptUuid); } catch {} };
  const ids = [], texts = new Map(); // message id -> texts drawn (a message's blocks come as separate records)
  const tools = new Map(), asks = new Map(); // tool_use id -> {call, ended}; permission request id -> AbortController
  const endTool = (rec, output, failed) => { if (rec.ended) return; rec.ended = true; const {call, result} = finishCall(rec.call, output, failed); agent.toolEnd(w, call, result); };
  let finish, fail;
  const done = new Promise((res, rej) => { finish = res; fail = rej; });
  const draw = value => {
    if (resolved) return;
    if (live.isTurnEnd(value)) { if (!waitingPrompt) { resolved = true; markDrawn(); finish('end'); } return; }
    if (value?.type === 'user' && value.message) {
      const text = live.promptText(value);
      if (text) {
        if (waitingPrompt && live.channelSender(value) === 'muser') { waitingPrompt = false; promptUuid = value.uuid || ''; onStarted?.(); }
        else if (!waitingPrompt && live.isInterrupt(text)) { resolved = true; markDrawn(); finish('interrupted'); }
        return;
      }
      if (waitingPrompt) return;
      for (const part of value.message.content || []) {
        if (part?.type !== 'tool_result') continue;
        const rec = tools.get(part.tool_use_id);
        if (rec) endTool(rec, resultText(part.content), part.is_error === true);
        // A tool ran or was refused: any prompt about it was answered in the terminal.
        for (const ac of asks.values()) ac.abort();
        asks.clear();
      }
      return;
    }
    if (waitingPrompt || value?.type !== 'assistant' || !value.message || value.isSidechain) return;
    const mid = String(value.message.id || value.uuid || '');
    for (const part of value.message.content || []) {
      if (part?.type === 'thinking' && part.thinking?.trim()) agent.engineThinking(w, 'claude-think-' + (value.uuid || mid), part.thinking, true);
      else if (part?.type === 'text' && part.text?.trim()) {
        const seen = texts.get(mid) || new Set();
        if (seen.has(part.text)) continue;
        seen.add(part.text); texts.set(mid, seen);
        const id = 'claude-' + (value.uuid || mid) + '-' + seen.size;
        turn.segmentIds?.add(id);
        agent.localText(w, id, part.text); agent.localDone(w, id, part.text); ids.push(id); reply = part.text;
      } else if (part?.type === 'tool_use' && !tools.has(part.id)) {
        const rec = {call: toCall(part, w), ended: false};
        tools.set(part.id, rec);
        agent.toolStart(w, rec.call);
        if (part.name === 'TodoWrite') { const todos = todosOf(part.input); if (w.ctx) w.ctx.todos = todos; if (w.main) agent.emit('todos', todos); else agent.update(w); }
      }
    }
  };
  const onRecord = (e, value) => { if (e === entry) { try { draw(value); } catch (err) { fail(err); } } };
  // The CLI asks (it also asks in the terminal; the first answer wins).
  const onPermission = async (e, req) => {
    if (e !== entry || resolved) return;
    let input = {};
    try { const j = JSON.parse(req.inputPreview); if (j && typeof j === 'object' && !Array.isArray(j)) input = j; } catch {}
    const call = toCall({id: 'claude-permission-' + req.requestId, name: req.toolName, input}, w);
    if (req.description) call.summary = oneLine(req.description);
    const ac = new AbortController();
    asks.set(req.requestId, ac);
    const stop = () => ac.abort();
    signal.addEventListener('abort', stop, {once: true});
    Object.defineProperty(call, 'abortSignal', {value: ac.signal, enumerable: false});
    let allow = false;
    try { const answer = await agent.approver(call); allow = !!answer?.allow; } catch {}
    signal.removeEventListener('abort', stop);
    const answered = !ac.signal.aborted;
    asks.delete(req.requestId);
    if (answered) { try { await registry.answerPermission(entry, req.requestId, allow); } catch {} }
  };
  const onEnded = e => { if (e === entry && !resolved) { resolved = true; fail(new Error('Claude Code（ターミナル）が終了しました')); } };
  const onAbort = () => { if (!resolved) { resolved = true; finish('stopped'); } };
  registry.on('record', onRecord); registry.on('permission', onPermission); registry.on('ended', onEnded);
  signal.addEventListener('abort', onAbort, {once: true});
  try {
    if (observe) {
      onStarted?.();
      for (const r of registry.since(entry, observe.seq || 0)) { draw(r.value); if (resolved) break; }
    } else {
      const paths = attachments.filter(a => a && typeof a.path === 'string').map(a => a.path);
      const content = String(body ?? '') + (paths.length ? '\n\n添付ファイル: ' + paths.join(', ') : '');
      await registry.send(entry, content);
    }
    await done;
  } finally {
    registry.off('record', onRecord); registry.off('permission', onPermission); registry.off('ended', onEnded);
    signal.removeEventListener('abort', onAbort);
    for (const ac of asks.values()) ac.abort();
    for (const rec of tools.values()) endTool(rec, '', false);
  }
  // Esc in muser does not stop the CLI (its channel has no stop); muser just stops drawing it.
  signal.throwIfAborted();
  return {text: reply, messageIds: ids, ...(ids.length ? {} : {silent: true})};
}

// One turn. Returns {text, messageIds}; onStarted fires once the CLI has said anything.
async function runTurn({agent, w, turn, body, attachments = [], onStarted}) {
  const signal = turn.controller.signal;
  signal.throwIfAborted();
  // A Claude Code in a terminal holds this conversation's session: the turn goes there.
  const observe = w.main ? agent.liveObserve : null;
  if (w.main) agent.liveObserve = null;
  {
    const registry = require('./claude-live').instance();
    const linked = loadLink(w.session.id, (agent.providerOf ? agent.providerOf(w) : agent.provider)?.account || null);
    const entry = observe?.liveId ? registry.entries.get(observe.liveId) : linked?.id ? registry.bySession(linked.id) : null;
    if (observe && !entry) throw new Error('Claude Code（ターミナル）が見つかりません');
    if (entry) { turn.engineLive = true; return runLiveTurn({agent, w, turn, body, attachments, onStarted, entry, observe}); }
  }
  const cwd = w.ctx?.cwd || agent.cwd;
  const mode = MODE_TO_CLAUDE[agent.modeFor ? agent.modeFor(w) : agent.mode] || 'default';
  const account = (agent.providerOf ? agent.providerOf(w) : agent.provider)?.account || null;
  let link = loadLink(w.session.id, account);
  if (!link) { link = {id: crypto.randomUUID(), started: false}; saveLink(w.session.id, link.id, false, account); }
  const ask = mode !== 'bypassPermissions';
  const args = ['--print', '--input-format', 'stream-json', '--output-format', 'stream-json', '--include-partial-messages', '--verbose',
    '--setting-sources', 'user,project,local'];
  // Always explicit: the mode muser shows (its footer, shift+tab) is the one Claude runs in, even
  // when Claude's own settings default to another (this PC: bypassPermissions).
  args.push('--permission-mode', mode);
  // host + the stdio prompt tool: Claude sends can_use_tool control requests on stdout and waits
  // for the answer on stdin. Without --permission-prompt-tool stdio it denies at once (2.1.337,
  // seen 2026-12-08: system/permission_denied, no control_request).
  if (ask) args.push('--permission-prompts', 'host', '--permission-prompt-tool', 'stdio');
  const modelId = (agent.providerOf ? agent.providerOf(w) : agent.provider)?.modelId;
  if (modelId) args.push('--model', modelId);
  args.push(link.started ? '--resume' : '--session-id', link.id);
  if (!ask) args.push('--dangerously-skip-permissions');
  // A Claude account other than the main one (~/.claude-profiles/<name>, as the dashboard kept
  // them) runs with its own CLAUDE_CONFIG_DIR.
  const profile = (agent.providerOf ? agent.providerOf(w) : agent.provider)?.account || null;
  const env = {...process.env};
  if (profile) env.CLAUDE_CONFIG_DIR = profileDir(profile);
  // No idle compaction (src/engines/claude-idle-compact.js) may run under this turn.
  const idle = require('./claude-idle-compact').instance(spawnClaude);
  await idle.settle(link.id);
  signal.throwIfAborted();
  const child = spawnClaude(args, {cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true});
  let contextTokens = 0; // what the last request of this turn was sent: the context the cache holds

  let started = false;
  const start = () => { if (!started) { started = true; if (!link.started) { link.started = true; try { saveLink(w.session.id, link.id, true, account); } catch {} } onStarted?.(); } };
  let msg = null, thought = null, reply = '', stderr = '', resultEvent = null, drawError = null, stdinOpen = true;
  const ids = [];
  const tools = new Map(); // tool_use id -> {call, ended}
  const blocks = new Map(); // stream content block index -> 'text' | 'thinking'
  const closeThought = () => { if (thought && thought.text.trim()) agent.engineThinking(w, thought.id, thought.text, true); thought = null; };
  const closeMsg = () => { if (msg && msg.text) { agent.localDone(w, msg.id, msg.text); ids.push(msg.id); reply = msg.text; } msg = null; };
  const write = obj => { if (!stdinOpen) return false; try { child.stdin.write(JSON.stringify(obj) + '\n', 'utf8'); return true; } catch { return false; } };
  const closeInput = () => { if (!stdinOpen) return; stdinOpen = false; try { child.stdin.end(); } catch {} };
  const endTool = (rec, output, failed) => {
    if (rec.ended) return;
    rec.ended = true;
    const {call, result} = finishCall(rec.call, output, failed);
    agent.toolEnd(w, call, result);
  };
  const onPermission = async ev => {
    const req = ev.request || {};
    const call = toCall({id: 'claude-permission-' + ev.request_id, name: req.tool_name, input: req.input}, w);
    Object.defineProperty(call, 'abortSignal', {value: signal, enumerable: false});
    let behavior = 'deny';
    try { const answer = await agent.approver(call); if (answer?.allow) behavior = 'allow'; } catch {}
    if (signal.aborted) return;
    write({type: 'control_response', response: {subtype: 'success', request_id: ev.request_id, response: behavior === 'allow' ? {behavior: 'allow', updatedInput: req.input || {}} : {behavior: 'deny', message: 'The user declined this in muser.'}}});
  };
  const onEvent = ev => {
    if (ev.type === 'stream_event') {
      const e = ev.event || {};
      if (ev.parent_tool_use_id) return; // a subagent's stream: its tool call row stands for it
      if (e.type === 'content_block_start') blocks.set(e.index, e.content_block?.type);
      else if (e.type === 'content_block_delta') {
        const d = e.delta || {};
        if (d.type === 'text_delta' && d.text) {
          closeThought();
          if (!msg) { msg = {id: 'claude-' + crypto.randomUUID(), text: ''}; turn.segmentIds?.add(msg.id); }
          msg.text += d.text;
          agent.localText(w, msg.id, msg.text);
        } else if (d.type === 'thinking_delta' && d.thinking) {
          closeMsg();
          if (!thought) thought = {id: 'claude-think-' + crypto.randomUUID(), text: ''};
          thought.text += d.thinking;
          agent.engineThinking(w, thought.id, thought.text, false);
        }
      } else if (e.type === 'content_block_stop') {
        const kind = blocks.get(e.index);
        if (kind === 'thinking') closeThought();
        else if (kind === 'text') closeMsg();
      }
      return;
    }
    if (ev.type === 'assistant' && !ev.parent_tool_use_id) {
      const u = ev.message?.usage;
      if (u) contextTokens = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
      for (const part of ev.message?.content || []) {
        if (part?.type !== 'tool_use' || tools.has(part.id)) continue;
        closeThought(); closeMsg();
        const rec = {call: toCall(part, w), ended: false};
        tools.set(part.id, rec);
        agent.toolStart(w, rec.call);
        if (part.name === 'TodoWrite') {
          const todos = todosOf(part.input);
          if (w.ctx) w.ctx.todos = todos;
          if (w.main) agent.emit('todos', todos); else agent.update(w);
        }
      }
      return;
    }
    if (ev.type === 'user') {
      for (const part of ev.message?.content || []) {
        if (part?.type !== 'tool_result') continue;
        const rec = tools.get(part.tool_use_id);
        if (rec) endTool(rec, resultText(part.content), part.is_error === true);
      }
      return;
    }
    if (ev.type === 'control_request' && ev.request?.subtype === 'can_use_tool') { onPermission(ev); return; }
    if (ev.type === 'rate_limit_event' && ev.rate_limit_info) { try { require('./usage').remember('claude', profile, require('./usage').fromClaudeEvent(ev.rate_limit_info)); } catch {} return; }
    if (ev.type === 'result') { resultEvent = ev; closeInput(); }
  };

  const exited = new Promise((resolve, reject) => {
    let buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      buf += chunk;
      for (let nl; (nl = buf.indexOf('\n')) >= 0;) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        let ev; try { ev = JSON.parse(line); } catch { continue; }
        try { start(); onEvent(ev); } catch (e) { drawError ||= e; }
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', c => { stderr = (stderr + c).slice(-STDERR_MAX); });
    child.once('error', reject);
    child.once('close', code => resolve(code));
  });
  const onAbort = () => { closeInput(); try { child.kill(); } catch {} };
  signal.addEventListener('abort', onAbort, {once: true});
  const images = attachments.filter(a => a && typeof a.path === 'string').map(a => {
    try { return {type: 'image', source: {type: 'base64', media_type: /\.png$/i.test(a.path) ? 'image/png' : /\.gif$/i.test(a.path) ? 'image/gif' : /\.webp$/i.test(a.path) ? 'image/webp' : 'image/jpeg', data: fs.readFileSync(a.path).toString('base64')}}; } catch { return null; }
  }).filter(Boolean);
  write({type: 'user', session_id: link.id, message: {role: 'user', content: [{type: 'text', text: String(body ?? '')}, ...images]}, parent_tool_use_id: null});
  if (!ask) closeInput();
  let code;
  try { code = await exited; }
  finally {
    signal.removeEventListener('abort', onAbort);
    closeThought(); closeMsg();
    for (const rec of tools.values()) endTool(rec, '', true);
  }
  start();
  signal.throwIfAborted();
  if (drawError) throw drawError;
  if (resultEvent?.is_error || (!resultEvent && code !== 0)) {
    const why = resultEvent?.result || resultEvent?.subtype || stderr.trim().split(/\r?\n/).pop() || ('claude exited with ' + code);
    throw new Error(String(why).slice(0, 500));
  }
  if (!reply && typeof resultEvent?.result === 'string' && resultEvent.result.trim()) {
    // No partial stream came (an older CLI): the final text still reaches the screen.
    const id = 'claude-' + crypto.randomUUID();
    agent.localText(w, id, resultEvent.result); agent.localDone(w, id, resultEvent.result); ids.push(id); reply = resultEvent.result;
  }
  idle.arm({id: link.id, cwd, env, model: modelId, mode, tokens: contextTokens});
  const usage = resultEvent?.usage;
  return {text: reply, messageIds: ids, ...(ids.length ? {} : {silent: true}), ...(usage ? {usage: {inputTokens: (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0), outputTokens: usage.output_tokens || 0}} : {})};
}

module.exports = {available, runTurn, runLiveTurn, toCall, finishCall, todosOf, loadLink, saveLink, handoffSummary, compactSummary, MODE_TO_CLAUDE, binary, signedIn, profiles, profileDir};
