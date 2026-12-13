// The thinking still being written (Controller state thinkTail): the open paragraph that has no
// line end yet, in full, faint under the same 2-cell indent as the 'thinking-part' entries it will
// join — so a model that thinks in long paragraphs (DeepSeek) is read as it streams instead of as
// the last 80 characters on the working line. The '✻ 考えたこと' head comes first while no part
// has reached the scrollback yet (thinkHead). Over THINK_TAIL_ROWS rows only the latest rows stay,
// with one faint '…' row saying the start is above (it is in the scrollback when the line ends).
// Shared by both renderers: view.mjs Live draws these same strings, one Text each.
import {createRequire} from 'node:module';
import {c, hanging} from '../primitives.mjs';
import {sanitizeEmbeds} from '../../../sanitize.mjs';
const {t} = createRequire(import.meta.url)('../../../../i18n.js');

export const THINK_TAIL_ROWS = 12;

// maxRows: the classic view's row budget (view.mjs Live, wave 14) — the tail gives way on a short
// terminal instead of pushing the live area past it; the head goes first, then rows from the top.
export function thinkingTailLines(state, cols, maxRows = THINK_TAIL_ROWS) {
  const text = String(state?.thinkTail || '').trim();
  const cap = Math.min(THINK_TAIL_ROWS, Math.max(0, Math.floor(maxRows)));
  if (!text || !cap) return [];
  const width = Math.max(4, cols || 80);
  let rows = hanging('  ', c.faint(sanitizeEmbeds(text)), {width, wrapMode: 'wrap'});
  const head = state.thinkHead && rows.length < cap ? [c.gray('✻ ' + t('考えたこと'))] : [];
  const room = cap - head.length;
  if (rows.length > room) rows = room > 1 ? [c.faint('  …'), ...rows.slice(-(room - 1))] : rows.slice(-room);
  return [...head, ...rows];
}
