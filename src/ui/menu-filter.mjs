// Type-to-filter for menus that ask for it (menu.filterable: /settings), shared by the local
// Controller, the client-mode RemoteController and both screens (view.mjs Menu, the fullscreen
// draw). The filter never changes menu.options: the server-side menu and the picks by index
// stay as they were. menu.index keeps naming an option of the WHOLE list; what is shown, the
// numbers and the arrow keys follow the visible ones.

// The words an option is found by: its label, value, group, help and the extra search words
// (o.keys, e.g. the label in the other language).
function haystack(o) {
  return [o?.label, o?.desc, o?.help, o?.group, o?.keys, typeof o?.value === 'string' ? o.value : '']
    .filter(x => typeof x === 'string' && x).join(' ').toLowerCase();
}

// Indices (into menu.options) of the options shown: all of them, or those matching every
// word of the filter.
export function menuVisible(m) {
  const opts = m?.options || [];
  const words = String(m?.filter || '').toLowerCase().split(/\s+/).filter(Boolean);
  const all = opts.map((_, i) => i);
  if (!words.length) return all;
  return all.filter(i => { const h = haystack(opts[i]); return words.every(w => h.includes(w)); });
}

// The option the cursor is on, kept on a visible one: the first visible when it is filtered out.
export function menuCursor(m, visible = menuVisible(m)) {
  if (!visible.length) return -1;
  return visible.includes(m.index) ? m.index : visible[0];
}

// The next / previous visible option (wrapping), as an index into menu.options.
export function menuStep(m, dir) {
  const v = menuVisible(m);
  if (!v.length) return m.index;
  if (m.index === -1) return dir < 0 ? v.at(-1) : v[0];
  const at = v.indexOf(menuCursor(m, v));
  return v[(at + dir + v.length) % v.length];
}

// A run of digits is one visible row number. Wait only if adding another
// digit can still name a row. -1 means invalid; short menus ignore it.
export function menuNumber(visible, digits) {
  const n = Number(digits);
  if (!Number.isSafeInteger(n) || n < 1 || n > visible.length) return {index: -1, buffer: ''};
  return {index: visible[n - 1], buffer: n * 10 <= visible.length ? String(n) : ''};
}

// A key that edits the filter of a filterable menu: the new filter text, or null when the key
// is not for the filter (digits pick by number, arrows move, Enter picks, Esc closes).
export function menuFilterKey(m, input, k = {}) {
  if (!m?.filterable) return null;
  const cur = String(m.filter || '');
  if (k.backspace || k.delete) return cur ? Array.from(cur).slice(0, -1).join('') : null;
  if (k.ctrl || k.meta || k.escape || k.return || k.tab || k.upArrow || k.downArrow || k.leftArrow || k.rightArrow) return null;
  if (typeof input !== 'string' || !input || /^[0-9]+$/.test(input)) return null;
  // Control characters (a stray escape sequence, a newline) are not typed text.
  if (/[\u0000-\u001f\u007f]/.test(input)) return null;
  if (!cur && input.trim() === '') return null; // a leading space is no search
  return cur + input;
}

// The menu with a new filter, its cursor moved onto a visible option.
export function withFilter(m, filter) {
  const next = {...m, filter};
  const c = menuCursor(next);
  return c === -1 ? next : {...next, index: c};
}

// ---- Collapsible groups (menu.collapsible: /settings, 2026-12-12, asked for: "ジャンルごとに
// 分けてあるでしょ？折りたたんどいて") ----
// The rows of such a menu are the group headings, each followed by its options when the group
// is open (menu.openGroups) or a filter is typed (every match is shown, under its heading).
// The cursor is on a heading when menu.groupCursor names a group, else on option menu.index.

export function menuRows(m) {
  const opts = m?.options || [];
  const vis = menuVisible(m);
  if (!m?.collapsible) return vis.map(i => ({kind: 'opt', i}));
  const filtering = !!String(m.filter || '').trim();
  const open = new Set(m.openGroups || []);
  const rows = [];
  let last;
  for (const i of vis) {
    const g = opts[i]?.group || '';
    if (g !== last) {
      last = g;
      const count = vis.filter(j => (opts[j]?.group || '') === g).length;
      rows.push({kind: 'group', group: g, count, open: filtering || open.has(g)});
    }
    if (filtering || open.has(g)) rows.push({kind: 'opt', i, group: g});
  }
  return rows;
}

// Where the cursor is among the rows (-1 when there are none).
export function menuRowAt(m, rows = menuRows(m)) {
  if (!rows.length) return -1;
  if (m.collapsible && m.groupCursor != null) {
    const at = rows.findIndex(r => r.kind === 'group' && r.group === m.groupCursor);
    if (at >= 0) return at;
  }
  if (m.index === -1) return -1; // an out-of-range number cleared the selection
  const at = rows.findIndex(r => r.kind === 'opt' && r.i === m.index);
  if (at >= 0) return at;
  // The option is in a closed group: the cursor shows on that group's heading.
  const g = m.options?.[m.index]?.group;
  const head = rows.findIndex(r => r.kind === 'group' && r.group === g);
  return head >= 0 ? head : 0;
}

// The menu with its cursor on row `at`.
function onRow(m, rows, at) {
  const r = rows[at];
  if (!r) return m;
  return r.kind === 'group' ? {...m, groupCursor: r.group} : {...m, index: r.i, groupCursor: null};
}

// ↑ / ↓ over the rows of a collapsible menu (wrapping).
export function menuMoveRow(m, dir) {
  const rows = menuRows(m);
  if (!rows.length) return m;
  const at = menuRowAt(m, rows);
  if (at < 0) return onRow(m, rows, dir < 0 ? rows.length - 1 : 0);
  return onRow(m, rows, (at + dir + rows.length) % rows.length);
}

// Opens / closes a group (open: true / false / undefined = toggle); the cursor stays on its heading.
export function menuToggleGroup(m, group, open) {
  const set = new Set(m.openGroups || []);
  const now = open === undefined ? !set.has(group) : open;
  if (now) set.add(group); else set.delete(group);
  return {...m, openGroups: [...set], groupCursor: group};
}

// The row under the cursor: {kind: 'group', group} or {kind: 'opt', i}, or null.
export function menuCurrentRow(m) {
  const rows = menuRows(m);
  const at = menuRowAt(m, rows);
  return at >= 0 ? rows[at] : null;
}

// A collapsible menu as it first opens: every group closed and the cursor on the first
// heading — unless it was opened AT an option (menu.expandAt: /settings coming back from a
// switch or a sub-menu), whose group is then open with the cursor on it. `memo` carries the
// groups that were open when a pick reopened the same menu.
export function initCollapsible(m, memo) {
  if (!m?.collapsible) return m;
  const opts = m.options || [];
  const open = new Set(memo?.openGroups || []);
  if (m.expandAt && opts[m.index]) {
    open.add(opts[m.index].group || '');
    return {...m, openGroups: [...open], groupCursor: null};
  }
  return {...m, openGroups: [...open], groupCursor: opts[0] ? (opts[0].group || '') : null};
}

// Typing changes what is shown; after the filter is cleared the cursor's option stays in view.
export function afterFilter(m) {
  if (!m?.collapsible) return m;
  if (String(m.filter || '').trim()) return {...m, groupCursor: null};
  const g = m.options?.[m.index]?.group;
  if (g == null || m.groupCursor != null) return m;
  const set = new Set(m.openGroups || []); set.add(g);
  return {...m, openGroups: [...set]};
}
