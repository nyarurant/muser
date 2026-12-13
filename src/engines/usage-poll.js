'use strict';
// Reading each engine's plan use on a timer, as the dashboard did, so /usage, the models API and
// the overlay (GET /api/overlay/accounts) show current numbers even when muser has not just
// talked to that engine. Runs in the resident server only.
//   Codex (main)    every minute — account/rateLimits/read on the shared Codex server (no tokens)
//   Codex (others)  every 5 minutes — the same on a short stdio app-server with that CODEX_HOME
//   Claude          every 5 minutes — a 1-token message with the account's own login; the plan
//                   use rides on the anthropic-ratelimit-unified-* response headers (there is no
//                   usage endpoint; the dashboard read it the same way)
//   agy             every 5 minutes — `agy -p /usage` (src/engines/agy.js refreshUsage)
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const usage = require('./usage');

const TICK_MS = 60 * 1000;
const SLOW_MS = 5 * 60 * 1000;
const CLAUDE_CHECK_MODEL = 'claude-haiku-4-5-20251001';

// ---- Claude ----
function claudeDir(profile) { return profile ? require('./claude').profileDir(profile) : (process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')); }
async function claudeWindows(profile, {fetchImpl = globalThis.fetch} = {}) {
  const creds = JSON.parse(fs.readFileSync(path.join(claudeDir(profile), '.credentials.json'), 'utf8'));
  const token = creds?.claudeAiOauth?.accessToken;
  if (!token) throw new Error('no Claude login');
  const r = await fetchImpl('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {authorization: 'Bearer ' + token, 'anthropic-version': '2023-06-01', 'anthropic-beta': 'oauth-2025-04-20', 'content-type': 'application/json'},
    body: JSON.stringify({model: CLAUDE_CHECK_MODEL, max_tokens: 1, messages: [{role: 'user', content: 'hi'}]}),
    signal: AbortSignal.timeout(15000),
  });
  try { await r.text(); } catch {}
  const h = name => r.headers.get(name);
  const five = h('anthropic-ratelimit-unified-5h-utilization'), week = h('anthropic-ratelimit-unified-7d-utilization');
  if (five == null && week == null) throw new Error('Claude: HTTP ' + r.status);
  const sec = v => { const n = parseInt(v, 10); return Number.isFinite(n) && n > 0 ? n : null; };
  return [
    ...(five != null ? [{name: 'five_hour', usedPercent: parseFloat(five) * 100, resetsAt: sec(h('anthropic-ratelimit-unified-5h-reset'))}] : []),
    ...(week != null ? [{name: 'seven_day', usedPercent: parseFloat(week) * 100, resetsAt: sec(h('anthropic-ratelimit-unified-7d-reset'))}] : []),
  ];
}

// ---- Codex ----
async function codexMainLimits() {
  const conn = await require('./codex-shared').connection().catch(() => null);
  if (!conn) return null;
  return conn.call('account/rateLimits/read', null);
}
function codexProfileLimits(name) {
  const codex = require('./codex');
  return new Promise((resolve, reject) => {
    const {spawn} = require('node:child_process');
    const bin = codex.binary();
    if (!bin) return reject(new Error('no codex'));
    const child = spawn(bin, ['app-server'], {env: {...process.env, CODEX_HOME: codex.profileHome(name)}, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true});
    let buf = '', done = false;
    const finish = (err, v) => { if (done) return; done = true; clearTimeout(timer); try { child.stdin.end(); child.kill(); } catch {} err ? reject(err) : resolve(v); };
    const timer = setTimeout(() => finish(new Error('codex app-server did not answer')), 20000);
    const send = o => child.stdin.write(JSON.stringify({jsonrpc: '2.0', ...o}) + '\n');
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', c => {
      buf += c;
      for (let nl; (nl = buf.indexOf('\n')) >= 0;) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        let m; try { m = JSON.parse(line); } catch { continue; }
        if (m.id === 1) { send({method: 'initialized', params: {}}); send({id: 2, method: 'account/rateLimits/read', params: null}); }
        else if (m.id === 2) finish(m.error ? new Error(String(m.error.message || 'codex error')) : null, m.result);
      }
    });
    child.once('error', e => finish(e));
    child.once('close', () => finish(new Error('codex app-server exited')));
    send({id: 1, method: 'initialize', params: {clientInfo: {name: 'muser', title: 'muser', version: '1'}}});
  });
}

class UsagePoller {
  constructor({log = () => {}, engines = require('./index')} = {}) {
    this.log = log; this.engines = engines; this.timer = null; this.last = {}; this.running = null;
    this.errors = {}; // "<kind>[@<account>]" -> the last reading's error (cleared when one works)
  }
  start() {
    if (this.timer) return this;
    this.timer = setInterval(() => this.tick().catch(() => {}), TICK_MS); this.timer.unref?.();
    setTimeout(() => this.tick().catch(() => {}), 5000).unref?.();
    return this;
  }
  stop() { clearInterval(this.timer); this.timer = null; }
  due(key, every, force) { if (!force && Date.now() - (this.last[key] || 0) < every) return false; this.last[key] = Date.now(); return true; }
  tick({force = false} = {}) {
    if (this.running) return this.running;
    this.running = this.run(force).finally(() => { this.running = null; });
    return this.running;
  }
  async run(force) {
    const kinds = this.engines.detected();
    const jobs = [];
    const job = (key, p) => jobs.push(p.then(v => { delete this.errors[key]; return v; }, e => { this.errors[key] = String(e?.message || e).slice(0, 200); throw e; }));
    if (kinds.includes('codex')) {
      if (this.due('codex', TICK_MS - 1000, force)) job('codex', codexMainLimits().then(l => { if (l) usage.remember('codex', null, usage.fromCodexLimits(l)); }));
      for (const name of require('./codex').profiles()) {
        if (this.due('codex@' + name, SLOW_MS, force)) job('codex@' + name, codexProfileLimits(name).then(l => usage.remember('codex', name, usage.fromCodexLimits(l))));
      }
    }
    if (kinds.includes('claude')) {
      for (const profile of [null, ...require('./claude').profiles()]) {
        const key = 'claude' + (profile ? '@' + profile : '');
        if (this.due(key, SLOW_MS, force)) job(key, claudeWindows(profile).then(w => usage.remember('claude', profile, w)));
      }
    }
    if (kinds.includes('agy') && this.due('agy', SLOW_MS, force)) job('agy', require('./agy').refreshUsage({force: true}).then(ok => { if (!ok) throw new Error('agy /usage could not be read'); }));
    const results = await Promise.allSettled(jobs);
    for (const r of results) if (r.status === 'rejected') this.log(`[usage] ${r.reason?.message || r.reason}`);
    return results.length;
  }
}

// The dashboard's /api/accounts shape, which the overlay (gpt-accounts-dashboard/overlay-dotnet)
// reads: {accounts: {<label>: {label, provider, primary: {remainPercent, resetsAt (s),
// windowMins}, secondary, error, updatedAt}}}. Labels as the dashboard named them: main (Codex),
// codex2… (other Codex homes), claude, claude-<name>, agy.
function overlayLabel(kind, account) { return kind === 'codex' ? (account || 'main') : kind === 'claude' ? (account ? 'claude-' + account : 'claude') : kind; }
function overlayAccounts(now = Date.now(), errors = shared ? shared.errors : {}) {
  const MINS = {five_hour: 300, seven_day: 10080};
  const out = {};
  const snap = usage.snapshot();
  // An account whose last reading failed (an expired login) still gets its row, with the error.
  for (const key of Object.keys(errors || {})) if (!snap[key]) { const [kind, account] = key.split('@'); snap[key] = {kind, ...(account ? {account} : {}), windows: [], at: now}; }
  for (const [key, rec] of Object.entries(snap)) {
    if (!rec || !Array.isArray(rec.windows)) continue;
    const label = overlayLabel(rec.kind, rec.account);
    const win = name => {
      const w = rec.windows.find(x => x.name === name);
      if (!w) return null;
      return {remainPercent: Math.max(0, Math.min(100, Math.floor(100 - w.usedPercent))), resetsAt: w.resetsAt ? Math.floor(w.resetsAt / 1000) : null, windowMins: MINS[name]};
    };
    out[label] = {label, provider: rec.kind, email: null, plan: null, primary: win('five_hour'), secondary: win('seven_day'), error: (errors && errors[key]) || null, updatedAt: new Date(rec.at || now).toISOString()};
  }
  return {accounts: out};
}

let shared = null;
function instance() { if (!shared) shared = new UsagePoller(); return shared; }

module.exports = {UsagePoller, instance, overlayAccounts, claudeWindows, codexProfileLimits};
