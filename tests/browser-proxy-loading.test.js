'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

test('local status does not load the WebSocket server or browser client before first use', async t => {
  const wire = require.resolve('../src/browser-proxy/wire');
  const ws = require.resolve('ws');
  const server = require('../src/browser-proxy/server');
  const account = 'load-fixture', proxy = 'http://127.0.0.1:1';
  t.mock.method(server, 'readState', () => ({proxy, token: 'fixture'}));
  t.mock.method(global, 'fetch', async () => Response.json({account, proxy, ready: true}));
  const cli = require('../src/browser-proxy/cli');
  assert.equal((await cli.status(account)).ready, true);
  assert.equal(Boolean(require.cache[wire]), false);
  assert.equal(Boolean(require.cache[ws]), false);

  // Construct the local helper but never listen or launch a browser.
  const helper = new server.BrowserProxy({account, port: 0, socksPort: 0});
  t.after(() => { helper.pageWss.close(); helper.clientWss.close(); });
  assert.ok(require.cache[ws]);
  assert.ok(helper.pageWss instanceof require(ws).WebSocketServer);
  assert.equal(helper.proxy.listening, false);
  assert.equal(Boolean(require.cache[wire]), false);

  const client = {request: async () => ({tasks: []}), disconnect() {}};
  const connect = t.mock.method(require(wire), 'connect', async () => client);
  assert.equal(await helper.museConnect(account, 'test'), client);
  const result = await require('../src/browser-proxy/browser').inspectBrowser(account, false);
  assert.equal(result.state, 'missing');
  assert.equal(connect.mock.callCount(), 2);
});
