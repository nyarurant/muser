'use strict';
// web.search / web.fetch (src/web-tools.js) against stubbed fetch: SearXNG JSON, no search server,
// HTML-to-text, Reddit threads, GitHub raw rewrite, paging; and that only local models get them.
const test = require('node:test');
const assert = require('node:assert/strict');

const web = require('../src/web-tools');

function res(body, {status = 200, type = 'text/html; charset=utf-8', url} = {}) {
  const buf = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  return {ok: status >= 200 && status < 300, status, url, headers: {get: k => (k.toLowerCase() === 'content-type' ? type : null)}, body: null, arrayBuffer: async () => buf};
}

test('web.search: SearXNG backend sends the key header, adds site:, dedupes and caps results', async () => {
  const saved = {...process.env};
  process.env.MUSER_SEARCH_URL = 'https://search.example/search';
  process.env.MUSER_SEARCH_KEY = 'k123';
  try {
    let seen;
    const fetchImpl = async (url, opts) => { seen = {url, opts}; return res({results: [
      {title: 'A', url: 'https://a.example/1', content: 'first  snippet'},
      {title: 'A again', url: 'https://a.example/1', content: 'dup'},
      {title: 'B', url: 'https://b.example/2', content: 'x'.repeat(900), publishedDate: '2026-12-01T00:00:00'},
    ]}, {type: 'application/json'}); };
    const r = await web.search({query: 'qwen mtp', site: 'reddit', max: 5}, {}, undefined, {fetchImpl});
    const u = new URL(seen.url);
    assert.equal(u.searchParams.get('q'), 'qwen mtp site:reddit.com');
    assert.equal(u.searchParams.get('format'), 'json');
    assert.equal(seen.opts.headers['X-Search-Key'], 'k123');
    assert.equal(r.backend, 'searxng');
    assert.deepEqual(r.results.map(x => x.url), ['https://a.example/1', 'https://b.example/2']);
    assert.equal(r.results[0].snippet, 'first snippet');
    assert.equal(r.results[1].snippet.length, 400);
    assert.equal(r.results[1].date, '2026-12-01');
  } finally { process.env = saved; }
});

test('web.search: without a search server it is an error and nothing is fetched', async () => {
  const saved = {...process.env};
  process.env.MUSER_SEARCH_URL = '';
  process.env.MUSER_SEARCH_KEY = '';
  try {
    let fetched = 0;
    const fetchImpl = async () => { fetched++; return res('<html></html>', {status: 202}); };
    await assert.rejects(web.search({query: 'x'}, {}, undefined, {fetchImpl}), /web search is not set up: set searchUrl in web\.json .* or MUSER_SEARCH_URL/);
    assert.equal(fetched, 0);
    assert.equal(web.searchConfigured(), false);
  } finally { process.env = saved; }
});

test('htmlToText keeps headings, lists and code, drops scripts and navigation', () => {
  const {title, text} = web.htmlToText(`<html><head><title>T &amp; U</title><script>x()</script></head><body>
    <nav>menu</nav><h2>Intro</h2><p>Hello&nbsp;world &#x2014; ok</p><ul><li>one</li><li>two</li></ul>
    <pre><code>let a = 1;</code></pre><footer>foot</footer></body></html>`);
  assert.equal(title, 'T & U');
  assert.match(text, /## Intro/);
  assert.match(text, /Hello world — ok/);
  assert.match(text, /- one\n- two/);
  assert.match(text, /```\nlet a = 1;\n```/);
  assert.doesNotMatch(text, /menu|foot|x\(\)/);
});

test('web.fetch: pages come in parts with next_start', async () => {
  const body = '<p>' + 'a'.repeat(3000) + '</p>';
  const fetchImpl = async url => res(body, {url});
  const r1 = await web.fetchPage({url: 'https://x.example/', max_chars: 1000}, {}, undefined, {fetchImpl});
  assert.equal(r1.total_chars, 3000);
  assert.equal(r1.text.length, 1000);
  assert.equal(r1.next_start, 1000);
  const r3 = await web.fetchPage({url: 'https://x.example/', start: 2000, max_chars: 1000}, {}, undefined, {fetchImpl});
  assert.equal(r3.text.length, 1000);
  assert.equal(r3.next_start, undefined);
});

test('web.fetch: a GitHub blob is read from raw.githubusercontent.com', async () => {
  let asked;
  const fetchImpl = async url => { asked = url; return res('# doc', {type: 'text/plain; charset=utf-8', url}); };
  const r = await web.fetchPage({url: 'https://github.com/o/r/blob/main/docs/a.md'}, {}, undefined, {fetchImpl});
  assert.equal(asked, 'https://raw.githubusercontent.com/o/r/main/docs/a.md');
  assert.equal(r.text, '# doc');
});

test('web.fetch: a Reddit thread is read as post + top comments; blocked Reddit falls back to the archive', async () => {
  const thread = [{data: {children: [{data: {title: 'MTP?', subreddit: 'LocalLLaMA', author: 'op', score: 42, num_comments: 2, selftext: 'Does it help?', created_utc: 1796900000}}]}},
    {data: {children: [
      {kind: 't1', data: {author: 'low', score: 1, body: 'meh'}},
      {kind: 't1', data: {author: 'high', score: 90, body: 'Yes, +14% at 200k', replies: {data: {children: [{kind: 't1', data: {author: 'r', score: 5, body: 'same here'}}]}}}},
    ]}}];
  const asked = [];
  const ok = async url => { asked.push(url); return res(thread, {type: 'application/json'}); };
  const r = await web.fetchPage({url: 'https://www.reddit.com/r/LocalLLaMA/comments/abc123/mtp/'}, {}, undefined, {fetchImpl: ok});
  assert.match(asked[0], /^https:\/\/www\.reddit\.com\/r\/LocalLLaMA\/comments\/abc123\/mtp\.json\?/);
  assert.equal(r.kind, 'reddit');
  assert.ok(r.text.indexOf('[90] u/high') < r.text.indexOf('[1] u/low'));
  assert.match(r.text, /  - \[5\] u\/r: same here/);
  // Reddit blocks the script: the Arctic Shift copy is read instead (a .json URL from the model works too).
  const archive = async url => {
    if (/^https:\/\/(www|old)\.reddit\.com\//.test(url)) return res('<body>blocked</body>', {status: 403, url});
    if (url.includes('/posts/ids?ids=abc')) return res({data: [thread[0].data.children[0].data]}, {type: 'application/json'});
    if (url.includes('/comments/tree?link_id=abc')) return res({data: thread[1].data.children}, {type: 'application/json'});
    return res({data: []}, {type: 'application/json'});
  };
  const a = await web.fetchPage({url: 'https://old.reddit.com/r/x/comments/abc/t/.json?limit=5'}, {}, undefined, {fetchImpl: archive});
  assert.equal(a.kind, 'reddit-archive');
  assert.match(a.text, /# MTP\?/);
  assert.match(a.text, /\[90\] u\/high: Yes, \+14% at 200k/);
  assert.match(a.text, /Arctic Shift archive/);
  await assert.rejects(web.fetchPage({url: 'https://www.reddit.com/r/x/comments/zzz/t/'}, {}, undefined, {fetchImpl: archive}), /archive failed too \(this Reddit thread is not in the archive yet\)/);
});

test('web.* tools are offered to local models only, and web.search only with a search server', () => {
  const {Agent} = require('../src/agent');
  const proto = Agent.prototype;
  const saved = {...process.env};
  try {
    process.env.MUSER_SEARCH_URL = 'https://search.example/search';
    const muse = proto.commands.call({mcp: null, local: false});
    const local = proto.commands.call({mcp: null, local: true});
    assert.ok(!('web.search' in muse) && !('web.fetch' in muse));
    assert.ok('web.search' in local && 'web.fetch' in local);
    process.env.MUSER_SEARCH_URL = '';
    const unset = proto.commands.call({mcp: null, local: true});
    assert.ok(!('web.search' in unset), 'no search server: web.search is not offered');
    assert.ok('web.fetch' in unset, 'web.fetch needs no search server');
  } finally { process.env = saved; }
  assert.ok(require('../src/agent-types').allows(require('../src/agent-types').BUILTIN.explore, 'web.fetch'));
});
