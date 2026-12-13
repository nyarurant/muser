'use strict';
// One turn's real token usage, as muse.ai shows it after "/usage on":
// "130.8k in / 395 out" under the reply. The line exists only in the live
// gateway event that completes the turn, at the end of the reply's raw text
// in payload.transcript.messages[].content[].text — never in display_text
// (what muser shows) and never in the history API. Its shape, copied from
// muse.ai's own parser:
//   \n\n[usage] context_tokens=130841 response_tokens=395 source=provider cost=unavailable
// Its only dependency is src/i18n (for the in/out words in formatUsage), so
// the CJS agent, the ESM view and the usage tally can all use the same
// parsing and formatting.
// A trailing newline (or CRLF, or a blank last line) after the usage line is still the
// usage line: the gateway's raw text may end with one, and without it the line was neither
// parsed nor stripped, so the raw [usage] line reached the screen.
const {t} = require('./i18n');
const USAGE_LINE = /\n?\[usage\][^\n]+(?:\r?\n)*$/i;
const PAIR = /(\w+)=("[^"]*"|[^\s]*)/g;
const INPUT_KEYS = ['context_tokens_estimate', 'context_tokens', 'input_tokens', 'prompt_tokens'];
const OUTPUT_KEYS = ['response_tokens_estimate', 'response_tokens', 'output_tokens', 'completion_tokens'];

function unquote(v) { return v.length >= 2 && v.startsWith('"') && v.endsWith('"') ? v.slice(1, -1) : v; }
// Thousands separators are provider formatting, not a decimal point: "1,000"
// is a thousand, and parseInt alone would read it as 1.
function num(v) { const n = Number.parseInt(String(v ?? '').replace(/,/g, ''), 10); return Number.isFinite(n) && n > 0 ? n : 0; }
// A value counts as missing when it is absent, empty ("context_tokens=") or
// "unavailable" in any casing: the provider's capitalised "Unavailable" (and
// an empty value) used to pass the old exact-match test, read as 0 and shadow
// the real count in a later key (audit #26).
function missing(v) { return v === undefined || String(v).trim() === '' || String(v).trim().toLowerCase() === 'unavailable'; }
// The first value that is present and carries a real count, in key order;
// else the first value present at all (0 / unavailable both read as 0);
// else 0. A 0, an empty value or "unavailable" in an early key must not
// shadow a real value in a later one.
function pick(pairs, keys) {
  for (const k of keys) { const v = pairs[k]; if (!missing(v) && num(v) > 0) return num(v); }
  for (const k of keys) { const v = pairs[k]; if (!missing(v)) return num(v); }
  return 0;
}
// n < 1000 -> the number itself; else thousands with one decimal, a trailing
// ".0" removed, plus "k": 999 -> "999", 1000 -> "1k", 130841 -> "130.8k"; from
// a million, millions the same way: 6274947 -> "6.3M" ("6274.9k" was hard to
// read), and from a billion "B". A value that would round to "1000k" is "1M",
// one that would round to "1000M" is "1B".
function formatTokens(n) {
  const v = num(n);
  if (v < 1000) return String(v);
  const one = x => x.toFixed(1).replace(/\.0$/, '');
  for (const [size, unit] of [[1e3, 'k'], [1e6, 'M']]) {
    const x = Math.round(v / (size / 10)) / 10;
    if (x < 1000) return one(x) + unit;
  }
  return one(Math.round(v / 1e8) / 10) + 'B';
}
// A dollar amount: $0 for a reported free request, three decimals under a cent
// ($0.006), two from there up ($0.42, $3.10). Under a tenth of a cent three decimals
// would round a real price to $0.000 — reading as free — so the decimals stretch to
// the first significant digit ($0.0002).
function formatCost(cost) {
  if (!(cost > 0)) return '$0';
  const decimals = cost >= 0.01 ? 2 : Math.min(8, Math.max(3, Math.ceil(-Math.log10(cost))));
  return '$' + cost.toFixed(decimals);
}
// The in/out words go through t(): they were fixed English, so the turn-end
// line read '130.8k in / 395 out' in the Japanese UI too (wave 7). A local model's
// usage may also carry cachedTokens (the cache-served part of the input) and a numeric
// cost in dollars: "412.3k 入（キャッシュ 398.9k）/ 2.1k 出 · $0.006". Each shows only
// when present — a server that reports neither keeps the plain line, and a Muse usage
// (whose cost is the string from its [usage] line, e.g. 'unavailable') is unchanged.
// A partial sum says so ("以上"), an estimated cost says "約".
function formatUsage(usage) {
  const input = formatTokens(usage?.inputTokens || 0), output = formatTokens(usage?.outputTokens || 0);
  const hasCached = Number.isFinite(usage?.cachedTokens) && usage.cachedTokens >= 0;
  const hasCreated = Number.isFinite(usage?.cacheCreatedTokens) && usage.cacheCreatedTokens >= 0;
  const hasCost = typeof usage?.cost === 'number' && Number.isFinite(usage.cost) && usage.cost >= 0;
  if (!hasCached && !hasCreated && !hasCost) return t('{input} 入 / {output} 出', {input, output});
  // partial alone (no word on which sum is short) marks every sum; the specific flags win.
  const partialOnly = Boolean(usage.partial && !usage.cachedPartial && !usage.cacheCreatedPartial && !usage.costPartial);
  const cachedPartial = Boolean(usage.cachedPartial || partialOnly);
  const createdPartial = Boolean(usage.cacheCreatedPartial || partialOnly);
  const costPartial = Boolean(usage.costPartial || partialOnly);
  let line = t('{input} 入', {input});
  const parts = [];
  if (hasCached) parts.push(cachedPartial ? t('キャッシュ {cached} 以上', {cached: formatTokens(usage.cachedTokens)}) : t('キャッシュ {cached}', {cached: formatTokens(usage.cachedTokens)}));
  if (hasCreated) {
    const created = formatTokens(usage.cacheCreatedTokens);
    parts.push(hasCached
      ? (createdPartial ? t('作成 {created} 以上', {created}) : t('作成 {created}', {created}))
      : (createdPartial ? t('キャッシュ作成 {created} 以上', {created}) : t('キャッシュ作成 {created}', {created})));
  }
  if (parts.length) line += t('（{parts}）/ ', {parts: parts.join(t('・'))});
  else line += ' / ';
  line += t('{output} 出', {output});
  if (hasCost) {
    const cost = formatCost(usage.cost);
    line += ' · ' + (usage.costEstimated && costPartial ? t('約{cost}以上', {cost}) : usage.costEstimated ? t('約{cost}', {cost}) : costPartial ? t('{cost}以上', {cost}) : cost);
  }
  return line;
}

// Wave 16: whether the text before a point ends inside a fenced code block
// (``` or ~~~), tracked the way splitAttachments in src/core/chat-model.js
// tracks ``` fences. A fence closes only on the same marker character, at
// least as long as the one that opened it; an unclosed fence runs to the
// end of the text, so a trailing line after it is still inside the block.
function insideFence(before) {
  let fence = null;
  for (const line of before.split('\n')) {
    const m = /^\s*(`{3,}|~{3,})/.exec(line);
    if (!m) continue;
    if (!fence) fence = m[1];
    else if (m[1][0] === fence[0] && m[1].length >= fence.length) fence = null;
  }
  return fence !== null;
}

// parse(text) -> {body, usage} | null. body is the reply with the usage line
// cut off; usage is {inputTokens, outputTokens, source?, cost?, formatted}.
// Only a [usage] line at the very END of the text counts: one followed by
// more text is part of the reply, not a usage line.
function parse(text) {
  if (typeof text !== 'string' || text.length < 8) return null;
  // O(1) tail pre-check: USAGE_LINE only matches a [usage] line at the very end
  // (modulo trailing \r/\n). Avoid scanning 50-200 KB of streaming reply text on
  // every delta when the final non-empty line does not contain [usage].
  let end = text.length;
  while (end > 0 && (text.charCodeAt(end - 1) === 10 || text.charCodeAt(end - 1) === 13)) end--;
  if (end < 8) return null;
  const lineStart = text.lastIndexOf('\n', end - 1) + 1;
  const tailFrom = lineStart > 0 ? lineStart - 1 : 0;
  // Fast reject when the last line does not contain '[' at all.
  if (text.indexOf('[', lineStart) < 0 || text.indexOf('[', lineStart) >= end) return null;
  const tail = tailFrom > 0 ? text.slice(tailFrom) : text;
  const m = tail.match(USAGE_LINE);
  if (!m) return null;
  const matchIndex = tailFrom + m.index;
  // Wave 16: a [usage] line inside a fenced code block is content, not usage
  // — an example the assistant showed in a ``` or ~~~ block used to be parsed
  // as real usage (its fabricated numbers entered the daily tally) and cut
  // from the stored reply. A bare UNFENCED quoted example remains
  // indistinguishable from a real line and still counts; that limit is not
  // guessed at here.
  if (insideFence(text.slice(0, matchIndex))) return null;
  const pairs = {};
  for (const [, k, v] of m[0].matchAll(PAIR)) pairs[k] = unquote(v);
  // A [usage] line with no token key at all is reply content (a sentence about usage, a
  // quoted example), not a usage line: counting it fabricated a 0 / 0 usage and cut the
  // reply's last line. A line whose keys are present but all unavailable still counts.
  if (!INPUT_KEYS.some(k => pairs[k] !== undefined) && !OUTPUT_KEYS.some(k => pairs[k] !== undefined)) return null;
  const usage = {inputTokens: pick(pairs, INPUT_KEYS), outputTokens: pick(pairs, OUTPUT_KEYS)};
  if (pairs.source !== undefined) usage.source = pairs.source;
  if (pairs.cost !== undefined) usage.cost = pairs.cost;
  usage.formatted = formatUsage(usage);
  return {body: text.slice(0, matchIndex), usage};
}
// strip(text): the reply with a trailing [usage] line removed, or the text
// unchanged when it has none. Non-strings pass through untouched. It goes
// through parse() so a [usage] line that is reply content (no token keys,
// or inside a fenced code block — Wave 16) is kept, exactly as parse()
// treats it.
function strip(text) { if (typeof text !== 'string') return text; const p = parse(text); return p ? p.body : text; }

// The text of one transcript message: a string content, or text parts joined.
function messageText(msg) {
  if (!msg || typeof msg !== 'object') return '';
  const c = msg.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map(p => (typeof p === 'string' ? p : typeof p?.text === 'string' ? p.text : '')).join('');
  return typeof msg.text === 'string' ? msg.text : typeof msg.display_text === 'string' ? msg.display_text : '';
}
// usageFromTranscript(transcript): the usage of the LAST assistant message
// that carries a [usage] line, or null. Only an explicit assistant role
// counts: a message with no role is not assumed to be the assistant, or a
// role-less user message quoting a [usage] line would overwrite the turn's
// real usage with the quoted numbers.
function usageFromTranscript(transcript) {
  const messages = transcript && Array.isArray(transcript.messages) ? transcript.messages : [];
  let found = null;
  for (const msg of messages) {
    if (msg?.role !== 'assistant') continue;
    const parsed = parse(messageText(msg));
    if (parsed) found = parsed;
  }
  return found;
}

// What a display shows for a stored usage: formatted again from the numbers, so a
// record written by an older muser reads in today's units; the stored text only
// when there are no numbers.
function usageText(usage) {
  if (!usage) return '';
  return Number.isFinite(usage.inputTokens) || Number.isFinite(usage.outputTokens) ? formatUsage(usage) : String(usage.formatted || '');
}

module.exports = {parse, strip, formatTokens, formatCost, formatUsage, usageText, usageFromTranscript, USAGE_LINE};
