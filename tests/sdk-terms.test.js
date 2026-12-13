'use strict';
// SDK-token terms update recovery (src/web.js sdkRequest): when the known
// termsVersion goes stale and the create POST is refused, the current value
// is read out of the gadgets settings bundle and the POST retried once.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.LOCALAPPDATA = fs.mkdtempSync(path.join(os.tmpdir(), 'muser-sdkterms-data-'));
process.env.USERPROFILE = process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'muser-sdkterms-home-'));

const web = require('../src/web');

function reply({ok = true, status = 200, json = null, text = ''}) {
  const r = {
    ok, status,
    headers: {getSetCookie: () => []},
    json: async () => { if (json === null) throw new SyntaxError('no json'); return json; },
    text: async () => text,
    clone: () => r,
  };
  return r;
}

test('sdkRequest: a stale termsVersion is re-read from the bundle and retried', async t => {
  const real = global.fetch;
  t.after(() => { global.fetch = real; });
  const posts = [];
  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.endsWith('/api/sdk-tokens')) {
      const body = JSON.parse(opts.body);
      posts.push(body.termsVersion);
      if (body.termsVersion !== '2099-01-01-en') return reply({ok: false, status: 400, json: {error: 'terms_changed'}});
      return reply({json: {token: 'mgst_test'}});
    }
    if (u.endsWith('/settings/sdk-tokens')) return reply({text: '<script src="/_next/static/chunk.js"></script>'});
    if (u.endsWith('/chunk.js')) return reply({text: 'body:JSON.stringify({label:r,termsVersion:"2099-01-01-en"})'});
    throw new Error('unexpected fetch ' + u);
  };
  const out = await web.createWeb([]).sdkRequest('POST');
  assert.equal(out.token, 'mgst_test');
  assert.equal(posts.length, 2, 'refused once, retried once');
  assert.equal(posts[1], '2099-01-01-en', 'the retry carries the bundle value');
});

test('sdkRequest: an unrecoverable refusal keeps the server detail', async t => {
  const real = global.fetch;
  t.after(() => { global.fetch = real; });
  global.fetch = async url => {
    const u = String(url);
    if (u.endsWith('/api/sdk-tokens')) return reply({ok: false, status: 400, json: {error: 'limit_reached'}});
    throw new Error('must not fetch the bundle for other errors');
  };
  await assert.rejects(web.createWeb([]).sdkRequest('POST'), e => e.status === 400 && e.serverError === 'limit_reached');
});
