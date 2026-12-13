// Minimal stand-in for `claude --print --input-format stream-json --output-format stream-json
// --include-partial-messages`: reads the user message from stdin and streams the event shapes
// Claude Code 2.1 writes. FAKE_CLAUDE_LOG (optional) gets {args} once and each stdin frame.
// The prompt picks the scenario: "permission" asks can_use_tool and reports the answer,
// "wait" hangs until killed, "fail" ends with an error result; anything else thinks, runs one
// Bash command and answers.
const fs = require('fs');

const log = value => { if (process.env.FAKE_CLAUDE_LOG) fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify(value) + '\n'); };
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
log({args: process.argv.slice(2), configDir: process.env.CLAUDE_CONFIG_DIR || null});
const sessionArg = process.argv.indexOf('--session-id') >= 0 ? process.argv[process.argv.indexOf('--session-id') + 1] : process.argv[process.argv.indexOf('--resume') + 1];
const session = sessionArg || 'none';
const stream = event => send({type: 'stream_event', session_id: session, parent_tool_use_id: null, event});
let index = 0;
function textBlock(kind, text) {
  const i = index++;
  stream({type: 'content_block_start', index: i, content_block: kind === 'text' ? {type: 'text', text: ''} : {type: 'thinking', thinking: ''}});
  for (const piece of text.match(/.{1,6}/gs) || []) stream({type: 'content_block_delta', index: i, delta: kind === 'text' ? {type: 'text_delta', text: piece} : {type: 'thinking_delta', thinking: piece}});
  stream({type: 'content_block_stop', index: i});
}
const result = (extra = {}) => send({type: 'result', subtype: 'success', is_error: false, session_id: session, result: 'done', usage: {input_tokens: 10, output_tokens: 5}, ...extra});

let buffer = '';
let waitingPermission = null;
let prompted = false;
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buffer += chunk;
  for (let nl; (nl = buffer.indexOf('\n')) >= 0;) {
    const line = buffer.slice(0, nl); buffer = buffer.slice(nl + 1);
    if (!line.trim()) continue;
    const frame = JSON.parse(line);
    log({stdin: frame});
    if (frame.type === 'control_response' && waitingPermission) { const r = waitingPermission; waitingPermission = null; r(frame.response.response); continue; }
    if (frame.type === 'user' && !prompted) { prompted = true; run(frame.message.content.map(p => p.text || '').join('')); }
  }
});
process.stdin.on('end', () => { if (!prompted) process.exit(0); });

async function run(text) {
  send({type: 'system', subtype: 'init', session_id: session, cwd: process.cwd()});
  if (text.includes('wait')) { setInterval(() => {}, 1000); return; }
  if (text.includes('fail')) { send({type: 'result', subtype: 'error_during_execution', is_error: true, session_id: session, result: 'API Error: overloaded'}); process.exit(1); }
  send({type: 'rate_limit_event', rate_limit_info: {status: 'allowed', unifiedWindows: {five_hour: {utilization: 0.31, resetsAt: 1796735400, status: 'allowed'}, seven_day: {utilization: 0.375, resetsAt: 1797066000, status: 'allowed'}}}});
  textBlock('thinking', 'Let me look first.');
  if (text.includes('permission')) {
    send({type: 'assistant', session_id: session, parent_tool_use_id: null, message: {content: [{type: 'tool_use', id: 'toolu_w', name: 'Write', input: {file_path: 'C:\\x\\notes.txt', content: 'hi'}}]}});
    send({type: 'control_request', request_id: 'req-1', request: {subtype: 'can_use_tool', tool_name: 'Write', input: {file_path: 'C:\\x\\notes.txt', content: 'hi'}}});
    const answer = await new Promise(r => { waitingPermission = r; });
    send({type: 'user', session_id: session, parent_tool_use_id: null, message: {content: [{type: 'tool_result', tool_use_id: 'toolu_w', content: answer.behavior === 'allow' ? 'written' : 'denied', is_error: answer.behavior !== 'allow'}]}});
    textBlock('text', 'behavior=' + answer.behavior);
    result();
    return;
  }
  textBlock('text', 'Running it.');
  send({type: 'assistant', session_id: session, parent_tool_use_id: null, message: {content: [{type: 'thinking', thinking: 'Let me look first.'}, {type: 'text', text: 'Running it.'}, {type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {command: 'echo hi', description: 'Say hi'}}]}});
  send({type: 'user', session_id: session, parent_tool_use_id: null, message: {content: [{type: 'tool_result', tool_use_id: 'toolu_1', content: 'hi\n', is_error: false}]}});
  send({type: 'assistant', session_id: session, parent_tool_use_id: null, message: {content: [{type: 'tool_use', id: 'toolu_2', name: 'TodoWrite', input: {todos: [{content: 'say hi', status: 'completed', activeForm: 'Saying hi'}]}}]}});
  send({type: 'user', session_id: session, parent_tool_use_id: null, message: {content: [{type: 'tool_result', tool_use_id: 'toolu_2', content: 'ok'}]}});
  textBlock('text', 'All done.');
  result();
}
