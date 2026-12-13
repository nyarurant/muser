'use strict';
// 2026-12-12 (session 04feb122): two criteria proven by ordinary command runs took turns
// expiring each other's evidence for 384 checkpoint refusals. From the second such refusal
// the wording must tell Muse to re-check all of them in one run and checkpoint at once.
const test = require('node:test');
const assert = require('node:assert/strict');
const {Focus} = require('../src/focus');

const run = cmd => ({command: 'system.run', kind: 'exec', params: {command: cmd}, summary: cmd});
const read = p => ({command: 'code.read', kind: 'read', params: {path: p}, summary: p});
const ok0 = {ok: true, payload: {exit_code: 0}};
const insp = text => ({text, kind: 'inspection'});
const met = (id, evidence) => ({id, status: 'met', evidence, reason: 'ok'});

test('alternating re-checks: the second out-of-date refusal names every met criterion and the one-run way out', () => {
  const f = new Focus('t'); f.beginRound(); f.plan([insp('a works'), insp('b works')]);
  const e1 = f.observe(run('python a.py'), ok0);
  const e2 = f.observe(run('python b.py'), ok0);
  assert.throws(() => f.checkpoint([met('c1', [e1]), met('c2', [e2])]), /out of date/); // first refusal
  // Muse re-runs only the named check, as in the log: c1 now fresh, c2 stale.
  const e3 = f.observe(run('python a.py'), ok0);
  let err = null;
  try { f.checkpoint([met('c1', [e3]), met('c2', [e2])]); } catch (e) { err = e; }
  assert.ok(err, 'second checkpoint is refused');
  assert.match(err.message, /c2 needs .* is out of date/);
  assert.match(err.message, /refusal 2 in a row/);
  assert.match(err.message, /Re-check c1, c2 together now/);
  assert.match(err.message, /ONE system\.run/);
});

test('the first out-of-date refusal keeps the plain wording', () => {
  const f = new Focus('t'); f.beginRound(); f.plan([insp('a works'), insp('b works')]);
  const e1 = f.observe(run('python a.py'), ok0), e2 = f.observe(run('python b.py'), ok0);
  assert.throws(() => f.checkpoint([met('c1', [e1]), met('c2', [e2])]), e => /out of date/.test(e.message) && !/in a row/.test(e.message));
});

test('following the hint closes the task; an accepted checkpoint resets the count', () => {
  const f = new Focus('t'); f.beginRound(); f.plan([insp('a works'), insp('b works')]);
  const e1 = f.observe(run('python a.py'), ok0), e2 = f.observe(run('python b.py'), ok0);
  for (let i = 0; i < 2; i++) assert.throws(() => f.checkpoint([met('c1', [e1]), met('c2', [e2])]), /out of date/);
  // One chained run, then a read, then checkpoint with nothing in between.
  const both = f.observe(run('python a.py; python b.py'), ok0);
  const src = f.observe(read('b.py'), {ok: true});
  f.checkpoint([met('c1', [both]), met('c2', [both, src])]);
  assert.ok(f.criteria.every(c => c.status === 'met'));
  // A later stale refusal starts counting from one again.
  f.observe(run('python c.py'), ok0);
  assert.throws(() => f.checkpoint([met('c1', [both]), met('c2', [both, src])]), e => /out of date/.test(e.message) && !/in a row/.test(e.message));
});

test('an unknown evidence ID is not an out-of-date refusal and adds no hint', () => {
  const f = new Focus('t'); f.beginRound(); f.plan([insp('a works')]);
  for (let i = 0; i < 3; i++) assert.throws(() => f.checkpoint([met('c1', ['e999'])]), e => /not a known evidence ID/.test(e.message) && !/in a row/.test(e.message));
});
