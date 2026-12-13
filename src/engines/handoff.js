'use strict';
// What an engine is told when a conversation comes to it from another engine (/model between
// Claude, Codex and agy keeps the conversation: src/agent.js useProvider). Each engine holds only
// its own session, so the turns the others had since this engine last spoke ride, once, at the
// head of its next message. muser's own transcript (src/sessions.js, every main turn with its
// engine) is the source.
const LABEL = {claude: 'Claude', codex: 'Codex', agy: 'agy'};
const MAX_CHARS = 40_000;
const TURN_CHARS = 8_000;

function cut(s, max) {
  const v = String(s ?? '').trim();
  return v.length > max ? v.slice(0, max) + '…' : v;
}
function toolsLine(tools) {
  if (!Array.isArray(tools) || !tools.length) return '';
  const counts = new Map();
  for (const x of tools) {
    const name = String(x?.command || '').trim();
    if (name) counts.set(name, (counts.get(name) || 0) + 1);
  }
  return [...counts].map(([n, c]) => (c > 1 ? `${n} ×${c}` : n)).join(', ');
}
// claude, claude@second, codex, ... (src/engines/link.js key); untagged = Muse or older turns.
function label(engine) {
  if (!engine) return 'Muse';
  const at = String(engine).indexOf('@'), kind = at >= 0 ? engine.slice(0, at) : engine;
  return (LABEL[kind] || kind) + (at >= 0 ? `（${engine.slice(at + 1)}）` : '');
}

// turns: the conversation's transcript, oldest first. engine: the engine account about to speak
// (its link key: claude, claude@second, ...).
// hasLink: it already has a session for this conversation (then untagged older turns are taken
// as seen: they come from before turns were tagged). Returns the text to put before the user's
// words, or null when there is nothing it has not seen.
// The turns this engine account has not seen, oldest first.
function unseenOf({turns, engine, hasLink}) {
  const list = Array.isArray(turns) ? turns : [];
  let lastOwn = -1;
  list.forEach((t, i) => { if (t && t.engine === engine) lastOwn = i; });
  if (lastOwn < 0 && hasLink) return [];
  return list.slice(lastOwn + 1).filter(t => t && typeof t === 'object' && t.engine !== engine && (String(t.user || '').trim() || String(t.reply || '').trim()));
}

function build({turns, engine, hasLink, maxChars = MAX_CHARS}) {
  const unseen = unseenOf({turns, engine, hasLink});
  if (!unseen.length) return null;
  const blocks = [];
  let used = 0, dropped = 0;
  for (let i = unseen.length - 1; i >= 0; i--) {
    const t = unseen[i];
    const tools = toolsLine(t.tools);
    const block = [`--- ${label(t.engine)}`, `User: ${cut(t.user, TURN_CHARS)}`, ...(tools ? [`(tools: ${tools})`] : []), `Assistant: ${cut(t.reply, TURN_CHARS)}${t.error ? `\n(error: ${cut(t.error, 300)})` : ''}`].join('\n');
    if (used + block.length > maxChars && blocks.length) { dropped = i + 1; break; }
    blocks.unshift(block); used += block.length;
  }
  const from = [...new Set(unseen.map(t => label(t.engine)))].join(', ');
  return [
    `[muser: This conversation continues from another engine (${from}). Here is what was said there since you last took part; use it as context for the new message below.]`,
    ...(dropped ? [`(${dropped} older turn(s) left out)`] : []),
    ...blocks,
    '[muser: end of the earlier conversation. The new message follows.]',
  ].join('\n\n');
}

// Whether the unseen part goes better as a summary written by the engine that had it (the
// conversation went through /compact on its way, src/engines/summary.js): returns that engine's
// key, or null for a copy. A copy carries the words only, not the work: so any tool use, more than
// two exchanges, or more than SMALL_CHARS of text asks for a summary. Only an engine's own turns
// can be summarised by it (the newest unseen turn names it); Muse and older untagged turns cannot.
const SMALL_CHARS = 8_000;
function wantsSummary({turns, engine, hasLink}) {
  const unseen = unseenOf({turns, engine, hasLink});
  if (!unseen.length) return null;
  const source = unseen[unseen.length - 1].engine;
  if (!source) return null;
  const chars = unseen.reduce((n, t) => n + String(t.user || '').length + String(t.reply || '').length, 0);
  const tools = unseen.some(t => Array.isArray(t.tools) && t.tools.length);
  return tools || unseen.length > 2 || chars > SMALL_CHARS ? source : null;
}

// The handoff from a summary the source engine wrote.
function fromSummary({summary, source}) {
  return [
    `[muser: This conversation continues from another engine (${label(source)}). It wrote this summary of the conversation for you; use it as context for the new message below.]`,
    String(summary).trim(),
    '[muser: end of the summary. The new message follows.]',
  ].join('\n\n');
}

module.exports = {build, unseenOf, wantsSummary, fromSummary, label, LABEL};
