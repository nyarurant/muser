'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {width} = require('../src/tui/term');

const sessions = [
  {id: 'december-123', updated: Date.UTC(2026, 11, 31, 23, 59, 59), title: '🦊Long'},
  {id: 'january1-123', updated: Date.UTC(2026, 0, 1, 3, 4, 5), title: 'e\u0301Short'},
  {id: 'undated1-123', title: 'Missing'},
];

function fixture(t, logs = sessions.slice(0, 2), records = sessions) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'muser-list-columns-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const dir = path.join(root, 'muser');
  fs.mkdirSync(path.join(dir, 'worklog'), {recursive: true});
  fs.writeFileSync(path.join(dir, 'sessions.json'), JSON.stringify(records.map(s => ({cwd: root, turns: 1, ...s}))));
  for (const {id, updated, title} of logs) {
    const file = path.join(dir, 'worklog', id + '.jsonl');
    fs.writeFileSync(file, JSON.stringify({event: 'turn', session: id, text: title}) + '\n');
    fs.utimesSync(file, new Date(updated), new Date(updated));
  }
  return (lang, ...args) => {
    const env = {...process.env, LOCALAPPDATA: root, HOME: root, USERPROFILE: root, TZ: 'UTC',
      MUSER_LANG: lang, MUSER_CLIENT: '', MUSER_DIRECT: '', MUSER_NO_UPDATE_CHECK: '1', NO_COLOR: '1'};
    const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'muser.js'), ...args], {env, encoding: 'utf8', timeout: 30000});
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
}

function titleColumn(output, {id, title}) {
  const row = output.split(/\r?\n/).find(line => line.startsWith(id.slice(0, 8)));
  assert.ok(row?.includes(title), output);
  const prefix = row.slice(0, row.indexOf(title));
  assert.match(prefix, /  $/, row);
  return width(prefix);
}

for (const cmd of ['resume', 'log']) {
  test(cmd + ': long US timestamps leave a gap before aligned titles', t => {
    const output = fixture(t)('en', cmd);
    assert.match(output, /11:59:59\s*PM/);
    assert.equal(titleColumn(output, sessions[0]), titleColumn(output, sessions[1]));
  });
}

test('resume: the wide Japanese no-date marker takes the same column as a date', t => {
  const output = fixture(t)('ja', 'resume');
  assert.match(output, /日付なし/);
  assert.equal(titleColumn(output, sessions[0]), titleColumn(output, sessions[2]));
});

const twenty = Array.from({length: 20}, (_, i) => ({id: 'chat' + String(i).padStart(4, '0'), updated: i + 1}));

test('resume: exactly 20 usable chats need no truncation hint', t => {
  const output = fixture(t, [], [...twenty, {id: 'empty', turns: 0}, {id: 'child', parent: 'chat0000'}])('ja', 'resume');
  assert.equal(output.match(/^chat\d+/gm)?.length, 20);
  assert.doesNotMatch(output, /省略|検索語/);
});

test('resume: a capped list points to search without displacing chats for newer exec runs', t => {
  const run = fixture(t, [], [...twenty, {id: 'hidden1', origin: 'exec', updated: 21}, {id: 'hidden2', origin: 'exec', updated: 22}, {id: 'empty', turns: 0}]);
  const ja = run('ja', 'resume'), en = run('en', 'resume');
  for (const output of [ja, en]) {
    assert.deepEqual(output.match(/^chat\d+/gm), twenty.map(s => s.id).reverse());
    assert.doesNotMatch(output, /hidden[12]/);
    assert.match(output, /muser resume <ID>/);
  }
  assert.match(ja, /2 件を省略.*muser resume "検索語".*タイトル.*本文.*1 件なら再開/);
  assert.match(en, /2 hidden.*muser resume "search term".*titles.*messages.*single match/);
});

test('log --json: timestamps remain numeric and titles are unpadded', t => {
  const rows = JSON.parse(fixture(t)('en', 'log', '--json'));
  assert.deepEqual(rows.map(({id, updated, title}) => ({id, updated, title})), sessions.slice(0, 2));
});

test('log: the fallback title never cuts an emoji in half at the 80-unit limit', t => {
  const edge = 'x'.repeat(79), fits = 'x'.repeat(78) + '🦊';
  const run = fixture(t, [
    {id: 'orphan-a', updated: sessions[0].updated, title: edge + '🦊'},
    {id: 'orphan-b', updated: sessions[1].updated, title: fits + '!'},
  ]);
  const text = run('ja', 'log');
  assert.ok(text.includes(edge + '  ') && text.includes(fits + '  '), text);
  assert.deepEqual(JSON.parse(run('ja', 'log', '--json')).map(row => row.title), [edge, fits]);
});
