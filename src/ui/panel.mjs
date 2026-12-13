// Panels: what a slash command shows as a screen of its own instead of lines in the chat
// (2026-12-12, asked for: "/usageとかUIつけるべきよな", "他にもこういう文字列だけがあるはず").
// A panel is plain data (it crosses the wire to a client window as it is):
//   {id, title, hint?, rows: [...], index, scroll, empty?}
// Rows:
//   {t: 'head', text}                                   a section heading
//   {t: 'bar', label, pct, right?, pct2?, right2?}      one bar, or two side by side (5 h / week)
//   {t: 'kv', label, value}                             a label and its value
//   {t: 'grid', cells: [...], head?}                    a table row; consecutive grid rows share columns
//   {t: 'text', text, tone?}                            wrapped text (tone: 'dim' | 'warn' | 'ok')
//   {t: 'gap'}                                          an empty line
// Any row with `key` can be selected (↑↓, the wheel, a click); its `detail` shows in the fixed
// area under the list, and its `action` (a string the Controller knows) runs on Enter.
// The box keeps one height while the selection moves or the list scrolls, like the menus.
// One function draws the lines for both screens (the fullscreen draw and the classic view),
// so the two cannot drift apart.
import {c, width, pad, wrapInk, truncateEnd, roundBox, strip} from './fs/draw/primitives.mjs';
import {createRequire} from 'node:module';
const require = createRequire(import.meta.url);
const {t} = require('../i18n.js');

const ACCENT = '#b4a0ff';
export const PANEL_ROWS = 16;
const DETAIL_LINES = 3;

export const selectable = r => !!(r && r.key != null);
export function panelSelectables(p) { return (p?.rows || []).map((r, i) => (selectable(r) ? i : -1)).filter(i => i >= 0); }

// Only the renderer knows the wrapped height. Keep its last scroll limit
// local to this panel, not in the data shared with another terminal.
const scrollLimits = new WeakMap();
const usageWindows = new WeakMap();

// The panel with its selection moved by `dir` (wrapping), or — with nothing to select — scrolled.
export function panelStep(p, dir) {
  const sel = panelSelectables(p);
  if (sel.length) {
    const at = Math.max(0, sel.indexOf(p.index));
    // /usage has a read-only report after the last selectable bar. Scroll
    // through it instead of wrapping, with no hidden selection for Enter to run.
    const view = usageWindows.get(p);
    let next;
    if (view && (p.index < 0 || (dir > 0 && at === sel.length - 1 && view.start < view.max))) {
      const start = p.index < 0 ? Math.min(view.max, p.scroll) : view.start;
      const scroll = Math.min(view.max, start + dir);
      next = scroll <= view.start ? {...p, index: sel.at(-1), scroll: 0} : {...p, index: -1, scroll};
    } else next = {...p, index: sel[(at + dir + sel.length) % sel.length]};
    if (view) usageWindows.set(next, view);
    return next;
  }
  const max = scrollLimits.get(p) ?? Infinity;
  const start = Math.min(p.scroll || 0, max); // a resize can move the end up
  const next = {...p, scroll: Math.max(0, Math.min(max, start + dir))};
  if (max !== Infinity) scrollLimits.set(next, max); // several steps can precede one redraw
  return next;
}
export function panelFirst(p) {
  // Keep this window's reading position across a refresh of the same report.
  if (p.id === 'usage' && p.scroll > 0) return {...p, index: -1};
  const sel = panelSelectables(p);
  return {...p, index: sel.length ? (sel.includes(p.index) ? p.index : sel[0]) : -1, scroll: p.scroll || 0};
}
export function panelPage(p, dir) {
  const view = usageWindows.get(p), start = p.index;
  const steps = view?.max ? Math.min(8, view.height) : 8;
  for (let i = 0; i < steps; i++) {
    const next = panelStep(p, dir);
    // Don't skip a whole section or wrap past the top on a short report page.
    if (view?.max && i && start >= 0 && p.index >= 0 && (next.index < 0 || Math.abs(next.index - start) > view.height)) break;
    if (view?.max && dir < 0 && p.index >= 0 && next.index > p.index) break;
    p = next;
  }
  return p;
}

function barCells(pct, w) {
  const v = Math.max(0, Math.min(100, Number(pct) || 0));
  const full = Math.round((v / 100) * w);
  const col = v >= 90 ? c.red : v >= 70 ? c.yellow : c.accent;
  return col('█'.repeat(full)) + c.faint('░'.repeat(Math.max(0, w - full)));
}
const pctText = pct => (pct == null || Number.isNaN(Number(pct)) ? '  —' : String(Math.round(Number(pct))).padStart(3) + '%');
const tone = (s, k) => (k === 'warn' ? c.yellow(s) : k === 'ok' ? c.green(s) : k === 'dim' ? c.faint(s) : s);

// The body lines (no border) at content width `inner`, and which row each line belongs to.
function bodyLines(p, inner) {
  const rows = p.rows || [];
  const labelRows = rows.filter(r => r.t === 'bar' || r.t === 'kv');
  const labelW = Math.min(Math.max(8, Math.floor(inner * 0.4)), labelRows.reduce((mx, r) => Math.max(mx, width(String(r.label || ''))), 0));
  // Grid columns: each run of consecutive grid rows shares its widths.
  const gridW = new Map();
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].t !== 'grid' || (i > 0 && rows[i - 1].t === 'grid')) continue;
    let j = i; const widths = [];
    while (j < rows.length && rows[j].t === 'grid') { (rows[j].cells || []).forEach((cell, k) => { widths[k] = Math.max(widths[k] || 0, width(String(cell ?? ''))); }); j++; }
    widths[0] = Math.max(widths[0] || 0, labelW); // the first column lines up with the bars' labels
    for (let k = i; k < j; k++) gridW.set(k, widths);
  }
  const out = [], owner = [];
  const push = (line, i) => { out.push(line); owner.push(i); };
  rows.forEach((r, i) => {
    const on = i === p.index && selectable(r);
    const cur = selectable(r) ? (on ? c.accent('❯ ') : '  ') : '  ';
    if (r.t === 'head') return push(truncateEnd(c.accent(c.bold(String(r.text || ''))), inner), i);
    if (r.t === 'gap') return push(' ', i);
    if (r.t === 'text') { for (const l of wrapInk(tone(String(r.text || ''), r.tone), Math.max(1, inner - 2))) push('  ' + l, i); return; }
    const label = pad(truncateEnd(String(r.label || ''), labelW), labelW);
    const lab = on ? c.bold(label) : label;
    if (r.t === 'kv') return push(truncateEnd(cur + lab + '  ' + String(r.value ?? ''), inner), i);
    if (r.t === 'bar') {
      const rest = inner - 2 - labelW - 2;
      if (r.pct2 !== undefined) {
        const bw = Math.max(4, Math.min(20, Math.floor((rest - 4 - 2 - 4 - 2) / 2)));
        return push(truncateEnd(cur + lab + '  ' + barCells(r.pct, bw) + ' ' + pctText(r.pct) + '  ' + barCells(r.pct2, bw) + ' ' + pctText(r.pct2), inner), i);
      }
      const right = r.right ? String(r.right) : '';
      const bw = Math.max(4, Math.min(30, rest - 5 - (right ? 2 + width(right) : 0)));
      return push(truncateEnd(cur + lab + '  ' + barCells(r.pct, bw) + ' ' + pctText(r.pct) + (right ? '  ' + c.faint(right) : ''), inner), i);
    }
    if (r.t === 'grid') {
      const widths = gridW.get(i) || [];
      // Right-aligned by display width (a CJK character takes two cells).
      const padLeft = (s, w) => ' '.repeat(Math.max(0, w - width(s))) + s;
      const cells = (r.cells || []).map((cell, k) => (k === 0 ? pad(String(cell ?? ''), widths[k] || 0) : padLeft(String(cell ?? ''), widths[k] || 0)));
      const line = cur + cells.join('   ');
      return push(truncateEnd(r.head ? c.faint(line) : line, inner), i);
    }
    push(' ', i);
  });
  return {lines: out, owner};
}

// The whole panel as screen lines (a leading blank, the box, the keys line), and the rows the
// mouse can hit by their plain text. rows: the terminal height, when known (the window shrinks
// on a small terminal so the box always fits).
let lastHits = [];
export function panelHits() { return lastHits; }
export function drawPanelLines(p, {W, rows = 40} = {}) {
  if (!p) { lastHits = []; return {lines: [], hits: []}; }
  const inner = Math.max(10, W - 4);
  const {lines: body, owner} = bodyLines(p, inner);
  const sel = panelSelectables(p), anySel = sel.length > 0;
  const hasDetail = (p.rows || []).some(r => r.detail);
  // The list window: as tall as the panel's content, at most PANEL_ROWS (less on a small terminal).
  const room = Math.max(3, Math.min(PANEL_ROWS, rows - 10 - (hasDetail ? DETAIL_LINES + 1 : 0)));
  const H = Math.min(body.length, room);
  const centered = first => Math.max(0, Math.min(first - Math.floor(H / 2), body.length - H));
  if (!anySel) scrollLimits.set(p, body.length - H);
  else if (p.id === 'usage') {
    const max = body.length - H;
    const start = centered(owner.indexOf(sel.at(-1)));
    usageWindows.set(p, {start, max, height: H});
  }
  const scrolls = body.length > H;
  let start;
  if (anySel && p.index >= 0) {
    const first = owner.indexOf(p.index), last = owner.lastIndexOf(p.index);
    const want = centered(first);
    start = last - want >= H ? last - H + 1 : want;
  } else start = Math.max(0, Math.min(p.scroll || 0, body.length - H));
  const end = start + H;
  const content = [];
  content.push(truncateEnd(c.accent(c.bold(String(p.title || ''))) + (p.hint ? c.faint('   ' + p.hint) : ''), inner));
  content.push(' ');
  const hitAt = [];
  if (scrolls) content.push(start > 0 ? c.faint('  ' + t('↑ ほか {n} 行', {n: start})) : ' ');
  for (let k = start; k < end; k++) { hitAt[content.length] = owner[k]; content.push(body[k]); }
  if (!body.length) content.push(c.faint('  ' + (p.empty || t('表示するものはありません'))));
  if (scrolls) content.push(end < body.length ? c.faint('  ' + t('↓ ほか {n} 行', {n: body.length - end})) : ' ');
  if (hasDetail) {
    content.push(' ');
    const d = (p.rows || [])[p.index]?.detail;
    const lines = d ? wrapInk(c.gray(String(d)), inner) : [];
    const shown = lines.slice(0, DETAIL_LINES);
    if (lines.length > DETAIL_LINES) shown[DETAIL_LINES - 1] = truncateEnd(lines[DETAIL_LINES - 1], inner - 1) + c.gray('…');
    while (shown.length < DETAIL_LINES) shown.push(' ');
    content.push(...shown);
  }
  const box = roundBox(content.map(l => ' ' + l), {width: W, borderColor: ACCENT});
  const keys = anySel && !(p.id === 'usage' && p.index < 0)
    ? ((p.rows || [])[p.index]?.action ? t('  ↑↓ で選んで enter · esc で閉じる') : t('  ↑↓ で選ぶ · esc で閉じる'))
    : scrolls ? t('  ↑↓ でスクロール · esc で閉じる') : t('  esc で閉じる');
  const lines = ['', ...box, ...wrapInk(c.faint(keys), W)].map(l => (l.endsWith(' ') ? l.replace(/ +$/, '') : l));
  // content line k is box line k + 1 (the top border), screen line k + 2 (the leading blank).
  const hits = [];
  hitAt.forEach((ri, k) => { if (ri != null && selectable((p.rows || [])[ri]) && lines[k + 2] !== undefined) hits.push({plain: strip(lines[k + 2]), row: ri}); });
  lastHits = hits;
  return {lines, hits};
}
