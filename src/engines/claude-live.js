'use strict';
// Claude Code sessions running in a terminal on this PC, shared live with muser.
//
// A `claude` started through the Codex Remote shim (or `crclaude`) loads a small channel plugin
// (gpt-accounts-dashboard/claude-plugin/codex-remote/bridge.js). The bridge registers the
// session here (POST /api/claude-live/register, heartbeat every 15 s) with a loopback port and
// a token of its own. Through that port muser can
//   - type into the CLI:            POST /send {content, meta}  (Claude Code's channel)
//   - answer a permission prompt:   POST /permission {requestId, behavior}
// and the bridge forwards the CLI's permission prompts here. What the CLI does is read from its
// transcript (~/.claude/projects/<slug>/<session>.jsonl), tailed every 0.4 s.
//
// This module only keeps the registry, the tail and the bridge calls; src/engines/claude.js
// draws a live turn, src/server/claude-live-host.js ties a registered session to a muser
// conversation. Ported from the dashboard's lib/claude-live.js.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {EventEmitter} = require('node:events');
const store = require('../secure-store');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN_RE = /^[0-9a-f]{32,128}$/i;
const STALE_MS = 45_000;
const TAIL_MS = 400;
const MAX_READ = 4 * 1024 * 1024;

// The words of a prompt record: a typed prompt (string or text parts), or a channel message
// ("<channel source=... sender=...>\ntext\n</channel>") unwrapped to its text. '' for tool results
// and everything else.
function promptText(value) {
  if (!value || value.type !== 'user' || !value.message) return '';
  const content = value.message.content;
  let text = typeof content === 'string' ? content
    : Array.isArray(content) && !content.some(p => p?.type === 'tool_result') ? content.filter(p => p?.type === 'text').map(p => p.text || '').join('\n') : '';
  const channel = /^\s*<channel\b[^>]*>\n?([\s\S]*?)\n?<\/channel>\s*$/.exec(text);
  if (channel) text = channel[1];
  return text.trim();
}
function channelSender(value) {
  const content = value?.message?.content;
  const m = typeof content === 'string' ? /^\s*<channel\b[^>]*\bsender="([^"]*)"/.exec(content) : null;
  return m ? m[1] : '';
}
// Slash commands and their local output never get a model reply.
function isCommand(value, text) { return !value.isMeta && /^<(command-name|command-message|local-command-)/.test(text); }
function isInterrupt(text) { return /^\[Request interrupted by user/.test(text); }
function isTurnEnd(value) { return value?.type === 'system' && value.subtype === 'turn_duration'; }
// The words of a record that starts a turn the CLI answers, or ''. Not a prompt: slash commands,
// interrupts, /compact's summary and the caveat Claude Code writes around local commands.
function turnPrompt(value) {
  const text = promptText(value);
  if (!text || isCommand(value, text) || isInterrupt(text) || value.isCompactSummary || /^<local-command-caveat>/.test(text)) return '';
  return text;
}
// Which prompt's turn muser last drew to its end, per Claude session (<data>/claude-live-drawn):
// when a CLI registers again (muser serve restarted, or it was away), a later turn is drawn again.
function drawnFile(sessionId) { return store.file(path.join('claude-live-drawn', encodeURIComponent(sessionId) + '.json')); }

class ClaudeLive extends EventEmitter {
  constructor({now = () => Date.now(), fetchImpl = globalThis.fetch, home = os.homedir(), log = () => {}} = {}) {
    super();
    this.now = now; this.fetch = fetchImpl; this.home = home; this.log = log;
    this.entries = new Map(); // liveId -> entry
    this.timer = null;
  }
  start() {
    if (this.timer) return this;
    this.timer = setInterval(() => this.tick(), TAIL_MS); this.timer.unref?.();
    return this;
  }
  stop() { clearInterval(this.timer); this.timer = null; }
  drawnOf(sessionId) { try { return JSON.parse(fs.readFileSync(drawnFile(sessionId), 'utf8')); } catch { return null; } }
  markDrawn(entry, uuid) {
    if (!entry?.sessionId || !uuid) return;
    const f = drawnFile(entry.sessionId);
    fs.mkdirSync(path.dirname(f), {recursive: true});
    fs.writeFileSync(f, JSON.stringify({uuid: String(uuid), at: this.now()}));
  }

  register(body = {}) {
    const liveId = String(body.liveId || ''), token = String(body.token || ''), port = Number(body.port);
    if (!UUID_RE.test(liveId)) throw new Error('invalid live id');
    if (!TOKEN_RE.test(token)) throw new Error('invalid token');
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('invalid port');
    const existing = this.entries.get(liveId);
    if (existing && existing.token !== token) throw new Error('live id already registered');
    const sessionId = UUID_RE.test(String(body.sessionId || '')) ? body.sessionId : (existing?.sessionId || '');
    const entry = existing || {liveId, token, port, sessionId, transcriptPath: '', offset: -1, partial: Buffer.alloc(0), registeredAt: this.now(), seq: 0, recent: []};
    entry.port = port;
    entry.cwd = typeof body.cwd === 'string' ? body.cwd : entry.cwd || '';
    entry.configDir = typeof body.configDir === 'string' ? body.configDir : entry.configDir || '';
    entry.claudePid = Number.isInteger(body.claudePid) ? body.claudePid : entry.claudePid || 0;
    entry.lastSeen = this.now();
    if (existing && !existing.hookSessionId && sessionId && sessionId !== existing.sessionId) this.switchSession(entry, sessionId, '');
    if (!existing) {
      this.entries.set(liveId, entry);
      this.log(`[claude-live] registered ${liveId} session=${entry.sessionId || '-'}`);
      this.emit('registered', entry);
    }
    return {ok: true};
  }
  // SessionStart hook after /clear: the CLI moved to a new session id.
  updateSession(body = {}) {
    const entry = this.entries.get(String(body.liveId || ''));
    if (!entry) return {ok: false, error: 'unknown live id'};
    const sessionId = String(body.sessionId || '');
    if (!UUID_RE.test(sessionId)) throw new Error('invalid session id');
    entry.hookSessionId = sessionId; entry.lastSeen = this.now();
    const transcriptPath = typeof body.transcriptPath === 'string' && body.transcriptPath.endsWith(sessionId + '.jsonl') ? body.transcriptPath : '';
    if (sessionId !== entry.sessionId) { this.switchSession(entry, sessionId, transcriptPath); this.postBridge(entry, '/session', {sessionId}).catch(() => {}); }
    else if (transcriptPath && !entry.transcriptPath) entry.transcriptPath = transcriptPath;
    return {ok: true};
  }
  switchSession(entry, sessionId, transcriptPath) {
    const previous = entry.sessionId;
    entry.sessionId = sessionId; entry.transcriptPath = transcriptPath || ''; entry.offset = -1; entry.partial = Buffer.alloc(0);
    this.emit('session', entry, previous);
  }
  unregister(body = {}) {
    const entry = this.authorized(body);
    if (!entry) return {ok: false};
    this.drop(entry, 'unregistered');
    return {ok: true};
  }
  drop(entry, reason) {
    try { this.tail(entry); } catch {}
    this.entries.delete(entry.liveId);
    this.log(`[claude-live] ${entry.liveId} ${reason}`);
    this.emit('ended', entry, reason);
  }
  authorized(body = {}) {
    const entry = this.entries.get(String(body.liveId || ''));
    return entry && entry.token === String(body.token || '') ? entry : null;
  }
  permissionRequest(body = {}) {
    const entry = this.authorized(body);
    if (!entry) return {ok: false, error: 'unknown live session'};
    entry.lastSeen = this.now();
    try { this.tail(entry); } catch {}
    this.emit('permission', entry, {
      requestId: String(body.requestId || ''), toolName: String(body.toolName || ''),
      description: String(body.description || ''), inputPreview: String(body.inputPreview || ''),
    });
    return {ok: true};
  }
  // The live CLI holding this Claude session, or null.
  bySession(sessionId) {
    if (!sessionId) return null;
    for (const entry of this.entries.values()) if (entry.sessionId === sessionId && this.now() - entry.lastSeen <= STALE_MS) return entry;
    return null;
  }
  list() { return [...this.entries.values()].map(e => ({liveId: e.liveId, sessionId: e.sessionId, cwd: e.cwd, lastSeen: e.lastSeen})); }

  async postBridge(entry, pathname, body) {
    const r = await this.fetch(`http://127.0.0.1:${entry.port}${pathname}`, {
      method: 'POST', headers: {'content-type': 'application/json', authorization: 'Bearer ' + entry.token},
      body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
    });
    let j = null; try { j = await r.json(); } catch {}
    if (!r.ok || j?.ok === false) throw new Error(j?.error || ('bridge: HTTP ' + r.status));
    return j;
  }
  // Type into the CLI. The prompt comes back in the transcript as a channel message with
  // sender="muser", which tells muser's own prompts from ones typed in the terminal or sent by
  // the phone.
  send(entry, content) { return this.postBridge(entry, '/send', {content: String(content || '').trim(), meta: {sender: 'muser'}}); }
  // Records read after `seq` (kept for a short while, so a turn opened a moment after its
  // prompt was read still draws everything that followed it).
  since(entry, seq) { return entry.recent.filter(r => r.seq > seq); }
  answerPermission(entry, requestId, allow) { return this.postBridge(entry, '/permission', {requestId, behavior: allow ? 'allow' : 'deny'}); }

  // ---- the transcript tail ----
  findTranscript(entry) {
    const roots = [entry.configDir, path.join(this.home, '.claude')].filter(Boolean);
    for (const root of roots) {
      const dir = path.join(root, 'projects');
      let names = [];
      try { names = fs.readdirSync(dir); } catch { continue; }
      for (const name of names) {
        const f = path.join(dir, name, entry.sessionId + '.jsonl');
        try { if (fs.statSync(f).isFile()) return f; } catch {}
      }
    }
    return '';
  }
  tick() {
    for (const entry of [...this.entries.values()]) {
      if (this.now() - entry.lastSeen > STALE_MS) { this.drop(entry, 'gone'); continue; }
      try { this.tail(entry); } catch {}
    }
  }
  tail(entry) {
    if (!entry.sessionId) return;
    if (!entry.transcriptPath || !fs.existsSync(entry.transcriptPath)) {
      const found = this.findTranscript(entry);
      if (!found) { if (entry.offset < 0) entry.offset = 0; return; } // created with the first message: all of it is new
      entry.transcriptPath = found;
    }
    const size = fs.statSync(entry.transcriptPath).size;
    if (entry.offset < 0) { this.resume(entry, size); return; }
    if (size < entry.offset) { entry.offset = 0; entry.partial = Buffer.alloc(0); }
    if (size === entry.offset) return;
    const length = Math.min(size - entry.offset, MAX_READ);
    const buf = Buffer.alloc(length);
    const fd = fs.openSync(entry.transcriptPath, 'r');
    try { fs.readSync(fd, buf, 0, length, entry.offset); } finally { fs.closeSync(fd); }
    entry.offset += length;
    // Split on the newline byte first, so a line still being written never loses half a character.
    const all = entry.partial.length ? Buffer.concat([entry.partial, buf]) : buf;
    const last = all.lastIndexOf(0x0a);
    if (last < 0) { entry.partial = all; return; }
    entry.partial = Buffer.from(all.subarray(last + 1));
    for (const line of all.subarray(0, last).toString('utf8').split('\n')) {
      if (!line.trim()) continue;
      let value; try { value = JSON.parse(line); } catch { continue; }
      const seq = ++entry.seq;
      entry.recent.push({seq, value}); if (entry.recent.length > 2000) entry.recent.splice(0, entry.recent.length - 2000);
      this.emit('record', entry, value, seq);
    }
  }
  // The first read of a transcript: what is already there is history, except the last turn when
  // muser did not draw it to its end (it was still running, or muser serve was down or restarted
  // while it ran). Its records are kept as recent and 'resume' says which prompt to draw from.
  // A session muser never drew anything of picks up only a turn still running.
  resume(entry, size) {
    entry.offset = size;
    const start = Math.max(0, size - MAX_READ), length = size - start;
    if (!length) return;
    const buf = Buffer.alloc(length);
    const fd = fs.openSync(entry.transcriptPath, 'r');
    try { fs.readSync(fd, buf, 0, length, start); } finally { fs.closeSync(fd); }
    const last = buf.lastIndexOf(0x0a);
    if (last < 0) { if (!start) entry.partial = Buffer.from(buf); return; }
    entry.partial = Buffer.from(buf.subarray(last + 1));
    const lines = buf.subarray(0, last).toString('utf8').split('\n');
    if (start) lines.shift(); // cut in the middle
    const values = [];
    for (const line of lines) { if (!line.trim()) continue; try { values.push(JSON.parse(line)); } catch {} }
    let i = values.length - 1;
    while (i >= 0 && !turnPrompt(values[i])) i--;
    if (i < 0) return;
    const prompt = values[i];
    const ended = values.slice(i + 1).some(v => isTurnEnd(v) || isInterrupt(promptText(v)));
    const drawn = this.drawnOf(entry.sessionId);
    if (drawn && prompt.uuid && drawn.uuid === prompt.uuid) return;
    if (ended && !drawn) return;
    let promptSeq = 0;
    for (const value of values.slice(i)) {
      const seq = ++entry.seq;
      if (!promptSeq) promptSeq = seq;
      entry.recent.push({seq, value});
    }
    if (entry.recent.length > 2000) entry.recent.splice(0, entry.recent.length - 2000);
    this.log(`[claude-live] ${entry.liveId} picks up its last turn again (${ended ? 'ended' : 'running'})`);
    this.emit('resume', entry, {text: turnPrompt(prompt), seq: promptSeq, ended});
  }
}

let shared = null;
function instance() { if (!shared) shared = new ClaudeLive().start(); return shared; }

module.exports = {ClaudeLive, instance, promptText, turnPrompt, channelSender, isCommand, isInterrupt, isTurnEnd, STALE_MS};
