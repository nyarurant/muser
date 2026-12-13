'use strict';
// Preview the install plan without ever invoking a package manager.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

test('proxy sdk shows the same commands that install would run', async t => {
  const calls = [];
  t.mock.method(cp, 'spawnSync', line => { calls.push(line); return {status: 0}; });
  t.mock.method(cp, 'spawn', () => { throw Error('unexpected helper'); });
  t.mock.method(global, 'fetch', () => { throw Error('unexpected HTTP'); });
  t.mock.method(require('../src/accounts'), 'resolveDetailed', id => ({status: 'found', account: {id}}));
  t.mock.method(require('../src/browser-proxy/selection'), 'selected', () => 'fixture');
  // Reload after mocking spawnSync even when another test already imported the CLI.
  const filename = require.resolve('../src/browser-proxy/cli'), cached = require.cache[filename];
  delete require.cache[filename];
  t.after(() => {
    delete require.cache[filename];
    if (cached) require.cache[filename] = cached;
  });
  const {main} = require(filename);
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'muser sdk project '));
  const cwd = process.cwd(), previous = process.env.VIRTUAL_ENV;
  t.after(() => {
    process.chdir(cwd);
    if (previous === undefined) delete process.env.VIRTUAL_ENV;
    else process.env.VIRTUAL_ENV = previous;
    fs.rmdirSync(project);
  });
  process.chdir(project);

  async function capture(args) {
    let output = '';
    const write = process.stdout.write.bind(process.stdout);
    const mock = t.mock.method(process.stdout, 'write', (text, ...rest) => {
      if (typeof text !== 'string') return write(text, ...rest);
      output += text;
      return true;
    });
    try { await main(args); return output; }
    finally { mock.mock.restore(); }
  }

  await t.test('PowerShell Python preview uses literal paths only for a Windows virtual environment', async () => {
    const {lang, setLang} = require('../src/i18n'), old = lang();
    try {
      delete process.env.VIRTUAL_ENV;
      assert.doesNotMatch(await capture(['sdk']), /^PowerShell で仮想環境|^To add the Python SDK|^  & /m);
      const venv = path.join(project, "Sam's $work & Yui’s Desk");
      process.env.VIRTUAL_ENV = venv;
      const raw = await capture(['sdk', '--json']);
      const {root, install} = JSON.parse(raw);
      const literal = file => "'" + file.replaceAll("'", "''").replaceAll('’', '’’') + "'";
      const expected = '& ' + literal(path.join(venv, 'Scripts', 'python.exe')) +
        ' -m pip install ' + literal(path.join(root, 'python'));
      for (const language of ['ja', 'en']) {
        setLang(language, {save: false});
        const text = await capture(['sdk']);
        assert.ok(text.includes(install.python));
        assert.equal(await capture(['sdk', '--json']), raw);
        if (process.platform === 'win32') {
          assert.ok(text.includes(language === 'en' ? 'Python SDK to the virtual environment' : 'PowerShell で仮想環境'));
          assert.ok(text.split('\n').includes('  ' + expected));
        } else assert.doesNotMatch(text, /PowerShell/);
      }
      assert.equal(calls.length, 0);
    } finally { setLang(old, {save: false}); }
  });

  await t.test('PowerShell Go preview quotes complete flags and leaves the cmd preview intact', async () => {
    const {lang, setLang} = require('../src/i18n'), old = lang();
    try {
      delete process.env.VIRTUAL_ENV;
      const raw = await capture(['sdk', '--json']);
      const {root, install} = JSON.parse(raw);
      const name = fs.readFileSync(path.join(root, 'go', 'go.mod'), 'utf8').match(/^module (\S+)/m)[1];
      const first = '-require=' + name + '@v0.0.0', second = '-replace=' + name + '=';
      const dir = path.join(root, 'go').replaceAll('\\', '/');
      assert.equal(install.go, 'go mod edit ' + first + ' ' + second + '"' + dir + '"');
      const expected = "  go mod edit '" + first + "' '" + second + dir.replace(/['\u2018-\u201b]/g, c => c + c) + "'";
      for (const language of ['ja', 'en']) {
        setLang(language, {save: false});
        const text = await capture(['sdk']);
        assert.ok(text.includes(install.go));
        assert.equal(await capture(['sdk', '--json']), raw);
        if (process.platform === 'win32') {
          assert.ok(text.includes(language === 'ja' ? 'PowerShell で Go SDK' : 'Go SDK in PowerShell'));
          assert.ok(text.split('\n').includes(expected));
        } else assert.doesNotMatch(text, /PowerShell/);
      }
      assert.equal(calls.length, 0);
    } finally { setLang(old, {save: false}); }
  });

  for (const active of [false, true]) {
    await t.test(active ? 'virtual environment with spaces' : 'default interpreter', async () => {
      const venv = path.join(project, 'virtual env');
      if (active) process.env.VIRTUAL_ENV = venv;
      else delete process.env.VIRTUAL_ENV;
      calls.length = 0;
      const preview = JSON.parse(await capture(['sdk', '--json']));
      const text = await capture(['sdk']);
      assert.equal(calls.length, 0);
      assert.equal(cp.spawn.mock.callCount(), 0);
      assert.equal(global.fetch.mock.callCount(), 0);
      const {root, install} = preview;
      const tools = ['python', 'node', 'rust', 'go', 'csharp'];
      assert.deepEqual(Object.keys(preview), ['root', 'install']);
      assert.deepEqual(Object.keys(install), [...tools, 'c', 'cpp']);
      const plan = await capture(['install', ...tools, 'c', 'cpp']);
      assert.deepEqual(calls, tools.map(lang => install[lang]));
      const py = active ? '"' + path.join(venv, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python') + '"' : 'python';
      assert.equal(install.python, py + ' -m pip install "' + path.join(root, 'python') + '"');
      assert.equal(install.node, 'npm install --no-audit --no-fund "' + path.join(root, 'node') + '"');
      for (const line of calls) assert.ok(plan.includes('> ' + line + '\n'));
      for (const [lang, header] of [['c', 'museproxy.h'], ['cpp', 'museproxy.hpp']]) {
        const include = '#include "' + path.join(root, lang, header).replaceAll('\\', '/') + '"';
        assert.equal(install[lang], include + '  (after <curl/curl.h>)');
        assert.ok(plan.includes(include));
      }
      for (const line of Object.values(install)) assert.ok(text.includes(line));
    });
  }
});
