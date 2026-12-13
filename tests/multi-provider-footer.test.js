'use strict';
// /model: on a local model the footer lane shows "<provider>の<model>" and its context use in
// place of the account and weekly plan — the classic (Ink) footer and the fullscreen redraw
// alike, cell by cell (the parity harness of tests/fs-parity-b6.test.js).
// Env first, before any import of ink / view.mjs / term.js (as in fs-parity-b6).
process.env.MUSER_LANG = 'ja';
process.env.MUSER_SGR = '1';
process.env.COLORTERM = 'truecolor';
process.env.FORCE_COLOR = '3';
delete process.env.NO_COLOR;

const {test, before, after} = require('node:test');
const assert = require('node:assert');
const {pathToFileURL} = require('node:url');
const React = require('react');
const h = React.createElement;
const {switchValue} = require('../src/settings.js');

const FIXED = 1700000000000;
const origNow = Date.now;
let parity, Live, drawFooter, P;
before(async () => {
  Date.now = () => FIXED;
  parity = await import('./helpers/parity.mjs');
  await import(pathToFileURL(require.resolve('ink')).href);
  ({Live} = await import('../src/ui/view.mjs'));
  ({drawFooter} = await import('../src/ui/fs/draw/live/footer.mjs'));
  P = await import('../src/ui/fs/draw/primitives.mjs');
});
after(() => { Date.now = origNow; });

const ctrl = {
  previewRow: () => null, museName: 'Muse', version: '1.0.0',
  dollarContext: () => null, dollarIndex: () => 0, slashIndex: () => 0, atIndex: () => 0, set: () => {},
  agent: {cwd: process.cwd(), session: {turns: 0}, client: {status: 'connected'}, constructor: {DEVICE: 'test CLI (muser)'}},
};
const ctxFor = W => parity.baseCtx(W, {now: FIXED, codeWrap: switchValue('codeWrap'), ctrl});
const plain = lines => lines.map(l => P.plainOf(P.cellsOf(l)));
function footerSlice(lines) {
  const pl = plain(lines);
  let bot = -1;
  for (let i = 0; i < pl.length; i++) if (pl[i].startsWith('╰')) bot = i;
  return lines.slice(bot + 1);
}
const base = {text: '', pos: 0, mode: 'default', deviceOk: true, account: {label: 'main'}, plan: {percentUsed: 61}};
const local = {...base, provider: {id: 'runpod', label: 'RunPodのcoder-next', limit: 262144}, context: {used: 31000, limit: 262144, estimated: false}};

test('footer on a local model: model name and context use replace the account and weekly plan (both renderers agree)', () => {
  const used = parity.checkParity({name: 'footer: local model', react: W => footerSlice(parity.reactLines(h(Live, {s: local, ctrl, W}), W)), draw: W => drawFooter(local, ctxFor(W))});
  assert.equal(used.length, 0);
  const text = plain(drawFooter(local, ctxFor(120))).join('\n');
  assert.match(text, /RunPodのcoder-next/);
  if (switchValue('footerUsage')) assert.match(text, /ctx 12%（31K\/262K）/);
  assert.doesNotMatch(text, /main|週 61%/);
});

test('footer on Muse is unchanged: account and weekly plan', () => {
  const used = parity.checkParity({name: 'footer: muse', react: W => footerSlice(parity.reactLines(h(Live, {s: base, ctrl, W}), W)), draw: W => drawFooter(base, ctxFor(W))});
  assert.equal(used.length, 0);
  const text = plain(drawFooter(base, ctxFor(120))).join('\n');
  assert.match(text, /main/);
  if (switchValue('footerUsage')) assert.match(text, /週 61%/);
});
