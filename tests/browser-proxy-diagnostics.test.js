'use strict';
// Run the shipped helper page with a fake relay, fake browser fetch and fake clock.
// Browser policy is deliberately not emulated: a fetch rejection alone cannot
// tell CORS from an ordinary network failure.
const test = require('node:test');
const assert = require('node:assert/strict');
const {setImmediate: flush} = require('node:timers/promises');
const {page} = require('../src/browser-proxy/page');
const ui = require('../src/browser-proxy/ui');
const {BrowserProxy} = require('../src/browser-proxy/server');

async function runHelper(t, mode, targetFetch, drive) {
  t.mock.timers.enable({apis: ['setTimeout']});
  const origin = 'https://relay.invalid';
  const job = {action: 'fetch', id: 'fixture', url: 'https://target.invalid/', method: 'GET', timeoutMs: 1000};
  const calls = [], replies = [];
  let socket, polled = false;
  class FakeSocket {
    constructor() { socket = this; this.readyState = 1; this.blocked = !!drive; this.checks = 0; }
    get bufferedAmount() { this.checks++; return this.blocked ? 5000000 : 0; }
    send(data) { replies.push(typeof data === 'string' ? JSON.parse(data) : {type: 'data'}); }
    close() { this.onclose(); }
    deliver(message) { this.onmessage({data: JSON.stringify(message)}); }
  }
  const fetch = async (url, options) => {
    if (url === job.url) { calls.push(options); return targetFetch(options); }
    if (url.startsWith(origin + '/poll/')) {
      const next = polled ? {action: 'stop'} : job;
      polled = true;
      return {ok: true, json: async () => next};
    }
    if (url.startsWith(origin + '/result/')) {
      replies.push(JSON.parse(options.body));
      return {ok: true};
    }
    throw Error('unexpected test URL');
  };
  const script = page('fixture').match(/<script>([\s\S]*?)<\/script>/)[1];
  new Function('document', 'location', 'fetch', 'WebSocket', 'setTimeout', 'clearTimeout', script)(
    {getElementById: () => ({})}, {origin}, fetch,
    mode === 'socket' ? FakeSocket : undefined, setTimeout, clearTimeout);
  if (socket) { socket.onopen(); socket.deliver(job); }
  await flush();
  if (drive) await drive(socket, job, replies);
  else { t.mock.timers.tick(job.timeoutMs); await flush(); }
  if (socket) socket.deliver({action: 'stop'});
  assert.equal(calls.length, 1);
  assert.equal(calls[0].credentials, 'omit');
  assert.notEqual(calls[0].mode, 'no-cors');
  return replies;
}

async function helperError(t, mode, targetFetch) {
  const replies = await runHelper(t, mode, targetFetch);
  assert.equal(replies.at(-1).error.outcome, 'unknown');
  return replies.at(-1).error;
}

for (const action of ['cancel', 'timeout', 'drain']) {
  test('a full socket buffer respects ' + action + ' without stale data or a stuck timer', async t => {
    let extraChecks;
    const replies = await runHelper(t, 'socket', async () => new Response('fixture'), async (socket, job, frames) => {
      assert.deepEqual(frames.map(f => f.type), ['head']);
      if (action === 'cancel') socket.deliver({action: 'cancel', id: job.id});
      if (action === 'timeout') t.mock.timers.tick(job.timeoutMs);
      await flush();
      const checks = socket.checks;
      for (let i = 0; i < (action === 'drain' ? 5 : 50); i++) {
        t.mock.timers.tick(20);
        await flush();
      }
      extraChecks = socket.checks - checks;
      socket.blocked = false;
      t.mock.timers.tick(20);
      await flush();
    });
    if (action === 'drain') {
      assert.deepEqual(replies.map(f => f.type), ['head', 'data', 'end']);
    } else {
      assert.equal(extraChecks, 0, 'stop polling after abort even if the buffer stays full');
      assert.deepEqual(replies.map(f => f.type), action === 'cancel' ? ['head'] : ['head', 'error']);
      if (action === 'timeout') {
        assert.equal(replies.at(-1).error.code, 'browser_fetch_timeout');
        assert.equal(replies.at(-1).error.outcome, 'unknown');
      }
    }
  });
}

for (const mode of ['poll', 'socket']) {
  test(mode + ': ambiguous fetch rejection does not diagnose CORS with certainty', async t => {
    const err = await helperError(t, mode, () => { throw new TypeError('private target detail'); });
    assert.equal(err.code, 'browser_fetch_failed');
    assert.equal(err.started, false);
    assert.match(ui.errorText(err), /CORS.+区別/);
    assert.doesNotMatch(ui.errorText(err), /private| read /);
  });

  test(mode + ': a local fetch deadline is not a CORS error', async t => {
    const err = await helperError(t, mode, ({signal}) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), {once: true});
    }));
    assert.equal(err.code, 'browser_fetch_timeout');
    assert.match(ui.errorText(err), /時間|タイムアウト/);
    assert.doesNotMatch(ui.errorText(err), /CORS/);
  });

  test(mode + ': interrupted response body is not a CORS error', async t => {
    const err = await helperError(t, mode, () => new Response(new ReadableStream({
      start(controller) { controller.error(new TypeError('private target detail')); },
    })));
    assert.equal(err.code, 'browser_body_failed');
    assert.equal(err.started, true);
    assert.match(ui.errorText(err), /本文/);
    assert.doesNotMatch(ui.errorText(err), /CORS|private/);
  });
}

for (const code of ['browser_body_failed', 'browser_fetch_timeout']) {
  test(code + ' does not trigger automatic retries or another read method', async () => {
    let requests = 0;
    const proxy = Object.assign(Object.create(BrowserProxy.prototype), {
      account: 'fixture', taskId: 'fixture', origin: 'fixture', readFallback: true,
      failed: 0, saveState() {}, log() {},
      async fetchOne() { requests++; throw Object.assign(Error('failed'), {code, outcome: 'unknown'}); },
      async agentFetch() { throw Error('must not use another read method'); },
    });
    await assert.rejects(proxy.fetch({url: 'https://target.invalid/', agentFallback: true}),
      {code, outcome: 'unknown'});
    assert.equal(requests, 1);
  });
}

function statusFixture(t) {
  t.mock.timers.enable({apis: ['Date'], now: 100000});
  return Object.assign(Object.create(BrowserProxy.prototype), {
    account: 'fixture', origin: 'https://relay.invalid', certificates: {}, readHosts: new Set(),
    pending: new Map(), bridges: new Map(), tcpTunnels: new Map(), transportEvents: [],
    recoveries: [], recoveryCount: 0, recoveryBusyAt: 0, browserSeen: 0,
    saveState() {}, renewDue() { return null; },
  });
}

test('status does not announce polling just because the last WebSocket closed', t => {
  const p = statusFixture(t);
  p.pageSocket = {readyState: 1, terminate() {}};
  p.pageSeen('fixture', 'websocket');
  assert.equal(p.status().relayTransport, 'websocket');
  p.dropPageSocket();
  const after = p.status();
  assert.equal(after.relayTransport, null);
  assert.equal(after.ready, true, 'do not change the existing recovery grace period');
  assert.equal(p.browserSeen, Date.now());
  assert.doesNotMatch(ui.statusText(after), /polling/);
  p.pageSeen('fixture', 'polling');
  assert.equal(p.status().relayTransport, 'polling');
  t.mock.timers.tick(45000);
  assert.equal(p.status().relayTransport, null);
  assert.equal(p.status().ready, false);
});

function graceFixture(t) {
  const p = statusFixture(t);
  p.readFallback = false;
  p.relayHealthy = true;
  p.pageSocket = {readyState: 1, terminate() {}};
  p.pageSeen('fixture', 'websocket');
  p.dropPageSocket();
  return p;
}

test('status distinguishes a disconnected page from the still-ready request queue', t => {
  const p = graceFixture(t);
  const s = p.status(), original = JSON.stringify(s);
  assert.match(ui.statusText(s), /^中継ページの再接続待ち（アカウント fixture）/);
  assert.equal(JSON.stringify(s), original);
  assert.equal(s.ready, true);
  t.mock.timers.tick(45000);
  assert.match(ui.statusText(p.status()), /^準備中/);
  p.pageSeen('fixture', 'polling');
  assert.match(ui.statusText(p.status()), /^接続済み/);
  p.pageSocket = {readyState: 1};
  p.pageSeen('fixture', 'websocket');
  assert.match(ui.statusText(p.status()), /^接続済み/);
});

test('status does not infer reconnect grace for legacy, setup, or read-mode snapshots', t => {
  const s = graceFixture(t).status();
  for (const change of [
    {relayTransport: undefined}, {browserLastSeen: null}, {tunnelConnected: false},
    {waitingForBrowser: true}, {stage: {code: 'muse-connect'}}, {switchingTo: 'other'},
    {capabilities: undefined}, {capabilities: {...s.capabilities, transport: 'agent-read'}},
    {capabilities: {...s.capabilities, readFallback: true}},
    {capabilities: {...s.capabilities, readHosts: ['fixture.invalid']}},
  ]) assert.doesNotMatch(ui.statusText({...s, ...change}), /再接続待ち/);
});

test('the reconnect grace title follows the selected language', t => {
  const {lang, setLang} = require('../src/i18n');
  const previous = lang();
  try {
    setLang('en', {save: false});
    assert.match(ui.statusText(graceFixture(t).status()), /^Waiting for the relay page to reconnect \(account fixture\)/);
  } finally { setLang(previous, {save: false}); }
});

test('status distinguishes an explicit browser wait from a temporary no_browser error', t => {
  const {lang, setLang} = require('../src/i18n'), previous = lang();
  t.after(() => setLang(previous, {save: false}));
  const p = statusFixture(t);
  p.recordRecoveryError({message: 'fixture', code: 'no_browser'});
  p.recoveryEvent('failed', {code: 'no_browser'});
  const s = {...p.status(), waitingForBrowser: true}, original = JSON.stringify(s);
  for (const language of ['ja', 'en']) {
    setLang(language, {save: false});
    const hint = language === 'ja' ? /ブラウザが開いているか確認/ : /Check whether a browser is open in Muse/;
    const normal = language === 'ja' ? /数分待って/ : /wait a few minutes/;
    assert.match(ui.statusText(s), hint);
    assert.doesNotMatch(ui.statusText(s), normal);
    for (const waitingForBrowser of [false, undefined, 1]) {
      assert.match(ui.statusText({...s, waitingForBrowser}), normal);
    }
    assert.match(ui.statusText({...s, recoveries: [{type: 'started', at: '2000-01-01T00:00:00Z'}]}), hint);
    for (const change of [
      {ready: true}, {ready: undefined}, {errorCode: 'browser_busy'}, {errorCode: null},
      {stage: undefined}, {switchingTo: undefined}, {stage: {}},
    ]) {
      assert.doesNotMatch(ui.statusText({...s, ...change}), hint);
    }
    assert.equal(JSON.stringify(s), original);
  }
});

test('status keeps the previous no_browser wording while recovering or switching', t => {
  const p = statusFixture(t);
  p.recordRecoveryError({message: 'fixture', code: 'no_browser'});
  function check() {
    const s = p.status();
    assert.equal(ui.statusText({...s, waitingForBrowser: true}), ui.statusText({...s, waitingForBrowser: false}));
  }
  p.setStage(null);
  p.preparingAccount = 'other';
  check();
  p.preparingAccount = null;
  p.switching = true;
  p.switchTarget = 'other';
  check();
  p.switching = false;
  p.recovering = true;
  for (const stage of ['muse-connect', 'browser-create', 'page-open', 'renewing']) {
    p.setStage(stage);
    check();
  }
});

test('status reports the current localized recovery failure, not stale or unrelated codes', async t => {
  const p = statusFixture(t);
  p.openBrowser = async () => {
    p.recoveryCount++;
    throw Object.assign(Error('Muse browser is busy. Recovery will wait.'), {code: 'browser_busy'});
  };
  await assert.rejects(p.recoverBrowser(), {code: 'browser_busy'});
  assert.equal(p.recoveryCount, 0);
  assert.equal(p.recoveryBusyAt, Date.now());
  const s = p.status();
  assert.equal(s.errorCode, 'browser_busy');
  assert.match(ui.statusText(s), /ブラウザが使用中/);
  assert.doesNotMatch(ui.statusText(s), /Recovery will wait/);
  p.error = 'Browser control release could not be verified';
  assert.equal(p.status().errorCode, null);
  assert.match(ui.statusText(p.status()), /release could not be verified/);
  await assert.rejects(p.recoverBrowser(), {code: 'browser_busy'});
  p.pageSeen('fixture', 'polling');
  assert.equal(p.status().error, null);
  assert.equal(p.status().errorCode, null);
  assert.equal(p.recoveryBusyAt, 0);
});
