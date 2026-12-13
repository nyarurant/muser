'use strict';
// 2026-12-12: /settings is found by typing (src/ui/menu-filter.mjs) and says what each row
// does in a help line under the list. The filter is the window's own: the menu's options and
// the server's picks by whole-list index stay as they were.
const test = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');

function fakeAgent() {
  const agent = new EventEmitter();
  Object.assign(agent, {cwd: process.cwd(), mode: 'default', session: {id: 'preview', turns: 0}, ctx: {readFiles: new Set()}, client: {status: 'demo'}, agentLimits: {concurrent: 4, perTurn: 0}, allowAlways: new Set(), device: {connected: true}});
  return agent;
}

test('menuVisible finds rows by label, help, the other language and the key name', async () => {
  const {menuVisible, menuFilterKey} = await import('../src/ui/menu-filter.mjs');
  const m = {filterable: true, options: [
    {value: 'footerClock', label: 'フッターに時刻', help: '画面の一番下に、今の時刻を出します。', keys: 'フッターに時刻 Show the clock in the footer footer Clock'},
    {value: 'bell', label: '承認・完了時のベル', help: 'ベルを鳴らします。', keys: '承認・完了時のベル Bell bell'},
  ]};
  assert.deepEqual(menuVisible({...m, filter: 'フッター'}), [0]);
  assert.deepEqual(menuVisible({...m, filter: 'CLOCK'}), [0], 'case does not matter');
  assert.deepEqual(menuVisible({...m, filter: '鳴らします'}), [1], 'the help line is searched too');
  assert.deepEqual(menuVisible({...m, filter: 'footer clock'}), [0], 'every word must match');
  assert.deepEqual(menuVisible({...m, filter: 'zzz'}), []);
  assert.equal(menuFilterKey(m, '3', {}), null, 'digits pick by number');
  assert.equal(menuFilterKey(m, 'a', {}), 'a');
  assert.equal(menuFilterKey({...m, filter: 'ab'}, '', {backspace: true}), 'a');
  assert.equal(menuFilterKey({filterable: false, options: []}, 'a', {}), null, 'other menus are untouched');
});

test('/settings: typing filters, numbers and Enter follow the shown rows, Esc clears before it closes', async t => {
  const {Controller} = await import('../src/ui/controller.mjs');
  const ctrl = new Controller({agent: fakeAgent(), museName: 'Muse', version: '0.0.0', onExit() {}});
  t.after(() => clearTimeout(ctrl.flashTimer));
  ctrl.settingsMenu();
  assert.equal(ctrl.get().menu.filterable, true);
  for (const ch of 'フッター') ctrl.menuKey(ch, {});
  const m = ctrl.get().menu;
  assert.equal(m.filter, 'フッター');
  assert.equal(m.options[m.index].value, 'footerDevice', 'the cursor moved onto the first shown row');
  // "2" is the second SHOWN row (footerSlot), not the second setting overall.
  const before = ctrl.get().menu.options.find(o => o.value === 'footerSlot').desc;
  ctrl.menuKey('2', {});
  const after = ctrl.get().menu;
  assert.notEqual(after.options.find(o => o.value === 'footerSlot').desc, before, 'the second shown row was switched');
  assert.equal(after.filter, 'フッター', 'the reopened settings keep the filter');
  assert.equal(after.options[after.index].value, 'footerSlot');
  ctrl.menuKey('', {escape: true});
  assert.ok(ctrl.get().menu, 'the first Esc only clears the filter');
  assert.equal(ctrl.get().menu.filter, '');
  ctrl.menuKey('', {escape: true});
  assert.equal(ctrl.get().menu, null, 'the second Esc closes');
});

test('/settings rows: the value column is the value only; what the row does is its help', async t => {
  const {Controller} = await import('../src/ui/controller.mjs');
  const ctrl = new Controller({agent: fakeAgent(), museName: 'Muse', version: '0.0.0', onExit() {}});
  t.after(() => clearTimeout(ctrl.flashTimer));
  ctrl.settingsMenu();
  for (const o of ctrl.get().menu.options) {
    assert.ok(typeof o.help === 'string' && o.help.length > 5, 'help for ' + o.value);
    assert.ok(!/（保存した値|（次回起動から/.test(o.desc), 'no notes in the value column: ' + o.value + ' ' + o.desc);
  }
  assert.equal(ctrl.get().menu.options.find(o => o.value === 'focus').desc, 'オン');
});

test('client mode: a pick from a filtered menu sends the whole-list index to the server', async t => {
  const {RemoteController} = await import('../src/ui/remote-controller.mjs');
  const posts = [];
  const client = {request: async (method, path, body) => { posts.push({method, path, body}); return {status: 200, json: {}}; }, events: () => () => {}};
  const ctrl = new RemoteController({client, sessionId: 's1', version: '0.0.0'});
  t.after(() => ctrl.stop());
  ctrl.set({menu: {id: 'm1', title: '設定', filterable: true, index: 0, options: [
    {value: 'a', label: 'エージェント上限'}, {value: 'b', label: 'フッターに端末名'}, {value: 'c', label: 'フッターに時刻'},
  ]}});
  for (const ch of 'フッター') ctrl.menuKey(ch, {});
  ctrl.menuKey('2', {});
  await new Promise(r => setImmediate(r));
  const pick = posts.find(p => p.path.endsWith('/menu'));
  assert.ok(pick, 'a pick was posted');
  assert.equal(pick.body.index, 2, 'the second shown row is option 2 of the whole list');
});

// 2026-12-12 (asked for: "ジャンルごとに分けてあるでしょ？折りたたんどいて", and "マウス反応する
// ようにしてるのに ほぼ活かしてない"): /settings folds its genres, and menu rows take clicks.
test('/settings opens folded; Enter / → open a genre, ← folds it from inside', async t => {
  const {Controller} = await import('../src/ui/controller.mjs');
  const {menuRows} = await import('../src/ui/menu-filter.mjs');
  const ctrl = new Controller({agent: fakeAgent(), museName: 'Muse', version: '0.0.0', onExit() {}});
  t.after(() => clearTimeout(ctrl.flashTimer));
  ctrl.settingsMenu();
  let m = ctrl.get().menu;
  assert.ok(menuRows(m).every(r => r.kind === 'group'), 'only the genre headings show');
  assert.equal(m.groupCursor, m.options[0].group);
  ctrl.menuKey('', {return: true});
  m = ctrl.get().menu;
  assert.ok(m.openGroups.includes(m.options[0].group), 'Enter on a heading opens it');
  ctrl.menuKey('', {downArrow: true});
  m = ctrl.get().menu;
  assert.equal(m.groupCursor, null);
  assert.equal(m.options[m.index].value, 'agents', 'the cursor went into the genre');
  ctrl.menuKey('', {leftArrow: true});
  m = ctrl.get().menu;
  assert.ok(!m.openGroups.includes(m.options[0].group), '← folds it');
  assert.equal(m.groupCursor, m.options[0].group, 'the cursor is back on the heading');
  ctrl.menuKey('', {rightArrow: true});
  assert.ok(ctrl.get().menu.openGroups.includes(m.options[0].group), '→ opens it');
});

test('a click on a heading folds / unfolds it; a click on an option picks it and its genre stays open', async t => {
  const {Controller} = await import('../src/ui/controller.mjs');
  const ctrl = new Controller({agent: fakeAgent(), museName: 'Muse', version: '0.0.0', onExit() {}});
  t.after(() => clearTimeout(ctrl.flashTimer));
  ctrl.settingsMenu();
  const g = ctrl.get().menu.options.find(o => o.value === 'footerClock').group;
  ctrl.menuClick({kind: 'group', group: g});
  assert.ok(ctrl.get().menu.openGroups.includes(g));
  const i = ctrl.get().menu.options.findIndex(o => o.value === 'footerClock');
  const before = ctrl.get().menu.options[i].desc;
  ctrl.menuClick({kind: 'opt', i});
  const m = ctrl.get().menu;
  assert.notEqual(m.options[i].desc, before, 'the switch flipped');
  assert.ok(m.openGroups.includes(g), 'reopened with the genre still open');
  assert.equal(m.options[m.index].value, 'footerClock');
});

test('client mode: genres fold on this window; a re-sent menu keeps them; a heading is never sent to the server', async t => {
  const {RemoteController} = await import('../src/ui/remote-controller.mjs');
  const posts = [];
  const client = {request: async (method, path, body) => { posts.push({method, path, body}); return {status: 200, json: {}}; }, events: () => () => {}};
  const ctrl = new RemoteController({client, sessionId: 's1', version: '0.0.0'});
  t.after(() => ctrl.stop());
  const menu = {id: 'm1', title: '設定', filterable: true, collapsible: true, index: 0, options: [
    {value: 'a', label: 'エージェント上限', group: '作業'}, {value: 'b', label: 'フッターに端末名', group: '表示'}, {value: 'c', label: 'フッターに時刻', group: '表示'},
  ]};
  ctrl.applySnapshot({menu});
  assert.equal(ctrl.get().menu.groupCursor, '作業', 'opens folded, on the first heading');
  ctrl.menuKey('', {downArrow: true});
  ctrl.menuKey('', {return: true});
  assert.deepEqual(ctrl.get().menu.openGroups, ['表示']);
  ctrl.applySnapshot({menu: {...menu}});
  assert.deepEqual(ctrl.get().menu.openGroups, ['表示'], 'the same menu re-sent keeps what is open');
  await new Promise(r => setImmediate(r));
  assert.equal(posts.filter(p => p.path.endsWith('/menu')).length, 0, 'opening a genre is not a pick');
  ctrl.menuClick({kind: 'opt', i: 2});
  await new Promise(r => setImmediate(r));
  assert.equal(posts.find(p => p.path.endsWith('/menu'))?.body.index, 2);
});

// Use the same visible numbers for both controllers, with no real resume or request.
async function numberedMenus(t) {
  const {Controller} = await import('../src/ui/controller.mjs');
  const {RemoteController} = await import('../src/ui/remote-controller.mjs');
  const local = Object.assign(Object.create(Controller.prototype), {s: {text: ''}, listeners: new Set()});
  const remote = new RemoteController({sessionId: 'demo', client: {}});
  t.after(() => { clearTimeout(local.menuTimer); remote.stop(); });
  const options = Array.from({length: 125}, (_, i) => ({value: i, label: 'Chat ' + (i + 1)}));
  return [local, remote].map(ctrl => {
    const picks = [];
    const open = (extra = {}) => {
      picks.length = 0;
      const menu = {title: 'Chats', options, index: 0, ...extra};
      if (ctrl === local) ctrl.openMenu({...menu, pick: value => picks.push(value)});
      else ctrl.applySnapshot({menu: {id: 'demo', ...menu}});
    };
    if (ctrl === remote) ctrl.postChecked = (_, body) => picks.push(body.index);
    return {ctrl, picks, open};
  });
}

test('menu numbers: 100 and 125 work as individual or batched keys, shorter prefixes wait or confirm', async t => {
  const both = await numberedMenus(t);
  t.mock.timers.enable({apis: ['setTimeout']});
  for (const {ctrl, picks, open} of both) {
    for (const parts of [['1', '0', '0'], ['100'], ['1', '25'], ['125'], ['9', '9']]) {
      open();
      for (const part of parts) ctrl.key(part, {});
      t.mock.timers.tick(401);
      assert.deepEqual(picks, [Number(parts.join('')) - 1]);
      assert.equal(ctrl.s.text, '');
    }
    for (const n of [1, 10, 12]) {
      open({index: 6});
      ctrl.key(String(n), {});
      t.mock.timers.tick(399);
      assert.deepEqual(picks, []);
      assert.equal(ctrl.s.menu.index, n - 1);
      if (n === 10) ctrl.key('', {return: true});
      else t.mock.timers.tick(1);
      assert.deepEqual(picks, [n - 1]);
      t.mock.timers.tick(401);
      assert.equal(picks.length, 1);
    }
  }
});

test('menu numbers: a stray digit keeps the selection below 100 visible rows, even after filtering', async t => {
  const both = await numberedMenus(t);
  const options = Array.from({length: 125}, (_, i) => ({value: i, label: i < 99 ? 'seen' : 'other'}));
  for (const {ctrl, picks, open} of both) {
    open({options: options.slice(0, 1)});
    ctrl.key('5', {});
    ctrl.key('', {return: true});
    assert.deepEqual(picks, [0]);
    open({options, filterable: true});
    ctrl.key('seen', {});
    ctrl.key('', {downArrow: true});
    ctrl.key('0', {});
    ctrl.key('', {return: true});
    assert.deepEqual(picks, [1]);
    open({options: options.slice(0, 100)});
    ctrl.key('0', {});
    ctrl.key('', {return: true});
    assert.deepEqual(picks, []);
  }
});

test('menu numbers: invalid input clears the highlight, never picks a suffix, and permits a retry', async t => {
  const both = await numberedMenus(t);
  const {menuCurrentRow} = await import('../src/ui/menu-filter.mjs');
  t.mock.timers.enable({apis: ['setTimeout']});
  for (const {ctrl, picks, open} of both) {
    for (const parts of [['1', '2', '6'], ['126'], ['1250'], ['9'.repeat(400)]]) {
      open();
      for (const part of parts) ctrl.key(part, {});
      assert.ok(ctrl.s.menu);
      assert.equal(menuCurrentRow(ctrl.s.menu), null);
      ctrl.key('', {return: true});
      t.mock.timers.tick(401);
      assert.deepEqual(picks, []);
      ctrl.key('125', {});
      assert.deepEqual(picks, [124]);
    }
    open();
    ctrl.key('126', {});
    ctrl.key('', {upArrow: true});
    ctrl.key('', {return: true});
    assert.deepEqual(picks, [124]);
  }
});

test('menu numbers: use shown rows and cancel a pending prefix on replacement or a click', async t => {
  const both = await numberedMenus(t);
  t.mock.timers.enable({apis: ['setTimeout']});
  const options = Array.from({length: 250}, (_, i) => ({value: i, label: i % 2 ? 'visible' : 'other', group: 'Chats'}));
  for (const {ctrl, picks, open} of both) {
    open({options, filterable: true, collapsible: true});
    ctrl.key('visible', {});
    ctrl.key('100', {});
    assert.deepEqual(picks, [199]);
    open({id: 'first'});
    ctrl.key('10', {});
    open({id: 'second'});
    t.mock.timers.tick(401);
    assert.deepEqual(picks, []);
    ctrl.key('10', {});
    ctrl.menuClick({kind: 'opt', i: 4});
    t.mock.timers.tick(401);
    assert.deepEqual(picks, [4]);
  }
});

test('client /help: Enter on a search result fills this window, without submitting the command', async t => {
  const {Controller} = await import('../src/ui/controller.mjs');
  const {RemoteController} = await import('../src/ui/remote-controller.mjs');
  const {GuiServer} = require('../src/gui-server.js');
  // Exercise the real menu snapshot and pick, without starting a server or a turn.
  const controller = Object.assign(Object.create(Controller.prototype), {s: {text: '', pos: 0}, listeners: new Set()});
  const entry = {controller, agent: {}};
  const host = Object.assign(Object.create(GuiServer.prototype), {
    menuIdOf: () => 'm1', sessionChangesSeqOf: () => 0, json: (_, status, json) => ({status, json}),
  });
  const posts = [];
  const ctrl = new RemoteController({sessionId: 's1', client: {request(method, path, body) {
    posts.push({method, path, body});
    return host.menuPick(entry, body);
  }}});
  t.after(() => ctrl.stop());
  controller.helpMenu();
  const menu = host.snapshot(entry, false).menu;
  const index = menu.options.findIndex(o => o.value === '/resume');
  ctrl.applySnapshot({menu});
  ctrl.key('resume', {});
  assert.equal(ctrl.get().menu.index, index);
  await ctrl.key('', {return: true});
  ctrl.applySnapshot({menu: host.snapshot(entry, false).menu});
  assert.equal(ctrl.get().menu, null);
  assert.equal(ctrl.get().text, '/resume ');
  assert.equal(ctrl.get().pos, ctrl.get().text.length);
  assert.deepEqual(posts, [{method: 'POST', path: ctrl.base() + '/menu', body: {menuId: 'm1', index}}]);
});

test('client /help: a late or refused pick cannot replace a draft or fill a different screen', async t => {
  const {RemoteController} = await import('../src/ui/remote-controller.mjs');
  const pending = [];
  const ctrl = new RemoteController({sessionId: 's1', client: {request: () => new Promise(done => pending.push(done))}});
  t.after(() => ctrl.stop());
  const menu = {title: 'Help', filterable: true, collapsible: true, options: [
    {value: '/resume', label: '/resume', keys: 'resume', group: 'Chat'},
  ]};
  const pick = id => {
    ctrl.applySnapshot({menu: {...menu, id}});
    if (!ctrl.get().menu.filter) ctrl.key('resume', {});
    return ctrl.menuClick({kind: 'opt', i: 0});
  };
  const ok = {status: 200, json: {ok: true, index: 0}};
  for (const when of ['before', 'during', 'cleared', 'panel', 'refused', 'wrong index']) {
    ctrl.setText(when === 'before' ? 'draft' : '');
    const result = pick(when);
    if (when === 'during' || when === 'cleared') ctrl.key('new', {});
    if (when === 'cleared') ctrl.setText('');
    if (when === 'panel') ctrl.set({panel: {id: 'other'}});
    pending.shift()(when === 'refused' ? {status: 409} : when === 'wrong index' ? {status: 200, json: {ok: true, index: 1}} : ok);
    await result;
    assert.equal(ctrl.get().text, when === 'before' ? 'draft' : when === 'during' ? 'new' : '', when);
    ctrl.set({panel: null});
  }
  const first = pick('first'), second = pick('second');
  pending.shift()(ok);
  await first;
  assert.equal(ctrl.get().text, '', 'the first click no longer owns the composer');
  pending.shift()(ok);
  await second;
  assert.equal(ctrl.get().text, '/resume ');
});

test('fullscreen search: keep the title, query and highlighted result visible at ordinary terminal heights', async () => {
  const {drawMenu, menuHits} = await import('../src/ui/fs/draw/live/menu.mjs');
  const {strip} = await import('../src/ui/fs/draw/primitives.mjs');
  const options = Array.from({length: 28}, (_, i) => ({label: 'item-' + i, value: i, group: i < 13 ? 'A' : 'B', desc: 'sample'}));
  for (const [W, rows] of [[40, 24], [80, 20], [40, 19], [40, 20], [40, 21], [80, 40]]) {
    for (const index of [0, 16, 27]) {
      const menu = {title: 'Search menu', filterable: true, collapsible: true, filter: 'item', index, options};
      const lines = drawMenu({menu}, {W, rows}).map(strip);
      assert.ok(lines.length <= rows, W + 'x' + rows);
      assert.ok(lines.some(l => l.includes('Search menu')));
      assert.ok(lines.some(l => l.includes('検索: item')));
      const selected = lines.findIndex(l => l.includes('❯'));
      assert.ok(lines[selected]?.includes('item-' + index));
      assert.equal(menuHits().find(h => h.liveRow === selected)?.i, index);
      for (const h of menuHits()) assert.equal(lines[h.liveRow], h.plain);
    }
  }
});

test('fullscreen search: trim empty padding, not the query or no-match feedback', async () => {
  const {drawMenu, menuHits} = await import('../src/ui/fs/draw/live/menu.mjs');
  const {strip} = await import('../src/ui/fs/draw/primitives.mjs');
  const menu = {title: 'Search menu', filterable: true, filter: 'zz', index: 0, options: [{label: 'item'}]};
  for (const rows of [8, 10, 19, 20, 24]) {
    const visible = drawMenu({menu}, {W: 40, rows}).slice(-rows).map(strip).join('\n');
    assert.match(visible, /Search menu/);
    assert.match(visible, /検索: zz/);
    assert.match(visible, /合う項目はありません/);
    assert.deepEqual(menuHits(), []);
  }
});

test('fullscreen: every row on screen is clickable, matched by its plain text', async () => {
  const {drawMenu, menuHits} = await import('../src/ui/fs/draw/live/menu.mjs');
  const {strip} = await import('../src/ui/fs/draw/primitives.mjs');
  const m = {title: '設定', filterable: true, collapsible: true, index: 0, openGroups: ['表示'], groupCursor: '作業', options: [
    {value: 'a', label: 'エージェント上限', group: '作業', desc: '4'}, {value: 'b', label: 'フッターに端末名', group: '表示', desc: 'オン'}, {value: 'c', label: 'フッターに時刻', group: '表示', desc: 'オフ'},
  ]};
  const out = drawMenu({menu: m}, {W: 80, rows: 40}).map(l => strip(l));
  const hits = menuHits();
  assert.deepEqual(hits.map(h => h.kind + ':' + (h.group ?? h.i)), ['group:作業', 'group:表示', 'opt:1', 'opt:2']);
  for (const h of hits) assert.ok(out.includes(h.plain), 'the hit is a drawn line: ' + h.plain);
});

// 2026-12-12 (asked for: "UIの位置が固定じゃないものがかなりあるはず"): a menu and a question keep
// one height while the cursor moves — descriptions are one line, the selected one is shown
// whole under the list in a room as tall as the longest.
test('a menu with long descriptions and a question with previews keep one height while the cursor moves', async () => {
  const {drawMenu} = await import('../src/ui/fs/draw/live/menu.mjs');
  const {drawQuestion} = await import('../src/ui/fs/draw/live/question.mjs');
  const options = [{label: '短い', desc: '短い'}, {label: '長い', desc: 'とても長い説明です。'.repeat(10)}, {label: '中', desc: '中くらいの説明です。'.repeat(3)}];
  for (const W of [100, 60, 44]) {
    const hs = new Set(options.map((_, index) => drawMenu({menu: {title: 'メニュー', options, index}}, {W, rows: 40}).length));
    assert.equal(hs.size, 1, 'menu at W=' + W + ': ' + [...hs]);
  }
  const many = Array.from({length: 20}, (_, i) => ({label: '項目' + i}));
  const hs = new Set(many.map((_, index) => drawMenu({menu: {title: '一覧', options: many, index}}, {W: 80, rows: 40}).length));
  assert.equal(hs.size, 1, 'a scrolling list keeps its scroll-mark lines');
  const q = {tab: 0, mode: 'list', questions: [{question: 'どれ？', options: [
    {label: 'A', description: '短い'}, {label: 'B', description: '長い説明。'.repeat(15)}, {label: 'C', preview: 'a\nb\nc\nd'},
  ]}], answers: {}, picked: {}, checked: {}, custom: {}};
  for (const W of [100, 50]) {
    const qh = new Set([0, 1, 2, 3, 4].map(index => drawQuestion({question: {...q, index}}, {W, rows: 40}).length));
    assert.equal(qh.size, 1, 'question at W=' + W + ': ' + [...qh]);
  }
});
