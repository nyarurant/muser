'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const W = require('../src/overnight/worktree');
const tools = require('../src/tools');

function snapshot(options) {
  const calls = [];
  function runGit(args) {
    calls.push(args);
    if (args[0] === 'status') return {ok: true, stdout: options.status ?? '?? .env\0?? ok.js\0'};
    if (args[0] === 'reset') return {ok: !options.failReset};
    if (args[0] === 'diff') return {ok: !options.failDiff, stdout: options.index ?? 'ok.js\0'};
    return {ok: true, stdout: ''};
  }
  assert.throws(() => W.commitWorktree({dir: '.', runGit}), options.error);
  assert.ok(!calls.some(args => args.includes('commit')), 'no git commit was attempted');
  return calls;
}

test('overnight git: an unstage failure, incomplete index or secret left staged prevents commit', () => {
  snapshot({failReset: true, error: /reset failed/});
  snapshot({failDiff: true, error: /diff failed/});
  snapshot({index: 'ok.js\0other/.env\0', error: /remain staged/});
  snapshot({index: 'ok.js\0other/.env', error: /unreadable paths/});
  snapshot({index: '', error: /unsaved changes/});
  snapshot({status: '?? broken\ufffd/.env\0', error: /unreadable paths/});
});

test('overnight git: a broken classifier cannot turn off path protection', t => {
  t.mock.method(tools, 'isSensitivePath', () => { throw new Error('classifier unavailable'); });
  const calls = snapshot({error: /classifier unavailable/});
  assert.deepEqual(calls.map(args => args[0]), ['status']);
});

test('overnight git: literal Unicode and bracket paths are excluded even when already staged', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muser-overnight-snapshot-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const git = (...args) => {
    const out = W.defaultRunGit(args, dir);
    assert.ok(out.ok, out.stderr);
    return out.stdout;
  };
  git('init', '-b', 'main');
  git('-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'initial');
  const sub = 'テスト [abc]';
  fs.mkdirSync(path.join(dir, sub));
  fs.writeFileSync(path.join(dir, sub, '.env'), 'placeholder\n');
  git('add', '-f', '--', ':(literal)' + sub + '/.env');
  fs.writeFileSync(path.join(dir, sub, 'ok.js'), 'ok\n');
  const snapshot = W.commitWorktree({dir});
  assert.deepEqual(snapshot, {committed: true, files: 1, sensitive: 1});
  assert.equal(git('diff', 'HEAD^', 'HEAD', '--name-only', '-z'), sub + '/ok.js\0');
  assert.equal(fs.readFileSync(path.join(dir, sub, '.env'), 'utf8'), 'placeholder\n');
  assert.equal(git('diff', '--cached', '--name-only', '-z'), '');
});

test('overnight git: a gitignored secret file keeps the worktree, unlike ordinary build output', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muser-overnight-ignore-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const git = (...args) => {
    const out = W.defaultRunGit(args, dir);
    assert.ok(out.ok, out.stderr);
    return out.stdout;
  };
  git('init', '-b', 'main');
  fs.writeFileSync(path.join(dir, '.gitignore'), '.env\nbuild/\n');
  git('add', '.gitignore');
  git('-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-m', 'initial');
  fs.mkdirSync(path.join(dir, 'build'));
  fs.writeFileSync(path.join(dir, 'build', 'generated.js'), 'generated\n');
  assert.deepEqual(W.commitWorktree({dir}), {committed: false, files: 0, sensitive: 0});
  fs.writeFileSync(path.join(dir, '.env'), 'dummy\n');
  assert.deepEqual(W.commitWorktree({dir}), {committed: false, files: 0, sensitive: 1});
  fs.writeFileSync(path.join(dir, 'ordinary.js'), 'ok\n');
  assert.deepEqual(W.commitWorktree({dir}), {committed: true, files: 1, sensitive: 1});
  assert.equal(git('diff', 'HEAD^', 'HEAD', '--name-only', '-z'), 'ordinary.js\0');
  assert.equal(fs.readFileSync(path.join(dir, '.env'), 'utf8'), 'dummy\n');
});
