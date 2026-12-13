'use strict';
// GUI protocol v8: each account's Muse picture is kept when a conversation on that account
// reads it, and GET /api/s/:id/account-avatar?id=<account> serves it to the account menu.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {EventEmitter} = require('node:events');

process.env.LOCALAPPDATA = fs.mkdtempSync(path.join(os.tmpdir(), 'muser-v8-data-'));
process.env.USERPROFILE = process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'muser-v8-home-'));

const avatars = require('../src/account-avatars');
const {GuiServer} = require('../src/gui-server');
const AUTH = {authorization: 'Bearer test-token'};
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

test('account-avatars: save, read back, one file per account, and ids that could leave the folder are refused', () => {
  assert.equal(avatars.has('a1'), false);
  assert.equal(avatars.save('a1', 'image/png', PNG), true);
  assert.deepEqual(avatars.read('a1'), {type: 'image/png', data: PNG});
  assert.equal(avatars.save('a1', 'image/webp', Buffer.from('RIFF')), true);
  assert.equal(avatars.read('a1').type, 'image/webp', 'the newer picture replaces the older one');
  assert.equal(fs.readdirSync(path.join(process.env.LOCALAPPDATA, 'muser', 'avatars')).filter(f => f.startsWith('a1.')).length, 1);
  for (const bad of ['..', '../x', 'a/b', 'a\b', '', null, 'x'.repeat(65)]) {
    assert.equal(avatars.save(bad, 'image/png', PNG), false, String(bad));
    assert.equal(avatars.read(bad), null, String(bad));
  }
  assert.equal(avatars.save('a2', 'text/html', Buffer.from('<x>')), false, 'only images');
});

class FakeAgent extends EventEmitter {
  constructor(cwd, accountId) {
    super();
    this.cwd = cwd; this.mode = 'default'; this.session = {id: 'sess-1', turns: 0};
    this.device = {connected: true}; this.nodeSlot = {slot: 1}; this.accountId = accountId; this.local = false;
    this.client = {status: 'connected', request: async (method, p) => p === '/identity' ? {avatar: {image_path: 'muse/face.png'}} : {contentType: 'image/png', data: PNG}};
  }
  async interrupt() {}
}
class FakeController {
  constructor(agent) { this.agent = agent; this.museName = 'm'; this.s = {entries: [], busy: false, queue: [], approval: null, mode: 'default', shells: [], todos: [], agents: []}; this.pending = []; this.outputs = []; }
  subscribe = () => () => {};
  get = () => this.s;
  set(patch) { this.s = {...this.s, ...patch}; }
}

test('reading the Muse picture keeps it for that account; account-avatar serves it, 404 for others', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muser-v8-srv-'));
  const agent = new FakeAgent(dir, 'acc-b'), controller = new FakeController(agent);
  const server = new GuiServer({controller, agent, token: 'test-token', port: 0, discoveryFile: path.join(dir, 'gui.json')});
  t.after(async () => { await server.close(); fs.rmSync(dir, {recursive: true, force: true}); });
  await server.start();
  const url = p => 'http://127.0.0.1:' + server.port + p;
  assert.equal((await fetch(url('/api/s/sess-1/account-avatar?id=acc-b'))).status, 401, 'Bearer auth as everywhere');
  assert.equal((await fetch(url('/api/s/sess-1/account-avatar?id=acc-b'), {headers: AUTH})).status, 404, 'nothing kept yet');
  const live = await fetch(url('/api/s/sess-1/muse-avatar'), {headers: AUTH});
  assert.equal(live.status, 200);
  const kept = await fetch(url('/api/s/sess-1/account-avatar?id=acc-b'), {headers: AUTH});
  assert.equal(kept.status, 200);
  assert.equal(kept.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await kept.arrayBuffer()), PNG);
  assert.equal((await fetch(url('/api/s/sess-1/account-avatar?id=other'), {headers: AUTH})).status, 404);
  assert.equal((await fetch(url('/api/s/sess-1/account-avatar?id=..%2F..%2Fx'), {headers: AUTH})).status, 404);
});
