'use strict';
// A non-forwarding loopback helper records only the local CLI requests. No
// browser, real account, external URL, or helper process is used.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const {once} = require('node:events');

test('get and fetch validate missing values before contacting the helper', async t => {
  const calls = [];
  const account = 'fixture';
  const helper = http.createServer(async (req, res) => {
    const route = req.url.split('/').pop();
    let body = '';
    for await (const chunk of req) body += chunk;
    const data = body ? JSON.parse(body) : {};
    calls.push([route, data.method, data.body]);
    res.writeHead(200, {'Content-Type': 'application/json'});
    res.end(JSON.stringify(route === 'status' ? {account, ready: true, proxy} : {status: 200, body: ''}));
  });
  helper.listen(0, '127.0.0.1');
  await once(helper, 'listening');
  t.after(() => { helper.closeAllConnections(); helper.close(); });
  const proxy = 'http://127.0.0.1:' + helper.address().port;
  const spawn = t.mock.method(require('node:child_process'), 'spawn', () => { throw Error('unexpected spawn'); });
  const resolve = t.mock.method(require('../src/accounts'), 'resolveDetailed', id => ({status: 'found', account: {id}}));
  t.mock.method(require('../src/browser-proxy/server'), 'readState', () => ({proxy, token: 'fixture'}));
  const {main} = require('../src/browser-proxy/cli');
  const request = (command, flags) => main([command, 'https://fixture.invalid/', '--account', account, ...flags]);

  for (const [command, flags, flag] of [
    ['fetch', ['--method', 'POST', '--data'], '--data'],
    ['get', ['--method'], '--method'],
    ['get', ['--method', ''], '--method'],
    ['fetch', ['--method', '   '], '--method'],
    ['get', ['--method', 'POST', '--data', 'first', '--data'], '--data'],
  ]) {
    await t.test(command + ' rejects ' + JSON.stringify(flags), async () => {
      calls.length = 0;
      await assert.rejects(request(command, flags),
        {code: 'proxy_request_value_required', flag, message: new RegExp(flag)});
      assert.equal(resolve.mock.callCount(), 0);
      assert.deepEqual(calls, []);
    });
  }

  for (const [command, flags, method, data] of [
    ['get', [], 'GET', null],
    ['fetch', ['--method', 'POST'], 'POST', null],
    ['fetch', ['--method', 'POST', '--data', 'hello'], 'POST', 'hello'],
    ['get', ['--method', 'POST', '--data', ''], 'POST', ''],
    ['get', ['--method', 'POST', '--data', '-text'], 'POST', '-text'],
    ['fetch', ['--method', 'POST', '--data', '--json'], 'POST', '--json'],
  ]) {
    await t.test(command + ' preserves ' + JSON.stringify(flags), async () => {
      calls.length = 0;
      await request(command, flags);
      assert.deepEqual(calls, [
        ['status', undefined, undefined],
        ['fetch', method, data === null ? null : Buffer.from(data).toString('base64')],
      ]);
    });
  }
  assert.equal(spawn.mock.callCount(), 0);
});
