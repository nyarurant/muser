'use strict';
// 2026-12-12 (asked for: "/usageとかUIつけるべきよな", "他にもこういう文字列だけがあるはず"):
// slash commands that show something open a panel (src/ui/panel.mjs) in a terminal window;
// the GUI and the phone (/send without panels) keep getting lines in the chat.
const test = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');

function fakeAgent() {
  const agent = new EventEmitter();
  Object.assign(agent, {cwd: process.cwd(), mode: 'default', session: {id: 'p', turns: 0}, ctx: {readFiles: new Set()}, client: {status: 'demo'}, agentLimits: {concurrent: 4, perTurn: 0}, allowAlways: new Set(), device: {connected: true}, accountId: 'default'});
  return agent;
}

test('a panel keeps one height while the selection moves and the list scrolls', async () => {
  const {drawPanelLines, panelStep, panelFirst} = await import('../src/ui/panel.mjs');
  let p = panelFirst({title: 'T', index: -1, rows: [
    {t: 'head', text: 'A'},
    ...Array.from({length: 30}, (_, i) => ({t: 'bar', key: 'k' + i, label: 'row ' + i, pct: i * 3, detail: i % 2 ? 'short' : 'long detail '.repeat(20)})),
  ]});
  const hs = new Set();
  for (let k = 0; k < 40; k++) { hs.add(drawPanelLines(p, {W: 80, rows: 40}).lines.length); p = panelStep(p, 1); }
  assert.equal(hs.size, 1, [...hs].join(','));
});

test('text panel: the first Up moves after a page or repeated wheel steps past the end', async () => {
  const {drawPanelLines, panelStep, panelFirst} = await import('../src/ui/panel.mjs');
  const rows = Array.from({length: 20}, (_, i) => ({t: 'text', text: 'item-' + i}));
  const size = {W: 80, rows: 34};
  for (const steps of [8, 40]) {
    let p = panelFirst({title: 'Work log', rows});
    drawPanelLines(p, size);
    for (let i = 0; i < steps; i++) p = panelStep(p, 1);
    const end = drawPanelLines(p, size);
    assert.ok(end.lines.some(line => line.includes('item-19')));
    const prev = panelStep(p, -1);
    assert.equal(prev.scroll, 3, 'four rows hidden at the bottom, then one step back');
    assert.ok(drawPanelLines(prev, size).lines.some(line => line.includes('item-3')));
  }
});

test('text panel: scroll bounds follow wrapped lines and resize without changing panel data', async () => {
  const {drawPanelLines, panelStep, panelFirst} = await import('../src/ui/panel.mjs');
  const rows = [...'あいうえ'].map(ch => ({t: 'text', text: ch.repeat(20)}));
  let p = panelFirst({rows});
  drawPanelLines(p, {W: 24, rows: 13}); // three lines per row, three lines visible
  for (let i = 0; i < 20; i++) p = panelStep(p, 1);
  assert.equal(p.scroll, 9);
  const before = JSON.stringify(p);
  drawPanelLines(Object.freeze(p), {W: 60, rows: 13}); // now only one line is hidden
  assert.equal(JSON.stringify(p), before);
  assert.equal(panelStep(p, -1).scroll, 0);
  drawPanelLines(p, {W: 60, rows: 34}); // now everything fits
  assert.equal(panelStep(p, 1).scroll, 0);
});

// A /usage report has selectable bars followed by read-only grid rows.
function mixedReport() {
  return {id: 'usage', title: 'Usage', rows: Array.from({length: 24}, (_, i) => {
    const label = 'R' + i + '#';
    if (i === 1 || i === 4) return {t: 'bar', key: label, label, detail: 'Detail', pct: 25};
    return i < 7 ? {t: 'head', text: label} : {t: 'grid', cells: [label, '10', '20', '30']};
  })};
}

test('usage report: arrows and pages reach every grid row beyond the last selectable bar', async () => {
  const {drawPanelLines, panelFirst, panelStep, panelPage} = await import('../src/ui/panel.mjs');
  for (const [W, rows] of [[40, 17], [80, 24], [100, 40]]) for (const move of [panelStep, panelPage]) {
    let p = panelFirst(mixedReport());
    const seen = new Set();
    for (let i = 0; i < 26; i++) {
      const view = drawPanelLines(p, {W, rows});
      for (const m of view.lines.join('\n').matchAll(/R(\d+)#/g)) seen.add(Number(m[1]));
      for (const hit of view.hits) assert.ok(hit.plain.includes(p.rows[hit.row].key));
      p = move(p, 1);
    }
    assert.equal(seen.size, p.rows.length, W + 'x' + rows + ' ' + move.name);
    assert.equal(p.index, -1, 'no hidden selection');
    const end = panelFirst({...p, index: 1}); // refresh with the server's selection
    assert.ok(drawPanelLines(end, {W, rows}).lines.some(l => l.includes('R23#')));
    assert.equal(panelStep(end, -1).scroll, end.scroll - 1);
    for (let i = 0; i < 26 && p.index < 0; i++) p = move(p, -1);
    assert.ok(p.index === 1 || p.index === 4);
    assert.equal(p.scroll, 0);
  }
});

test('usage report: reading the tail cannot activate a hidden row, and clicking a bar resumes selection', async t => {
  const {Controller} = await import('../src/ui/controller.mjs');
  const {RemoteController} = await import('../src/ui/remote-controller.mjs');
  const {drawPanelLines, panelFirst} = await import('../src/ui/panel.mjs');
  const calls = [];
  const local = Object.assign(Object.create(Controller.prototype), {s: {}, listeners: new Set(), panelAction: a => calls.push(a)});
  const client = new RemoteController({sessionId: 'preview', client: {request: (...a) => calls.push(a)}});
  t.after(() => client.stop());
  for (const ctrl of [local, client]) {
    const panel = panelFirst(mixedReport());
    panel.index = 4;
    panel.rows[4].action = 'fixture';
    ctrl.set({panel});
    const size = {W: 80, rows: 24};
    drawPanelLines(ctrl.s.panel, size);
    ctrl.panelKey('', {pageDown: true});
    assert.equal(ctrl.s.panel.scroll, 8);
    for (const W of [40, 100]) {
      assert.ok(drawPanelLines(ctrl.s.panel, {...size, W}).lines.some(l => l.includes('R8#')));
      assert.equal(ctrl.s.panel.scroll, 8);
    }
    ctrl.panelKey('', {pageUp: true});
    assert.equal(ctrl.s.panel.index, 4);
    ctrl.panelKey('', {downArrow: true});
    const view = drawPanelLines(ctrl.s.panel, size);
    assert.equal(ctrl.s.panel.index, -1);
    assert.ok(!view.lines.some(l => l.includes('❯')));
    ctrl.panelKey('', {return: true});
    assert.deepEqual(calls, []);
    const hit = view.hits.find(h => h.row === 1);
    ctrl.panelClick(hit.row);
    assert.equal(ctrl.s.panel.index, 1);
    assert.equal(ctrl.s.panel.scroll, 0);
    assert.deepEqual(calls, []);
  }
});

test('printed lines of a command open as a panel; a one-line answer stays a note; a GUI /send keeps the lines', async t => {
  const {Controller} = await import('../src/ui/controller.mjs');
  const ctrl = new Controller({agent: fakeAgent(), museName: 'Muse', version: '0.0.0', onExit() {}});
  t.after(() => clearTimeout(ctrl.flashTimer));
  ctrl.slash('/debug mem');
  assert.ok(ctrl.get().panel, '/debug mem opens a panel');
  assert.match(ctrl.get().panel.rows.map(r => r.text || '').join('\n'), /memory/);
  ctrl.closePanel();
  const before = ctrl.get().entries.length;
  ctrl.slash('/debug nope');
  assert.equal(ctrl.get().panel, null, 'a usage hint is no panel');
  assert.equal(ctrl.get().entries.length, before + 1);
  // The GUI's /send says panels: false: the lines go to the chat as before.
  const n = ctrl.get().entries.length;
  await ctrl.submit('/debug mem', {panels: false});
  assert.equal(ctrl.get().panel, null);
  assert.equal(ctrl.get().entries.at(-1).type, 'note');
  assert.ok(ctrl.get().entries.length > n);
});

test('/usage opens at once and fills in; another account is a row that switches to it', async t => {
  const {Controller} = await import('../src/ui/controller.mjs');
  const ctrl = new Controller({agent: fakeAgent(), museName: 'Muse', version: '0.0.0', onExit() {}});
  t.after(() => clearTimeout(ctrl.flashTimer));
  ctrl.refreshPlan = async () => null;
  const done = ctrl.slash('/usage');
  assert.equal(ctrl.get().panel?.id, 'usage', 'open before the plans arrive');
  await done;
  const rows = ctrl.get().panel.rows.filter(r => r.t === 'bar' && String(r.key).startsWith('acct:'));
  assert.ok(rows.length >= 2, 'every account has a row');
  assert.ok(rows.some(r => !r.action), 'the current account has nothing to switch to');
  assert.ok(rows.some(r => /^account:/.test(r.action || '')), 'another account switches on Enter');
});

