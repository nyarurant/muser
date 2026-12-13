'use strict';
// Codex Remote's API, served by muser itself (merge step 8, ~/handoff/muser-merge-2026-12-08).
//
// The Android app (Codex Remote, v16 design) speaks four things: GET /api/remote/bootstrap,
// POST /api/remote/action {action, ...}, the event stream GET /api/remote/events and
// POST /api/remote/upload. The dashboard served them; here muser does, so the app reaches muser
// through muser link (Noise, QR pairing, the relay) with its screens unchanged. The link's PC side
// (src/link/proxy.js) adds serve's Bearer token, so these routes sit behind the same check as the
// rest of serve and the channel allowlist (src/link/channel-server.js) lets them through.
//
// What a "thread" is: one muser conversation (any engine — Muse, Codex, Claude, agy). The mapping
// of muser's entries and live state onto Codex's thread / turn / item events is the dashboard's
// own (provider.js, copied from gpt-accounts-dashboard lib/muser-remote-provider.js), talking
// to this same server over loopback. The events go out as SSE frames (data: <json>), which the
// link's subscription carries; the dashboard sent the same objects as NDJSON lines.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const store = require('../secure-store');
const {MuserServerClient, MuserRemoteProvider, MUSER_ACCOUNT} = require('./provider');

const HEARTBEAT_MS = 25000;
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
const UPLOAD_TTL_MS = 60 * 60 * 1000;
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const MODES = [
  {id: 'default', name: '毎回確認'},
  {id: 'auto-edit', name: '編集は自動'},
  {id: 'plan', name: 'Plan'},
  {id: 'bypass', name: 'すべて自動'},
];

// The provider's HTTP client, pointed at this server instead of ~/.muser/server.json.
class SelfClient extends MuserServerClient {
  constructor({port, token}) { super({userHome: os.homedir()}); this.self = {port, token}; }
  discovery() { return this.self.port && this.self.token ? this.self : null; }
}

function httpError(status, message) { return Object.assign(new Error(message), {status}); }
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,200}$/;
function validId(value, what) { const v = String(value || ''); if (!ID_RE.test(v)) throw httpError(400, 'invalid ' + what); return v; }
function cleanName(v) { return String(v || 'file').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 120) || 'file'; }

function createRemoteCompat({port, token, cwd = os.homedir(), projects = () => []} = {}) {
  const client = new SelfClient({port, token});
  // The server is this process: nothing to launch or hand over.
  const launcher = {installed: () => true, ensure: async () => {}, dispose() {}};
  const dataDir = store.file('remote-compat');
  const provider = new MuserRemoteProvider({userHome: os.homedir(), dashboardRoot: dataDir, client, launcher});
  provider.metadataPath = path.join(dataDir, 'sessions.json');
  const uploadDir = path.join(dataDir, 'uploads');
  const uploads = new Map(); // id -> {path, name, contentType, size, expiresAt}
  const subscribers = new Set();
  provider.setEventSink(event => { for (const send of subscribers) { try { send({account: MUSER_ACCOUNT, ...event}); } catch {} } });

  function cleanupUploads() {
    const now = Date.now();
    for (const [id, u] of uploads) if (u.expiresAt <= now) { uploads.delete(id); try { fs.rmSync(u.path, {force: true}); } catch {} }
  }
  function turnInputs(text, attachmentIds) {
    const input = [];
    if (typeof text === 'string' && text.trim()) input.push({type: 'text', text: text.slice(0, 200000)});
    for (const id of Array.isArray(attachmentIds) ? attachmentIds.slice(0, 8) : []) {
      const u = uploads.get(String(id));
      if (!u) continue;
      if (IMAGE_TYPES.has(u.contentType)) input.push({type: 'localImage', path: u.path});
      else input.push({type: 'text', text: '添付ファイル「' + u.name + '」を確認してください。PC上のパス: ' + u.path});
    }
    if (!input.length) throw httpError(400, 'prompt or attachment required');
    return input;
  }
  function settings(body) {
    return {
      model: typeof body.model === 'string' && body.model ? body.model : undefined,
      mode: typeof body.mode === 'string' && body.mode ? body.mode : undefined,
      permissionMode: typeof body.permissionMode === 'string' && body.permissionMode ? body.permissionMode : undefined,
    };
  }
  function safeCwd(v) {
    const c = typeof v === 'string' && v.trim() ? v.trim() : cwd;
    if (!path.isAbsolute(c)) throw httpError(400, 'invalid cwd');
    try { if (!fs.statSync(c).isDirectory()) throw new Error(); } catch { throw httpError(400, 'the folder does not exist'); }
    return c;
  }

  async function performAction(body = {}) {
    const action = body.action;
    if (body.account != null && body.account !== MUSER_ACCOUNT) throw httpError(400, 'muser serves only its own conversations');
    switch (action) {
      case 'threads': return provider.listThreads();
      case 'searchThreads': return provider.searchThreads(body.query);
      case 'models': return provider.models();
      case 'capabilities': return {cwd: body.cwd ? safeCwd(body.cwd) : cwd, provider: 'muser', modes: {ok: true, result: {data: MODES}}, skills: {ok: true, result: {data: []}}, plugins: {ok: true, result: {data: []}}, permissions: {ok: true, result: {data: MODES}}};
      case 'agentInstructions': return provider.agentInstructions(body.cwd ? safeCwd(body.cwd) : cwd);
      case 'rules': case 'memory': return {kind: action, provider: 'muser', exists: false, content: ''};
      case 'newThread': return provider.createThread({...settings(body), cwd: safeCwd(body.cwd)});
      case 'read': return provider.readThread(validId(body.threadId, 'thread id'), Number.isFinite(Number(body.historyLimit)) ? Math.max(1, Math.min(400, Number(body.historyLimit))) : 80);
      case 'send': return provider.startTurn(validId(body.threadId, 'thread id'), turnInputs(body.text, body.attachmentIds), {...settings(body), account: MUSER_ACCOUNT});
      case 'steer': throw httpError(409, 'muserへの追加指示は現在の応答完了後に送信してください');
      case 'interrupt': return provider.interrupt(validId(body.threadId, 'thread id'));
      case 'updateThreadSettings': return provider.updateSettings(validId(body.threadId, 'thread id'), settings(body));
      case 'renameThread': {
        const name = typeof body.name === 'string' ? body.name.trim() : '';
        if (!name) throw httpError(400, 'invalid thread name');
        return provider.renameThread(validId(body.threadId, 'thread id'), name);
      }
      case 'archiveThread': case 'deleteThread': return provider.hideThread(validId(body.threadId, 'thread id'));
      case 'respond': return provider.respondToRequest(body);
      case 'gitStatus': return {ok: false, error: 'not available from muser yet'};
      default: throw httpError(400, 'muserでは' + String(action || 'この操作') + 'にまだ対応していません');
    }
  }

  async function bootstrap(account) {
    let threads = null;
    if (account) { try { threads = await provider.listThreads(); } catch { threads = null; } }
    let list = [];
    try { list = projects(); } catch {}
    return {ok: true, accounts: [provider.account({}, MUSER_ACCOUNT)], threads, defaultCwd: cwd, projects: list, uiConfig: {}};
  }

  function events(req, res) {
    res.writeHead(200, {'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive'});
    const send = obj => { if (!res.destroyed && !res.writableEnded) res.write('data: ' + JSON.stringify(obj) + '\n\n'); };
    send({type: 'ready', account: MUSER_ACCOUNT});
    for (const request of provider.pendingRequests()) send(request);
    subscribers.add(send);
    const beat = setInterval(() => { if (res.destroyed || res.writableEnded) return done(); res.write(': ping\n\n'); }, HEARTBEAT_MS);
    beat.unref?.();
    const done = () => { clearInterval(beat); subscribers.delete(send); };
    req.on('close', done);
    res.on('close', done);
  }

  function readRaw(req, limit) {
    return new Promise((resolve, reject) => {
      const parts = []; let size = 0;
      req.on('data', c => { size += c.length; if (size > limit) { reject(httpError(413, 'attachment too large')); req.destroy(); return; } parts.push(c); });
      req.on('end', () => resolve(Buffer.concat(parts)));
      req.on('error', reject);
    });
  }
  function readJson(req) {
    return readRaw(req, 1024 * 1024).then(raw => { if (!raw.length) return {}; try { return JSON.parse(raw.toString('utf8')); } catch { throw httpError(400, 'invalid JSON'); } });
  }
  function json(res, status, value) {
    const buf = Buffer.from(JSON.stringify(value), 'utf8');
    res.writeHead(status, {'content-type': 'application/json; charset=utf-8', 'content-length': buf.length, 'cache-control': 'no-store'});
    res.end(buf);
  }

  // true when the request was one of these routes (answered here), false to let serve go on.
  async function handle(req, res, url) {
    const p = url.pathname;
    if (!p.startsWith('/api/remote/')) return false;
    try {
      if (req.method === 'GET' && p === '/api/remote/bootstrap') { json(res, 200, await bootstrap(url.searchParams.get('account'))); return true; }
      if (req.method === 'GET' && p === '/api/remote/events') { events(req, res); return true; }
      if (req.method === 'POST' && p === '/api/remote/action') { json(res, 200, {ok: true, result: await performAction(await readJson(req))}); return true; }
      if (req.method === 'POST' && p === '/api/remote/upload') {
        const raw = await readRaw(req, MAX_UPLOAD_BYTES);
        if (!raw.length) throw httpError(400, 'empty attachment');
        cleanupUploads();
        const name = cleanName(url.searchParams.get('name'));
        const contentType = String(url.searchParams.get('mime') || 'application/octet-stream').slice(0, 100);
        const id = crypto.randomUUID();
        fs.mkdirSync(uploadDir, {recursive: true});
        const target = path.join(uploadDir, id + path.extname(name).toLowerCase().replace(/[^.a-z0-9]/g, '').slice(0, 12));
        fs.writeFileSync(target, raw, {flag: 'wx'});
        const expiresAt = Date.now() + UPLOAD_TTL_MS;
        uploads.set(id, {path: target, name, contentType, size: raw.length, expiresAt});
        json(res, 200, {ok: true, attachment: {id, name, contentType, size: raw.length, expiresAt}});
        return true;
      }
      json(res, 404, {ok: false, error: 'not found'});
    } catch (e) {
      if (!res.headersSent) json(res, e.status || 500, {ok: false, error: String(e?.message || e)});
    }
    return true;
  }

  return {handle, performAction, bootstrap, provider, dispose: () => { subscribers.clear(); try { provider.dispose(); } catch {} }};
}

module.exports = {createRemoteCompat, MODES};
