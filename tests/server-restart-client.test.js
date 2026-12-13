'use strict';
// 2026-12-12: after `muser server stop` and a new Server, a client window (muser --client,
// the CLI attached to the resident Server) never came back: its requests kept going to the
// old port, and its stream, moved to the new Server, was refused with 404 (the conversation
// was not open there) and then waited for good. src/server/client.js now follows the
// discovery file for requests too, and asks the window (onMissing) to open the
// conversation again when a Server it moved to does not have it.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

async function waitFor(cond, what, timeoutMs = 8000) {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting for ' + what);
    await new Promise(r => setTimeout(r, 20));
  }
}

function serve(t, handler) {
  const server = http.createServer(handler);
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => {
    const stop = () => new Promise(done => { server.closeAllConnections?.(); server.close(() => done()); });
    t.after(stop);
    resolve({port: server.address().port, stop});
  }));
}

function discoveryFile(t) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'muser-restart-')), 'server.json');
  const prev = process.env.MUSER_SERVER_FILE;
  process.env.MUSER_SERVER_FILE = file;
  t.after(() => { if (prev === undefined) delete process.env.MUSER_SERVER_FILE; else process.env.MUSER_SERVER_FILE = prev; });
  return info => fs.writeFileSync(file, JSON.stringify({pid: process.pid, ...info}));
}

test('a request refused by the old port follows the discovery file to the new Server', async t => {
  const write = discoveryFile(t);
  const a = await serve(t, (req, res) => { res.writeHead(200, {'content-type': 'application/json'}); res.end('{"who":"a"}'); });
  const {createClient} = require('../src/server/client');
  const client = createClient({port: a.port, token: 'ta'});
  assert.equal((await client.request('GET', '/api/server')).json.who, 'a');
  await a.stop();
  const b = await serve(t, (req, res) => {
    res.writeHead(req.headers.authorization === 'Bearer tb' ? 200 : 401, {'content-type': 'application/json'});
    res.end('{"who":"b"}');
  });
  write({port: b.port, token: 'tb'});
  const r = await client.request('GET', '/api/server');
  assert.equal(r.status, 200);
  assert.equal(r.json.who, 'b');
  assert.equal(client.info.port, b.port, 'later requests go to the new Server');
});

test('a stream moved to a Server without its conversation asks to reopen it and follows the answer', async t => {
  const write = discoveryFile(t);
  const frame = obj => 'data: ' + JSON.stringify(obj) + '\n\n';
  const a = await serve(t, (req, res) => {
    if (req.url === '/api/s/s1/events') { res.writeHead(200, {'content-type': 'text/event-stream'}); res.write(frame({kind: 'entry', entry: {from: 'a'}})); return; }
    res.writeHead(404); res.end('{}');
  });
  write({port: a.port, token: 't'});
  const {createClient} = require('../src/server/client');
  const client = createClient({port: a.port, token: 't'});
  const seen = [];
  let asked = 0;
  const close = client.events('s1', {
    onEvent: e => seen.push(e.entry?.from),
    onMissing: async () => { asked++; return '/api/s/s2/events'; },
  });
  t.after(() => close());
  await waitFor(() => seen.includes('a'), 'the first Server\'s event');
  const b = await serve(t, (req, res) => {
    // The restarted Server has no s1 open; the reopened conversation is s2.
    if (req.url === '/api/s/s2/events') { res.writeHead(200, {'content-type': 'text/event-stream'}); res.write(frame({kind: 'entry', entry: {from: 'b'}})); return; }
    res.writeHead(404); res.end('{}');
  });
  write({port: b.port, token: 't'});
  await a.stop();
  await waitFor(() => seen.includes('b'), 'the reopened conversation\'s event on the new Server');
  assert.equal(asked, 1);
});

test('a 404 from the same Server (the conversation was closed there) does not reopen it', async t => {
  const write = discoveryFile(t);
  const a = await serve(t, (req, res) => { res.writeHead(404); res.end('{}'); });
  write({port: a.port, token: 't'});
  const {createClient} = require('../src/server/client');
  const client = createClient({port: a.port, token: 't'});
  let asked = 0;
  const close = client.events('s1', {onMissing: async () => { asked++; return '/api/s/s2/events'; }});
  t.after(() => close());
  await new Promise(r => setTimeout(r, 600));
  assert.equal(asked, 0);
});

// One response can arrive after another request has already advanced the
// shared discovery target. A rejection belongs to the endpoint it tried,
// not to whichever server the client happens to be using when it arrives.
test('concurrent requests each follow a changed target once, except unconfirmed delivery', async t => {
  const discovery = require('../src/server/discovery');
  const {createClient} = require('../src/server/client');
  const old = {port: 10001, token: 'old'}, next = {port: 10001, token: 'new'};
  const client = createClient(old);
  const calls = [];
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  t.mock.method(discovery, 'readServer', () => next);
  t.mock.method(discovery, 'request', async (target, method, route) => {
    calls.push([route, target.token]);
    if (target === next) return {status: 200};
    if (route !== '/first') await pending;
    if (route === '/refused') throw Object.assign(new Error('refused'), {code: 'ECONNREFUSED'});
    if (route === '/unknown') throw Object.assign(new Error('unconfirmed'), {unconfirmed: true, cause: {code: 'ECONNREFUSED'}});
    return {status: 401};
  });
  const unauthorized = client.request('GET', '/unauthorized');
  const refused = client.request('GET', '/refused');
  const unknown = client.request('POST', '/unknown', {message: 'test'});
  const all = Promise.allSettled([unauthorized, refused, unknown]);
  assert.equal((await client.request('GET', '/first')).status, 200);
  release();
  const [a, b, c] = await all;
  assert.equal(a.value?.status, 200);
  assert.equal(b.value?.status, 200);
  assert.equal(c.reason?.unconfirmed, true);
  for (const path of ['/first', '/unauthorized', '/refused', '/unknown']) {
    assert.deepEqual(calls.filter(([route]) => route === path).map(([, token]) => token),
      path === '/unknown' ? ['old'] : ['old', 'new']);
  }
});

test('a delayed stream refusal follows the target another request already discovered', async t => {
  const discovery = require('../src/server/discovery');
  const {createClient} = require('../src/server/client');
  const old = {port: 10001, token: 'old'}, next = {port: 10002, token: 'new'};
  const client = createClient(old);
  const seen = [], targets = [];
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  t.mock.method(discovery, 'readServer', () => next);
  t.mock.method(discovery, 'request', async target => ({status: target === old ? 401 : 200}));
  t.mock.method(globalThis, 'fetch', async (url, {headers}) => {
    targets.push([new URL(url).port, headers.authorization]);
    if (targets.length === 1) { await pending; return new Response(null, {status: 401}); }
    return new Response('data: {"kind":"entry","from":"new"}\n\n');
  });
  const close = client.events('s1', {onEvent: e => { seen.push(e.from); close(); }});
  t.after(close);
  assert.equal((await client.request('GET', '/first')).status, 200);
  release();
  await waitFor(() => seen.length, 'a stream event from the new target', 2000);
  assert.deepEqual(seen, ['new']);
  assert.deepEqual(targets, [['10001', 'Bearer old'], ['10002', 'Bearer new']]);
});
