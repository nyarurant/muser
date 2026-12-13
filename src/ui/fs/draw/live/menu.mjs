// Draws the live menu block (mirrors view.mjs Menu).
import {createRequire} from 'node:module';
import {c, width, pad, wrapInk, truncateEnd, truncateMiddle, roundBox, strip} from '../primitives.mjs';
import {menuRows, menuRowAt} from '../../../menu-filter.mjs';
const require = createRequire(import.meta.url);
const {t} = require('../../../../i18n.js');

const MENU_ROWS = 12;
// A menu with a search field / folding genres (/settings) keeps one height whatever is shown
// (2026-12-12, asked for: the box moved up and down as the help under the list changed its line
// count): the list area is always the full window, the scroll marks keep their lines, and the
// help is HELP_LINES lines (cut with … when longer).
const HELP_LINES = 3;
const DETAIL_LINES = 3;
const ACCENT = '#b4a0ff';
// Ink trims trailing spaces off every rendered line (unless the line ends
// with an escape sequence); plain rows built by hand need the same trim.
const trimLine = l => (l.endsWith(' ') ? l.replace(/ +$/, '') : l);

// The rows of the last drawn menu, positioned in the live area: app.mjs makes each one
// clickable (a heading opens / closes, an option is picked). Reset on every draw.
let hits = [];
export function menuHits() { return hits; }

export function drawMenu(s, ctx, top = 0) {
  const m = s?.menu;
  hits = [];
  if (!m) return null;
  const W = ctx.W;
  const rows = ctx?.rows ?? 30;
  const inner = W - 4;
  const opts = m.options || [];
  // Type-to-filter and collapsible genres (menu-filter.mjs): the rows are the options shown,
  // and for a collapsible menu (/settings) the genre headings too.
  const all = menuRows(m), cursorAt = menuRowAt(m, all), filter = String(m.filter || '');
  const curRow = cursorAt >= 0 ? all[cursorAt] : null;
  const optRows = all.filter(r => r.kind === 'opt');
  const numOf = new Map(optRows.map((r, n) => [r.i, n + 1]));
  const help = !curRow ? null : curRow.kind === 'opt' ? opts[curRow.i]?.help
    : t('{n} 項目: {names}', {n: curRow.count, names: opts.filter(o => (o.group || '') === curRow.group).map(o => o.label).join('、')});
  const hintOwn = m.hint && width(String(m.title || '')) + 3 + width(m.hint) > W - 6;
  const indent = m.collapsible ? 2 : 0;
  const labelW = Math.min(Math.floor(W * 0.45), optRows.reduce((mx, r) => Math.max(mx, width(numOf.get(r.i) + '. ' + opts[r.i].label) + 4 + indent), 28));
  const narrow = W < 50;
  // Every menu keeps one height while the cursor moves (2026-12-12, asked for: "UIの位置が
  // 固定じゃないものがかなりある"): a row's description is always one line, and when some
  // description does not fit there, the one under the cursor is shown whole in a detail area
  // under the list, as tall as the longest one (at most DETAIL_LINES). /settings shows its
  // help there instead, always HELP_LINES tall.
  const fixed = !!(m.collapsible || m.filterable);
  const descRoom = narrow ? inner - 2 - indent : inner - labelW - 2;
  const needsDetail = !fixed && opts.some(o => o.desc && width(String(o.desc)) > descRoom);
  const detailOf = text => text ? wrapInk(c.gray(text), inner) : [];
  const detailH = fixed ? HELP_LINES : needsDetail ? Math.min(DETAIL_LINES, opts.reduce((mx, o) => Math.max(mx, detailOf(o.desc).length), 0)) : 0;
  const detail = fixed ? help : needsDetail && curRow?.kind === 'opt' ? opts[curRow.i]?.desc : null;
  // The scroll marks keep their lines whenever the list can scroll.
  const marks = fixed || all.length > MENU_ROWS;
  // Builds the box content for a window of `win` rows around the selection.
  // Also reports where the selected row's first line lands, so the small-
  // terminal cap below can keep that line and cut description lines instead,
  // and which content lines belong to which row (meta, for the mouse).
  const build = (win, ind = true, blank = true) => {
    const content = [], meta = [];
    content.push(truncateEnd(c.accent(c.bold(m.title)) + (m.hint && !hintOwn ? c.faint('   ' + m.hint) : ''), inner));
    if (hintOwn) content.push(...wrapInk(c.faint(m.hint), inner));
    // The search field is always there on a filterable menu (asked for 2026-12-12).
    if (m.filterable) content.push(truncateEnd(c.faint(t('検索: ')) + (filter ? c.text(filter) + c.accent('▏') : c.accent('▏') + c.faint(t('文字を打つと絞り込みます'))), inner));
    if (blank) content.push(' ');
    if (!opts.length) content.push(truncateEnd(c.faint(t('選択肢がありません')), inner));
    const listStart = content.length;
    if (opts.length && !all.length) content.push(...wrapInk(c.faint(t('「{q}」に合う項目はありません', {q: filter})), inner));
    const n = all.length, at = Math.max(0, cursorAt), start = n <= win ? 0 : Math.max(0, Math.min(at - Math.floor(win / 2), n - win)), end = Math.min(n, start + win);
    // With no results, keep the feedback but let the empty help/padding below it shrink.
    let labelPos = m.filterable && !n ? content.length - 1 : -1;
    if (start > 0 && ind) content.push(...wrapInk(c.faint('  ' + t('↑ ほか {n} 件', {n: start})), inner));
    else if (marks && ind) content.push(' ');
    all.slice(start, end).forEach((r, j) => {
      const on = start + j === cursorAt;
      if (r.kind === 'group') {
        if (on) labelPos = content.length;
        meta[content.length] = {kind: 'group', group: r.group};
        content.push(truncateEnd((on ? c.accent('❯') + ' ' : '  ') + c.accent(c.bold((r.open ? '▾ ' : '▸ ') + r.group)) + c.faint('  ' + t('{n} 項目', {n: r.count})), inner));
        return;
      }
      const i = r.i, o = opts[i], mark = o.mark || o.value === m.current ? c.green(' ✓') : '';
      const label = numOf.get(i) + '. ' + o.label, col = o.danger ? c.red : c.text;
      const labelCell = on ? c.bold(col(label)) : col(label);
      const lead = ' '.repeat(indent);
      const rowLines = [];
      if (narrow) {
        // Labels are cut in the MIDDLE (wave 6): an end cut dropped the
        // label's suffix — the part that tells options apart, like
        // '…（復元できません）' — and two options read as the same choice.
        rowLines.push(lead + (on ? c.accent('❯') + ' ' : '  ') + truncateMiddle(labelCell + mark, inner - 2 - indent));
        if (o.desc) {
          const dc = on ? c.gray : c.faint;
          const descLines = [truncateEnd(o.desc, inner - 2 - indent)];
          for (const dl of descLines) rowLines.push(lead + '  ' + dc(dl));
        }
      } else {
        const lw = Math.max(4, labelW - 2 - indent);
        const labelPart = pad(truncateMiddle(labelCell + mark, lw), lw);
        const descW = inner - labelW - 2;
        const dc = on ? c.gray : c.faint;
        const desc = o.desc || '';
        // Cut first, then coloured: the colour must stop at the text, as the classic screen's.
        const descLines = desc ? [dc(truncateEnd(desc, descW))] : [];
        const markCell = on ? c.accent('❯') + ' ' : '  ';
        rowLines.push(lead + markCell + labelPart + '  ' + (descLines[0] ?? ''));
        for (let k = 1; k < descLines.length; k++) rowLines.push(' '.repeat(labelW + 2) + descLines[k]);
      }
      // A grouped menu that does not fold keeps its genre headings as plain labels.
      if (!m.collapsible && o.group && (j === 0 || opts[all[start + j - 1]?.i]?.group !== o.group)) content.push(...wrapInk(c.accent(c.bold(o.group)), inner));
      if (on) labelPos = content.length;
      for (const line of rowLines) { meta[content.length] = {kind: 'opt', i}; content.push(line); }
    });
    if (fixed) { const want = listStart + (ind ? 1 : 0) + win; while (content.length < want) content.push(' '); }
    if (end < n && ind) content.push(...wrapInk(c.faint('  ' + t('↓ ほか {n} 件', {n: n - end})), inner));
    else if (marks && ind) content.push(' ');
    // Under the list, always detailH lines: the whole description of the option under the
    // cursor (or /settings' help / what a heading holds), cut with … when longer.
    if (detailH) {
      if (blank) content.push(' ');
      const lines = detailOf(detail);
      const shown = lines.slice(0, detailH);
      if (lines.length > detailH) shown[detailH - 1] = truncateEnd(lines[detailH - 1], inner - 1) + c.gray('…');
      while (shown.length < detailH) shown.push(' ');
      content.push(...shown);
    }
    const res = {content, labelPos, meta};
    build.last = res;
    return res;
  };
  const footer = !opts.length ? t('  esc で閉じる')
    : m.collapsible ? (filter ? t('  ↑↓ で選んで enter · 数字 · esc で検索を消す') : t('  ↑↓ で選んで enter で開く・選ぶ · ← で閉じる · 文字で検索 · esc で閉じる'))
    : m.filterable ? (filter ? t('  ↑↓ で選んで enter · 数字 · esc で絞り込みを消す') : t('  ↑↓ で選んで enter · 数字 · 文字を打つと絞り込み · esc で閉じる'))
    : t('  ↑↓ で選んで enter · 数字 · esc で閉じる');
  const assemble = content => [
    '',
    ...roundBox(content.map(l => ' ' + l), {width: W, borderColor: ACCENT}),
    ...wrapInk(c.faint(footer), W),
  ].map(trimLine);
  let win = MENU_ROWS;
  let {content, labelPos} = build(win);
  let out = assemble(content);
  // Small terminal (wave 7): the window shrinks to the rows actually
  // available, so the block fits the screen and the frame cut in app.mjs
  // cannot take the selection, the warnings or the footer off the bottom.
  // A search menu can overflow even 24 rows: narrow options take a second
  // line. A top crop would hide the query and sometimes the selection too.
  if ((rows < 20 || m.filterable) && out.length > rows) {
    // Even one option can overflow when its description wraps far: cut
    // lines after the selected label (its description tail) until it fits.
    const capDesc = () => { while (out.length > rows && labelPos >= 0 && content.length > labelPos + 1) { content.splice(content.length - 1, 1); out = assemble(content); } };
    while (out.length > rows && win > 1) { win--; ({content, labelPos} = build(win)); out = assemble(content); }
    capDesc();
    // Still too tall: the hidden-count lines give way (the selection is
    // what must stay), then the blank under the title if the query needs it.
    if (out.length > rows) { ({content, labelPos} = build(win, false)); out = assemble(content); capDesc(); }
    if (out.length > rows && (rows < 8 || m.filterable)) { ({content, labelPos} = build(win, false, false)); out = assemble(content); capDesc(); }
  }
  // Content line k is out[k + 2] (blank and top border). capDesc can drop
  // content without changing meta; never turn a border or footer into an option.
  const metaNow = (build.last || {}).meta || [];
  hits = [];
  metaNow.forEach((mm, k) => {
    if (mm && k < content.length) hits.push({liveRow: top + k + 2, plain: strip(out[k + 2]), ...mm});
  });
  return out;
}
