'use strict';
// The muser conversation <-> engine conversation links, in <data>/engine-links: one file per
// conversation AND engine account, <id>.<engine>.json or <id>.<engine>@<account>.json =
// {v, engine, account?, id, ...extra, updated}. A conversation can move between engines and
// accounts (/model, src/agent.js useProvider) and back, and each keeps its own session for it
// (accounts keep their sessions in their own folders, so one account cannot resume another's).
//
// Before 2026-12-09 there was one file per conversation, <id>.json, holding whichever engine ran
// last (a switch overwrote the other engine's link). That file is still read for the engine it
// names, so links made before stay valid.
const fs = require('node:fs');
const path = require('node:path');
const store = require('../secure-store');

function enc(id) { return encodeURIComponent(String(id)).replace(/\*/g, '%2A'); }
function dir() { return store.file('engine-links'); }
function fileFor(muserSessionId, engine, account = null) { return store.file(path.join('engine-links', enc(muserSessionId) + '.' + engine + (account ? '@' + encodeURIComponent(account) : '') + '.json')); }
// The key turns are tagged with and links are kept by: claude, claude@second, codex, ...
function key(kind, account = null) { return kind + (account ? '@' + account : ''); }
function legacyFile(muserSessionId) { return store.file(path.join('engine-links', enc(muserSessionId) + '.json')); }

function readJson(f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } }

// This engine account's link for the conversation ({engine, id, ...}), or null. The old one-file
// link counts for any account of its engine: that is how it was used.
function load(muserSessionId, engine, account = null) {
  for (const f of [fileFor(muserSessionId, engine, account), legacyFile(muserSessionId)]) {
    const j = readJson(f);
    if (j && j.engine === engine && typeof j.id === 'string') return j;
  }
  return null;
}

function save(muserSessionId, engine, data, account = null) {
  const f = fileFor(muserSessionId, engine, account), temp = f + '.tmp-' + process.pid + '-' + Date.now();
  fs.mkdirSync(path.dirname(f), {recursive: true});
  fs.writeFileSync(temp, JSON.stringify({v: 1, engine, ...(account ? {account} : {}), ...data, updated: Date.now()}));
  store.renameRetry(temp, f);
}

// The muser conversation linked to this engine's session id, or null (both file names).
function sessionFor(engine, engineSessionId) {
  let names = [];
  try { names = fs.readdirSync(dir()); } catch { return null; }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const j = readJson(path.join(dir(), name));
    if (j?.engine !== engine || j.id !== engineSessionId) continue;
    // <id>.json, <id>.<engine>.json or <id>.<engine>@<account>.json: a muser id has no dot.
    const dot = name.indexOf('.');
    const base = dot >= 0 && name.slice(dot) !== '.json' ? name.slice(0, dot) : name.slice(0, -5);
    try { return decodeURIComponent(base); } catch { return null; }
  }
  return null;
}

module.exports = {load, save, sessionFor, key, fileFor, legacyFile};
