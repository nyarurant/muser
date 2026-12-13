'use strict';
// Engines (/model): agent CLIs installed on this PC, next to the muse and openai providers
// (src/providers.js). muser is their skin: the engine runs its own loop, tools, approvals and
// history; muser draws its text, thinking, tool calls and plan, and asks the user its approvals
// in the same boxes a Muse or local turn uses (src/agent.js runEngine).
//
// Codex, Claude Code and agy (~/handoff/muser-merge-2026-12-08/PLAN.md, steps 1-4).
// An engine is listed only when its CLI is installed and signed in; MUSER_ENGINES=off hides all.
const KINDS = ['codex', 'claude', 'agy'];
const LABELS = {codex: 'Codex', claude: 'Claude', agy: 'agy'};
const DETECT_TTL_MS = 60 * 1000;

function isEngine(kind) { return KINDS.includes(kind); }
function adapter(kind) {
  if (kind === 'codex') return require('./codex');
  if (kind === 'claude') return require('./claude');
  if (kind === 'agy') return require('./agy');
  return null;
}

let detectCache = null; // {at, kinds}
function detected({fresh = false} = {}) {
  if (process.env.MUSER_ENGINES === 'off') return [];
  if (!fresh && detectCache && Date.now() - detectCache.at < DETECT_TTL_MS) return detectCache.kinds.slice();
  const kinds = KINDS.filter(kind => { try { return !!adapter(kind)?.available(); } catch { return false; } });
  detectCache = {at: Date.now(), kinds};
  return kinds.slice();
}
function resetDetection() { detectCache = null; }

// Each engine's models. Claude's is a fixed list (the current models, as the dashboard had);
// Codex and agy say theirs during a turn (model/list, agy's configOptions) and the adapter keeps
// it here (<data>/engine-models.json), so /model never starts a process just to list them.
const CLAUDE_MODELS = [
  {id: 'claude-opus-5-5', label: 'Claude Opus 5.5'},
  {id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5'},
  {id: 'claude-fable-5-2', label: 'Claude Fable 5.2'},
  {id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5'},
];
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,95}$/;
function modelsFile() { return require('../secure-store').file('engine-models.json'); }
function readModels() {
  try { const j = JSON.parse(require('node:fs').readFileSync(modelsFile(), 'utf8')); return j && typeof j === 'object' ? j : {}; } catch { return {}; }
}
function rememberModels(kind, list) {
  const clean = (Array.isArray(list) ? list : []).filter(m => m && MODEL_ID.test(String(m.id || ''))).slice(0, 40).map(m => ({id: String(m.id), label: String(m.label || m.id).slice(0, 80)}));
  if (!clean.length) return;
  const fs = require('node:fs'), path = require('node:path');
  const all = readModels();
  if (JSON.stringify(all[kind]) === JSON.stringify(clean)) return;
  all[kind] = clean;
  const f = modelsFile(), temp = f + '.tmp-' + process.pid + '-' + Date.now();
  try { fs.mkdirSync(path.dirname(f), {recursive: true}); fs.writeFileSync(temp, JSON.stringify(all)); require('../secure-store').renameRetry(temp, f); } catch {}
}
function models(kind) { return kind === 'claude' ? CLAUDE_MODELS.slice() : (readModels()[kind] || []); }

// The provider records /model lists for the detected engines: the engine's own default model
// ("Codexの既定のモデル"), then each model it offers ("Codexの GPT-5.5", key codex.<model>).
// modelId is what the adapter passes to the engine; none = the engine's default.
function providers(t = s => s) {
  const out = [];
  for (const kind of detected()) {
    out.push({id: kind, kind, label: LABELS[kind], model: t('既定のモデル'), engine: true});
    for (const m of models(kind)) out.push({id: kind + '.' + m.id, kind, label: LABELS[kind], model: m.label, modelId: m.id, engine: true});
    // Claude's other accounts (~/.claude-profiles) and Codex's (~/.codex-accounts):
    // "Claude（name）の…", key claude@name[.model]; the same for codex.
    if (kind === 'claude' || kind === 'codex') {
      let names = [];
      try { names = require('./' + kind).profiles(); } catch {}
      for (const name of names) {
        const label = LABELS[kind] + '（' + name + '）';
        out.push({id: kind + '@' + name, kind, label, model: t('既定のモデル'), account: name, engine: true});
        for (const m of models(kind)) out.push({id: kind + '@' + name + '.' + m.id, kind, label, model: m.label, modelId: m.id, account: name, engine: true});
      }
    }
  }
  return out;
}

module.exports = {KINDS, isEngine, adapter, detected, resetDetection, providers, models, rememberModels};
