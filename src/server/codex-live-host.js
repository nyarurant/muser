'use strict';
// Ties a Codex chat in a terminal to a muser conversation, through the shared Codex app-server
// (src/engines/codex-shared.js):
//   - a thread started on that server by someone else (the terminal `codex`, the phone through
//     the dashboard) gets a muser conversation (provider codex, the engine link pointing at the
//     thread) and muser follows it (thread/resume on its connection);
//   - a turn started there by someone else opens a turn in that conversation, drawn from the
//     server's notifications (Controller.observeEngineTurn, src/engines/codex.js observe);
//   - muser's own turns run on the same server, so the terminal sees them as well.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const codexShared = require('../engines/codex-shared');

const RETRY_MS = 60_000;
const ADOPT_DELAY_MS = 2000;
// A thread the terminal just started has no rollout until its first message is handled, and
// thread/resume fails until then ("no rollout found", then for a moment "failed to read session
// metadata" while it is being written): keep trying for a while, more slowly each time.
const FOLLOW_TRY_MS = 300;
const FOLLOW_GIVE_UP_MS = 10 * 60 * 1000;

// The muser conversation linked to this engine session id, or null (src/engines/link.js).
function linkedSession(engine, id) { return require('../engines/link').sessionFor(engine, id); }
function userText(item) {
  if (typeof item?.text === 'string') return item.text;
  return (Array.isArray(item?.content) ? item.content : []).filter(p => p?.type === 'text').map(p => p.text || '').join('\n');
}
// A chat someone started (not a helper thread the server makes for itself: those have no
// working folder, or hang off another thread).
function isChat(thread) {
  return !!thread?.id && !thread.parentThreadId && !thread.attachedToThreadId && Array.isArray(thread.environments) && thread.environments.length > 0;
}

class CodexLiveHost {
  constructor({host, log = () => {}, connect = codexShared.connection, adoptDelayMs = ADOPT_DELAY_MS}) {
    this.host = host; this.log = log; this.connect = connect; this.adoptDelayMs = adoptDelayMs;
    this.conn = null; this.timer = null; this.turnStart = new Map(); // threadId -> seq of its last turn/started
    this.onN = (method, params, seq) => this.onNotification(method, params, seq);
    this.onClosed = () => { this.conn = null; this.schedule(); };
  }
  async start() {
    if (this.conn) return this.conn;
    let conn = null;
    try { conn = await this.connect(); } catch {}
    if (!conn) { this.schedule(); return null; }
    this.conn = conn;
    conn.on('notification', this.onN);
    conn.once('closed', this.onClosed);
    // Threads already loaded there that have a muser conversation: follow them again.
    try {
      const loaded = await conn.call('thread/loaded/list', {});
      for (const id of loaded?.data || []) if (linkedSession('codex', id)) conn.follow(id).catch(() => {});
    } catch {}
    return conn;
  }
  schedule() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.start().catch(() => {}), RETRY_MS);
    this.timer.unref?.();
  }
  stop() {
    clearTimeout(this.timer);
    if (this.conn) { this.conn.off('notification', this.onN); this.conn.off('closed', this.onClosed); }
    this.conn = null;
  }
  onNotification(method, p, seq) {
    if (method === 'thread/started' && isChat(p.thread)) {
      // muser's own thread/start is announced too: its link is written when the call returns,
      // so look again after a moment before adopting it.
      const thread = p.thread;
      setTimeout(() => this.adopt(thread).catch(e => this.log(`[codex-live] ${e.message}`)), this.adoptDelayMs).unref?.();
      return;
    }
    if (method === 'turn/started' && p.threadId) { this.turnStart.set(p.threadId, seq); return; }
    if (method === 'item/completed' && p.item?.type === 'userMessage' && p.threadId) {
      const text = userText(p.item).trim();
      if (text) this.observe(p.threadId, text).catch(e => this.log(`[codex-live] ${e.message}`));
    }
  }
  async adopt(thread) {
    if (!this.host || linkedSession('codex', thread.id)) return null;
    const sessions = require('../sessions');
    const s = sessions.create(thread.environments[0]?.cwd || thread.cwd || os.homedir());
    s.provider = 'codex';
    s.origin = 'codex-cli';
    if (thread.preview) s.title = String(thread.preview).slice(0, 80);
    sessions.save(s);
    require('../engines/codex').saveLink(s.id, thread.id);
    this.log(`[codex-live] conversation ${s.id} for Codex thread ${thread.id}`);
    const open = await this.host.openExisting(s.id);
    // Follow it once it can be resumed. Its first turn is usually under way by then: what is
    // left of it is drawn from here on (its prompt comes from the resumed thread).
    const {r, seq} = await this.followSoon(thread.id);
    const turns = Array.isArray(r?.thread?.turns) ? r.thread.turns : [];
    const last = turns[turns.length - 1];
    if (last && last.status === 'inProgress') {
      const prompt = (last.items || []).find(i => i?.type === 'userMessage');
      const text = userText(prompt).trim();
      // From just before the resume: a turn/completed that raced the answer is still drawn.
      if (text) this.observe(thread.id, text, seq).catch(() => {});
    }
    return open;
  }
  async followSoon(threadId) {
    const until = Date.now() + FOLLOW_GIVE_UP_MS;
    let tries = 0;
    while (this.conn && Date.now() < until) {
      const seq = this.conn.seq;
      try { return {r: await this.conn.follow(threadId, {withTurns: true}), seq}; }
      catch {} // "no rollout found", then "failed to read session metadata" while it is written: try again
      tries++;
      await new Promise(r => setTimeout(r, Math.min(FOLLOW_TRY_MS * tries, 3000)));
    }
    return {r: null, seq: 0};
  }
  // A turn on a followed thread that muser did not start: show it in the conversation.
  async observe(threadId, text, fromSeq) {
    const id = linkedSession('codex', threadId);
    if (!id || !this.host) return false;
    const open = await this.host.openExisting(id);
    const ctrl = open?.controller;
    if (!ctrl || ctrl.s?.busy || typeof ctrl.observeEngineTurn !== 'function') return false; // busy: muser's own turn
    const from = fromSeq ?? (this.turnStart.get(threadId) || 1) - 1;
    return ctrl.observeEngineTurn(text, {codexThreadId: threadId, seq: from});
  }
}

module.exports = {CodexLiveHost, linkedSession, isChat, userText};
