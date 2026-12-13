'use strict';
// The engines' plan use read on a timer (src/engines/usage-poll.js) and the overlay's view of it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const poll = require('../src/engines/usage-poll');
const usage = require('../src/engines/usage');

test('Claude: the plan use comes from the rate-limit headers of a 1-token message, with the account\'s own login', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muser-usage-poll-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({claudeAiOauth: {accessToken: 'tok-1'}}));
  const prev = process.env.CLAUDE_CONFIG_DIR; process.env.CLAUDE_CONFIG_DIR = dir;
  t.after(() => { if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev; });
  let sent = null;
  const fetchImpl = async (url, init) => {
    sent = {url, init};
    const h = {'anthropic-ratelimit-unified-5h-utilization': '0.25', 'anthropic-ratelimit-unified-5h-reset': '1796807400', 'anthropic-ratelimit-unified-7d-utilization': '0.5', 'anthropic-ratelimit-unified-7d-reset': '1797066000'};
    return {status: 200, text: async () => '{}', headers: {get: k => h[k] ?? null}};
  };
  const w = await poll.claudeWindows(null, {fetchImpl});
  assert.equal(sent.init.headers.authorization, 'Bearer tok-1');
  assert.equal(JSON.parse(sent.init.body).max_tokens, 1);
  assert.deepEqual(w.map(x => [x.name, x.usedPercent, x.resetsAt]), [['five_hour', 25, 1796807400], ['seven_day', 50, 1797066000]]);
  await assert.rejects(poll.claudeWindows(null, {fetchImpl: async () => ({status: 401, text: async () => '', headers: {get: () => null}})}), /401/);
});

test('the overlay gets the dashboard\'s account shape; an account whose reading failed keeps its row with the error', () => {
  usage.remember('codex', null, [{name: 'five_hour', usedPercent: 7.4, resetsAt: 1796803457}, {name: 'seven_day', usedPercent: 52, resetsAt: 1796892069}]);
  usage.remember('claude', 'second', [{name: 'five_hour', usedPercent: 100, resetsAt: null}]);
  usage.remember('agy', null, [{name: 'seven_day', usedPercent: 29.4, resetsAt: 1797119838000}]);
  const o = poll.overlayAccounts(Date.now(), {'claude': 'Claude: HTTP 401'});
  assert.deepEqual(o.accounts.main.primary, {remainPercent: 92, resetsAt: 1796803457, windowMins: 300});
  assert.equal(o.accounts.main.provider, 'codex');
  assert.equal(o.accounts['claude-second'].primary.remainPercent, 0);
  assert.equal(o.accounts.agy.secondary.remainPercent, 70);
  assert.equal(o.accounts.agy.primary, null);
  assert.equal(o.accounts.claude.error, 'Claude: HTTP 401');
  assert.equal(o.accounts.claude.primary, null);
});

test('the poller reads each engine when due and remembers the failures', async () => {
  const p = new poll.UsagePoller({engines: {detected: () => ['agy']}});
  const agy = require('../src/engines/agy');
  const orig = agy.refreshUsage;
  let n = 0;
  agy.refreshUsage = async () => { n++; return false; };
  try {
    await p.tick({force: true});
    assert.equal(n, 1);
    assert.match(p.errors.agy, /could not be read/);
    await p.tick();
    assert.equal(n, 1, 'not again within 5 minutes');
  } finally { agy.refreshUsage = orig; }
});
