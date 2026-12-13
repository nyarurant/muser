// Draws the 'thinking' entry: an engine's thinking (src/engines — agy, later Claude and Codex;
// Muse shows none), folded. A gray '✻ 考えたこと' line, then the first THINKING_LINES lines
// of the text in the faint colour under a 2-cell indent, then '… ほか N 行（/output で全文）'
// when more is hidden — the whole text is kept for /output and ctrl+o (Controller keepOutput).
// Mirrors view.mjs Entry case 'thinking'; marginBottom 1 like the other entries.
import {createRequire} from 'node:module';
import {c, hanging} from '../primitives.mjs';
import {sanitizeEmbeds} from '../../../sanitize.mjs';
const {t} = createRequire(import.meta.url)('../../../../i18n.js');

export const THINKING_LINES = 3;

export function thinkingParts(text) {
  const lines = String(text || '').split('\n').map(l => l.trimEnd()).filter(l => l.trim());
  return {shown: lines.slice(0, THINKING_LINES), hidden: Math.max(0, lines.length - THINKING_LINES)};
}

// A 'thinking-part': thinking written out as it streams (Controller 'thinking'). The first part
// carries the gray '✻ 考えたこと' head; every line is faint under the 2-cell indent, with no gap
// after it — the closing 'thinking' entry (streamed: true) draws the gap. Mirrors view.mjs.
export function drawThinkingPart(e, ctx) {
  const lines = String(e.text || '').split('\n').map(l => l.trimEnd()).filter(l => l.trim());
  if (!lines.length) return [];
  const out = e.first ? [c.gray('✻ ' + t('考えたこと'))] : [];
  for (const l of lines) out.push(...hanging('  ', c.faint(sanitizeEmbeds(l)), {width: ctx.cols, wrapMode: 'wrap'}));
  return out;
}

export function drawThinking(e, ctx) {
  if (e.streamed) return [''];
  const {shown, hidden} = thinkingParts(e.text);
  if (!shown.length) return [];
  const out = [c.gray('✻ ' + t('考えたこと'))];
  for (const l of shown) out.push(...hanging('  ', c.faint(sanitizeEmbeds(l)), {width: ctx.cols, wrapMode: 'wrap'}));
  if (hidden) out.push(...hanging('  ', c.faint(t('… ほか {n} 行（/output で全文）', {n: hidden})), {width: ctx.cols, wrapMode: 'wrap'}));
  out.push('');
  return out;
}
