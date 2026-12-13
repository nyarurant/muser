'use strict';
// Codex as a /model engine (src/engines/index.js). Same skin as agy and Claude: Codex runs its
// own loop, tools, approvals and history (~/.codex); muser draws the turn and answers its
// approval requests in muser's approval box.
//
// One turn = one `codex app-server` (JSON-RPC over stdio, the v2 protocol the dashboard used):
//   initialize / initialized, then thread/start (a new chat) or thread/resume, then turn/start.
//   Notifications: item/started, item/completed, item/agentMessage/delta (the reply),
//   item/reasoning/summaryTextDelta (thinking), turn/plan/updated (todos), turn/completed.
//   Server requests: item/commandExecution/requestApproval and item/fileChange/requestApproval
//   ({decision: accept | acceptForSession | decline | cancel}).
// One muser conversation = one Codex thread; the link is kept in <data>/engine-links/<id>.codex.json (src/engines/link.js).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const {spawn} = require('node:child_process');
const store = require('../secure-store');

// muser's approval modes (shift+tab) -> Codex's approval policy and sandbox.
const MODE_TO_CODEX = {
  default: {approvalPolicy: 'untrusted', sandbox: 'danger-full-access', sandboxPolicy: {type: 'dangerFullAccess'}},
  'auto-edit': {approvalPolicy: 'on-request', sandbox: 'workspace-write', sandboxPolicy: {type: 'workspaceWrite'}},
  plan: {approvalPolicy: 'untrusted', sandbox: 'read-only', sandboxPolicy: {type: 'readOnly'}},
  bypass: {approvalPolicy: 'never', sandbox: 'danger-full-access', sandboxPolicy: {type: 'dangerFullAccess'}},
};
const OUTPUT_TAIL = 8;
const INTERRUPT_KILL_MS = 8000;

function onPath(name) {
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const f = path.join(dir, name);
    try { if (fs.statSync(f).isFile()) return f; } catch {}
  }
  return null;
}
const isFile = f => { try { return fs.statSync(f).isFile(); } catch { return false; } };
// The native codex executable: the npm install's vendored binary, the Codex desktop app's, or
// codex(.exe) on PATH. Never the npm codex.cmd shim (a .cmd cannot be spawned without a shell).
function binary() {
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const npm = path.join(appData, 'npm', 'node_modules', '@openai', 'codex', 'node_modules', '@openai', 'codex-win32-x64', 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe');
  if (isFile(npm)) return npm;
  try {
    const root = path.join(local, 'OpenAI', 'Codex', 'bin');
    const found = fs.readdirSync(root, {withFileTypes: true}).filter(d => d.isDirectory()).map(d => path.join(root, d.name, 'codex.exe')).filter(isFile)
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    if (found.length) return found[0];
  } catch {}
  return onPath(process.platform === 'win32' ? 'codex.exe' : 'codex');
}
function signedIn() {
  if (process.env.OPENAI_API_KEY) return true;
  return isFile(path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'auth.json'));
}
// Codex's other accounts: homes under ~/.codex-accounts (the dashboard's layout: codex2, codex3,
// …) that have signed in. Each runs with its own CODEX_HOME.
function profilesRoot() { return process.env.MUSER_CODEX_ACCOUNTS_DIR || path.join(os.homedir(), '.codex-accounts'); }
function profileHome(name) { return path.join(profilesRoot(), name); }
function profiles() {
  try {
    return fs.readdirSync(profilesRoot(), {withFileTypes: true}).filter(d => d.isDirectory() && /^[A-Za-z0-9][A-Za-z0-9._-]{0,40}$/.test(d.name))
      .map(d => d.name).filter(n => isFile(path.join(profileHome(n), 'auth.json'))).sort();
  } catch { return []; }
}
function available() {
  if (process.env.MUSER_CODEX_FAKE) return true;
  try { return !!binary() && signedIn(); } catch { return false; }
}
// MUSER_CODEX_FAKE: a node script standing in for `codex app-server` (tests/fixtures/fake-codex.js).
function spawnCodex(opts) {
  const fake = process.env.MUSER_CODEX_FAKE;
  if (fake) return spawn(process.execPath, [fake, 'app-server'], opts);
  const bin = binary();
  if (!bin) throw new Error('Codex (codex) is not installed');
  return spawn(bin, ['app-server'], opts);
}

// --- the muser conversation <-> Codex thread link -------------------------------------------
// The link per conversation and engine: src/engines/link.js.
function loadLink(muserSessionId, account = null) { return require('./link').load(muserSessionId, 'codex', account)?.id ?? null; }
function saveLink(muserSessionId, threadId, account = null) { require('./link').save(muserSessionId, 'codex', {id: threadId}, account); }

// --- Codex items -> muser call records -------------------------------------------------------
function oneLine(s, max = 300) { const v = String(s ?? '').replace(/\s+/g, ' ').trim(); return v.length > max ? v.slice(0, max - 1) + '…' : v; }
function commandText(c) { return Array.isArray(c) ? c.join(' ') : String(c ?? ''); }
// The script inside Codex's shell wrapper ([powershell.exe, -NoProfile, -Command, <script>] or
// [bash, -lc, <script>]), so muser can judge what actually runs. null when it is anything else.
const WRAP_FLAGS = /^-(noprofile|nologo|noninteractive)$/i;
function innerScript(c) {
  if (typeof c === 'string') { const m = /^\s*"?(?:[^"]*[\\/])?(?:powershell|pwsh)(?:\.exe)?"?((?:\s+-(?:NoProfile|NoLogo|NonInteractive))*)\s+-(?:Command|c)\s+([\s\S]+)$/i.exec(c); if (!m) return c; let x = m[2].trim(); for (const q of ['"', "'"]) if (x.length > 1 && x[0] === q && x[x.length - 1] === q && !x.slice(1, -1).includes(q)) { x = x.slice(1, -1); break; } return x; }
  if (!Array.isArray(c) || !c.length) return null;
  const head = path.basename(String(c[0] || '')).toLowerCase().replace(/\.exe$/, '');
  if (head === 'powershell' || head === 'pwsh') { const i = c.findIndex(a => /^-(c|command)$/i.test(String(a))); return i > 0 && i === c.length - 2 && c.slice(1, i).every(a => WRAP_FLAGS.test(String(a))) ? String(c[i + 1]) : null; }
  if ((head === 'bash' || head === 'sh') && c.length === 3 && (c[1] === '-lc' || c[1] === '-c')) return String(c[2]);
  return c.length === 1 ? String(c[0]) : c.map(String).join(' ');
}
// Plan mode: a command Codex asks about runs without asking when muser also reads it as a pure
// read (focus.js focusReadOnlyCommand: every pipe segment a known read cmdlet, no redirection,
// chaining, substitution or variables); Codex runs it in its read-only sandbox besides.
// 2026-12-11: a Codex sub-agent in plan mode asked about every Get-Content and, unanswered
// (muser exec declines all), never read a file.
// Codex's Read Only preset. Used for plan mode only where the read-only sandbox is enforced: on
// Windows that takes Codex's own sandbox ([windows] sandbox = "unelevated" / "elevated" in its
// config.toml); macOS and Linux have theirs built in. 2026-12-11, measured on Windows with the
// unelevated sandbox: Get-Content ran unasked, Set-Content was refused (access denied).
const PLAN_SANDBOXED = {approvalPolicy: 'on-request', sandbox: 'read-only', sandboxPolicy: {type: 'readOnly'}};
function sandboxHolds(home, platform = process.platform) {
  if (platform !== 'win32') return platform === 'darwin' || platform === 'linux';
  let text = '';
  try { text = fs.readFileSync(path.join(home, 'config.toml'), 'utf8'); } catch { return false; }
  const section = /^\s*\[windows\]\s*$([\s\S]*?)(?=^\s*\[|(?![\s\S]))/m.exec(text);
  return !!section && /^\s*sandbox\s*=\s*["'](unelevated|elevated)["']/m.test(section[1]);
}
function planReadable(c) { const s = innerScript(c); return !!s && require('../focus').focusReadOnlyCommand(s); }
function toCall(item, w) {
  const base = {id: String(item?.id || crypto.randomUUID()), agent: w?.tag || 'main', engine: 'codex'};
  switch (item?.type) {
    // The script inside the shell wrapper when there is one: what Focus and the screen judge.
    case 'commandExecution': { const cmd = innerScript(item.command) ?? commandText(item.command); return {...base, command: 'system.run', kind: 'exec', params: {command: cmd}, summary: oneLine(cmd)}; }
    case 'fileChange': {
      const paths = (Array.isArray(item.changes) ? item.changes : []).map(c => c?.path).filter(p => typeof p === 'string');
      return {...base, command: 'code.write', kind: 'edit', params: {path: paths[0] || ''}, summary: paths.join(', ')};
    }
    case 'mcpToolCall': return {...base, command: 'mcp__' + item.server + '__' + item.tool, kind: 'mcp', mcp: {server: String(item.server || ''), tool: String(item.tool || '')}, params: item.arguments && typeof item.arguments === 'object' ? item.arguments : {}, summary: item.server + ' · ' + item.tool};
    case 'webSearch': return {...base, command: 'Search', kind: 'read', params: {query: item.query}, summary: oneLine(item.query)};
    default: return {...base, command: String(item?.type || 'Tool'), kind: 'read', params: {}, summary: ''};
  }
}
const TOOL_TYPES = new Set(['commandExecution', 'fileChange', 'mcpToolCall', 'webSearch']);
function finishCall(call, item) {
  const done = {...call};
  const failed = item?.status === 'failed' || item?.status === 'declined';
  let output = '', exitCode;
  if (item?.type === 'commandExecution') {
    output = String(item.aggregatedOutput ?? '');
    const lines = output.replace(/\s+$/, '').split(/\r?\n/).filter(l => l.trim());
    const exit = Number.isFinite(item.exitCode) ? item.exitCode : 0;
    exitCode = exit; // a run's exit code, as system.run's own payload has it: Focus counts a read as evidence only on exit 0
    done.view = {tail: lines.slice(-OUTPUT_TAIL), ...(exit ? {exit} : {})};
  } else if (item?.type === 'mcpToolCall') {
    const content = item.result?.content;
    output = Array.isArray(content) ? content.map(p => (typeof p?.text === 'string' ? p.text : '')).join('') : item.error?.message || '';
    done.view = {};
  } else done.view = {};
  const text = output.replace(/\s+$/, '');
  return {call: done, result: failed ? {ok: false, error: text.split(/\r?\n/).slice(-20).join('\n') || (item?.status === 'declined' ? 'declined' : 'failed')} : {ok: true, payload: {output: text, ...(exitCode !== undefined ? {exit_code: exitCode} : {})}}};
}
function todosOf(plan) {
  const status = s => (s === 'inProgress' || s === 'in_progress' ? 'in_progress' : s === 'completed' ? 'completed' : 'pending');
  return (Array.isArray(plan) ? plan : []).filter(p => p && typeof p.step === 'string').map(p => ({content: p.step, status: status(p.status)}));
}

// A JSON-RPC peer over the app-server's stdio.
function rpc(child, {onNotification, onRequest}) {
  let nextId = 1, buf = '', stderr = '';
  const pending = new Map();
  const write = obj => { try { child.stdin.write(JSON.stringify(obj) + '\n'); return true; } catch { return false; } };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buf += chunk;
    for (let nl; (nl = buf.indexOf('\n')) >= 0;) {
      const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      let m; try { m = JSON.parse(line); } catch { continue; }
      if (m.method && m.id != null) onRequest(m);
      else if (m.method) onNotification(m.method, m.params || {});
      else if (pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); if (m.error) p.reject(new Error(String(m.error.message || 'codex error'))); else p.resolve(m.result ?? {}); }
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', c => { stderr = (stderr + c).slice(-4000); });
  const closed = new Promise(resolve => {
    const done = code => { for (const p of pending.values()) p.reject(new Error(stderr.trim().split(/\r?\n/).pop() || 'codex app-server exited with ' + code)); pending.clear(); resolve(code); };
    child.once('error', e => { stderr += '\n' + (e?.message || e); done(-1); });
    child.once('close', done);
  });
  return {
    call: (method, params) => new Promise((resolve, reject) => { const id = nextId++; pending.set(id, {resolve, reject}); if (!write({jsonrpc: '2.0', id, method, params})) { pending.delete(id); reject(new Error('codex app-server input is closed')); } }),
    notify: (method, params) => write({jsonrpc: '2.0', method, params}),
    respond: (id, result) => write({jsonrpc: '2.0', id, result}),
    fail: (id, message) => write({jsonrpc: '2.0', id, error: {code: -32601, message}}),
    closed,
  };
}

// One turn. Returns {text, messageIds}; onStarted fires when Codex has started the turn.
async function runTurn({agent, w, turn, body, attachments = [], onStarted}) {
  const signal = turn.controller.signal;
  signal.throwIfAborted();
  const cwd = w.ctx?.cwd || agent.cwd;
  let mode = MODE_TO_CODEX[agent.modeFor ? agent.modeFor(w) : agent.mode] || MODE_TO_CODEX.default;
  const modelId = (agent.providerOf ? agent.providerOf(w) : agent.provider)?.modelId;
  // The shared app-server (src/engines/codex-shared.js) when there is one: the terminal `codex`
  // uses it too, so the thread is never run by two processes and each side sees the other's
  // turns. observe: a turn the terminal started — nothing is sent, it is drawn from the record.
  const observe = w.main && agent.liveObserve?.codexThreadId ? agent.liveObserve : null;
  if (observe) agent.liveObserve = null;
  // Another Codex account (~/.codex-accounts/<name>) runs with its own CODEX_HOME, on a stdio
  // app-server of its own: the shared server holds the main account.
  const profile = (agent.providerOf ? agent.providerOf(w) : agent.provider)?.account || null;
  const conn = profile ? null : await require('./codex-shared').connection().catch(() => null);
  if (observe && !conn) throw new Error('共有の Codex サーバーにつながりません');
  const env = {...process.env};
  if (profile) env.CODEX_HOME = profileHome(profile);
  // Plan mode where Codex's read-only sandbox really holds: its own Read Only preset (reads and
  // searches run inside the sandbox unasked; only a step that needs more asks).
  if (mode === MODE_TO_CODEX.plan && sandboxHolds(env.CODEX_HOME || path.join(os.homedir(), '.codex'))) mode = PLAN_SANDBOXED;
  const child = conn ? null : spawnCodex({cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true});
  let started = false;
  const start = () => { if (!started) { started = true; onStarted?.(); } };
  let threadId = observe ? observe.codexThreadId : loadLink(w.session.id, profile), turnId = null, reply = '', drawError = null, finished = null, failure = null;
  const ids = [];
  const msgs = new Map(); // itemId -> {id, text}
  const thoughts = new Map(); // itemId -> {id, text}
  const tools = new Map(); // itemId -> {call, ended}
  let finish;
  const done = new Promise(r => { finish = r; });
  const msgFor = itemId => { let m = msgs.get(itemId); if (!m) { m = {id: 'codex-' + itemId, text: ''}; msgs.set(itemId, m); turn.segmentIds?.add(m.id); } return m; };
  const closeMsg = (itemId, text) => {
    const m = msgs.get(itemId) || (text ? msgFor(itemId) : null);
    if (!m) return;
    if (typeof text === 'string' && text) { m.text = text; agent.localText(w, m.id, m.text); }
    if (m.text && !m.closed) { m.closed = true; agent.localDone(w, m.id, m.text); ids.push(m.id); reply = m.text; }
  };
  const closeThought = itemId => { const th = thoughts.get(itemId); if (th && !th.closed && th.text.trim()) { th.closed = true; agent.engineThinking(w, th.id, th.text, true); } };
  const endTool = (rec, item) => { if (rec.ended) return; rec.ended = true; const {call, result} = finishCall(rec.call, item); agent.toolEnd(w, call, result); };
  const onNotification = (method, p) => {
    try {
      if (threadId && p.threadId && p.threadId !== threadId) return;
      if (conn && (!threadId || p.threadId !== threadId)) return; // the shared server tells every thread's news
      if (method === 'turn/started') { start(); if (p.turn?.id) turnId = p.turn.id; return; }
      if (method === 'item/agentMessage/delta') { const m = msgFor(p.itemId); m.text += p.delta || ''; agent.localText(w, m.id, m.text); return; }
      if (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') {
        let th = thoughts.get(p.itemId); if (!th) { th = {id: 'codex-think-' + p.itemId, text: ''}; thoughts.set(p.itemId, th); }
        th.text += p.delta || ''; agent.engineThinking(w, th.id, th.text, false); return;
      }
      if (method === 'item/reasoning/summaryPartAdded') { const th = thoughts.get(p.itemId); if (th && th.text) th.text += '\n\n'; return; }
      if (method === 'item/started' && TOOL_TYPES.has(p.item?.type)) {
        if (tools.has(p.item.id)) return;
        const rec = {call: toCall(p.item, w), ended: false};
        tools.set(p.item.id, rec); agent.toolStart(w, rec.call); return;
      }
      if (method === 'item/completed') {
        const item = p.item || {};
        if (item.type === 'agentMessage') return closeMsg(item.id, item.text);
        if (item.type === 'reasoning') {
          const summary = Array.isArray(item.summary) ? item.summary.join('\n\n') : '';
          if (summary && !thoughts.has(item.id)) thoughts.set(item.id, {id: 'codex-think-' + item.id, text: summary});
          return closeThought(item.id);
        }
        if (TOOL_TYPES.has(item.type)) {
          let rec = tools.get(item.id);
          if (!rec) { rec = {call: toCall(item, w), ended: false}; tools.set(item.id, rec); agent.toolStart(w, rec.call); }
          return endTool(rec, item);
        }
        return;
      }
      if (method === 'turn/plan/updated') { const todos = todosOf(p.plan); if (w.ctx) w.ctx.todos = todos; if (w.main) agent.emit('todos', todos); else agent.update(w); return; }
      if (method === 'error' && !p.willRetry) { failure = String(p.error?.message || 'Codex error'); return; }
      if (method === 'turn/completed') { finished = p.turn || {}; finish(); }
    } catch (e) { drawError ||= e; }
  };
  const onRequest = async m => {
    if (m.method !== 'item/commandExecution/requestApproval' && m.method !== 'item/fileChange/requestApproval') { peer.fail(m.id, 'muser does not answer ' + m.method); return; }
    const p = m.params || {};
    const rec = tools.get(p.itemId);
    const call = rec ? {...rec.call} : (m.method === 'item/fileChange/requestApproval'
      ? {id: String(p.itemId || ''), agent: w.tag, engine: 'codex', command: 'code.write', kind: 'edit', params: {path: ''}, summary: p.reason || ''}
      : {id: String(p.itemId || ''), agent: w.tag, engine: 'codex', command: 'system.run', kind: 'exec', params: {command: commandText(p.command)}, summary: oneLine(commandText(p.command))});
    call.id = 'codex-approval-' + m.id;
    if (p.reason) call.reason = String(p.reason);
    if (m.method === 'item/commandExecution/requestApproval' && mode === MODE_TO_CODEX.plan && planReadable(p.command)) { peer.respond(m.id, {decision: 'accept'}); return; }
    Object.defineProperty(call, 'abortSignal', {value: signal, enumerable: false});
    let decision = 'decline';
    try { const a = await agent.approver(call); if (a?.allow) decision = a.always ? 'acceptForSession' : 'accept'; } catch {}
    if (signal.aborted) decision = 'cancel';
    peer.respond(m.id, {decision});
  };
  let peer, unhook = () => {};
  if (conn) {
    const onN = (method, params) => onNotification(method, params);
    // The shared server's approval requests: muser answers the ones of its own turn; a turn
    // the terminal started is answered in the terminal.
    const onR = m => { if (!observe && threadId && m.params?.threadId === threadId) onRequest(m); };
    const onClosed = () => { failure ||= 'the shared Codex server closed the connection'; finish(); };
    conn.on('notification', onN); conn.on('request', onR); conn.once('closed', onClosed);
    unhook = () => { conn.off('notification', onN); conn.off('request', onR); conn.off('closed', onClosed); };
    peer = {call: (m, p) => conn.call(m, p), notify: (m, p) => conn.notify(m, p), respond: (id, r) => conn.respond(id, r), fail: (id, msg) => conn.fail(id, msg), closed: new Promise(() => {})};
  } else peer = rpc(child, {onNotification, onRequest});
  const exited = peer.closed.then(code => { finish(); return code; });
  let killTimer = null;
  const onAbort = () => {
    if (threadId && turnId) peer.call('turn/interrupt', {threadId, turnId}).catch(() => {});
    if (conn) { killTimer = setTimeout(() => finish(), INTERRUPT_KILL_MS); killTimer.unref?.(); return; }
    killTimer = setTimeout(() => { try { child.kill(); } catch {} }, INTERRUPT_KILL_MS);
    killTimer.unref?.();
  };
  signal.addEventListener('abort', onAbort, {once: true});
  try {
    if (observe) {
      // Everything since the terminal's turn began, then live until turn/completed.
      start();
      for (const n of conn.since(observe.seq || 0)) { onNotification(n.method, n.params); if (finished) break; }
      await done;
    } else {
    if (!conn) {
      await peer.call('initialize', {clientInfo: {name: 'muser', title: 'muser', version: '1'}});
      peer.notify('initialized', {});
    }
    if (threadId) {
      try { if (conn) await conn.follow(threadId); else await peer.call('thread/resume', {threadId}); }
      catch { threadId = null; } // gone from Codex's store: a new thread carries on
    }
    if (!threadId) {
      const r = await peer.call('thread/start', {cwd, approvalPolicy: mode.approvalPolicy, sandbox: mode.sandbox, ...(modelId ? {model: modelId} : {})});
      threadId = r?.thread?.id;
      if (!threadId) throw new Error('Codex did not start a thread');
      saveLink(w.session.id, threadId, profile);
      if (conn) conn.resumed.add(threadId); // the thread's starter already gets its news
    }
    signal.throwIfAborted();
    const input = [{type: 'text', text: String(body ?? '')}, ...attachments.filter(a => a && typeof a.path === 'string').map(a => ({type: 'localImage', path: a.path}))];
    // summary 'auto': Codex streams its reasoning summary (muser's thinking line) when the model makes one.
    const r = await peer.call('turn/start', {threadId, input, cwd, approvalPolicy: mode.approvalPolicy, sandboxPolicy: mode.sandboxPolicy, summary: 'auto', ...(modelId ? {model: modelId} : {})});
    // The models Codex offers, kept for /model (src/engines/index.js); never holds the turn up.
    peer.call('model/list', {limit: 100, includeHidden: false}).then(list => {
      const data = Array.isArray(list?.data) ? list.data : Array.isArray(list?.models) ? list.models : Array.isArray(list) ? list : [];
      require('./index').rememberModels('codex', data.map(m => ({id: m.model || m.id, label: m.displayName || m.display_name || m.model || m.id})));
    }).catch(() => {});
    // How much of the plan is used, kept for /usage (src/engines/usage.js).
    peer.call('account/rateLimits/read', null).then(lim => { const u = require('./usage'); u.remember('codex', profile, u.fromCodexLimits(lim)); }).catch(() => {});
    if (r?.turn?.id) turnId = r.turn.id;
    start();
    await done;
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    clearTimeout(killTimer);
    unhook();
    for (const [itemId] of msgs) closeMsg(itemId);
    for (const [itemId] of thoughts) closeThought(itemId);
    for (const rec of tools.values()) endTool(rec, {status: 'failed'});
    if (child) {
      try { child.stdin.end(); } catch {}
      setTimeout(() => { try { child.kill(); } catch {} }, 1500).unref?.();
    }
  }
  if (child) await Promise.race([exited, new Promise(r => setTimeout(r, 2000).unref?.())]);
  signal.throwIfAborted();
  if (drawError) throw drawError;
  if (!finished) throw new Error(failure || 'codex app-server ended before the turn finished');
  if (finished.status === 'interrupted') throw Object.assign(new Error('Codex stopped the turn'), {name: 'AbortError'});
  if (finished.status === 'failed') throw new Error(String(finished.error?.message || failure || 'Codex turn failed'));
  return {text: reply, messageIds: ids, ...(ids.length ? {} : {silent: true})};
}

// --- the handoff summary (src/engines/summary.js) --------------------------------------------
// The conversation goes to another engine. Codex's own compaction keeps its summary encrypted
// (the rollout's `compaction` item: encrypted_content), so Codex is asked, in one turn on its own
// thread that muser does not draw, to write a summary another assistant can continue from. Read
// only and every approval declined: the turn only writes text. Null when it cannot.
const SUMMARY_PROMPT = 'Another assistant is taking over this conversation in the same workspace and cannot see your context. Write a handoff summary for it: the user\'s goal, what has been done (files changed, commands run and what they showed), the current state, decisions made and why, and what is left or was asked last. Be concrete and complete, but concise. Reply with the summary only. Do not use any tools.';
async function handoffSummary({muserSessionId, account = null, cwd, model = null}) {
  if (!loadLink(muserSessionId, account)) return null;
  const noop = () => {};
  const agent = {
    provider: {kind: 'codex', account, ...(model ? {modelId: model} : {})}, mode: 'plan', cwd, liveObserve: null,
    approver: async () => ({allow: false}), localText: noop, localDone: noop, engineThinking: noop, toolStart: noop, toolEnd: noop, update: noop, emit: noop,
  };
  const w = {main: false, session: {id: muserSessionId}, ctx: {cwd, todos: []}};
  const turn = {controller: new AbortController(), segmentIds: new Set()};
  const timer = setTimeout(() => turn.controller.abort(), 10 * 60 * 1000);
  timer.unref?.();
  try {
    const r = await runTurn({agent, w, turn, body: SUMMARY_PROMPT});
    return String(r?.text || '').trim() || null;
  } catch { return null; } finally { clearTimeout(timer); }
}

module.exports = {innerScript, planReadable, sandboxHolds, PLAN_SANDBOXED, available, runTurn, toCall, finishCall, todosOf, loadLink, saveLink, handoffSummary, MODE_TO_CODEX, binary, signedIn, profiles, profileHome};
