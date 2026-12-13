'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const {lang, setLang} = require('../src/i18n');
const accounts = require('../src/accounts');

test('standalone proxy command help is localized and needs no account, helper or network', async t => {
  const fail = () => { throw Error('unexpected work for help'); };
  const guards = [[cp, 'spawn'], [cp, 'spawnSync'], [global, 'fetch'], [accounts, 'resolveDetailed'],
    [require('../src/browser-proxy/selection'), 'selected']].map(([obj, key]) => t.mock.method(obj, key, fail));
  const cli = require('../src/browser-proxy/cli');
  const old = lang(), exit = process.exitCode;
  t.after(() => { setLang(old, {save: false}); process.exitCode = exit; });
  const output = [], errors = [];
  for (const [stream, lines] of [[process.stdout, output], [process.stderr, errors]]) {
    const write = stream.write.bind(stream);
    t.mock.method(stream, 'write', (text, ...rest) => {
      if (typeof text !== 'string') return write(text, ...rest);
      lines.push(text);
      return true;
    });
  }
  const examples = {
    get: '<URL>', fetch: '--method', start: '--port', status: '--account', stop: '--account',
    check: '--account ID',
    run: '[--account ID] -- ',
    recover: '--account', env: '--account', sdk: '--json', account: 'use ID', accounts: '--json', use: 'ID',
  };
  for (const [language, usage] of [['ja', '使い方:'], ['en', 'Usage:']]) {
    setLang(language, {save: false});
    for (const name of ['muser proxy', 'museproxy']) for (const flag of ['-h', '--help']) {
      for (const [command, hint] of Object.entries(examples)) {
        process.exitCode = 0;
        await cli.runCli([command, flag], name);
        assert.equal(process.exitCode, 0, command);
        const text = output.pop();
        assert.ok(text.startsWith(usage + ' ' + name + ' ' + command + ' '));
        assert.ok(text.includes(hint) && text.includes(name + ' --help'));
        if (command === 'run') {
          assert.match(text, language === 'ja' ? /コマンドを実行しません/ : /does not run a command/);
          const prefix = '  ' + name + ' run ';
          const example = text.split('\n').find(line => line.startsWith(prefix));
          assert.equal(example, prefix + '--account 3 -- python script.py');
          const {parseRun} = require('../src/browser-proxy/run');
          assert.deepEqual(parseRun(example.slice(prefix.length).split(' ')),
            {flags: ['--account', '3'], command: 'python', argv: ['script.py']});
        }
        if (command === 'check') {
          assert.ok(text.includes(name + ' status'));
          assert.match(text, language === 'ja' ? /ヘルパーを起動.*外部サービス/ : /start the helper.*external service/);
        }
      }
    }
  }
  await t.test('install help and missing project separate language choices from a runnable example', async t => {
    const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muser proxy help '));
    t.after(() => fs.rmdirSync(dir));
    t.mock.method(process, 'cwd', () => dir);
    for (const language of ['ja', 'en']) {
      setLang(language, {save: false});
      for (const name of ['muser proxy', 'museproxy']) for (const flag of ['--help', '-h', 'help', null]) {
        process.exitCode = 0;
        await cli.runCli(flag ? ['install', flag] : ['install'], name);
        assert.equal(process.exitCode, flag ? 0 : 1);
        const text = (flag ? output : errors).pop();
        assert.ok(text.includes(language === 'ja' ? '対応言語:' : 'Supported languages:'));
        assert.ok(text.includes('python, node, rust, go, csharp, c, cpp'));
        assert.ok(text.split('\n').includes('  ' + name + ' install python'));
        assert.ok(!text.includes('|'));
        if (!flag) assert.ok(text.includes(name + ' run -- python script.py'));
      }
    }
  });
  await t.test('missing values point to the matching command help only when it documents that option', async () => {
    for (const [language, usage] of [['ja', '使い方:'], ['en', 'Usage:']]) {
      setLang(language, {save: false});
      for (const name of ['muser proxy', 'museproxy']) {
        for (const command of ['start', 'stop', 'status', 'recover', 'env', 'get', 'fetch']) {
          const flags = ['get', 'fetch'].includes(command) ? ['--account', '--method', '--data'] : ['--account'];
          for (const flag of flags) {
            process.exitCode = 0;
            await cli.runCli([command, '--json', flag], name);
            assert.equal(process.exitCode, 1);
            const message = errors.pop();
            assert.ok(message.includes(flag) && message.endsWith(usage + ' ' + name + ' ' + command + ' --help\n'));
            assert.equal(output.length, 0);
            process.exitCode = 0;
            await cli.runCli([command, '--help'], name);
            assert.equal(process.exitCode, 0);
            assert.ok(output.pop().includes(flag));
          }
        }
        for (const command of ['sdk', 'unknown']) {
          process.exitCode = 0;
          await cli.runCli([command, '--account'], name);
          assert.equal(process.exitCode, 1);
          assert.ok(errors.pop().endsWith(usage + ' muser --help\n'));
        }
      }
    }
  });
  assert.deepEqual(errors, []);
  assert.deepEqual(output, []);
  for (const guard of guards) assert.equal(guard.mock.callCount(), 0);
  await assert.rejects(cli.main(['unknown', '--help']), /Unknown option/);
  await assert.rejects(cli.main(['start', '-h', '--json']), /Unknown option/);
});

test('proxy help flags inside option values or after -- are still literal', async t => {
  const {parse, main} = require('../src/browser-proxy/cli');
  const {parseRun} = require('../src/browser-proxy/run');
  t.mock.method(accounts, 'resolveDetailed', id => ({status: 'found', account: {id}}));
  for (const flag of ['-h', '--help']) {
    assert.deepEqual(parseRun(['--', 'fixture', flag]), {flags: [], command: 'fixture', argv: [flag]});
    const parsed = parse(['fetch', '--account', 'fixture', '--data', flag, '--', flag]);
    assert.equal(parsed.data, flag);
    assert.deepEqual(parsed.rest, [flag]);
    // The URL is deliberately missing; the normal error must win over help.
    await assert.rejects(main(['fetch', '--account', 'fixture', '--data', flag]), {code: 'url_required'});
    await assert.rejects(main(['get', '--account', 'fixture', '--', flag]), {code: 'url_required'});
  }
});
