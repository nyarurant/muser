'use strict';
// Model providers (/model): where a conversation's turns go.
//
// Two kinds:
//   muse   — the Muse accounts (src/accounts.js), exactly as before: the turn goes to the
//            account's Muse VM over the gateway, and Muse runs the agent loop.
//   openai — an OpenAI-compatible endpoint (vLLM, llama.cpp server, Ollama, ...): muser runs the
//            agent loop on this PC (src/local-turn.js) with the same tools and approvals.
//
// The list lives in providers.json in muser's data folder (%LOCALAPPDATA%\muser, next to the
// account ledger), hand-edited:
//   {"providers": [
//     {"id": "muse-main", "kind": "muse", "label": "Muse"},
//     {"id": "runpod", "kind": "openai", "label": "RunPod", "baseURL": "https://example:8000/v1",
//      "apiKeyEnv": "RUNPOD_VLLM_KEY", "model": "coder-next", "contextLimit": 262144,
//      "price": {"input": 0.28, "cachedInput": 0.007, "output": 1.12}}  // optional, $ per 1M tokens
//   ]}
// Muse is always there even when the file names none (or there is no file), so a window that
// never touches /model works exactly as it did. The API key is never written in the file: it is
// read from the environment variable apiKeyEnv names, or from the DPAPI store
// (provider-keys/<id>.enc, set with `muser model key <id>`).
const fs = require('node:fs');
const path = require('node:path');
const store = require('./secure-store');

const MUSE_ID = 'muse';
const DEFAULT_CONTEXT_LIMIT = 32768;

function file() { return process.env.MUSER_PROVIDERS_FILE || store.file('providers.json'); }

function str(v) { return typeof v === 'string' ? v.trim() : ''; }
function validId(id) { return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id); }

// One entry of the file, checked. Invalid ones are skipped with a reason (shown by /model), not
// fatal: one typo must not take every other provider away.
function normalize(raw, problems) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { problems.push('an entry is not an object'); return null; }
  const id = str(raw.id), kind = str(raw.kind).toLowerCase();
  if (!validId(id)) { problems.push('invalid id: ' + JSON.stringify(raw.id ?? null)); return null; }
  if (kind === 'muse') return {id, kind, label: str(raw.label) || 'Muse'};
  if (kind !== 'openai') { problems.push(id + ': unknown kind ' + JSON.stringify(raw.kind ?? null)); return null; }
  const baseURL = str(raw.baseURL || raw.baseUrl).replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(baseURL)) { problems.push(id + ': baseURL must start with http:// or https://'); return null; }
  const model = str(raw.model);
  if (!model) { problems.push(id + ': model is missing'); return null; }
  if (raw.apiKey !== undefined) problems.push(id + ': apiKey in the file is ignored (use apiKeyEnv or `muser model key ' + id + '`)');
  // Optional price table ($ per 1M tokens) for a server that reports no cost of its own:
  // src/local-turn.js estimates the turn's price from it. All three rates or none — a
  // partial table would silently price the missing part at $0. A bad table is dropped
  // with a reason (like apiKey above); the provider itself stays usable. Numbers only:
  // a string or null is a typo to surface, not a rate to guess at (Number(null) === 0).
  let price = null;
  if (raw.price !== undefined) {
    const p = raw.price;
    const rate = v => typeof v === 'number' && Number.isFinite(v) && v >= 0;
    if (p && typeof p === 'object' && !Array.isArray(p) && rate(p.input) && rate(p.cachedInput) && rate(p.output)) price = {input: p.input, cachedInput: p.cachedInput, output: p.output};
    else problems.push(id + ': price is ignored (needs input, cachedInput and output, each a number >= 0, in $ per 1M tokens)');
  }
  const limit = Number(raw.contextLimit);
  return {
    id, kind, label: str(raw.label) || id, baseURL, model,
    ...(str(raw.apiKeyEnv) ? {apiKeyEnv: str(raw.apiKeyEnv)} : {}),
    contextLimit: Number.isFinite(limit) && limit >= 1024 ? Math.floor(limit) : DEFAULT_CONTEXT_LIMIT,
    ...(Number.isFinite(Number(raw.maxTokens)) && Number(raw.maxTokens) > 0 ? {maxTokens: Math.floor(Number(raw.maxTokens))} : {}),
    ...(Number.isFinite(Number(raw.temperature)) ? {temperature: Number(raw.temperature)} : {}),
    // One request's limit (a long prefill on a big context can take minutes); default 600 s.
    ...(Number.isFinite(Number(raw.timeoutSeconds)) && Number(raw.timeoutSeconds) >= 10 ? {timeoutMs: Math.floor(Number(raw.timeoutSeconds) * 1000)} : {}),
    // When to auto-compact, as a share of the window (0.5–0.99; default 0.75 in src/local-turn.js).
    ...(Number.isFinite(Number(raw.compactAt)) && Number(raw.compactAt) >= 0.5 && Number(raw.compactAt) <= 0.99 ? {compactAt: Number(raw.compactAt)} : {}),
    // 'safe' sends tool names with '.' replaced by '__' (for servers that only accept
    // [A-Za-z0-9_-]); the default keeps muser's own names (code.read), which the instructions use.
    toolNames: str(raw.toolNames) === 'safe' ? 'safe' : 'native',
    ...(price ? {price} : {}),
  };
}

let providersCache = null; // {file, stamp, result}
function providersStamp(f) {
  try { const st = fs.statSync(f, {bigint: true}); return st.ino + ':' + st.size + ':' + st.mtimeNs + ':' + st.ctimeNs; }
  catch (e) { return e?.code === 'ENOENT' ? 'ENOENT' : null; }
}
// {providers, problems}: the file's valid entries, Muse first, then the engines found on this
// PC (src/engines: agy, ...). A missing file is no problem; an unreadable one is reported and
// Muse (and the engines) remain.
function load() {
  const r = loadFile();
  let engines = [];
  try { engines = require('./engines').providers(require('./i18n').t); } catch {}
  // A providers.json entry that already uses an engine's id keeps it; the engine steps aside.
  const taken = new Set(r.providers.map(p => p.id.toLowerCase()));
  for (const e of engines) if (!taken.has(e.id.toLowerCase())) r.providers.push(e);
  return r;
}
function loadFile() {
  const f = file();
  const stamp = providersStamp(f);
  if (stamp && providersCache && providersCache.file === f && providersCache.stamp === stamp) {
    return {providers: providersCache.result.providers.slice(), problems: providersCache.result.problems.slice()};
  }
  const problems = [];
  let list = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^﻿/, ''));
    const raw = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.providers) ? parsed.providers : null;
    if (!raw) problems.push('providers.json has no "providers" list');
    else list = raw.map(r => normalize(r, problems)).filter(Boolean);
  } catch (e) { if (e?.code !== 'ENOENT') problems.push('providers.json could not be read: ' + e.message); }
  const seen = new Set(), out = [];
  for (const p of list) { if (seen.has(p.id.toLowerCase())) { problems.push('duplicate id: ' + p.id); continue; } seen.add(p.id.toLowerCase()); out.push(p); }
  const muse = out.filter(p => p.kind === 'muse');
  // Several muse entries would list every account several times: the first one names Muse.
  for (const extra of muse.slice(1)) { problems.push(extra.id + ': only one muse entry is used'); out.splice(out.indexOf(extra), 1); }
  if (!muse.length) out.unshift({id: MUSE_ID, kind: 'muse', label: 'Muse'});
  else { out.splice(out.indexOf(muse[0]), 1); out.unshift(muse[0]); }
  const result = {providers: out, problems};
  if (stamp) providersCache = {file: f, stamp: providersStamp(f) || stamp, result};
  return {providers: out.slice(), problems: problems.slice()};
}

function get(id) { return load().providers.find(p => p.id === id) || null; }

// What /model lists: one choice per Muse account, one per openai provider. Every label reads
// "<provider>の<model>"; a Muse account has no model name, so its account name stands in.
function choices({accounts} = {}) {
  const {providers, problems} = load();
  const out = [];
  for (const p of providers) {
    if (p.kind === 'muse') {
      let list = [];
      try { list = accounts || require('./accounts').list(); } catch { list = [{id: 'default', label: 'default'}]; }
      for (const a of list) out.push({key: 'muse:' + a.id, kind: 'muse', providerId: p.id, accountId: a.id, label: display(p.label, a.label), provider: p});
    } else out.push({key: p.id, kind: p.kind, providerId: p.id, label: display(p.label, p.model), provider: p});
  }
  return {choices: out, problems};
}
// Choices a main conversation may switch to in muser's own windows (terminal, GUI): Muse and the
// user's own models, not the coding CLIs (Codex / Claude / agy). 2026-12-11, the user: muser and
// its GUI stop running another frontier model as the main agent; those stay available as parallel
// agents (agent.spawn model) and to the phone app, which asks for them explicitly (engines).
function mainChoices(opts = {}, {engines = false} = {}) {
  const r = choices(opts);
  return engines ? r : {...r, choices: r.choices.filter(c => c.kind === 'muse' || !c.provider?.engine)};
}
function display(provider, model) { return require('./i18n').t('{provider}の{model}', {provider, model}); }

// /model <ref>: a choice by its key (muse:<account>, the provider id), by its label as shown
// (RunPodのcoder-next), or by an unambiguous prefix of either. {status, choice, candidates}.
function resolve(ref, opts) {
  const all = choices(opts).choices, r = String(ref || '').trim().toLowerCase();
  if (!r) return {status: 'not-found', choice: null, candidates: []};
  const exact = all.filter(c => c.key.toLowerCase() === r || c.label.toLowerCase() === r || (c.kind !== 'muse' && c.providerId.toLowerCase() === r));
  if (exact.length === 1) return {status: 'found', choice: exact[0], candidates: exact};
  if (exact.length > 1) return {status: 'ambiguous', choice: null, candidates: exact};
  const hits = all.filter(c => c.key.toLowerCase().startsWith(r) || c.label.toLowerCase().startsWith(r));
  if (hits.length === 1) return {status: 'found', choice: hits[0], candidates: hits};
  return {status: hits.length ? 'ambiguous' : 'not-found', choice: null, candidates: hits};
}

function keyStoreName(id) { return path.join('provider-keys', id + '.enc'); }
// The key for an openai provider, or '' when none is set (a local server without auth).
function apiKey(p, env = process.env) {
  if (!p) return '';
  if (p.apiKeyEnv) { const v = str(env[p.apiKeyEnv]); if (v) return v; }
  try { const saved = store.load(keyStoreName(p.id)); if (typeof saved === 'string' && saved) return saved; if (saved && typeof saved.key === 'string') return saved.key; } catch {}
  return '';
}
function saveApiKey(id, key) { store.save(keyStoreName(id), {key: String(key)}); }
function removeApiKey(id) { store.remove(keyStoreName(id)); }

// A local model's context use for the footer: "ctx 12%（31K/256K）"; "~" marks an estimate (the
// server sent no token counts).
function contextText(ctx) {
  const {t} = require('./i18n');
  const k = n => n >= 1000 ? Math.round(n / 1000) + 'K' : String(n);
  const pct = Math.min(999, Math.round(100 * (ctx.used || 0) / ctx.limit));
  return t('ctx {pct}%（{used}/{limit}）', {pct: (ctx.estimated ? '~' : '') + pct, used: k(ctx.used || 0), limit: k(ctx.limit)});
}

module.exports = {mainChoices, contextText, load, get, choices, resolve, display, apiKey, saveApiKey, removeApiKey, file, MUSE_ID, DEFAULT_CONTEXT_LIMIT};
