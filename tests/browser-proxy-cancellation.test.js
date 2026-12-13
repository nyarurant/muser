'use strict';
// Exercise the normal HTTP request path, with no sockets or external requests.
const test = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const {Readable} = require('node:stream');
const {setImmediate: flush} = require('node:timers/promises');
const {BrowserProxy} = require('../src/browser-proxy/server');

function fixture(t, method, {ready = false, destroyed = false, json = false} = {}) {
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: 100000});
  const proxy = Object.assign(Object.create(BrowserProxy.prototype), {
    account: 'fixture', allow: new Set(), requestLimit: 1024, responseLimit: 1024,
    pending: new Map(), queue: [], completed: 0, failed: 0, saveState() {}, log() {}, recoveryEvent() {},
  });
  const connect = () => { proxy.origin = 'fixture'; proxy.pageSeen('fixture', 'polling'); };
  if (ready) connect();
  const url = 'https://mock.invalid/resource';
  const body = method === 'POST' ? Buffer.from('test') : null;
  const res = Object.assign(new EventEmitter(), {destroyed});
  let req;
  if (json) {
    Object.assign(proxy, {port: 12345, token: 'fixture'});
    const input = JSON.stringify({url, method, body: body?.toString('base64')});
    req = Object.assign(Readable.from([Buffer.from(input)]), {
      method: 'POST', url: '/__muser/fetch', socket: {},
      headers: {host: '127.0.0.1:12345', authorization: 'Bearer fixture', 'x-muser-account': 'fixture'},
    });
    res.writeHead = status => { res.status = status; };
    res.end = data => { res.reply = JSON.parse(data); res.writableFinished = true; };
  } else {
    req = Object.assign(Readable.from(body ? [body] : []), {url, method, headers: {}, socket: {}});
  }
  const close = () => { res.destroyed = true; res.emit('close'); };
  const requests = [];
  proxy.dispatch = job => {
    requests.push(job.method);
    const entry = proxy.pending.get(job.id);
    entry.dispatched = true;
    if (method === 'GET') entry.error({code: 'relay_disconnected', outcome: 'unknown'});
  };
  let error, settled;
  const start = () => proxy.proxyRequest(req, res).catch(e => { error = e; settled = Date.now(); });
  const result = () => ({code: error?.code, outcome: error?.outcome, elapsed: settled - 100000});
  return {proxy, res, start, close, connect, requests, result};
}

test('a POST cancelled while waiting for the browser is never dispatched after reconnect', async t => {
  const f = fixture(t, 'POST');
  const done = f.start();
  await flush();
  assert.equal(f.res.listenerCount('close'), 1);
  f.close();
  await flush();
  f.connect();
  t.mock.timers.tick(250);
  await flush();
  assert.deepEqual(f.requests, []);
  await done;
  assert.deepEqual(f.result(), {code: 'client_closed', outcome: 'not_sent', elapsed: 0});
  assert.equal(f.proxy.pending.size, 0);
  assert.equal(f.res.listenerCount('close'), 0);
});

test('a response already destroyed during request body processing cannot dispatch a POST', async t => {
  const f = fixture(t, 'POST', {ready: true, destroyed: true});
  const done = f.start();
  await flush();
  assert.deepEqual(f.requests, []);
  await done;
  assert.deepEqual(f.result(), {code: 'client_closed', outcome: 'not_sent', elapsed: 0});
  assert.equal(f.res.listenerCount('close'), 0);
});

test('disconnect during read backoff ends the wait and prevents the second request', async t => {
  const f = fixture(t, 'GET', {ready: true});
  const done = f.start();
  await flush();
  assert.deepEqual(f.requests, ['GET']);
  f.close();
  await flush();
  t.mock.timers.tick(1000);
  await done;
  assert.deepEqual(f.requests, ['GET']);
  assert.equal(f.result().elapsed, 0);
  assert.equal(f.result().outcome, 'unknown');
  assert.equal(f.res.listenerCount('close'), 0);
});

test('a POST cancelled after dispatch is still reported as unknown, never not_sent', async t => {
  const f = fixture(t, 'POST', {ready: true});
  const done = f.start();
  await flush();
  assert.deepEqual(f.requests, ['POST']);
  f.close();
  await done;
  assert.deepEqual(f.result(), {code: 'client_closed', outcome: 'unknown', elapsed: 0});
  assert.equal(f.proxy.pending.size, 0);
  assert.equal(f.res.listenerCount('close'), 0);
});

test('a page-ready event wakes all waiting reads without waiting for the next 250ms tick', async t => {
  const f = fixture(t, 'GET');
  const sent = [];
  f.proxy.dispatch = job => {
    sent.push(Date.now() - 100000);
    f.proxy.pending.get(job.id).resolve({status: 200, headers: {}, body: 'b2s='});
  };
  const reads = [1, 2, 3].map(() => f.proxy.fetchOne({url: 'https://mock.invalid/'}));
  t.mock.timers.tick(40);
  f.connect();
  await flush();
  t.mock.timers.tick(210);
  await Promise.all(reads);
  assert.deepEqual(sent, [40, 40, 40]);
  assert.equal(f.proxy.pending.size, 0);
  assert.equal(f.proxy.pageWaiters.size, 0);
});

test('a page-ready event cannot send a waiting write into a different account', async t => {
  const f = fixture(t, 'POST');
  const done = f.start();
  await flush();
  t.mock.timers.tick(40);
  f.proxy.account = 'changed';
  f.connect();
  await flush();
  t.mock.timers.tick(210);
  await done;
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.result(), {code: 'account_switching', outcome: 'not_sent', elapsed: 40});
  assert.equal(f.proxy.pageWaiters.size, 0);
});

test('client close in the same turn as page readiness still prevents dispatch', async t => {
  const f = fixture(t, 'POST');
  const done = f.start();
  await flush();
  t.mock.timers.tick(40);
  f.connect();
  f.close();
  await done;
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.result(), {code: 'client_closed', outcome: 'not_sent', elapsed: 40});
  assert.equal(f.proxy.pageWaiters.size, 0);
});

test('timer fallback and shutdown release the page waiter', async t => {
  const f = fixture(t, 'POST');
  const done = f.start();
  await flush();
  t.mock.timers.tick(250);
  await flush();
  assert.equal(f.proxy.pageWaiters.size, 1);
  f.proxy.closing = true;
  t.mock.timers.tick(250);
  await done;
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.result(), {code: 'stopped', outcome: 'not_sent', elapsed: 500});
  assert.equal(f.proxy.pageWaiters.size, 0);
});

test('JSON API drops a disconnected POST before browser readiness', async t => {
  const f = fixture(t, 'POST', {json: true});
  const done = f.start();
  await flush();
  assert.equal(f.proxy.pageWaiters.size, 1);
  f.close();
  await flush();
  f.connect();
  await flush();
  assert.deepEqual(f.requests, []);
  await done;
  assert.deepEqual(f.result(), {code: 'client_closed', outcome: 'not_sent', elapsed: 0});
  assert.equal(f.proxy.pageWaiters.size, 0);
  assert.equal(f.proxy.pending.size, 0);
  assert.equal(f.res.listenerCount('close'), 0);
});

test('JSON API does not dispatch if the response was destroyed during body parsing', async t => {
  const f = fixture(t, 'POST', {json: true, ready: true, destroyed: true});
  const done = f.start();
  await flush();
  assert.deepEqual(f.requests, []);
  await done;
  assert.equal(f.result().outcome, 'not_sent');
  assert.equal(f.res.listenerCount('close'), 0);
});

test('JSON API removes a disconnected POST from the unsent queue', async t => {
  const f = fixture(t, 'POST', {json: true, ready: true});
  delete f.proxy.dispatch; // the real local queue, no available socket or poll
  const done = f.start();
  await flush();
  assert.equal(f.proxy.queue.length, 1);
  f.close();
  await flush();
  assert.equal(f.proxy.queue.length, 0);
  assert.equal(f.proxy.pending.size, 0);
  await done;
  assert.equal(f.result().outcome, 'not_sent');
  assert.equal(f.res.listenerCount('close'), 0);
});

test('JSON API disconnect during GET retry backoff immediately preserves the first outcome', async t => {
  const f = fixture(t, 'GET', {json: true, ready: true});
  const done = f.start();
  await flush();
  f.close();
  await flush();
  t.mock.timers.tick(1000);
  await done;
  assert.deepEqual(f.requests, ['GET']);
  assert.deepEqual(f.result(), {code: 'relay_disconnected', outcome: 'unknown', elapsed: 0});
  assert.equal(f.res.listenerCount('close'), 0);
});

for (const outcome of ['success', 'unknown']) {
  test('JSON API preserves a dispatched POST after disconnect: ' + outcome, async t => {
    const f = fixture(t, 'POST', {json: true, ready: true});
    const done = f.start();
    await flush();
    f.close();
    await flush();
    assert.equal(f.proxy.pending.size, 1);
    const [pending] = f.proxy.pending.values();
    if (outcome === 'success') pending.resolve({status: 201, body: 'b2s='});
    else pending.error({code: 'relay_disconnected', outcome: 'unknown'});
    await done;
    assert.equal(f.proxy.completed, outcome === 'success' ? 1 : 0);
    assert.equal(f.result().outcome, outcome === 'success' ? undefined : 'unknown');
    assert.deepEqual(f.requests, ['POST']);
    assert.equal(f.res.reply, undefined);
    assert.equal(f.res.listenerCount('close'), 0);
  });
}

test('JSON API still buffers a connected response and keeps the body limit', async t => {
  const f = fixture(t, 'POST', {json: true, ready: true});
  let job;
  f.proxy.dispatch = j => {
    job = j;
    f.proxy.pending.get(j.id).resolve({status: 201, body: 'b2s='});
  };
  await f.start();
  assert.equal(job.streamLimit, f.proxy.responseLimit);
  assert.equal(f.res.status, 200);
  assert.equal(f.res.reply.status, 201);
  assert.equal(f.res.reply.body, 'b2s=');
  assert.equal(f.res.listenerCount('close'), 0);
});
