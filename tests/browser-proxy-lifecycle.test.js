'use strict';
// No real daemon, accounts, network, or browser. Drive the same start() used by
// the CLI with a synthetic helper and a clock that exposes leaked polling.
const test = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {setImmediate: flush} = require('node:timers/promises');
const server = require('../src/browser-proxy/server');
const accounts = require('../src/accounts');
const cp = require('node:child_process');

function fixture(t, {running = true, onFetch, spawnError, stateAfterSpawn = false, otherPorts = {}} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muser-proxy-lifecycle-'));
  const output = [], stdout = [];
  const child = Object.assign(new EventEmitter(), {exitCode: null, signalCode: null, unref() {}});
  t.mock.timers.enable({apis: ['setTimeout', 'Date']});
  t.mock.method(process.stderr, 'write', text => { output.push(text); return true; });
  t.mock.method(server, 'stateDir', () => dir);
  t.mock.method(server, 'readState', id => {
    if (id in otherPorts) return {proxy: 'http://127.0.0.1:' + otherPorts[id], token: 'fixture'};
    return running ? {proxy: 'http://127.0.0.1:1', token: 'fixture'} : null;
  });
  t.mock.method(accounts, 'list', () => Object.keys(otherPorts).map(id => ({id})));
  t.mock.method(accounts, 'resolveDetailed', id => ({status: 'found', account: {id}}));
  t.mock.method(cp, 'spawn', () => {
    if (spawnError) throw spawnError;
    if (stateAfterSpawn) running = true;
    return child;
  });
  t.mock.method(global, 'fetch', async (url, options) => {
    const route = new URL(url).pathname.split('/').pop();
    const reply = await onFetch(route, options.signal, options.headers['X-Muser-Account']);
    if (reply instanceof Response) return reply;
    return {ok: !reply.error, json: async () => reply};
  });
  const filename = require.resolve('../src/browser-proxy/cli');
  const prior = require.cache[filename];
  delete require.cache[filename];
  const cli = require(filename);
  const exitCode = process.exitCode;
  t.after(() => {
    process.exitCode = exitCode;
    delete require.cache[filename];
    if (prior) require.cache[filename] = prior;
    fs.rmSync(dir, {recursive: true, force: true});
  });
  const command = async (action, json = true) => {
    // The test runner may flush binary reports while the CLI awaits status.
    const forward = process.stdout.write.bind(process.stdout);
    const write = t.mock.method(process.stdout, 'write', (text, ...args) => {
      if (typeof text !== 'string') return forward(text, ...args);
      stdout.push(text);
      return true;
    });
    const args = Array.isArray(action) ? action : [action];
    try { await cli.main([...args, '--account', 'fixture', ...(json ? ['--json'] : [])]); }
    finally { write.mock.restore(); }
  };
  return {
    child, output, stdout, command,
    recover: json => command('recover', json),
    start: port => cli.start({account: 'fixture', allow: [], port}),
    run: () => cli.runCli(['start', '--account', 'fixture'], 'muser proxy'),
    get: method => cli.runCli(['get', 'https://fixture.invalid/', '--account', 'fixture', '--method', method], 'muser proxy'),
  };
}

for (const [kind, result] of [
  ['lost connection', () => { throw new TypeError('fixture-private'); }],
  ['truncated JSON', () => new Response('{"body":"fixture-private')],
  ['missing response body', () => Response.json({status: 200})],
]) {
  test('a POST with a ' + kind + ' warns before resending and does not replay', async t => {
    const routes = [];
    const f = fixture(t, {onFetch(route) {
      routes.push(route);
      return route === 'status' ? {ready: true} : result();
    }});
    await f.get('POST');
    assert.equal(process.exitCode, 1);
    assert.deepEqual(routes, ['status', 'fetch']);
    const message = f.output.join('');
    assert.match(message, /ローカルヘルパー.+muser proxy status/);
    assert.match(message, /送信先へ届いた可能性があります/);
    assert.doesNotMatch(message, /fixture-private|CORS/);
  });
}

for (const command of ['get', 'fetch']) for (const language of ['ja', 'en']) {
  test(command + ' (' + language + ') does not advise stopping a running helper for a larger per-response limit', async t => {
    const {lang, setLang} = require('../src/i18n');
    const previous = lang();
    t.after(() => setLang(previous, {save: false}));
    setLang(language, {save: false});
    const f = fixture(t, {onFetch: route => route === 'status'
      ? {ready: true, limits: {request: 1048576, response: 1048576}}
      : {status: 200, body: 'b2s='}});
    await f.command([command, 'https://fixture.invalid/', '--limit', '8m']);
    assert.equal(global.fetch.mock.callCount(), 2);
    const [, options] = global.fetch.mock.calls[1].arguments;
    assert.equal(JSON.parse(options.body).responseLimit, 8 * 1024 * 1024);
    assert.deepEqual(JSON.parse(f.stdout.join('')), {status: 200, body: 'ok'});
    assert.equal(f.output.join(''), '');
  });
}

for (const [language, pattern] of [['ja', /送る本文が上限/], ['en', /request body is over the limit/]]) {
  test('a request-body limit error remains actionable in ' + language, async t => {
    const {lang, setLang} = require('../src/i18n');
    const previous = lang();
    t.after(() => setLang(previous, {save: false}));
    setLang(language, {save: false});
    const f = fixture(t, {onFetch: route => route === 'status'
      ? {ready: true, limits: {request: 1024, response: 1024}}
      : {error: 'too large', code: 'body_too_large', outcome: 'not_sent'}});
    await require('../src/browser-proxy/cli').runCli(['fetch', 'https://fixture.invalid/', '--account', 'fixture',
      '--method', 'POST', '--data', 'a'.repeat(1025), '--limit', '2k'], 'muser proxy');
    assert.equal(process.exitCode, 1);
    assert.equal(global.fetch.mock.callCount(), 2);
    assert.equal(f.output.length, 1);
    assert.match(f.output[0], pattern);
    assert.match(f.output[0], /start --limit/);
  });
}

test('start still warns that the running helper cannot raise its process limit in place', async t => {
  const snapshot = {ready: true, limits: {request: 1048576, response: 1048576}};
  const f = fixture(t, {onFetch: () => snapshot});
  await f.command(['start', '--limit', '8m']);
  assert.equal(global.fetch.mock.callCount(), 1);
  assert.deepEqual(JSON.parse(f.stdout.join('')), snapshot);
  assert.match(f.output.join(''), /--limit.+1048576.+stop/);
});

test('a helper rejecting a write before dispatch still reports not_sent', async t => {
  const f = fixture(t, {onFetch(route) {
    return route === 'status' ? {ready: true} : {error: 'busy', code: 'busy', outcome: 'not_sent'};
  }});
  await f.get('POST');
  assert.equal(process.exitCode, 1);
  assert.match(f.output.join(''), /切り替えか復旧/);
  assert.doesNotMatch(f.output.join(''), /送信先へ届いた|ローカルヘルパー/);
});

test('read failures do not trigger write warnings even with lowercase methods', async t => {
  const f = fixture(t, {onFetch(route) {
    if (route === 'status') return {ready: true};
    throw Error('connection dropped');
  }});
  await f.get('get');
  await f.get('head');
  assert.equal(process.exitCode, 1);
  assert.match(f.output.join(''), /ローカルヘルパー/);
  assert.doesNotMatch(f.output.join(''), /送信先へ届いた/);
});

test('the uncertain-write warning and helper diagnostic follow the UI language', async t => {
  const {lang, setLang} = require('../src/i18n');
  const previous = lang();
  const f = fixture(t, {onFetch(route) {
    if (route === 'status') return {ready: true};
    throw Error('connection dropped');
  }});
  try {
    setLang('en', {save: false});
    await f.get('PATCH');
    assert.match(f.output.join(''), /local helper.+muser proxy status/);
    assert.match(f.output.join(''), /before resending/);
  } finally { setLang(previous, {save: false}); }
});

for (const port of [undefined, 19999]) {
  test('start checks only possible owners of the ' + (port ? 'custom' : 'default') + ' port', async t => {
    const target = port ?? 18891, probes = [];
    const f = fixture(t, {
      running: false, otherPorts: {unrelated: 20001, stale: target, owner: target, later: target},
      onFetch(route, signal, id) {
        probes.push([route, id]);
        if (id === 'stale') throw Error('helper no longer running');
        return {account: id, proxy: 'http://127.0.0.1:' + (id === 'unrelated' ? 20001 : target), ready: true};
      },
    });
    await assert.rejects(f.start(port), {code: 'proxy_other_account', running: 'owner', target: 'fixture'});
    assert.deepEqual(probes, [['status', 'stale'], ['status', 'owner']]);
  });
}

for (const ready of [true, false]) {
  test('explicit start rejects a different port before ' + (ready ? 'reporting success' : 'recovering'), async t => {
    const routes = [];
    const f = fixture(t, {otherPorts: {fixture: 19999}, onFetch(route) {
      routes.push(route);
      return {account: 'fixture', ready: ready || route === 'recover', proxy: 'http://127.0.0.1:19999'};
    }});
    await assert.rejects(f.command(['start', '--port', '18893']), {
      code: 'proxy_port_mismatch', requestedPort: 18893, activePort: 19999,
      message: /18893.+19999/,
    });
    assert.deepEqual(routes, ['status']);
    assert.equal(cp.spawn.mock.callCount(), 0);
    assert.deepEqual(f.stdout, []);
  });
}

test('start preserves the helper JSON for matching or omitted ports and old replies without an address', async t => {
  const snapshot = {account: 'fixture', ready: true, proxy: 'http://127.0.0.1:19999'};
  const f = fixture(t, {otherPorts: {fixture: 19999}, onFetch: () => snapshot});
  for (const args of [['start', '--port', '19999'], ['start']]) {
    await f.command(args);
    assert.deepEqual(JSON.parse(f.stdout.pop()), snapshot);
  }
  delete snapshot.proxy;
  await f.command(['start', '--port', '18893']);
  assert.deepEqual(JSON.parse(f.stdout.pop()), snapshot);
});

test('an explicit port mismatch describes both ports in English', () => {
  const {lang, setLang} = require('../src/i18n');
  const previous = lang();
  try {
    setLang('en', {save: false});
    const {errorText} = require('../src/browser-proxy/ui');
    assert.match(errorText({code: 'proxy_port_mismatch', requestedPort: 18893, activePort: 19999}),
      /running on port 19999.+requested port 18893/);
  } finally { setLang(previous, {save: false}); }
});

test('stale state on the requested port does not prevent a normal start', async t => {
  const probes = [];
  const f = fixture(t, {
    running: false, stateAfterSpawn: true, otherPorts: {stale: 18891, unrelated: 18892},
    onFetch(route, signal, id) {
      probes.push(id);
      if (id !== 'fixture') throw Error('stale state');
      return {account: id, proxy: 'http://127.0.0.1:18891', ready: true};
    },
  });
  const done = f.start();
  await flush();
  t.mock.timers.tick(125);
  assert.equal((await done).ready, true);
  assert.deepEqual(probes, ['stale', 'fixture']);
});

const runningSnapshot = {account: 'fixture', proxy: 'http://127.0.0.1:1', ready: false};
const refused = () => { throw new TypeError('fetch failed', {cause: {code: 'ECONNREFUSED'}}); };
for (const [reason, onFetch] of [
  ['503', () => Response.json({error: 'private-detail'}, {status: 503})],
  ['incomplete JSON', () => new Response('{"ready":"private-detail')],
  ['null JSON', () => Response.json(null)],
  ['timeout', () => { throw new DOMException('private-detail', 'TimeoutError'); }],
]) {
  test('explicit status does not claim the helper stopped after ' + reason, async t => {
    const f = fixture(t, {onFetch});
    await assert.rejects(f.command('status'), e => {
      assert.equal(e.code, 'proxy_status_unavailable');
      assert.match(e.message, /停止したとは限りません/);
      assert.doesNotMatch(e.message, /private-detail/);
      return true;
    });
    assert.deepEqual(f.stdout, []);
  });
}

test('failed explicit status suggests checking the same account without disclosing its identifier', async t => {
  const probes = [];
  const f = fixture(t, {onFetch(route, signal, id) {
    probes.push([route, id]);
    return Response.json({error: 'private-detail'}, {status: 503});
  }});
  const cli = require('../src/browser-proxy/cli'), ui = require('../src/browser-proxy/ui');
  const {lang, setLang} = require('../src/i18n'), previous = lang();
  t.after(() => setLang(previous, {save: false}));
  t.mock.method(require('../src/browser-proxy/selection'), 'selected', () => 'fixture-selected');
  for (const language of ['ja', 'en']) {
    setLang(language, {save: false});
    for (const name of ['muser proxy', 'museproxy']) {
      for (const args of [['--account', 'fixture-other'], ['--json', '--account', 'fixture-other'],
        ['--account', 'fixture-other', '--json']]) {
        process.exitCode = 0;
        await cli.runCli(['status', ...args], name);
        assert.equal(process.exitCode, 1);
        const message = f.output.pop();
        assert.ok(message.includes(name + ' status --account ID'));
        assert.match(message, language === 'ja' ? /同じアカウント/ : /same account/);
        assert.doesNotMatch(message, /fixture|private-detail/);
        assert.deepEqual(probes.splice(0), [['status', 'fixture-other']]);
      }
      for (const args of [[], ['--json'], ['--', '--account'], ['--data', '--account']]) {
        process.exitCode = 0;
        await cli.runCli(['status', ...args], name);
        assert.equal(process.exitCode, 1);
        assert.equal(f.output.pop(), name + ': ' + ui.errorText({code: 'proxy_status_unavailable'}, name) + '\n');
        assert.deepEqual(probes.splice(0), [['status', 'fixture-selected']]);
      }
    }
  }
  assert.deepEqual(f.output, []);
});

test('status and stop still report a missing listener as stopped', async t => {
  const f = fixture(t, {onFetch: refused});
  await f.command('status');
  await f.command('stop');
  assert.deepEqual(f.stdout, ['null\n', 'null\n']);
});

for (const phase of ['before stop', 'stop reply', 'after stop']) {
  test('stop does not claim success or replay after a lost response: ' + phase, async t => {
    const routes = [];
    const f = fixture(t, {onFetch(route) {
      routes.push(route);
      if (phase !== 'before stop' && routes.length === 1) return runningSnapshot;
      if (phase === 'after stop' && route === 'stop') return {ok: true};
      throw new TypeError('reply lost');
    }});
    const done = f.command('stop').catch(e => e);
    await flush();
    t.mock.timers.tick(100);
    assert.equal((await done)?.code, 'proxy_status_unavailable');
    assert.deepEqual(f.stdout, []);
    assert.deepEqual(routes, phase === 'before stop' ? ['status'] :
      phase === 'stop reply' ? ['status', 'stop'] : ['status', 'stop', 'status', 'status']);
  });
}

test('stop tolerates one interrupted final status read if the listener then closes', async t => {
  const routes = [];
  const f = fixture(t, {onFetch(route) {
    routes.push(route);
    if (routes.length === 1) return runningSnapshot;
    if (route === 'stop') return {ok: true};
    if (routes.length === 3) throw new TypeError('shutdown interrupted this read');
    return refused();
  }});
  const done = f.command('stop');
  await flush();
  t.mock.timers.tick(100);
  await done;
  assert.deepEqual(routes, ['status', 'stop', 'status', 'status']);
  assert.deepEqual(f.stdout, ['null\n']);
});

test('stop does not start another status read after the confirmation deadline', async t => {
  const routes = [];
  const f = fixture(t, {onFetch(route) {
    routes.push(route);
    return route === 'stop' ? {ok: true} : runningSnapshot;
  }});
  const done = f.command('stop').catch(e => e);
  await flush();
  t.mock.timers.tick(5001);
  assert.match((await done).message, /not stopped/);
  assert.deepEqual(routes, ['status', 'stop', 'status']);
  assert.deepEqual(f.stdout, []);
});

for (const [description, args] of [
  ['missing', ['stop', '--account']],
  ['empty', ['stop', '--account', '']],
  ['blank', ['stop', '--account', '  ']],
  ['followed by a flag', ['stop', '--account', '--json']],
  ['missing after an earlier value', ['stop', '--account', 'named', '--account']],
  ['missing on recovery', ['recover', '--account']],
]) {
  test('explicit --account rejects a value that is ' + description + ' before selecting a helper', async t => {
    const cli = require('../src/browser-proxy/cli');
    const selected = t.mock.method(require('../src/browser-proxy/selection'), 'selected', () => 'selected');
    const resolve = t.mock.method(accounts, 'resolveDetailed', id => ({status: 'found', account: {id}}));
    const read = t.mock.method(global, 'fetch', async () => { throw Error('unexpected HTTP request'); });
    await assert.rejects(cli.main(args), {code: 'proxy_account_required', message: /--account/});
    assert.equal(selected.mock.callCount(), 0);
    assert.equal(resolve.mock.callCount(), 0);
    assert.equal(read.mock.callCount(), 0);
  });
}

test('proxy account errors distinguish unknown and ambiguous without disclosing the lookup or doing extra work', async t => {
  const detailed = accounts.resolveDetailed;
  const rows = [{id: 'fixture-one', label: 'Project One'}, {id: 'fixture-two', label: 'Project Two'}];
  const f = fixture(t, {onFetch() { throw Error('unexpected HTTP request'); }});
  const cli = require('../src/browser-proxy/cli'), selection = require('../src/browser-proxy/selection');
  const {lang, setLang} = require('../src/i18n');
  const previous = lang();
  t.after(() => setLang(previous, {save: false}));
  accounts.resolveDetailed.mock.mockImplementation(ref => detailed(ref, rows));
  const selected = t.mock.method(selection, 'selected', () => rows[0].id);
  const changed = t.mock.method(selection, 'select', () => { throw Error('unexpected selection'); });
  const forward = process.stdout.write.bind(process.stdout);
  t.mock.method(process.stdout, 'write', (text, ...args) => {
    if (typeof text !== 'string') return forward(text, ...args);
    f.stdout.push(text);
    return true;
  });
  for (const [language, ambiguous, missing] of [['ja', '複数のアカウント', '一致するアカウントがありません'],
    ['en', 'Multiple accounts match', 'No matching account']]) {
    setLang(language, {save: false});
    for (const name of ['muser proxy', 'museproxy']) for (const [ref, hint] of [['project', ambiguous], ['absent', missing]]) {
      for (const args of [['status', '--account', ref], ['use', ref], ['account', 'use', ref]]) {
        process.exitCode = 0;
        const reads = accounts.resolveDetailed.mock.callCount(), selections = selected.mock.callCount();
        await cli.runCli([...args, '--json'], name);
        assert.equal(process.exitCode, 1);
        const message = f.output.pop();
        assert.ok(message.includes(hint) && message.includes(name + ' accounts'));
        assert.doesNotMatch(message, /project|absent|fixture/i);
        assert.equal(accounts.resolveDetailed.mock.callCount() - reads, args[0] === 'status' ? 1 : 2);
        assert.equal(selected.mock.callCount() - selections, args[0] === 'status' ? 0 : 1);
      }
    }
  }
  assert.equal(cli.parse(['status', '--account', 'project tw']).account, 'fixture-two');
  assert.equal(cli.parse(['status', '--account', 'fixture-one']).account, 'fixture-one');
  assert.deepEqual(f.output, []);
  assert.deepEqual(f.stdout, []);
  for (const fn of [changed, server.readState, cp.spawn, global.fetch]) assert.equal(fn.mock.callCount(), 0);
});

test('omitting --account still selects the default; a supplied name and pass-through flags stay intact', t => {
  const {parse} = require('../src/browser-proxy/cli');
  const selected = t.mock.method(require('../src/browser-proxy/selection'), 'selected', () => 'selected');
  t.mock.method(accounts, 'resolveDetailed', id => ({status: 'found', account: {id}}));
  assert.equal(parse(['stop']).account, 'selected');
  assert.equal(parse(['stop', '--account', 'named', '--json']).account, 'named');
  assert.deepEqual(parse(['curl', '--account', 'named', '--', '--account']).rest, ['--account']);
  assert.equal(selected.mock.callCount(), 1);
});

// Use the production discovery and rollback paths. The helper can be replaced
// in between local requests, even when the selected account stays the same.
function useFixture(t, {running = false, selected = 'fixture', reply, spawnError} = {}) {
  const proxy = 'http://127.0.0.1:1';
  const state = {pid: 1234, running, routes: []};
  const f = fixture(t, {spawnError, onFetch(route) {
    state.routes.push(route);
    const snapshot = {pid: state.pid, account: 'fixture', ready: true, proxy};
    return reply?.(route, state, snapshot) ?? snapshot;
  }});
  state.child = f.child;
  state.child.pid = state.pid;
  t.mock.method(require('../src/browser-proxy/selection'), 'selected', () => selected);
  accounts.list.mock.mockImplementation(() => [{id: 'fixture'}]);
  server.readState.mock.mockImplementation(id => {
    if (id !== 'fixture' || (!state.running && !cp.spawn.mock.callCount())) return null;
    return {proxy, pid: state.pid, token: 'fixture'};
  });
  const use = async () => {
    const result = f.command(['use', 'fixture']).catch(e => e);
    await flush();
    t.mock.timers.tick(125);
    await flush();
    return result;
  };
  return {use, state, stdout: f.stdout};
}

for (const selected of ['fixture', 'other']) {
  test('use does not launch, switch or stop when ' + (selected === 'fixture' ? 'selected' : 'target') + ' status is unavailable', async t => {
    const {use, state} = useFixture(t, {running: true, selected, spawnError: Error('unexpected spawn'), reply() {
      return Response.json({error: 'unavailable'}, {status: 503});
    }});
    assert.equal((await use()).code, 'proxy_status_unavailable');
    assert.deepEqual(state.routes, ['status']);
    assert.equal(cp.spawn.mock.callCount(), 0);
  });
}

test('use does not adopt or recover a helper appearing between discovery and launch', async t => {
  const {use, state} = useFixture(t, {running: true, reply(route, s, snapshot) {
    if (route === 'status') return {...snapshot, ready: false};
  }});
  server.readState.mock.mockImplementationOnce(() => null);
  assert.equal((await use()).code, 'proxy_status_unavailable');
  assert.deepEqual(state.routes, ['status']);
  assert.equal(cp.spawn.mock.callCount(), 0);
});

test('use cannot switch a helper that returned an incomplete status', async t => {
  const {use, state} = useFixture(t, {running: true, reply: () => ({ready: true})});
  assert.equal((await use()).code, 'proxy_status_unavailable');
  assert.deepEqual(state.routes, ['status']);
});

for (const running of [true, false]) {
  test('use selects a ' + (running ? 'running' : 'new') + ' helper once and keeps the JSON reply', async t => {
    const {use, state, stdout} = useFixture(t, {running});
    assert.equal(await use(), undefined);
    assert.deepEqual(state.routes, running ? ['status', 'switch-account'] : ['status', 'check', 'switch-account']);
    assert.equal(cp.spawn.mock.callCount(), running ? 0 : 1);
    assert.deepEqual(JSON.parse(stdout.join('')), {pid: 1234, account: 'fixture', ready: true, proxy: 'http://127.0.0.1:1'});
  });
}

test('use does not switch a replacement after discovering the running helper', async t => {
  const {use, state} = useFixture(t, {running: true, reply(route, s) {
    if (route === 'status') s.pid++;
  }});
  assert.equal((await use()).code, 'proxy_status_unavailable');
  assert.deepEqual(state.routes, ['status']);
});

for (const change of ['none', 'replacement', 'exit']) {
  test('use rolls back a failed check only for its own live child: ' + change, async t => {
    const {use, state} = useFixture(t, {reply(route, s) {
      if (route !== 'check') return;
      if (change === 'replacement') s.pid++;
      if (change === 'exit') s.child.exitCode = 1;
      return {error: 'not ready', code: 'probe_failed'};
    }});
    assert.equal((await use()).code, 'probe_failed');
    assert.deepEqual(state.routes, change === 'none' ? ['status', 'check', 'stop'] : ['status', 'check']);
  });
}

test('use does not switch or roll back a replacement after a successful check', async t => {
  const {use, state} = useFixture(t, {reply(route, s) {
    if (route === 'check') s.pid++;
  }});
  assert.equal((await use()).code, 'proxy_status_unavailable');
  assert.deepEqual(state.routes, ['status', 'check']);
});

test('use does not check or stop a different helper that became ready during launch', async t => {
  const {use, state} = useFixture(t, {reply(route, s, snapshot) {
    if (route === 'status') return {...snapshot, pid: ++s.pid};
  }});
  assert.equal((await use()).code, 'proxy_status_unavailable');
  assert.deepEqual(state.routes, ['status']);
});

test('use cannot own a helper if spawning failed', async t => {
  const {use, state} = useFixture(t, {spawnError: Error('fixture launch failed')});
  assert.equal((await use()).code, 'proxy_not_ready');
  assert.deepEqual(state.routes, []);
});

function listFixture(t) {
  const rows = ['online', 'starting', 'unknown', 'stopped'].map(id => ({id, label: id}));
  const reads = [];
  const f = fixture(t, {running: false, otherPorts: {online: 19001, starting: 19002, unknown: 19003},
    onFetch(route, signal, id) {
      reads.push([route, id]);
      if (id === 'unknown') return Response.json({error: 'private-detail'}, {status: 503});
      return {account: id, ready: id === 'online', proxy: 'http://127.0.0.1:19001'};
    },
  });
  t.mock.method(require('../src/browser-proxy/selection'), 'selected', () => 'online');
  t.mock.method(accounts, 'list', () => rows);
  t.mock.method(accounts, 'hasLogin', id => id !== 'stopped');
  return {...f, rows, reads};
}

for (const action of ['accounts', ['account', 'list']]) {
  test([action].flat().join(' ') + ' reports a failed lookup only on the affected row', async t => {
    const f = listFixture(t);
    await f.command(action, false);
    assert.deepEqual(f.stdout, [
      '* online (online) / ログイン保存済み / 接続済み\n',
      '  starting (starting) / ログイン保存済み / 接続準備中\n',
      '  unknown (unknown) / ログイン保存済み / 状態不明\n',
      '  stopped (stopped) / ログイン未準備 / 停止中\n',
    ]);
    assert.deepEqual(f.reads, [['status', 'online'], ['status', 'starting'], ['status', 'unknown']]);
  });
}

test('the account list preserves its existing JSON exactly on a partial outage', async t => {
  const f = listFixture(t);
  await f.command('accounts');
  const rows = f.rows.map((a, i) => ({...a, selected: i === 0, loginPresent: i !== 3, running: i < 2, ready: i === 0}));
  assert.equal(f.stdout.join(''), JSON.stringify({selected: 'online', accounts: rows}, null, 2) + '\n');
  assert.equal(f.reads.length, 3);
});

test('both account lists match status during reconnect grace without changing JSON readiness', async t => {
  const {lang, setLang} = require('../src/i18n'), previous = lang();
  t.after(() => setLang(previous, {save: false}));
  const grace = {...runningSnapshot, ready: true, tunnelConnected: true, relayTransport: null,
    browserLastSeen: new Date().toISOString(), capabilities: {transport: 'browser-fetch', readFallback: false, readHosts: []}};
  let snapshot = grace;
  const reads = [];
  const f = fixture(t, {onFetch(route) { reads.push(route); return snapshot; }});
  const row = {id: 'fixture', label: 'Fixture'};
  t.mock.method(require('../src/browser-proxy/selection'), 'selected', () => row.id);
  t.mock.method(accounts, 'list', () => [row]);
  t.mock.method(accounts, 'hasLogin', () => true);
  for (const [language, waiting] of [['ja', '中継ページの再接続待ち'], ['en', 'Waiting for the relay page to reconnect']]) {
    setLang(language, {save: false});
    await f.command('status', false);
    assert.ok(f.stdout.pop().startsWith(waiting));
    for (const command of ['accounts', ['account', 'list']]) {
      await f.command(command, false);
      assert.ok(f.stdout.pop().endsWith(' / ' + waiting + '\n'));
      await f.command(command);
      const expected = [{...row, selected: true, loginPresent: true, running: true, ready: true}];
      assert.equal(f.stdout.pop(), JSON.stringify({selected: row.id, accounts: expected}, null, 2) + '\n');
    }
  }
  for (const change of [{relayTransport: 'polling'}, {relayTransport: undefined}, {capabilities: undefined},
    {capabilities: {...grace.capabilities, readFallback: true}}]) {
    snapshot = {...grace, ...change};
    await f.command('accounts', false);
    assert.match(f.stdout.pop(), / \/ Connected\n$/);
  }
  assert.deepEqual(f.stdout, []);
  assert.deepEqual(reads, Array(14).fill('status'));
});

test('the account list keeps the unknown and stopped states distinct in English', async t => {
  const f = listFixture(t);
  const {lang, setLang} = require('../src/i18n');
  const previous = lang();
  try {
    setLang('en', {save: false});
    await f.command('accounts', false);
    assert.match(f.stdout[2], /Sign-in saved \/ Status unknown/);
    assert.match(f.stdout[3], /Sign-in not set up \/ Stopped/);
  } finally { setLang(previous, {save: false}); }
});

test('account keeps the queried selection if it changes during the status read', async t => {
  let selected = 'fixture';
  t.mock.method(require('../src/browser-proxy/selection'), 'selected', () => selected);
  const reads = [];
  const f = fixture(t, {onFetch(route, signal, id) {
    reads.push([route, id]);
    selected = 'other';
    return runningSnapshot;
  }});
  await f.command('account');
  assert.deepEqual(JSON.parse(f.stdout.join('')), {selected: 'fixture', status: runningSnapshot});
  assert.deepEqual(reads, [['status', 'fixture']]);
});

test('account does not label a failed status read as a stopped helper', async t => {
  t.mock.method(require('../src/browser-proxy/selection'), 'selected', () => 'fixture');
  const f = fixture(t, {onFetch: () => Response.json({error: 'unavailable'}, {status: 503})});
  await assert.rejects(f.command('account'), {code: 'proxy_status_unavailable'});
  assert.deepEqual(f.stdout, []);
});

test('manual recover prints its status even if a second local request would fail', async t => {
  const snapshot = {account: 'fixture', ready: true, proxy: 'http://127.0.0.1:1', completed: 7};
  const routes = [];
  const f = fixture(t, {onFetch(route) {
    routes.push(route);
    return route === 'recover' ? snapshot : {error: 'temporarily unavailable'};
  }});
  await f.recover();
  assert.deepEqual(JSON.parse(f.stdout.join('')), snapshot);
  assert.deepEqual(routes, ['recover']);
});

test('manual recover shows a pending snapshot without another status read', async t => {
  const routes = [];
  const f = fixture(t, {onFetch(route) {
    routes.push(route);
    return {account: 'fixture', ready: false, proxy: 'http://127.0.0.1:1'};
  }});
  await f.recover(false);
  assert.match(f.stdout.join(''), /準備中/);
  assert.deepEqual(routes, ['recover']);
});

for (const [kind, reply] of [
  ['legacy acknowledgement', {ok: true}],
  ['different account', {account: 'other', ready: true, proxy: 'http://127.0.0.1:1'}],
]) {
  test('manual recover uses one status read for a ' + kind, async t => {
    const snapshot = {account: 'fixture', ready: false, proxy: 'http://127.0.0.1:1'};
    const routes = [];
    const f = fixture(t, {onFetch(route) {
      routes.push(route);
      return route === 'recover' ? reply : snapshot;
    }});
    await f.recover();
    assert.deepEqual(JSON.parse(f.stdout.join('')), snapshot);
    assert.deepEqual(routes, ['recover', 'status']);
  });
}

for (const [kind, reply] of [
  ['lost reply', () => { throw new TypeError('private-detail'); }],
  ['invalid JSON', () => new Response('private-detail')],
  ['timeout', () => { throw new DOMException('private-detail', 'TimeoutError'); }],
]) {
  test('manual recover points to status without replaying after ' + kind, async t => {
    const routes = [];
    const f = fixture(t, {onFetch(route) { routes.push(route); return reply(); }});
    await assert.rejects(f.recover(), e => {
      assert.equal(e.code, 'proxy_response_unavailable');
      assert.match(e.message, /muser proxy status/);
      assert.doesNotMatch(e.message, /private-detail|JSON/);
      return true;
    });
    assert.deepEqual(routes, ['recover']);
    assert.deepEqual(f.stdout, []);
  });
}

test('manual recover does not turn a failed legacy status lookup into a stopped result', async t => {
  const routes = [];
  const f = fixture(t, {onFetch(route) {
    routes.push(route);
    return route === 'recover' ? {ok: true} : Response.json({error: 'unavailable'}, {status: 503});
  }});
  await assert.rejects(f.recover(), {code: 'proxy_status_unavailable'});
  assert.deepEqual(routes, ['recover', 'status']);
  assert.deepEqual(f.stdout, []);
});

test('manual recover does not retry or hide a failed command', async t => {
  const routes = [];
  const f = fixture(t, {onFetch(route) {
    routes.push(route);
    return {error: 'busy', code: 'browser_busy'};
  }});
  await assert.rejects(f.recover(), {code: 'browser_busy'});
  assert.deepEqual(routes, ['recover']);
  assert.deepEqual(f.stdout, []);
});

test('a non-retryable recovery error leaves no stage poller behind', async t => {
  let reads = 0;
  const f = fixture(t, {onFetch(route) {
    if (route === 'status') { reads++; return {ready: false}; }
    return {error: 'already switching', code: 'account_switching'};
  }});
  await assert.rejects(f.start(), {code: 'account_switching'});
  await flush();
  const before = reads;
  t.mock.timers.tick(800);
  await flush();
  assert.equal(reads, before, 'no polling once start() rejected');
});

test('recovery completion cancels a pending status read without a stale progress line', async t => {
  let reads = 0, signal, complete;
  const f = fixture(t, {onFetch(route, current) {
    if (route === 'recover') return {ready: true};
    if (++reads === 1) return {ready: false};
    signal = current;
    return new Promise(resolve => { complete = resolve; });
  }});
  assert.equal((await f.start()).ready, true);
  const before = f.output.length;
  complete({stage: {code: 'muse-connect'}});
  await flush();
  assert.equal(signal.aborted, true, 'cancel the pending read as well as the sleep timer');
  assert.equal(f.output.length, before);
});

for (const language of ['ja', 'en']) for (const warm of [false, true]) {
  test(language + ': localized progress while ' + (warm ? 'waiting for recovery' : 'connecting'), async t => {
    const {lang, setLang} = require('../src/i18n'), previous = lang();
    t.after(() => setLang(previous, {save: false}));
    setLang(language, {save: false});
    const routes = [];
    const f = fixture(t, {running: warm, stateAfterSpawn: true, onFetch(route) {
      routes.push(route);
      if (route === 'recover') return {error: 'still busy', code: 'browser_busy'};
      return {ready: Date.now() >= 125};
    }});
    const done = f.command('start');
    await flush();
    t.mock.timers.tick(125);
    await done;
    assert.deepEqual(routes, warm ? ['status', 'status', 'recover', 'status'] : ['status']);
    assert.equal(f.stdout.join(''), JSON.stringify({ready: true}, null, 2) + '\n');
    const messages = language === 'en'
      ? (warm ? ['Restoring the connection to the Muse browser...', 'Waiting for recovery. Checking the connection status periodically...'] : ['Connecting to the Muse browser...'])
      : (warm ? ['Museブラウザの接続を復旧しています...', '復旧を待っています。接続状態を定期的に確認します...'] : ['Museブラウザへ接続しています...']);
    assert.deepEqual(f.output, messages.map(line => line + '\n'));
  });
}

test('a transient error still waits for recovery, without sending another recovery command', async t => {
  let reads = 0, recoveries = 0;
  const f = fixture(t, {onFetch(route) {
    if (route === 'recover') { recoveries++; return {error: 'still busy', code: 'browser_busy'}; }
    return {ready: ++reads >= 3};
  }});
  const done = f.start();
  await flush();
  t.mock.timers.tick(500);
  assert.equal((await done).ready, true);
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(reads, 3);
  assert.equal(recoveries, 1);
});

const busyStatus = {ready: false, errorCode: 'browser_busy', error: 'private-detail'};

test('waiting for a busy Muse browser reports the reason once and resumes without a second command', async t => {
  const routes = [];
  const f = fixture(t, {running: false, stateAfterSpawn: true, onFetch(route) {
    routes.push(route);
    return Date.now() < 1000 ? Response.json(busyStatus) : {ready: true};
  }});
  const done = f.start();
  await flush();
  for (const ms of [125, 375, 500]) { t.mock.timers.tick(ms); await flush(); }
  assert.equal((await done).ready, true);
  assert.deepEqual(routes, ['status', 'status', 'status']);
  assert.equal(f.output.filter(line => line.includes('使用中')).length, 1);
  assert.doesNotMatch(f.output.join(''), /private-detail/);
});

for (const phase of ['spawn', 'recovery']) {
  test(phase + ': a busy browser at the deadline is not a helper launch failure', async t => {
    const f = fixture(t, {running: phase === 'recovery', stateAfterSpawn: true, onFetch(route) {
      if (route === 'recover') return {error: 'busy', code: 'browser_busy'};
      return Response.json(busyStatus);
    }});
    const done = f.start().catch(e => e);
    await flush();
    t.mock.timers.tick(phase === 'spawn' ? 240000 : 180000);
    const error = await done;
    assert.equal(error.code, phase === 'spawn' ? 'proxy_not_ready' : 'recovery_not_ready');
    assert.match(error.message, /使用中.+muser proxy status.+もう一度/);
    assert.doesNotMatch(error.message, /起動しませんでした|private-detail/);
  });
}

test('an active stage or a helper exit takes priority over an old browser-busy code', async t => {
  const f = fixture(t, {running: false, stateAfterSpawn: true, onFetch() {
    return Response.json(Date.now() < 500 ? {...busyStatus, stage: {code: 'page-open'}} : busyStatus);
  }});
  const done = f.run();
  await flush();
  t.mock.timers.tick(125);
  await flush();
  f.child.exitCode = 7;
  t.mock.timers.tick(375);
  await done;
  const message = f.output.join('');
  assert.match(message, /中継ページ/);
  assert.match(message, /終了コード 7/);
  assert.doesNotMatch(message, /使用中/);
});

test('a helper ready after 50ms need not wait half a second for the first status check', async t => {
  let reads = 0, readyAt;
  const f = fixture(t, {running: false, stateAfterSpawn: true, onFetch() {
    reads++;
    return {ready: Date.now() >= 50};
  }});
  const done = f.start().then(() => { readyAt = Date.now(); });
  await flush();
  t.mock.timers.tick(125);
  await flush();
  t.mock.timers.tick(375);
  await done;
  assert.equal(readyAt, 125);
  assert.equal(reads, 1);
});

test('a slow local status reply does not shift all later probes or overlap another read', async t => {
  const times = [];
  let inFlight = 0, peak = 0;
  const f = fixture(t, {running: false, stateAfterSpawn: true, async onFetch() {
    const at = Date.now();
    times.push(at);
    peak = Math.max(peak, ++inFlight);
    await new Promise(resolve => setTimeout(resolve, at === 125 ? 600 : 100));
    inFlight--;
    return {ready: at >= 1500};
  }});
  const done = f.start();
  await flush();
  for (let i = 0; i < 100; i++) { t.mock.timers.tick(25); await flush(); }
  assert.equal((await done).ready, true);
  assert.equal(peak, 1);
  assert.deepEqual(times, [125, 1000, 1500]);
});

for (const phase of ['spawn', 'recovery']) {
  test(phase + ': progress and readiness share the same polling loop', async t => {
    let reads = 0, recoveries = 0;
    const f = fixture(t, {running: phase === 'recovery', stateAfterSpawn: true, onFetch(route) {
      if (route === 'recover') { recoveries++; return {ready: false}; }
      reads++;
      return {ready: Date.now() >= 3000, stage: {code: 'muse-connect'}};
    }});
    const done = f.start();
    await flush();
    for (let i = 0; i < 120; i++) { t.mock.timers.tick(25); await flush(); }
    assert.equal((await done).ready, true);
    assert.equal(recoveries, phase === 'recovery' ? 1 : 0);
    assert.equal(reads, phase === 'recovery' ? 9 : 7);
    assert.equal(f.output.filter(line => line.includes('·')).length, 1);
  });
}

for (const reason of ['error', 'signal']) {
  test('helper startup ' + reason + ' stops waiting before the four-minute deadline', async t => {
    const f = fixture(t, {running: false});
    let error;
    const done = f.start().catch(e => { error = e; });
    await flush();
    if (reason === 'error') f.child.emit('error', Object.assign(Error('unavailable'), {code: 'ENOENT'}));
    else { f.child.signalCode = 'SIGTERM'; f.child.emit('exit', null, 'SIGTERM'); }
    t.mock.timers.tick(500);
    await flush();
    assert.equal(error?.code, 'proxy_not_ready');
    await done;
  });
}

for (const [reason, hint] of [
  ['missing', /ENOENT.+Node\.js/],
  ['denied', /EPERM.+権限/],
  ['signal', /シグナル SIGTERM/],
  ['exit', /終了コード 7/],
  ['unknown', /ヘルパーが起動しませんでした/],
]) {
  test('muser proxy start gives a safe diagnostic for ' + reason, async t => {
    const err = code => Object.assign(Error('private-argument'), {code});
    const f = fixture(t, {running: false, spawnError: reason === 'denied' ? err('EPERM') : null});
    const done = f.run();
    await flush();
    if (reason === 'missing') f.child.emit('error', err('ENOENT'));
    if (reason === 'unknown') f.child.emit('error', err('private-code'));
    if (reason === 'signal') f.child.signalCode = 'SIGTERM';
    if (reason === 'exit') f.child.exitCode = 7;
    t.mock.timers.tick(500);
    await done;
    const result = f.output.at(-1);
    assert.equal(process.exitCode, 1);
    assert.match(result, /^muser proxy: /);
    assert.doesNotMatch(result, /private-/);
    assert.match(result, hint);
    assert.match(result, /proxy\.log/);
  });
}

test('startup diagnostics use the current language and reject arbitrary signal text', () => {
  const ui = require('../src/browser-proxy/ui');
  const {lang, setLang} = require('../src/i18n');
  const previous = lang();
  const e = {code: 'proxy_not_ready', log: 'proxy.log'};
  try {
    setLang('en', {save: false});
    assert.match(ui.errorText({...e, spawnCode: 'EACCES'}), /EACCES.+permission/);
    assert.equal(ui.errorText({...e, signal: 'SIGTERM\nprivate'}), ui.errorText(e));
  } finally { setLang(previous, {save: false}); }
});

// Run the real recovery loop without a viewer, network, user data or input.
async function recoveringHelper(t, {release} = {}) {
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: 100000});
  const {BrowserWire} = require('../src/browser-proxy/wire');
  for (const method of ['open', 'type', 'key', 'close']) t.mock.method(BrowserWire.prototype, method, () => {});
  const releases = [], takeovers = [];
  const proxy = Object.assign(Object.create(server.BrowserProxy.prototype), {
    account: 'fixture', origin: 'https://relay.invalid', relaySecret: 'fixture',
    tunnel: new EventEmitter(), transportReconnects: 0,
    relayCheckedAt: Date.now(), browserSeen: 0, recoveryCount: 0, recoveries: [], deadTasks: new Set(),
    saveState() {}, log() {}, noteRelayTab() {}, setStage() {},
    async probeRelay() { throw Error('unexpected probe'); },
    async browserTasks() { return [{browser_task_id: 'fixture', status: 'Completed'}]; },
    async museConnect() { return {disconnect() {}}; },
    async getClient() {
      return {async request(method, route) {
        if (method === 'GET') return {};
        if (route.endsWith('/takeover')) {
          takeovers.push(Date.now());
          return {lease: {takeover_id: 'fixture'}};
        }
        if (route.endsWith('/release')) {
          releases.push(Date.now());
          if (release) return release();
          return {lease: {control_owner: 'agent'}};
        }
        throw Error('unexpected request');
      }};
    },
  });
  const done = proxy.recoverBrowser().catch(error => error.code);
  for (let i = 0; i < 250 && !proxy.pageUrl; i++) {
    t.mock.timers.tick(5);
    await flush();
  }
  assert.ok(proxy.pageUrl, 'waiting for helper page');
  return {proxy, done, releases, takeovers, start: Date.now()};
}

test('a lost tunnel ends the page wait immediately without taking over a busy replacement', async t => {
  const {proxy, done, releases, takeovers, start} = await recoveringHelper(t);
  t.mock.timers.tick(40);
  proxy.origin = null;
  proxy.transportReconnects++;
  proxy.tunnel.emit('disconnected');
  await flush();
  assert.deepEqual(releases, [start + 40]);
  assert.equal(await done, 'relay_unreachable');
  assert.equal(proxy.pageWaiters.size, 0);
  assert.equal(proxy.tunnel.listenerCount('disconnected'), 0);
  assert.equal(proxy.recoveryCount, 0);
  assert.equal(proxy.recoveries.some(event => event.type === 'failed'), false);
  proxy.origin = 'https://replacement.invalid';
  proxy.browserTasks = async () => [{browser_task_id: 'next', status: 'Completed', control_owner: 'user'}];
  await assert.rejects(proxy.recoverBrowser(), {code: 'browser_busy'});
  t.mock.timers.tick(35000);
  await flush();
  assert.equal(takeovers.length, 1);
  assert.equal(releases.length, 1);
  assert.equal(proxy.recoveryCount, 0);
});

test('a replacement page never satisfies the old wait or overlaps its release', async t => {
  const gate = Promise.withResolvers();
  const {proxy, done, releases, takeovers} = await recoveringHelper(t, {release: () => gate.promise});
  // A new tunnel may even reuse the old URL. An old attempt must not succeed
  // from the new page arriving in the same turn as the disconnect.
  proxy.transportReconnects++;
  proxy.tunnel.emit('disconnected');
  proxy.pageSeen('replacement', 'websocket');
  await flush();
  assert.equal(releases.length, 1);
  assert.ok(proxy.recovering);
  const joined = proxy.recoverBrowser().catch(e => e.code);
  await flush();
  assert.equal(takeovers.length, 1);
  gate.resolve({lease: {control_owner: 'agent'}});
  assert.deepEqual(await Promise.all([done, joined]), ['relay_unreachable', 'relay_unreachable']);
  assert.equal(proxy.error, null);
  assert.equal(proxy.recoveryCount, 0);
  await proxy.recoverBrowser();
  assert.equal(takeovers.length, 1);
  assert.equal(releases.length, 1);
});

test('a relay interruption does not hide an unverified release', async t => {
  const {proxy, done, releases} = await recoveringHelper(t, {release: () => ({lease: {}})});
  proxy.transportReconnects++;
  proxy.tunnel.emit('disconnected');
  await flush();
  assert.equal(releases.length, 1);
  assert.equal(await done, 'relay_unreachable');
  assert.match(proxy.error, /release could not be verified/);
});

for (const transport of ['polling', 'websocket']) {
  test('recovery releases control when the page connects via ' + transport, async t => {
    const {proxy, done, releases, start} = await recoveringHelper(t);
    t.mock.timers.tick(40);
    proxy.pageSeen('fixture', transport);
    await flush();
    t.mock.timers.tick(210);
    assert.equal(await done, undefined);
    assert.deepEqual(releases, [start + 40]);
    assert.equal(proxy.pageWaiters.size, 0);
  });
}

test('recovery rechecks a lost connection and keeps the timer fallback', async t => {
  const {proxy, done, releases, start} = await recoveringHelper(t);
  t.mock.timers.tick(40);
  proxy.pageSeen('fixture', 'websocket');
  proxy.browserSeen = 0;
  await flush();
  assert.deepEqual(releases, []);
  proxy.browserSeen = Date.now(); // a heartbeat, without another page-ready event
  t.mock.timers.tick(250);
  assert.equal(await done, undefined);
  assert.deepEqual(releases, [start + 290]);
  assert.equal(proxy.pageWaiters?.size ?? 0, 0);
});

test('a missing helper page releases control at the 35s deadline', async t => {
  const {proxy, done, releases, start} = await recoveringHelper(t);
  for (let i = 0; i <= 140; i++) {
    t.mock.timers.tick(250);
    await flush();
  }
  assert.equal(await done, 'page_not_connected');
  assert.deepEqual(releases, [start + 35000]);
  assert.equal(proxy.pageWaiters.size, 0);
  assert.equal(proxy.tunnel.listenerCount('disconnected'), 0);
});
