'use strict';
// Codex Remote's API served by muser (src/remote-compat, merge step 8): the Android app's
// bootstrap, actions and event stream, end to end through a real GuiServer + SessionsHost +
// Agent + Controller, with a fake Claude engine running the turn.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {EventEmitter} = require('node:events');
const {GuiServer} = require('../src/gui-server');
const {SessionsHost} = require('../src/server/sessions-host');
const {Agent} = require('../src/agent');
const sessions = require('../src/sessions');
const engines = require('../src/engines');
const {isAllowedChannelRequest, isAllowedChannelSubscription} = require('../src/link/channel-server');

const FAKE = path.join(__dirname, 'fixtures', 'fake-claude.js');
const CLAUDE = {id: 'claude', kind: 'claude', label: 'Claude', model: '既定のモデル', engine: true};
const AUTH = {authorization: 'Bearer test-token'};

function stubMuseClient() {
  const c = new EventEmitter();
  c.status = 'connected'; c.ws = {readyState: 1};
  c.history = async () => ({chat_events: []}); c.request = async () => ({session: {status: 'working'}});
  c.subscribe = async () => {}; c.subscribeAgent = async () => {}; c.closeAgentSubscription = () => {};
  c.cancel = async () => {}; c.disconnect = () => {};
  return c;
}

async function startStack(t) {
  const prev = {MUSER_CLAUDE_FAKE: process.env.MUSER_CLAUDE_FAKE, MUSER_ENGINES: process.env.MUSER_ENGINES};
  process.env.MUSER_CLAUDE_FAKE = FAKE; delete process.env.MUSER_ENGINES; engines.resetDetection();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muser-remote-compat-'));
  const {Controller} = await import('../src/ui/controller.mjs');
  const host = new SessionsHost({
    create: async ({cwd, session}) => {
      const s = session && typeof session === 'object' ? session : sessions.create(cwd || dir);
      const agent = new Agent({client: stubMuseClient(), auth: {saved: {}, vm: async () => { throw new Error('no vm'); }}, cwd: cwd || dir, session: s, focusEnabled: false, provider: CLAUDE});
      agent.device = {connected: true, disconnect() {}};
      const controller = new Controller({agent, museName: 'm', version: 't', onExit() {}});
      return {agent, controller, museName: 'm'};
    },
    findSession: ref => sessions.find(ref),
    idleMs: 0,
  });
  const server = new GuiServer({host, token: 'test-token', port: 0, discoveryFile: path.join(dir, 'gui.json'), serverDiscoveryFile: path.join(dir, 'server.json'), accountsProvider: () => []});
  await server.start();
  t.after(async () => {
    try { server.remoteCompat?.dispose(); } catch {}
    await server.close(); await host.closeAll();
    for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    engines.resetDetection();
    fs.rmSync(dir, {recursive: true, force: true});
  });
  const base = 'http://127.0.0.1:' + server.port;
  const action = body => fetch(base + '/api/remote/action', {method: 'POST', headers: {...AUTH, 'content-type': 'application/json'}, body: JSON.stringify(body)}).then(async r => ({status: r.status, json: await r.json()}));
  return {server, base, action, dir};
}

// Reads SSE frames (data: <json>) from /api/remote/events into a list until stopped.
function subscribe(base) {
  const controller = new AbortController();
  const events = [];
  const done = (async () => {
    const r = await fetch(base + '/api/remote/events', {headers: AUTH, signal: controller.signal});
    const dec = new TextDecoder(); let buf = '';
    for await (const chunk of r.body) {
      buf += dec.decode(chunk, {stream: true});
      for (let i; (i = buf.indexOf('\n\n')) >= 0;) {
        const frame = buf.slice(0, i); buf = buf.slice(i + 2);
        const data = frame.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join('\n');
        if (data) events.push(JSON.parse(data));
      }
    }
  })().catch(() => {});
  return {events, stop: () => { controller.abort(); return done; }};
}
const waitFor = async (pred, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (pred()) return true; await new Promise(r => setTimeout(r, 25)); } return false; };

test('the phone channel lets the app\'s routes through, and nothing else new', () => {
  assert.equal(isAllowedChannelRequest('GET', '/api/remote/bootstrap?account=muser'), true);
  assert.equal(isAllowedChannelRequest('POST', '/api/remote/action'), true);
  assert.equal(isAllowedChannelRequest('POST', '/api/remote/upload?name=a.png&mime=image/png'), true);
  assert.equal(isAllowedChannelRequest('GET', '/api/remote/action'), false);
  assert.equal(isAllowedChannelRequest('POST', '/api/remote/bootstrap'), false);
  assert.equal(isAllowedChannelRequest('POST', '/api/remote/anything'), false);
  assert.equal(isAllowedChannelSubscription('/api/remote/events?account=muser'), true);
  assert.equal(isAllowedChannelSubscription('/api/remote/other'), false);
});

test('the app\'s routes need serve\'s token like every other route', async (t) => {
  const {base} = await startStack(t);
  const r = await fetch(base + '/api/remote/bootstrap');
  assert.equal(r.status, 401);
});

test('Codex Remote flow on muser: bootstrap, new chat, send, live events, read back', async (t) => {
  const {base, action, dir} = await startStack(t);
  const boot = await fetch(base + '/api/remote/bootstrap?account=muser', {headers: AUTH}).then(r => r.json());
  assert.equal(boot.ok, true);
  assert.deepEqual(boot.accounts.map(a => a.id), ['muser']);
  const created = await action({action: 'newThread', account: 'muser', cwd: dir});
  assert.equal(created.status, 200, JSON.stringify(created.json));
  const threadId = created.json.result.thread.id;
  assert.ok(threadId);
  const sub = subscribe(base);
  await waitFor(() => sub.events.some(e => e.type === 'ready'));
  const sent = await action({action: 'send', account: 'muser', threadId, text: 'hello'});
  assert.equal(sent.status, 200, JSON.stringify(sent.json));
  assert.ok(await waitFor(() => sub.events.some(e => e.type === 'rpc' && e.method === 'turn/completed')), 'the turn completes on the stream: ' + JSON.stringify(sub.events.map(e => e.method || e.type)));
  const methods = sub.events.filter(e => e.type === 'rpc').map(e => e.method);
  assert.ok(methods.includes('turn/started'));
  assert.ok(methods.includes('item/completed'));
  const read = await action({action: 'read', account: 'muser', threadId});
  assert.equal(read.status, 200, JSON.stringify(read.json));
  const items = (read.json.result.thread.turns || []).flatMap(turn => turn.items || []);
  assert.ok(items.some(i => i.type === 'agentMessage' && /All done\./.test(i.text || '')), JSON.stringify(items.map(i => [i.type, i.text || i.command])));
  assert.ok(items.some(i => i.type === 'commandExecution' || i.type === 'dynamicToolCall' || i.type === 'mcpToolCall'), 'the command shows as a tool item');
  const threads = await action({action: 'threads', account: 'muser'});
  assert.ok((threads.json.result.data || threads.json.result.threads || []).some(x => x.id === threadId));
  await sub.stop();
});

test('unknown actions and other accounts are refused with a clear error', async (t) => {
  const {action} = await startStack(t);
  const r1 = await action({action: 'androidUpdateTicket', account: 'muser'});
  assert.equal(r1.status, 400); assert.match(r1.json.error, /まだ対応していません/);
  const r2 = await action({action: 'threads', account: 'codex1'});
  assert.equal(r2.status, 400);
});
