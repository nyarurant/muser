'use strict';
// Automatic-continuation loop (2026-11-10): a task whose remaining criteria
// could not move (a command check that cannot pass, a manual check waiting
// on a restart) ended every leg 'stalled', and afterFocus started a new leg
// each time — resumeLeg reset the stall detection, so the same checkpoint
// was re-reported leg after leg until the leg cap. The fix counts legs that
// ended stalled with NO verified progress anywhere in them (Focus.stalledLegs,
// kept across automatic resumptions, reset by progress or by a real user
// message), and afterFocus parks the task once that count reaches 2.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {EventEmitter} = require('node:events');

process.env.LOCALAPPDATA = fs.mkdtempSync(path.join(os.tmpdir(), 'muser-autocont-data-'));
process.env.USERPROFILE = process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'muser-autocont-home-'));

const {Focus} = require('../src/focus');
const {Agent} = require('../src/agent');

const plan = [{text: 'Something verifiable', kind: 'inspection'}];
const unmet = [{id: 'c1', status: 'unmet', evidence: [], reason: 'not yet'}];
const readCall = {command: 'code.read', kind: 'read', params: {path: 'probe.txt'}, summary: 'probe.txt'};
const editCall = {command: 'code.edit', kind: 'edit', params: {path: 'probe.txt'}, summary: 'probe.txt'};

function tmpdir(t) { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muser-autocont-')); t.after(() => fs.rmSync(dir, {recursive: true, force: true})); return dir; }
function stubClient() {
  const c = new EventEmitter();
  c.status = 'connected'; c.ws = {readyState: 1};
  c.history = async () => ({chat_events: []});
  c.subscribe = async () => {}; c.subscribeAgent = async () => {};
  c.closeAgentSubscription = () => {}; c.cancel = async () => {}; c.disconnect = () => {};
  return c;
}
function makeAgent(t) {
  const cwd = tmpdir(t);
  const a = new Agent({client: stubClient(), auth: {saved: {}, vm: async () => ({})}, cwd, session: {id: 's1', cwd, title: '', created: 0, updated: 0, turns: 0}});
  a.subscribed = true;
  if (t) t.after(() => { try { a.close(); } catch {} });
  return a;
}
// One leg that reports the same unmet state twice and ends stalled.
function stalledLeg(f) {
  f.beginRound(); f.checkpoint(unmet);
  assert.equal(f.endRound().continue, true, 'the first unchanged round continues');
  f.beginRound(); f.checkpoint(unmet);
  assert.equal(f.endRound().status, 'stalled', 'the second unchanged round stalls');
}

test('autocontinue: stalled legs with no progress are counted across automatic resumptions, and a user message resets the count', () => {
  const f = new Focus('Task'); f.beginRound(); f.plan(plan);
  f.checkpoint(unmet); f.endRound();
  f.beginRound(); f.checkpoint(unmet);
  assert.equal(f.endRound().status, 'stalled');
  assert.equal(f.stalledLegs, 1, 'the first no-progress stalled leg counts');
  f.resumeLeg('automatic continuation', {fromUser: false});
  stalledLeg(f);
  assert.equal(f.stalledLegs, 2, 'an automatic resumption keeps the count, so the second no-progress leg reaches the give-up point');
  f.resumeLeg('user message', {fromUser: true});
  assert.equal(f.stalledLegs, 0, 'a real user message earns the task a fresh start');
});

test('autocontinue: a leg that makes progress before its quiet round does not count as a no-progress leg', () => {
  const f = new Focus('Task'); f.beginRound(); f.plan(plan);
  const proof = f.observe(editCall, {ok: true, payload: {}}); // a successful change: progress in this leg
  f.checkpoint(unmet);
  assert.equal(f.endRound().continue, true);
  f.beginRound(); f.checkpoint(unmet);
  assert.equal(f.endRound().status, 'stalled', 'the quiet second round still stalls the leg');
  assert.equal(f.stalledLegs, 0, 'but the leg made progress, so the no-progress leg count does not advance');
  assert.ok(proof, 'the edit produced evidence');
});

test('autocontinue: the count survives a serialize/restore round trip', () => {
  const f = new Focus('Task'); f.beginRound(); f.plan(plan);
  f.checkpoint(unmet); f.endRound();
  f.beginRound(); f.checkpoint(unmet); f.endRound();
  assert.equal(f.stalledLegs, 1);
  const restored = Focus.restore(f.serialize());
  assert.equal(restored.stalledLegs, 1, 'a reopened window keeps the count instead of restarting the loop');
});

test('autocontinue: afterFocus parks a task after two no-progress stalled legs instead of starting another leg', async t => {
  const a = makeAgent(t);
  let legs = 0;
  a.sendFocused = async () => { legs++; return {text: '', sources: [], usage: null, focus: {status: 'complete', goal: 'Task'}}; };
  const reply = {focus: {status: 'stalled', goal: 'Task', stalledLegs: 2}, text: 'x', usage: null};
  const out = await a.afterFocus(reply, 0);
  assert.equal(legs, 0, 'no further leg is started');
  assert.equal(out, reply, 'the reply is returned as-is: the task parks for the next user message');
});

test('autocontinue: afterFocus still retries the first no-progress stalled leg, and limit legs are unaffected', async t => {
  const a = makeAgent(t);
  let legs = 0;
  a.sendFocused = async () => { legs++; return {text: '', sources: [], usage: null, focus: {status: 'complete', goal: 'Task'}}; };
  await a.afterFocus({focus: {status: 'stalled', goal: 'Task', stalledLegs: 1}, text: 'x', usage: null}, 0);
  assert.equal(legs, 1, 'the first stalled leg gets its one automatic retry');
  legs = 0;
  await a.afterFocus({focus: {status: 'limit', goal: 'Task', stalledLegs: 5}, text: 'x', usage: null}, 0);
  assert.equal(legs, 1, 'a limit stop is a budget stop, not a no-progress stop: it still continues');
});
