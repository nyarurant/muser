'use strict';
// How much of each engine's plan is used (merge step 6). Nothing is fetched just for this: the
// engines say it during a turn — Claude's rate_limit_event, Codex's account/rateLimits/read —
// and the adapters keep the last word here (<data>/engine-usage.json). /usage prints it and
// /api/models carries it (engineUsage) for the GUI and the phone.
//   {"<kind>[@<account>]": {kind, account, at, windows: [{name, usedPercent, resetsAt}]}}
const fs = require('node:fs');
const path = require('node:path');
const store = require('../secure-store');

function file() { return store.file('engine-usage.json'); }
function read() {
  try { const j = JSON.parse(fs.readFileSync(file(), 'utf8')); return j && typeof j === 'object' && !Array.isArray(j) ? j : {}; } catch { return {}; }
}
const pct = v => (Number.isFinite(Number(v)) ? Math.max(0, Math.min(100, Math.round(Number(v) * 10) / 10)) : null);
// resetsAt: seconds or milliseconds since the epoch -> milliseconds.
const ms = v => { const n = Number(v); return Number.isFinite(n) && n > 0 ? (n < 1e12 ? n * 1000 : n) : null; };

function remember(kind, account, windows) {
  const clean = (Array.isArray(windows) ? windows : []).map(w => ({name: String(w?.name || ''), usedPercent: pct(w?.usedPercent), resetsAt: ms(w?.resetsAt)})).filter(w => w.name && w.usedPercent !== null);
  if (!clean.length) return;
  const key = kind + (account ? '@' + account : '');
  const all = read();
  all[key] = {kind, ...(account ? {account} : {}), at: Date.now(), windows: clean};
  const f = file(), temp = f + '.tmp-' + process.pid + '-' + Date.now();
  try { fs.mkdirSync(path.dirname(f), {recursive: true}); fs.writeFileSync(temp, JSON.stringify(all)); store.renameRetry(temp, f); } catch {}
}

// Claude's rate_limit_event: rate_limit_info.unifiedWindows = {five_hour: {utilization 0..1,
// resetsAt (s)}, seven_day: {...}}.
function fromClaudeEvent(info) {
  const windows = info?.unifiedWindows && typeof info.unifiedWindows === 'object' ? info.unifiedWindows : {};
  return Object.entries(windows).map(([name, w]) => ({name, usedPercent: Number(w?.utilization) * 100, resetsAt: w?.resetsAt}));
}
// Codex's account/rateLimits/read: {rateLimits: {primary: {usedPercent, windowDurationMins,
// resetsAt}, secondary: {...}}} (older builds put primary/secondary at the top).
function fromCodexLimits(result) {
  const r = result?.rateLimits || result || {};
  const name = (w, fallback) => {
    const mins = Number(w?.windowDurationMins);
    if (mins === 300) return 'five_hour';
    if (mins === 10080) return 'seven_day';
    return Number.isFinite(mins) && mins > 0 ? mins + 'm' : fallback;
  };
  return ['primary', 'secondary'].filter(k => r[k]).map(k => ({name: name(r[k], k), usedPercent: r[k].usedPercent, resetsAt: r[k].resetsAt}));
}

// agy's `agy -p /usage --output-format json` (command.data): {groups: [{name, buckets: [{window:
// '5h' | 'weekly', remaining_fraction 0..1, reset_time ISO}]}]}. The Gemini pool is the account's
// main limit (as the dashboard read it); a never-used pool reports 1970 as its reset time.
function fromAgyUsage(data) {
  const groups = Array.isArray(data?.groups) ? data.groups : [];
  const pool = groups.find(g => /gemini/i.test(String(g?.name || ''))) || groups[0];
  const NAME = {'5h': 'five_hour', weekly: 'seven_day'};
  return (Array.isArray(pool?.buckets) ? pool.buckets : []).filter(b => b && NAME[b.window] && Number.isFinite(Number(b.remaining_fraction))).map(b => {
    const reset = Date.parse(String(b.reset_time || ''));
    return {name: NAME[b.window], usedPercent: (1 - Number(b.remaining_fraction)) * 100, resetsAt: Number.isFinite(reset) && reset > 0 ? reset : null};
  });
}

function snapshot() { return read(); }

const WINDOW_LABEL = {five_hour: ['5時間', '5 hours'], seven_day: ['1週間', '1 week'], seven_day_opus: ['1週間（Opus）', '1 week (Opus)']};
const LABEL = {codex: 'Codex', claude: 'Claude', agy: 'agy'};
// /usage lines: one per engine (and account), its windows' use and reset time.
function formatLines(now = Date.now()) {
  const {t, lang} = require('../i18n');
  const en = lang() === 'en';
  const all = read();
  const lines = [];
  for (const rec of Object.values(all)) {
    if (!rec || !Array.isArray(rec.windows)) continue;
    const who = (LABEL[rec.kind] || rec.kind) + (rec.account ? '（' + rec.account + '）' : '');
    const parts = rec.windows.map(w => {
      const label = WINDOW_LABEL[w.name] ? WINDOW_LABEL[w.name][en ? 1 : 0] : w.name;
      const reset = w.resetsAt && w.resetsAt > now ? ' ' + t('{time} にリセット', {time: new Date(w.resetsAt).toLocaleString(en ? 'en-US' : 'ja-JP', {month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit'})}) : '';
      return label + ' ' + w.usedPercent + '%' + reset;
    });
    const age = Math.round((now - (rec.at || now)) / 60000);
    lines.push(who + ': ' + parts.join(' / ') + ' ' + t('（{n} 分前の値）', {n: age}));
  }
  return lines.length ? [t('エンジンの使用量（最後の会話のときの値）'), ...lines] : [];
}

module.exports = {remember, fromClaudeEvent, fromCodexLimits, fromAgyUsage, snapshot, formatLines, read};
