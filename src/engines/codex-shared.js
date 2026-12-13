'use strict';
// The shared Codex app-server: one `codex app-server` on a loopback WebSocket that the terminal
// `codex` (through the Codex Remote shim: `codex --remote ws://…`) and muser both use, so a chat
// started in the terminal can be followed and continued in muser and the other way round.
//
// Every client of that server is told when a thread starts (thread/started); one that has
// resumed a thread gets all of its turn and item notifications, whoever started the turn. Two
// app-server processes must never run the same thread at once, so while a shared server is
// reachable muser runs its Codex turns there (src/engines/codex.js) instead of a stdio
// app-server of its own.
//
// Which server: MUSER_CODEX_SHARED ("ws://127.0.0.1:PORT|TOKEN"), else the one the dashboard
// keeps for its accounts (gpt-accounts-dashboard/bin/ensure-shared-app-server.js + its token),
// while that dashboard is installed. Without either, Codex runs as before (stdio, not shared).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFile} = require('node:child_process');
const {EventEmitter} = require('node:events');

const ENDPOINT_TTL_MS = 5 * 60 * 1000;
const BUFFER_MAX = 4000;

function dashboardRoot() { return process.env.MUSER_DASHBOARD_ROOT || path.join(os.homedir(), 'gpt-accounts-dashboard'); }
function run(file, args, env) {
  return new Promise((resolve, reject) => execFile(process.execPath, [file, ...args], {env, timeout: 60_000, windowsHide: true}, (err, stdout) => err ? reject(err) : resolve(String(stdout).trim())));
}
let endpointCache = null; // {at, value}
async function endpoint({fresh = false} = {}) {
  const env = process.env.MUSER_CODEX_SHARED;
  if (env) { const [url, token] = env.split('|'); return url && token ? {url, token} : null; }
  if (process.env.MUSER_CODEX_SHARED_OFF === '1') return null;
  // A stand-in Codex (tests) or the test runner: never the real shared server.
  if (process.env.MUSER_CODEX_FAKE || process.env.NODE_TEST_CONTEXT) return null;
  if (!fresh && endpointCache && Date.now() - endpointCache.at < ENDPOINT_TTL_MS) return endpointCache.value;
  let value = null;
  const root = dashboardRoot();
  const ensure = path.join(root, 'bin', 'ensure-shared-app-server.js'), tokenJs = path.join(root, 'bin', 'print-app-server-token.js');
  if (fs.existsSync(ensure) && fs.existsSync(tokenJs)) {
    try {
      const cenv = {...process.env, CODEX_HOME: process.env.CODEX_HOME || path.join(os.homedir(), '.codex')};
      const port = Number(await run(ensure, ['45101', 'main'], cenv));
      const token = await run(tokenJs, ['main'], cenv);
      if (Number.isInteger(port) && port > 0 && token) value = {url: 'ws://127.0.0.1:' + port, token};
    } catch {}
  }
  endpointCache = {at: Date.now(), value};
  return value;
}
function resetEndpoint() { endpointCache = null; }

// One JSON-RPC connection to the shared server, kept open. Events:
//   'notification' (method, params, seq)   every notification, numbered
//   'request' (message)                     a server request (an approval) — answered by whoever owns the turn
//   'closed'
class SharedCodex extends EventEmitter {
  constructor({url, token, WebSocketImpl = require('ws')}) {
    super();
    this.url = url; this.token = token; this.WebSocket = WebSocketImpl;
    this.ws = null; this.ready = null; this.nextId = 1; this.pending = new Map();
    this.seq = 0; this.buffer = []; // recent notifications, so a turn that opens late still draws what came before it
    this.resumed = new Set();
    this.setMaxListeners(100);
  }
  connect() {
    if (this.ready) return this.ready;
    this.ready = new Promise((resolve, reject) => {
      const ws = new this.WebSocket(this.url, {headers: {Authorization: 'Bearer ' + this.token}});
      this.ws = ws;
      ws.on('message', data => this.onMessage(data));
      ws.on('error', e => { if (this.ws === ws) reject(e); });
      ws.on('close', () => this.onClose(ws));
      ws.on('open', async () => {
        try {
          await this.call('initialize', {clientInfo: {name: 'muser', title: 'muser', version: '1'}});
          this.notify('initialized', {});
          resolve(this);
        } catch (e) { reject(e); }
      });
    });
    this.ready.catch(() => { this.ready = null; });
    return this.ready;
  }
  onClose(ws) {
    if (this.ws !== ws) return;
    this.ws = null; this.ready = null; this.resumed.clear();
    for (const p of this.pending.values()) p.reject(new Error('the shared Codex server closed the connection'));
    this.pending.clear();
    this.emit('closed');
  }
  onMessage(data) {
    let m; try { m = JSON.parse(String(data)); } catch { return; }
    if (m.method && m.id != null) { this.emit('request', m); return; }
    if (m.method) {
      const seq = ++this.seq;
      this.buffer.push({seq, method: m.method, params: m.params || {}});
      if (this.buffer.length > BUFFER_MAX) this.buffer.splice(0, this.buffer.length - BUFFER_MAX);
      this.emit('notification', m.method, m.params || {}, seq);
      return;
    }
    const p = this.pending.get(m.id);
    if (!p) return;
    this.pending.delete(m.id);
    if (m.error) p.reject(new Error(String(m.error.message || 'codex error'))); else p.resolve(m.result ?? {});
  }
  send(obj) { try { this.ws.send(JSON.stringify({jsonrpc: '2.0', ...obj})); return true; } catch { return false; } }
  call(method, params) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, {resolve, reject});
      if (!this.send({id, method, params})) { this.pending.delete(id); reject(new Error('the shared Codex server is not connected')); }
    });
  }
  notify(method, params) { return this.send({method, params}); }
  respond(id, result) { return this.send({id, result}); }
  fail(id, message) { return this.send({id, error: {code: -32601, message}}); }
  // Follow a thread: once resumed on this connection, all its notifications come here.
  async follow(threadId, {withTurns = false} = {}) {
    if (this.resumed.has(threadId)) return null;
    const r = await this.call('thread/resume', {threadId, excludeTurns: !withTurns});
    this.resumed.add(threadId);
    return r;
  }
  since(seq) { return this.buffer.filter(n => n.seq > seq); }
  close() { try { this.ws?.close(); } catch {} }
}

let shared = null, sharedKey = '';
// The connection to the shared server, or null when there is none.
async function connection() {
  const ep = await endpoint();
  if (!ep) return null;
  const key = ep.url + '|' + ep.token;
  if (shared && sharedKey !== key) { shared.close(); shared = null; }
  if (!shared) { shared = new SharedCodex(ep); sharedKey = key; }
  try { return await shared.connect(); }
  catch { resetEndpoint(); return null; }
}
function current() { return shared && shared.ws ? shared : null; }

module.exports = {SharedCodex, endpoint, resetEndpoint, connection, current, dashboardRoot};
