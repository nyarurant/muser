// Minimal stand-in for `codex app-server` (v2 JSON-RPC over stdio). FAKE_CODEX_LOG (optional)
// gets one JSON line per message received. The prompt picks the scenario: "permission" asks a
// command approval and reports the decision, "wait" runs until turn/interrupt, "fail" fails the
// turn; anything else reasons, runs one command, edits a file, updates the plan and answers.
const fs = require('fs');

const THREAD = 'thr_fake_1';
const log = v => { if (process.env.FAKE_CODEX_LOG) fs.appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify(v) + '\n'); };
const send = v => process.stdout.write(JSON.stringify(v) + '\n');
const note = (method, params) => send({jsonrpc: '2.0', method, params: {threadId: THREAD, ...params}});
log({codexHome: process.env.CODEX_HOME || null});
let nextServerId = 500;
const waiting = new Map();
let interrupted = null;

function ask(method, params) {
  const id = nextServerId++;
  send({jsonrpc: '2.0', id, method, params: {threadId: THREAD, ...params}});
  return new Promise(r => waiting.set(id, r));
}

async function turn(turnId, text) {
  note('turn/started', {turn: {id: turnId, status: 'inProgress'}});
  if (text.includes('fail')) { note('error', {error: {message: 'stream disconnected'}, willRetry: false}); note('turn/completed', {turn: {id: turnId, status: 'failed', error: {message: 'stream disconnected'}}}); return; }
  if (text.includes('wait')) { await new Promise(r => { interrupted = r; }); note('turn/completed', {turn: {id: turnId, status: 'interrupted'}}); return; }
  note('item/started', {turnId, item: {id: 'rs_1', type: 'reasoning', summary: [], content: []}});
  note('item/reasoning/summaryTextDelta', {turnId, itemId: 'rs_1', delta: 'Plan the ', summaryIndex: 0});
  note('item/reasoning/summaryTextDelta', {turnId, itemId: 'rs_1', delta: 'change.', summaryIndex: 0});
  note('item/completed', {turnId, item: {id: 'rs_1', type: 'reasoning', summary: ['Plan the change.'], content: []}});
  if (text.includes('permission')) {
    note('item/started', {turnId, item: {id: 'cmd_p', type: 'commandExecution', command: 'rm -rf build', cwd: '/', status: 'inProgress'}});
    const answer = await ask('item/commandExecution/requestApproval', {turnId, itemId: 'cmd_p', command: 'rm -rf build', cwd: '/', reason: 'cleanup'});
    const ok = answer.decision === 'accept' || answer.decision === 'acceptForSession';
    note('item/completed', {turnId, item: {id: 'cmd_p', type: 'commandExecution', command: 'rm -rf build', status: ok ? 'completed' : 'declined', aggregatedOutput: '', exitCode: ok ? 0 : null}});
    note('item/agentMessage/delta', {turnId, itemId: 'msg_p', delta: 'decision=' + answer.decision});
    note('item/completed', {turnId, item: {id: 'msg_p', type: 'agentMessage', text: 'decision=' + answer.decision}});
    note('turn/completed', {turn: {id: turnId, status: 'completed'}});
    return;
  }
  note('turn/plan/updated', {turnId, plan: [{step: 'run it', status: 'completed'}, {step: 'edit it', status: 'inProgress'}]});
  note('item/agentMessage/delta', {turnId, itemId: 'msg_1', delta: 'Running.'});
  note('item/completed', {turnId, item: {id: 'msg_1', type: 'agentMessage', text: 'Running.'}});
  note('item/started', {turnId, item: {id: 'cmd_1', type: 'commandExecution', command: 'echo hi', cwd: '/', status: 'inProgress'}});
  note('item/completed', {turnId, item: {id: 'cmd_1', type: 'commandExecution', command: 'echo hi', status: 'completed', aggregatedOutput: 'hi\n', exitCode: 0}});
  note('item/started', {turnId, item: {id: 'fc_1', type: 'fileChange', changes: [{path: 'C:\\x\\a.txt', kind: {type: 'update'}, diff: '+hi'}], status: 'inProgress'}});
  note('item/completed', {turnId, item: {id: 'fc_1', type: 'fileChange', changes: [{path: 'C:\\x\\a.txt', kind: {type: 'update'}, diff: '+hi'}], status: 'completed'}});
  note('item/agentMessage/delta', {turnId, itemId: 'msg_2', delta: 'All '});
  note('item/agentMessage/delta', {turnId, itemId: 'msg_2', delta: 'done.'});
  note('item/completed', {turnId, item: {id: 'msg_2', type: 'agentMessage', text: 'All done.'}});
  note('turn/completed', {turn: {id: turnId, status: 'completed'}});
}

let buffer = '';
let turns = 0;
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buffer += chunk;
  for (let nl; (nl = buffer.indexOf('\n')) >= 0;) {
    const line = buffer.slice(0, nl); buffer = buffer.slice(nl + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    log(m);
    if (m.method == null && waiting.has(m.id)) { const r = waiting.get(m.id); waiting.delete(m.id); r(m.result || {}); continue; }
    const reply = result => send({jsonrpc: '2.0', id: m.id, result});
    switch (m.method) {
      case 'initialize': reply({userAgent: 'fake-codex/0'}); break;
      case 'initialized': break;
      case 'thread/start': reply({thread: {id: THREAD}}); break;
      case 'thread/resume': reply({thread: {id: m.params.threadId}}); break;
      case 'turn/start': {
        const turnId = 'turn_' + (++turns);
        reply({turn: {id: turnId, status: 'inProgress'}});
        turn(turnId, (m.params.input || []).map(i => i.text || '').join(''));
        break;
      }
      case 'turn/interrupt': reply({}); if (interrupted) interrupted(); break;
      case 'account/rateLimits/read': reply({rateLimits: {primary: {usedPercent: 12, windowDurationMins: 300, resetsAt: 1796735400}, secondary: {usedPercent: 40, windowDurationMins: 10080, resetsAt: 1797066000}}}); break;
      case 'model/list': reply({data: [{id: 'gpt-5.5', model: 'gpt-5.5', displayName: 'GPT-5.5'}, {id: 'gpt-5.5-mini', model: 'gpt-5.5-mini', displayName: 'GPT-5.5 mini'}]}); break;
      default: if (m.id != null) send({jsonrpc: '2.0', id: m.id, error: {code: -32601, message: 'unknown'}});
    }
  }
});
process.stdin.on('end', () => process.exit(0));
