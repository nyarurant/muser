'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {BrowserProxy} = require('../src/browser-proxy/server');

// Hold individual replies, including ones whose transport ignored an abort.
// No tunnel, gateway, saved state, or browser is used here.
function fixture() {
  const checks = [];
  const p = Object.assign(Object.create(BrowserProxy.prototype), {
    origin: 'https://one.invalid', relaySecret: 'first', relayCheckedAt: 0, relayHealthy: null,
    saveState() {},
    fetchRelay(url, {signal}) {
      const nonce = new URL(url).searchParams.get('nonce');
      return new Promise(resolve => checks.push({
        signal,
        finish: () => resolve({ok: true, json: async () => ({ok: true, nonce})}),
      }));
    },
  });
  return {p, checks};
}

for (const change of ['origin', 'relaySecret']) {
  test('a new relay check does not join an old one after a change of ' + change, async () => {
    const {p, checks} = fixture();
    const first = p.probeRelay();
    p[change] = change === 'origin' ? 'https://two.invalid' : 'second';
    const next = p.probeRelay();
    checks[0].finish();
    assert.equal(await first, false);
    assert.equal(checks.length, 2);
    assert.equal(checks[0].signal.aborted, true);
    assert.equal(p.relayHealthy, null);
    // A late old reply must not release the newer single-flight check.
    const joined = p.probeRelay();
    assert.equal(checks.length, 2);
    checks[1].finish();
    assert.deepEqual(await Promise.all([next, joined]), [true, true]);
    assert.equal(p.relayHealthy, true);
  });
}

test('disconnect discards the old check even if the new tunnel reuses the same origin', async t => {
  const {Tunnel} = require('../src/browser-proxy/tunnel');
  t.mock.method(Tunnel.prototype, 'start', () => {});
  const {p: stub, checks} = fixture();
  const p = new BrowserProxy({account: 'proxy-probe-test', port: 0, socksPort: 0});
  p.saveState = p.log = p.certificates.init = () => {};
  p.fetchRelay = stub.fetchRelay;
  let recoveries = 0;
  p.recoverBrowser = async () => { recoveries++; };
  t.after(() => {
    clearInterval(p.tick);
    p.relay.close();
    p.proxy.close();
    p.pageWss.close();
    p.clientWss.close();
  });
  await p.start();
  clearInterval(p.tick);
  p.tunnel.emit('ready', stub.origin);
  p.tunnel.emit('disconnected', {});
  assert.equal(checks[0].signal.aborted, true);
  p.tunnel.emit('ready', stub.origin);
  assert.equal(checks.length, 2);
  checks[0].finish();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(recoveries, 0);
  checks[1].finish();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(recoveries, 1);
});

test('the first relay check after a new tunnel logs how long it waited and on what, without the URL', async () => {
  const logs = [];
  let calls = 0;
  const p = Object.assign(Object.create(BrowserProxy.prototype), {
    origin: 'https://secret-host.trycloudflare.com', relaySecret: 'f'.repeat(64), relayCheckedAt: 0, relayHealthy: null,
    tunnel: {provider: 'cloudflare'}, browserSeen: 0,
    saveState() {}, log(event, extra) { logs.push({event, ...extra}); },
    async fetchRelay(url) {
      calls++;
      if (calls === 1) throw Object.assign(new TypeError('fetch failed'), {cause: Object.assign(new Error('getaddrinfo ENOTFOUND ' + new URL(url).hostname), {code: 'ENOTFOUND'})});
      if (calls === 2) return {ok: false, status: 530};
      const nonce = new URL(url).searchParams.get('nonce');
      return {ok: true, json: async () => ({ok: true, nonce})};
    },
  });
  assert.equal(await p.probeRelay(), true);
  const ready = logs.filter(x => x.event === 'relay-ready');
  assert.equal(ready.length, 1);
  assert.deepEqual(ready[0].misses, ['ENOTFOUND', '530']);
  assert.equal(ready[0].attempts, 3);
  assert.equal(ready[0].provider, 'cloudflare');
  assert.ok(ready[0].ms >= 3500, 'two 2 s retries were waited');
  const text = JSON.stringify(logs);
  assert.ok(!text.includes('secret-host') && !text.includes('f'.repeat(64)), 'neither the relay host nor the secret is logged');
  // A routine check on the same tunnel is not a startup event.
  assert.equal(await p.probeRelay(), true);
  assert.equal(logs.filter(x => x.event === 'relay-ready').length, 1);
});

test('the tunnel-ready log carries the provider and the time since the relay process started, not the URL', async t => {
  const {Tunnel} = require('../src/browser-proxy/tunnel');
  t.mock.method(Tunnel.prototype, 'start', function () { this.startedAt = Date.now() - 1234; });
  const p = new BrowserProxy({account: 'proxy-probe-test', port: 0, socksPort: 0});
  const logs = [];
  p.saveState = p.certificates.init = () => {};
  p.log = (event, extra) => logs.push({event, ...extra});
  p.probeRelay = async () => false;
  t.after(() => { clearInterval(p.tick); p.relay.close(); p.proxy.close(); p.pageWss.close(); p.clientWss.close(); });
  await p.start();
  p.tunnel.emit('ready', 'https://another-secret.trycloudflare.com');
  const ready = logs.find(x => x.event === 'tunnel-ready');
  assert.ok(ready, 'tunnel-ready is logged');
  assert.ok(ready.ms >= 1234 && ready.ms < 60000);
  assert.ok(!JSON.stringify(logs).includes('another-secret'));
});
