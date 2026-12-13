'use strict';
// Ties a Claude Code session running in a terminal (src/engines/claude-live.js) to a muser
// conversation on the Claude engine, so the same chat shows in muser and runs in the CLI:
//   - a CLI that registers gets a muser conversation (found again by its Claude session id, or
//     made new: provider claude, the engine link pointing at that session) and it is opened;
//   - a prompt typed in the terminal (or sent by the phone) opens a turn in that conversation,
//     drawn from the transcript (Controller.observeEngineTurn);
//   - a message sent from muser goes into the CLI (src/engines/claude.js, live turns).
// When the CLI exits the conversation stays; its next turn runs `claude --resume` as usual.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const live = require('../engines/claude-live');

// The muser conversation linked to this Claude session id, or null (src/engines/link.js).
function muserSessionFor(claudeSessionId) { return require('../engines/link').sessionFor('claude', claudeSessionId); }
// The /model provider id of the account this CLI runs on: claude, or claude@<profile> for a
// config folder under ~/.claude-profiles.
function providerIdFor(configDir) {
  if (!configDir) return 'claude';
  const root = path.join(os.homedir(), '.claude-profiles');
  const rel = path.relative(root, configDir);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel) && !rel.includes(path.sep)) return 'claude@' + rel;
  return 'claude';
}

class ClaudeLiveHost {
  constructor({host, registry = live.instance(), log = () => {}}) {
    this.host = host; this.live = registry; this.log = log;
    this.pending = new Map(); // claude session id -> Promise of the open entry
    this.live.on('registered', entry => this.ensure(entry).catch(e => this.log(`[claude-live] ${e.message}`)));
    this.live.on('session', entry => this.ensure(entry).catch(e => this.log(`[claude-live] ${e.message}`)));
    this.live.on('record', (entry, value, seq) => this.onRecord(entry, value, seq));
    // Registered again with a turn muser did not draw to its end: draw it from its prompt.
    this.live.on('resume', (entry, {text, seq}) => this.observe(entry, text, seq));
  }
  // Find or make the muser conversation for this CLI's session, and open it.
  ensure(entry) {
    const claudeId = entry.sessionId;
    if (!claudeId || !this.host) return Promise.resolve(null);
    if (this.pending.has(claudeId)) return this.pending.get(claudeId);
    const p = (async () => {
      const sessions = require('../sessions');
      let id = muserSessionFor(claudeId);
      if (!id || !sessions.find(id)) {
        const s = sessions.create(entry.cwd || os.homedir());
        s.provider = providerIdFor(entry.configDir);
        s.origin = 'claude-cli';
        sessions.save(s);
        require('../engines/claude').saveLink(s.id, claudeId, true, s.provider.includes('@') ? s.provider.slice(s.provider.indexOf('@') + 1) : null);
        id = s.id;
        this.log(`[claude-live] conversation ${id} for Claude session ${claudeId}`);
      }
      return this.host.openExisting(id);
    })();
    this.pending.set(claudeId, p);
    p.catch(() => {}).finally(() => { if (this.pending.get(claudeId) === p) this.pending.delete(claudeId); });
    return p;
  }
  onRecord(entry, value, seq) {
    const text = live.turnPrompt(value); // not slash commands, interrupts, /compact's summary or the local-command caveat
    if (!text) return;
    if (live.channelSender(value) === 'muser') return; // muser's own message: its turn draws it
    this.observe(entry, text, seq);
  }
  observe(entry, text, seq) {
    this.ensure(entry).then(open => {
      const ctrl = open?.controller;
      if (!ctrl || typeof ctrl.observeEngineTurn !== 'function') return;
      ctrl.observeEngineTurn(text, {liveId: entry.liveId, seq}).catch(() => {});
    }).catch(e => this.log(`[claude-live] ${e.message}`));
  }
}

module.exports = {ClaudeLiveHost, muserSessionFor, providerIdFor};
