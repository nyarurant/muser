'use strict';
// web.search / web.fetch for local models (2026-12-11). Muse and Codex bring their own web
// search; a model on /model (llama.cpp, vLLM, ...) had none. Search goes to a SearXNG instance
// when one is configured (web.json in the muser data folder: {"searchUrl": "https://host/search",
// "keyHeader": "X-Search-Key"}, the key itself in the secure store as provider key "web-search");
// without one web.search is not offered at all (2026-12-13; it used to fall back to DuckDuckGo).
// Pages are fetched from this PC; a Reddit thread is read through
// its .json form (post + top comments) instead of the page, which needs a browser.

const store = require('./secure-store');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Safari/537.36';
const MAX_BYTES = 5 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 20000;
const DEFAULT_CHARS = 12000;
const MAX_CHARS = 40000;
const SITE_ALIASES = {reddit: 'reddit.com', github: 'github.com', so: 'stackoverflow.com', stackoverflow: 'stackoverflow.com', hn: 'news.ycombinator.com', zenn: 'zenn.dev', qiita: 'qiita.com'};

function config() {
  let c = {};
  try { c = JSON.parse(require('fs').readFileSync(store.file('web.json'), 'utf8')) || {}; } catch {}
  const env = process.env;
  const searchUrl = String(env.MUSER_SEARCH_URL || c.searchUrl || '').trim();
  let key = String(env.MUSER_SEARCH_KEY || '').trim();
  if (!key) { try { key = require('./providers').apiKey({id: 'web-search'}); } catch {} }
  return {searchUrl, keyHeader: String(c.keyHeader || 'X-Search-Key'), key};
}

const NOT_SET = 'web search is not set up: set searchUrl in web.json in the muser data folder, or MUSER_SEARCH_URL, to a SearXNG server';
// Whether web.search can run: a search server is set.
function searchConfigured() { return !!config().searchUrl; }

function withTimeout(signal, ms) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(new Error('timed out after ' + Math.round(ms / 1000) + ' s')), ms);
  const onAbort = () => ctl.abort(signal.reason);
  if (signal) { if (signal.aborted) ctl.abort(signal.reason); else signal.addEventListener('abort', onAbort, {once: true}); }
  return {signal: ctl.signal, done: () => { clearTimeout(timer); signal?.removeEventListener?.('abort', onAbort); }};
}

async function readCapped(res) {
  const reader = res.body?.getReader?.();
  if (!reader) return Buffer.from(await res.arrayBuffer()).subarray(0, MAX_BYTES);
  const parts = []; let n = 0;
  for (;;) {
    const {done, value} = await reader.read();
    if (done) break;
    parts.push(value); n += value.length;
    if (n >= MAX_BYTES) { try { await reader.cancel(); } catch {} break; }
  }
  return Buffer.concat(parts.map(p => Buffer.from(p))).subarray(0, MAX_BYTES);
}

async function get(url, {signal, headers = {}, method = 'GET', body, fetchImpl = fetch} = {}) {
  const t = withTimeout(signal, FETCH_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, {method, body, redirect: 'follow', signal: t.signal, headers: {'User-Agent': UA, 'Accept-Language': 'ja,en;q=0.8', ...headers}});
    const buf = await readCapped(res);
    return {status: res.status, ok: res.ok, url: res.url || url, type: String(res.headers.get('content-type') || ''), buf};
  } finally { t.done(); }
}

// ── HTML → text ─────────────────────────────────────────────────────────────
const ENT = {amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–', hellip: '…', laquo: '«', raquo: '»', copy: '©', reg: '®', trade: '™', middot: '·', bull: '•', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“'};
function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') { const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); try { return String.fromCodePoint(n); } catch { return m; } }
    return ENT[e.toLowerCase()] ?? m;
  });
}
function charsetOf(type, buf) {
  const m = /charset=([\w-]+)/i.exec(type) || /<meta[^>]+charset=["']?([\w-]+)/i.exec(buf.subarray(0, 4096).toString('latin1'));
  return m ? m[1].toLowerCase() : 'utf-8';
}
function decodeBody(buf, type) {
  try { return new TextDecoder(charsetOf(type, buf)).decode(buf); } catch { return buf.toString('utf8'); }
}
function htmlToText(html) {
  const title = decodeEntities((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] || '').replace(/\s+/g, ' ').trim());
  let s = html;
  // Prefer the main content when the page marks it.
  const main = /<(main|article)\b[^>]*>([\s\S]*?)<\/\1>/i.exec(s);
  if (main && main[2].length > 1500) s = main[2];
  s = s.replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template|iframe|head|nav|footer|form|button|select)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(header|aside)\b[\s\S]*?<\/\1>/gi, m => (m.length < 4000 ? ' ' : m));
  s = s.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (m, c) => '\n```\n' + c.replace(/<[^>]+>/g, '') + '\n```\n')
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (m, n, c) => '\n\n' + '#'.repeat(Number(n)) + ' ' + c.replace(/<[^>]+>/g, '').trim() + '\n')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<(br|hr)\b[^>]*>/gi, '\n')
    .replace(/<\/(p|div|section|tr|table|ul|ol|blockquote|dd|dt|figure)>/gi, '\n')
    .replace(/<t[dh]\b[^>]*>/gi, ' | ')
    .replace(/<[^>]+>/g, '');
  s = decodeEntities(s).replace(/\r/g, '').replace(/[ \t ]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return {title, text: s};
}

// ── Reddit ──────────────────────────────────────────────────────────────────
function redditThreadJson(u) {
  try {
    const url = new URL(u);
    if (!/(^|\.)reddit\.com$/i.test(url.hostname) || !/\/comments\/[a-z0-9]+/i.test(url.pathname)) return null;
    return 'https://www.reddit.com' + url.pathname.replace(/\/+$/, '') + '.json?limit=200&sort=top&raw_json=1';
  } catch { return null; }
}
function redditText(json) {
  const post = json?.[0]?.data?.children?.[0]?.data || {};
  const lines = [];
  lines.push('# ' + (post.title || '(no title)'));
  lines.push(`r/${post.subreddit || '?'} · u/${post.author || '?'} · ${post.score ?? '?'} points · ${post.num_comments ?? '?'} comments · ${post.created_utc ? new Date(post.created_utc * 1000).toISOString().slice(0, 10) : ''}`);
  if (post.url && !String(post.url).includes('/comments/')) lines.push('link: ' + post.url);
  if (post.selftext) lines.push('', post.selftext.trim());
  lines.push('', '## Comments (top first)');
  const walk = (children, depth) => {
    const list = (children || []).filter(c => c.kind === 't1').map(c => c.data).sort((a, b) => (b.score || 0) - (a.score || 0));
    for (const c of list.slice(0, depth === 0 ? 40 : 4)) {
      const body = String(c.body || '').trim().replace(/\n{2,}/g, '\n');
      if (!body || body === '[deleted]' || body === '[removed]') continue;
      lines.push('', '  '.repeat(depth) + `- [${c.score ?? '?'}] u/${c.author || '?'}: ` + body.replace(/\n/g, '\n' + '  '.repeat(depth + 1)));
      if (depth < 2 && c.replies?.data?.children) walk(c.replies.data.children, depth + 1);
    }
  };
  walk(json?.[1]?.data?.children, 0);
  return {title: post.title || '', text: lines.join('\n')};
}
function redditId(u) { return /\/comments\/([a-z0-9]+)/i.exec(u)?.[1] || null; }
// Reddit answers scripts with a JavaScript check (403, or a captcha for a headless browser) while
// a browser reads the same thread without a login. Arctic Shift keeps a public copy of Reddit in
// Reddit's own JSON shape: the post, and the comment tree as it was when it was collected.
const ARCTIC = 'https://arctic-shift.photon-reddit.com/api';
async function redditFromArchive(id, {signal, fetchImpl}) {
  const getJson = async u => { const r = await get(u, {signal, fetchImpl, headers: {Accept: 'application/json'}}); if (!r.ok) throw new Error('Reddit archive answered HTTP ' + r.status); return JSON.parse(r.buf.toString('utf8')); };
  const posts = await getJson(`${ARCTIC}/posts/ids?ids=${id}`);
  const post = posts?.data?.[0];
  if (!post) throw new Error('this Reddit thread is not in the archive yet');
  let tree = [];
  try { tree = (await getJson(`${ARCTIC}/comments/tree?link_id=${id}&limit=300`))?.data || []; } catch {}
  const {title, text} = redditText([{data: {children: [{kind: 't3', data: post}]}}, {data: {children: tree}}]);
  return {title, text: text + '\n\n(from the Arctic Shift archive of Reddit: scores and comments are as they were when collected' + (tree.length ? '' : '; no comments were collected') + ')'};
}

// ── tools ───────────────────────────────────────────────────────────────────
function cleanSite(site) {
  const s = String(site || '').trim().toLowerCase().replace(/^site:/, '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  return SITE_ALIASES[s] || s;
}

async function search(p, ctx, signal, {fetchImpl} = {}) {
  const query = String(p.query || '').trim();
  if (!query) throw new Error('query is empty');
  const max = Math.max(1, Math.min(20, Number(p.max) || 8));
  const site = cleanSite(p.site);
  const q = site ? `${query} site:${site}` : query;
  const cfg = config();
  // No search server, no search: DuckDuckGo's HTML page, used here until 2026-12-13, answers
  // scripts with HTTP 202 and a robot check, which read as zero results. The tool is not offered
  // then (Agent.commands), so this is reached only by a call made anyway.
  if (!cfg.searchUrl) throw new Error(NOT_SET);
  let results = [], backend = '';
  const u = new URL(cfg.searchUrl);
  u.searchParams.set('q', q); u.searchParams.set('format', 'json');
  if (p.time && ['day', 'month', 'year'].includes(p.time)) u.searchParams.set('time_range', p.time);
  const r = await get(u.toString(), {signal, fetchImpl, headers: {Accept: 'application/json', ...(cfg.key ? {[cfg.keyHeader]: cfg.key} : {})}});
  if (!r.ok) throw new Error('search server answered HTTP ' + r.status);
  const d = JSON.parse(r.buf.toString('utf8'));
  results = (d.results || []).map(x => ({title: x.title || '', url: x.url || '', snippet: String(x.content || '').replace(/\s+/g, ' ').trim(), ...(x.publishedDate ? {date: String(x.publishedDate).slice(0, 10)} : {})}));
  backend = 'searxng';
  const seen = new Set();
  results = results.filter(x => x.url && !seen.has(x.url) && seen.add(x.url)).slice(0, max).map(x => ({...x, snippet: x.snippet.slice(0, 400)}));
  return {query: q, backend, count: results.length, results};
}

async function fetchPage(p, ctx, signal, {fetchImpl} = {}) {
  let url = String(p.url || '').trim();
  if (!/^https?:\/\//i.test(url)) throw new Error('url must start with http:// or https://');
  const start = Math.max(0, Number(p.start) || 0);
  const maxChars = Math.max(500, Math.min(MAX_CHARS, Number(p.max_chars) || DEFAULT_CHARS));
  let title = '', text = '', kind = 'page';
  // A file on GitHub: its raw form instead of the page around it.
  const gh = /^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/(.+)$/i.exec(url);
  if (gh) url = `https://raw.githubusercontent.com/${gh[1]}/${gh[2]}/${gh[3]}`;
  const rj = redditThreadJson(url.replace(/\.json(\?.*)?$/, ''));
  if (rj) {
    const r = await get(rj, {signal, fetchImpl, headers: {Accept: 'application/json'}});
    if (r.ok && /json/.test(r.type)) { ({title, text} = redditText(JSON.parse(r.buf.toString('utf8')))); kind = 'reddit'; }
    // The thread page itself is only a script shell (or old.reddit's login page) without a browser.
    else {
      try { ({title, text} = await redditFromArchive(redditId(rj), {signal, fetchImpl})); kind = 'reddit-archive'; }
      catch (e) { throw new Error('Reddit blocks scripts (HTTP ' + r.status + ') and the archive failed too (' + e.message + '); rely on the search snippets for it'); }
    }
  }
  if (!text) {
    const r = await get(url, {signal, fetchImpl, headers: {Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5'}});
    if (!r.ok) throw new Error('HTTP ' + r.status + ' for ' + url);
    url = r.url;
    if (/application\/pdf/i.test(r.type)) throw new Error('PDF is not supported by web.fetch (download it with system.run instead)');
    if (/json/i.test(r.type)) { text = r.buf.toString('utf8'); kind = 'json'; }
    else if (/html|xml/i.test(r.type) || !r.type) ({title, text} = htmlToText(decodeBody(r.buf, r.type)));
    else if (/^text\//i.test(r.type)) { text = decodeBody(r.buf, r.type); kind = 'text'; }
    else throw new Error('unsupported content type ' + r.type);
  }
  const total = text.length;
  const part = text.slice(start, start + maxChars);
  const next = start + part.length < total ? start + part.length : null;
  return {url, title, kind, total_chars: total, start, ...(next !== null ? {next_start: next} : {}), text: part};
}

const TOOL_DEFS = {
  'web.search': {
    kind: 'read',
    def: {description: 'Search the web. Returns titles, URLs and short snippets. Then read the promising pages with web.fetch. Use several differently worded queries for anything non-trivial; add site (e.g. "reddit", "github", "stackoverflow") to search one site, or put site: in the query.',
      required: {query: {type: 'string', description: 'Search words.'}},
      optional: {site: {type: 'string', description: 'Only this site (domain, or reddit / github / stackoverflow / hn / zenn / qiita).'}, max: {type: 'number', description: 'Results to return, 1-20 (default 8).'}, time: {type: 'string', description: 'Only recent results: day, month or year.'}}},
    summary: p => String(p.query || '') + (p.site ? ' · ' + cleanSite(p.site) : ''),
    async run(p, ctx, signal) { const r = await search(p, ctx, signal); return {payload: r, view: {query: r.query, count: r.count, backend: r.backend}}; },
  },
  'web.fetch': {
    kind: 'read',
    def: {description: 'Read a web page as plain text (HTML is converted; a Reddit thread comes as the post and its top comments). Long pages come in parts: call again with start = next_start to read on.',
      required: {url: {type: 'string', description: 'http(s) URL.'}},
      optional: {start: {type: 'number', description: 'Character offset to start from (next_start of the previous call).'}, max_chars: {type: 'number', description: 'Characters to return, 500-40000 (default 12000).'}}},
    summary: p => String(p.url || ''),
    async run(p, ctx, signal) { const r = await fetchPage(p, ctx, signal); return {payload: r, view: {url: r.url, title: r.title, chars: r.text.length, total: r.total_chars}}; },
  },
};

module.exports = {TOOL_DEFS, search, fetchPage, htmlToText, redditText, redditThreadJson, cleanSite, config, searchConfigured};
