// The fullscreen screen (the default; /settings "fullscreen" off or MUSER_CLASSIC=1 for classic): muser draws the whole
// terminal itself instead of handing a React tree to Ink. The Controller is the same one the
// classic screen uses — state, keys, commands — only the drawing differs:
//   - the history is virtualized (history.mjs): only what is visible is laid out, per width
//   - each frame is written as a diff of lines (screen.mjs), inside a synchronized update
//   - keys, paste and the wheel come from input.mjs (Ink's own parser, so keys match)
// Entries and the live area are drawn by src/ui/fs/draw/ (renderEntry /
// renderLive hand this screen plain strings). renderLive returns {lines,
// caret}: the caret comes with the lines, from the same computation that
// drew the prompt.
import {Screen} from './screen.mjs';
import {History} from './history.mjs';
import {attachInput} from './input.mjs';
import {clickRange, highlight, rowRange, selectedText} from './select.mjs';
import {createRequire} from 'node:module';
const {copyText} = createRequire(import.meta.url)('../../clipboard.js');
const {t} = createRequire(import.meta.url)('../../i18n.js');
const {switchValue: settingsSwitch} = createRequire(import.meta.url)('../../settings.js');
import {truncateEnd, width as cellWidth, strip as stripAnsi, c as colors} from './draw/primitives.mjs';
import {HINTS, findCols, underlineCols, promptBorderButtons, jumpLabel, footerTargets, runButton} from './buttons.mjs';
import {menuHits} from './draw/live/menu.mjs';
import {panelHits} from '../panel.mjs';

import fs from 'node:fs';

const TRACE = process.env.MUSER_FS_TRACE || '';
const traceLines = []; let traceTimer = null;
function flushTrace() { clearTimeout(traceTimer); traceTimer = null; if (!traceLines.length) return; try { fs.appendFileSync(TRACE, traceLines.splice(0).join('\n') + '\n'); } catch {} }
function trace(line) { traceLines.push(Math.round(performance.now()) + 'ms ' + line); if (!traceTimer) traceTimer = setTimeout(flushTrace, 300); }

// ctrl: the Controller. renderEntry(e, W): an array of lines. renderLive(s, W):
// {lines, caret}. dim(text): the faint style. Returns {unmount(), screen,
// history} — the shape run() needs.
export function runFullscreen({ctrl, renderEntry, renderLive, dim = s => s, labels = {}, out = process.stdout, stdin = process.stdin, copy = copyText}) {
  const screen = new Screen(out), history = new History(renderEntry);
  let scheduled = null, scheduledAt = 0, scheduledWhy = '', ticker = null, tickerMs = 0, unmounted = false, last = {W: 0, H: 0, entries: []};
  // The mouse selection: anchor and head as {ref: {idx, off}, col} (conversation terms, so it
  // survives scrolling); pointer is where the dragging mouse is, resolved to a head each frame.
  let sel = null, lastRefs = [], edgeTimer = null, lastSid, bannerRow = -1;
  // Clickable buttons of the last frame ({y, x0, x1, id}, see buttons.mjs) and the one a
  // left press landed on (a click runs it when the release lands on the same button).
  let regions = [], pressed = null, lastLive = {top: 0, lines: []}, lastClick = null;
  const hitAt = (x, y) => regions.find(r => r.y === y && x >= r.x0 && x < r.x1) || null;
  // MUSER_FS_TRACE=<file>: where the time goes, from this process's start — each frame's parts,
  // keys, resizes, and any stretch the event loop was blocked (startup work, a heavy turn).
  let stallTimer = null;
  if (TRACE) {
    trace('start: screen opens ' + Math.round(performance.now()) + ' ms after the process started');
    let tick = performance.now();
    stallTimer = setInterval(() => { const now = performance.now(), late = now - tick - 50; tick = now; if (late > 80) trace('event loop blocked ' + Math.round(late) + ' ms'); }, 50);
    stallTimer.unref?.();
  }
  const width = () => Math.max(20, screen.columns - 1);

  function frame() {
    const waited = scheduledAt ? performance.now() - scheduledAt : 0, why = scheduledWhy;
    scheduled = null; scheduledAt = 0; scheduledWhy = '';
    if (unmounted) return;
    lastFrameAt = performance.now();
    const t0 = performance.now(), laidOut0 = history.rendered, bytes0 = screen.stats.bytes;
    const s = ctrl.get(), W = width(), R = screen.rows;
    // A different conversation in this window (/resume, /new, /clear gives the
    // agent a new session) starts followed at its newest output: the scroll
    // anchor names an entry of the PREVIOUS conversation by index, so without
    // this the new conversation opened held at that index, its newest output
    // off screen (master-debug #9). A controller without a session id (demo)
    // never triggers it.
    const sid = ctrl.agent?.session?.id;
    if (sid !== undefined) { if (lastSid !== undefined && sid !== lastSid) { history.reset(); pressed = null; lastClick = null; clearSelection(); } lastSid = sid; }
    let liveRes = renderLive(s, W);
    const liveCaret = Array.isArray(liveRes) ? null : liveRes.caret || null;
    let live = sel?.dragging && sel.live ? sel.live.lines.slice() : Array.isArray(liveRes) ? liveRes : liveRes.lines.slice();
    const t1 = performance.now();
    // The frame gives its rows to the live area first and to the history
    // second (wave 7): when the two do not fit, history lines are what give
    // way — never the prompt, a selection, a warning or the footer. A live
    // area taller than the whole window keeps a window of `avail` lines
    // ending at its bottom, except that the draft caret's row is always
    // inside the window, so the user never types blind (the old top cut
    // could take the caret row, and with it the IME anchor, on terminals
    // 6-12 rows tall; master-debug #4 was the first report of that shape).
    // Below 8 rows nothing fits usefully, so the top line becomes a
    // one-line notice asking for a bigger terminal, and the live window
    // and the caret get the remaining rows.
    const tiny = R < 8;
    const avail = tiny ? Math.max(1, R - 1) : R;
    let cut = 0;
    if (live.length > avail) {
      cut = live.length - avail;
      const caretRow = liveCaret && !s.approval && !s.question && !s.menu && !s.panel ? liveCaret.row : null;
      if (caretRow != null && caretRow < cut) cut = Math.max(0, caretRow - avail + (avail > 1 ? 2 : 1));
      live = live.slice(cut, cut + avail);
    }
    const H = tiny || live.length >= avail ? 0 : R - live.length;
    const {lines: hist, refs, unseen} = history.view(s.entries, W, H);
    const t2 = performance.now();
    // The scroll banner replaces the last history row. Keep its covered line
    // out of both drag previews and releases: nearestRef uses the visible row above.
    bannerRow = !history.follow && H > 0 ? H - 1 : -1;
    if (bannerRow >= 0) refs[bannerRow] = null;
    last = {W, H, entries: s.entries}; lastRefs = refs;
    if (sel?.dragging) resolveHead(refs, H);
    if (sel && !sel.live) for (let r = 0; r < H; r++) { const range = rowRange(sel, refs[r]); if (range) hist[r] = highlight(hist[r], range[0], range[1]); }
    const nextRegions = [];
    if (bannerRow >= 0) {
      const label = unseen ? (labels.unseen || '↓ new output: {n} · PgDn / Ctrl+End').replace('{n}', unseen) : (labels.scrolled || '↑ scrolled · PgDn / Ctrl+End to the bottom');
      // The band carries a [↓ 最新へ] button when it fits (jump to the newest output).
      const head = '── ' + label + ' ', jump = jumpLabel();
      const headW = cellWidth(head), jumpW = cellWidth(jump);
      if (!tiny && headW + jumpW + 3 <= W) {
        hist[H - 1] = dim(head) + colors.accent(jump) + dim(' ──');
        nextRegions.push({y: H - 1, x0: headW, x1: headW + jumpW, id: 'bottom'});
      } else hist[H - 1] = dim('── ' + label + ' ──');
    }
    // The IME composes at the terminal cursor: it goes to the caret of the prompt box.
    // The draw returns the caret with the lines (row in live-area coordinates,
    // so the cut from the top is subtracted). The window above is chosen so
    // the caret row is inside it; the bounds check here is the last guard.
    let cursor = null;
    if (liveCaret && !s.approval && !s.question && !s.menu && !s.panel && liveCaret.row >= cut && liveCaret.row < cut + live.length) {
      const y = (tiny ? 1 : 0) + H + liveCaret.row - cut;
      if (y < R) cursor = {x: liveCaret.col, y};
    }
    if (!tiny) {
      // The banner's key hints (history rows of the banner entry).
      for (let r = 0; r < H; r++) {
        if (r === bannerRow || s.entries[refs[r]?.idx]?.type !== 'banner') continue;
        const plain = stripAnsi(hist[r]);
        for (const [k, label, id] of HINTS) {
          const f = findCols(plain, ' ' + k + '  ' + t(label));
          if (!f) continue;
          nextRegions.push({y: r, x0: f.x0 + 1, x1: f.x1, id});
          hist[r] = underlineCols(hist[r], f.x0 + 1, f.x1);
        }
      }
      // The prompt box's bottom border (the first border row under the caret) and the
      // footer's mode / account / usage labels (the last two live rows).
      // An open menu's rows (draw/live/menu.mjs menuHits): a click on a genre heading opens or
      // closes it, a click on an option picks it — the whole row, between the box borders.
      if (s.menu && !s.approval && !s.question) {
        // Narrow menus put descriptions on separate, often identical lines.
        for (const hit of menuHits()) {
          const i = hit.liveRow - cut;
          if (i < 0 || i >= live.length || stripAnsi(live[i]) !== hit.plain) continue;
          nextRegions.push({y: H + i, x0: 1, x1: Math.max(2, cellWidth(hit.plain) - 1), id: hit.kind === 'group' ? 'menu-group:' + hit.group : 'menu-opt:' + hit.i});
        }
      }
      // An open panel's selectable rows (src/ui/panel.mjs panelHits): a click selects the row
      // and runs its action.
      if (s.panel && !s.menu && !s.approval && !s.question && !s.limitInput) {
        const byPlain = new Map(panelHits().map(h => [h.plain, h]));
        for (let i = 0; i < live.length; i++) {
          const hit = byPlain.get(stripAnsi(live[i]));
          if (!hit) continue;
          nextRegions.push({y: H + i, x0: 1, x1: Math.max(2, cellWidth(stripAnsi(live[i])) - 1), id: 'panel-row:' + hit.row});
        }
      }
      const promptShown = !s.approval && !s.question && !s.menu && !s.panel;
      const caretAt = liveCaret ? liveCaret.row - cut : -1;
      if (promptShown && caretAt >= 0) {
        for (let i = caretAt; i < live.length; i++) {
          if (!/^╰─*╯$/.test(stripAnsi(live[i]))) continue;
          const b = promptBorderButtons(live[i], {canSend: !!String(s.text || '').trim() || !!(s.attachments || []).length});
          if (b) { live[i] = b.line; for (const r of b.regions) nextRegions.push({...r, y: H + i}); }
          break;
        }
      }
      for (let i = Math.max(0, live.length - 2); i < live.length; i++) {
        const plain = stripAnsi(live[i]);
        // The status lane: ' <mode>   …   ● <account> · … · 週 n% · …'. The mode is at the
        // head of the row, the account right after the dot, the usage somewhere after it.
        const dot = plain.search(/[●○] /);
        for (const [label, id] of footerTargets(s)) {
          const f = id === 'mode' ? (plain.startsWith(' ' + label) ? findCols(plain, label) : null)
            : dot < 0 ? null
            : id === 'account' ? (plain.startsWith(label, dot + 2) ? findCols(plain, label, dot + 2) : null)
            : findCols(plain, label, dot + 2);
          if (!f) continue;
          nextRegions.push({y: H + i, x0: f.x0, x1: f.x1, id});
          live[i] = underlineCols(live[i], f.x0, f.x1);
        }
      }
    }
    regions = nextRegions;
    const frameLines = tiny ? [dim(truncateEnd(labels.tooSmall || t('端末が小さすぎます。広げてください'), W)), ...live] : [...hist, ...live];
    const liveTop = tiny ? 1 : H;
    lastLive = {top: liveTop, lines: frameLines.slice(liveTop, R)};
    if (sel?.live) {
      const {top, lines} = sel.live;
      for (let i = 0; i < lines.length && top + i < R; i++) {
        const row = top + i;
        if (sel.dragging || (row >= liveTop && frameLines[row] === lines[i])) {
          const range = rowRange(sel, {idx: 0, off: i});
          if (sel.dragging || range) frameLines[row] = range ? highlight(lines[i], ...range) : lines[i];
        }
      }
      if (sel.dragging) cursor = null;
    }
    screen.draw(frameLines.slice(0, R), cursor);
    // The events ring keeps this frame's cost and size (coalesced there;
    // src/ui/event-ring.js). Shapes only — no line of what was drawn.
    try { ctrl.eventRing?.recordRender({ms: performance.now() - t0, columns: screen.columns, rows: R, entries: s.entries.length}); } catch {}
    if (TRACE) trace('frame ' + screen.stats.frames + ' why=' + (why || '-') + ' wait=' + waited.toFixed(1) + ' live=' + (t1 - t0).toFixed(1) + ' hist=' + (t2 - t1).toFixed(1) + '(+' + (history.rendered - laidOut0) + ' laid out) draw=' + (performance.now() - t2).toFixed(1) + ' bytes=' + (screen.stats.bytes - bytes0) + ' size=' + screen.columns + 'x' + R + ' entries=' + s.entries.length);
    // Spinners and elapsed times move while something runs. When reduced-motion
    // is active only the 1s elapsed counter moves, so tick at 1000ms instead of 120ms.
    const moving = s.busy || s.running || s.bangRunning || (s.agents || []).some(a => a.state === 'working');
    if (moving) {
      const wantMs = settingsSwitch('motion') ? 120 : 1000;
      if (!ticker || tickerMs !== wantMs) { clearInterval(ticker); ticker = setInterval(schedule, wantMs); tickerMs = wantMs; }
    } else if (ticker) { clearInterval(ticker); ticker = null; tickerMs = 0; }
  }
  // A frame goes out on the next turn of the event loop (setImmediate), so a burst of state
  // changes in one tick still makes one frame. It used to be setTimeout(8), which Windows
  // timers stretch to ~15 ms: every key and every streamed delta was drawn a beat late.
  // Frames stay at least 16 ms apart (about 60 a second) while output streams in.
  let lastFrameAt = 0;
  function schedule(why) {
    if (scheduled || unmounted) return;
    scheduledAt = performance.now(); scheduledWhy = typeof why === 'string' ? why : 'state';
    const since = scheduledAt - lastFrameAt;
    scheduled = since >= 16 ? {immediate: setImmediate(frame)} : {timer: setTimeout(frame, 16 - since)};
  }
  const cancelScheduled = () => { if (scheduled?.immediate) clearImmediate(scheduled.immediate); if (scheduled?.timer) clearTimeout(scheduled.timer); scheduled = null; };

  const page = () => Math.max(1, last.H - 2);
  const scroll = delta => { const t = performance.now(), n = history.rendered; history.scroll(delta, last.entries, last.W, last.H); if (TRACE) trace('scroll ' + delta + ' took ' + (performance.now() - t).toFixed(1) + 'ms (+' + (history.rendered - n) + ' laid out)'); schedule('scroll'); };
  // The ref of the row at y, or the nearest row that has one: the top of a short
  // conversation is padding (refs null), and a pointer there still means the closest
  // real line. Shared by the anchor (mouse down) and the head, so a drag that starts
  // on a padding row selects from that line instead of not starting at all — the
  // head already had this rescue; the anchor did not.
  const nearestRef = (refs, y, H) => {
    let ref = refs[y];
    for (let d = 1; !ref && d < H; d++) ref = refs[y + d] || refs[y - d];
    return ref || null;
  };
  // Resolve the drag pointer to a selection head against a frame's row refs:
  // the row the pointer is over (nearest ref when it sits on a padding row),
  // the pointer's own column.
  const resolveHead = (refs, H) => {
    if (!sel?.dragging || !sel.pointer) return;
    if (sel.live) {
      const off = Math.max(0, Math.min(sel.live.lines.length - 1, sel.pointer.y - sel.live.top));
      sel.head = {ref: {idx: 0, off}, col: Math.max(0, sel.pointer.x)};
      return;
    }
    if (H <= 0) return;
    const y = Math.max(0, Math.min(H - 1, sel.pointer.y));
    const ref = nearestRef(refs, y, H);
    if (ref) sel.head = {ref, col: Math.max(0, sel.pointer.x)};
  };
  const copySelection = () => {
    if (!sel) return;
    const rows = sel.live
      ? sel.live.lines.map((line, off) => ({ref: {idx: 0, off}, line})).filter(row => rowRange(sel, row.ref))
      : history.linesBetween(last.entries, last.W, sel.anchor.ref, sel.head.ref);
    const text = selectedText(sel, rows);
    if (!text) return false;
    copy(text).then(ok => { try { ctrl.flash?.(ok ? (labels.copied || 'Copied ({n})').replace('{n}', [...text].length) : (labels.copyFailed || 'Could not copy')); } catch {} });
    return true;
  };
  const clearSelection = () => { if (!sel) return false; sel = null; clearInterval(edgeTimer); edgeTimer = null; schedule('select'); return true; };
  // While the drag rests on the top or bottom row of the history, keep scrolling that way.
  // A history drag can keep scrolling when it crosses into live rows.
  const edgeScroll = () => {
    clearInterval(edgeTimer); edgeTimer = null;
    if (!sel?.dragging || sel.live || !sel.pointer || last.H <= 0) return;
    const dir = sel.pointer.y <= 0 ? -1 : sel.pointer.y >= last.H - 1 ? 1 : 0;
    if (!dir) return;
    scroll(dir);
    edgeTimer = setInterval(() => { if (!sel?.dragging) { clearInterval(edgeTimer); edgeTimer = null; return; } scroll(dir); }, 50);
  };
  // Is a completion list open under the composer? The footer draws one exactly when one
  // of the Controller's own contexts has candidates (the same helpers its ↑↓ handling
  // consults, on both the local and the remote Controller), so the wheel agrees with
  // the arrows about when a list is there to move in.
  const completionOpen = s => {
    const text = typeof s?.text === 'string' ? s.text : '', pos = typeof s?.pos === 'number' ? s.pos : text.length;
    try { if (ctrl.dollarContext?.(text, pos)?.list?.length) return true; } catch {}
    try { if (ctrl.atContext?.(text, pos)?.list?.length) return true; } catch {}
    if (text.startsWith('/') && !text.includes(' ')) { try { if (ctrl.slashList?.(text)?.length) return true; } catch {} }
    return false;
  };
  const detach = attachInput(stdin, {
    mouse({kind, x, y, button}) {
      if (TRACE) trace('mouse ' + kind + ' ' + x + ',' + y);
      // A right click pastes, as on the classic screen: the press means nothing, the
      // RELEASE asks the Controller for the clipboard paste (its own paste() refuses on
      // the screens that take no paste). The guards mirror Controller.mouseInput, so a
      // right click over an approval / menu / limit input / question list does not even
      // start a clipboard read. A right click never starts or moves a selection.
      if (button === 'right') {
        if (kind === 'up') {
          const s = ctrl.get();
          if (!s.approval && !s.menu && !s.limitInput && !s.panel && !(s.question && s.question.mode === 'list')) {
            try { const p = ctrl.pasteFromClipboard?.(); if (p && typeof p.catch === 'function') p.catch(() => {}); } catch {}
          }
        }
        return;
      }
      if (kind === 'down') {
        clearSelection();
        const hit = hitAt(x, y);
        const live = y >= lastLive.top && y < lastLive.top + lastLive.lines.length ? lastLive : null;
        const ref = live ? {idx: 0, off: y - live.top}
          : y !== bannerRow && y < last.H ? nearestRef(lastRefs, y, last.H) : null;
        pressed = {x, y, hit, live, ref};
        if (ref && !live && !hit) sel = {anchor: {ref, col: x}, head: {ref, col: x}, pointer: {x, y}, dragging: true, moved: false};
        return schedule('select');
      }
      if (!pressed) return;
      const p = pressed;
      const distance = Math.abs(x - p.x) + Math.abs(y - p.y);
      if (!sel && p.ref && (y !== p.y || distance >= (p.hit ? 2 : 1))) {
        sel = {anchor: {ref: p.ref, col: p.x}, head: {ref: p.ref, col: p.x}, live: p.live, pointer: {x, y}, dragging: true, moved: true};
      }
      if (kind === 'drag') {
        if (sel?.dragging && distance) { sel.pointer = {x, y}; sel.moved = true; edgeScroll(); schedule('select'); }
        return;
      }
      pressed = null;
      if (sel?.dragging) {
        sel.pointer = {x, y}; resolveHead(lastRefs, last.H);
        sel.dragging = false; clearInterval(edgeTimer); edgeTimer = null;
        if (sel.moved || distance) { lastClick = null; copySelection(); return schedule('select'); }
        sel = null;
      }
      if (!p.hit && p.ref && distance === 0) {
        const line = p.live ? p.live.lines[p.ref.off] : history.linesBetween(last.entries, last.W, p.ref, p.ref)[0]?.line;
        const now = performance.now();
        const count = lastClick?.x === x && lastClick.y === y && lastClick.line === line && now - lastClick.time < 420 ? lastClick.count + 1 : 1;
        lastClick = count === 3 ? null : {x, y, line, time: now, count};
        const range = count > 1 && line != null ? clickRange(line, x, count === 3) : null;
        if (range) {
          sel = {anchor: {ref: p.ref, col: range[0]}, head: {ref: p.ref, col: range[1]}, live: p.live, dragging: false};
          copySelection();
        }
      } else lastClick = null;
      if (p.hit && distance < 2 && y === p.y && hitAt(x, y)?.id === p.hit.id) {
        try { runButton(p.hit.id, ctrl, {scrollToBottom: () => { history.toBottom(); schedule('button'); }}); } catch {}
      }
      schedule('select');
    },
    key(input, key) {
      // Idle Ctrl+C recopies selected text, but active turns always get their interrupt.
      const state = ctrl.get();
      lastClick = null;
      if (sel && !sel.dragging && key.ctrl && input.toLowerCase() === 'c' && !state.busy && !state.running && !state.bangRunning && copySelection()) return;
      if (sel && !sel.dragging) clearSelection();
      if (TRACE) trace('key ' + JSON.stringify(input.length > 8 ? input.slice(0, 8) + '…' : input) + Object.entries(key).filter(([, v]) => v === true).map(([k]) => ' ' + k).join(''));
      if (key.pageUp || key.pageDown) {
        // Both Controllers page the panel themselves when it owns the keys.
        if (state.panel && !state.approval && !state.question && !state.menu && !state.limitInput && !state.reasonFor) return ctrl.key(input, key);
        return scroll(key.pageUp ? -page() : page());
      }
      if (key.ctrl && key.end) { history.toBottom(); return schedule(); }
      if (key.ctrl && key.home) { history.toTop(last.entries); return schedule(); }
      // Writing or sending goes back to the newest output, as a chat does.
      if (!history.follow && (key.return || (input && !key.ctrl && !key.meta))) history.toBottom();
      ctrl.key(input, key);
    },
    paste(text) { history.toBottom(); ctrl.paste(text); },
    wheel(lines) {
      // While an approval, a menu or a question owns the live area, the wheel is that
      // screen's business, not the history's: scrolling the conversation behind it
      // moved a view the user was not looking at and lost their place. The event is
      // swallowed. A completion list is different — it has a selection to move — so
      // the wheel steps it, through the same key path the ↑↓ arrows take (the
      // Controller moves the highlight and re-renders).
      const s = ctrl.get();
      // Over an open menu the wheel moves its selection, as ↑↓ do.
      if ((s.menu || (s.panel && !s.limitInput)) && !s.approval && !s.question) { ctrl.key('', lines < 0 ? {upArrow: true} : {downArrow: true}); return; }
      if (s.approval || s.menu || s.question) return;
      if (completionOpen(s)) { ctrl.key('', lines < 0 ? {upArrow: true} : {downArrow: true}); return; }
      scroll(lines);
    },
  });

  // A resize redraws one screen at once. ConPTY first sends its own reflowed copy of the old
  // frame (within a millisecond), so ours lands after it; a second, delayed redraw was tried
  // and dropped: it only doubled the clears, each a chance of a black frame.
  // A resize drops any selection, finished or still dragging: the anchor/head are
  // (entry, line, cell) at the OLD width, and at the new width those lines wrap
  // differently, so the same coordinates name different text — keeping the selection
  // across the resize highlighted, and on release copied, a range the user never
  // picked. clearSelection also stops an in-flight edge scroll.
  const onResize = () => { if (TRACE) trace('resize ' + screen.columns + 'x' + screen.rows); pressed = null; lastClick = null; clearSelection(); screen.invalidate(); schedule('resize'); };

  out.on('resize', onResize);
  const unsubscribe = ctrl.subscribe(schedule);
  // console output would land in the middle of the frame: it becomes a note in the history.
  const consoleBackup = {};
  for (const name of ['log', 'info', 'warn', 'error']) {
    consoleBackup[name] = console[name];
    console[name] = (...args) => { try { ctrl.note?.(args.map(a => typeof a === 'string' ? a : (() => { try { return JSON.stringify(a); } catch { return String(a); } })()).join(' ')); } catch {} };
  }
  const restore = () => { if (screen.active) screen.leave(); };
  process.on('exit', restore);
  screen.enter();
  frame();

  return {
    screen, history,
    rerender: schedule,
    unmount() {
      if (unmounted) return;
      unmounted = true;
      cancelScheduled(); clearInterval(ticker); clearInterval(stallTimer); clearInterval(edgeTimer);
      if (TRACE) { trace('unmount'); flushTrace(); }
      try { unsubscribe?.(); } catch {}
      out.off('resize', onResize);
      try { detach(); } catch {}
      Object.assign(console, consoleBackup);
      screen.leave();
      process.off('exit', restore);
    },
    waitUntilExit() { return new Promise(() => {}); },
  };
}
