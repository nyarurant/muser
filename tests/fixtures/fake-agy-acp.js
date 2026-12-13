// Minimal stand-in for `agy acp`: newline-delimited JSON-RPC over stdio with
// the session/update shapes observed from agy 1.5.18. FAKE_AGY_LOG (optional)
// receives one JSON line per request so tests can assert what was sent.
const fs = require("fs");

const SESSION = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
let buffer = "";
let nextServerId = 1000;
const waiting = new Map();
let cancelled = null;

function send(value) { process.stdout.write(`${JSON.stringify(value)}\n`); }
function update(sessionId, value) { send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: value } }); }
function log(value) { if (process.env.FAKE_AGY_LOG) fs.appendFileSync(process.env.FAKE_AGY_LOG, `${JSON.stringify(value)}\n`); }
function askPermission(sessionId) {
  const id = nextServerId++;
  send({
    jsonrpc: "2.0",
    id,
    method: "session/request_permission",
    params: {
      sessionId,
      toolCall: { toolCallId: "call_edit", title: "Write notes.txt", kind: "edit", rawInput: { Path: "notes.txt" } },
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "always", name: "Always", kind: "allow_always" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ],
    },
  });
  return new Promise((resolve) => waiting.set(id, resolve));
}

async function handle(message) {
  log({ method: message.method, params: message.params });
  const reply = (result) => send({ jsonrpc: "2.0", id: message.id, result });
  const params = message.params || {};
  switch (message.method) {
    case "initialize":
      return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, list: {} } } });
    case "session/list":
      return reply({ sessions: [
        { sessionId: SESSION, cwd: "/C:/Users/someone", title: "Fake session", updatedAt: "2026-11-27T08:00:00Z" },
      ] });
    case "session/new": {
      // FAKE_AGY_LOCK: fail like agy 1.5.x when another process creates a
      // conversation at the same moment.
      const lock = process.env.FAKE_AGY_LOCK;
      if (lock) {
        if (fs.existsSync(lock)) {
          return send({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: "Failed to start Antigravity conversation" } });
        }
        fs.writeFileSync(lock, String(process.pid));
        await new Promise((resolve) => setTimeout(resolve, 150));
        fs.rmSync(lock, { force: true });
      }
      return reply({ sessionId: SESSION, configOptions: [{ id: "model", options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }] }] });
    }
    case "session/set_config_option":
      return reply({ configOptions: [] });
    case "session/load":
      update(params.sessionId, { sessionUpdate: "available_commands_update", availableCommands: [{ name: "goal" }] });
      update(params.sessionId, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "hello" } });
      update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi there" } });
      return reply({ sessionId: params.sessionId, configOptions: [] });
    case "session/resume":
      if (process.env.FAKE_AGY_NO_RESUME) return send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "no resume" } });
      return reply({ sessionId: params.sessionId });
    case "session/prompt": {
      const sessionId = params.sessionId;
      const text = (params.prompt || []).map((block) => block.text || "").join("");
      update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } });
      if (text.includes("permission")) {
        const outcome = await askPermission(sessionId);
        update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `outcome=${JSON.stringify(outcome)}` } });
        return reply({ stopReason: "end_turn" });
      }
      if (text.includes("wait")) {
        await new Promise((resolve) => { cancelled = resolve; });
        return reply({ stopReason: "cancelled" });
      }
      update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Running " } });
      update(sessionId, { sessionUpdate: "tool_call", toolCallId: "call_1", name: "run_command", title: "echo hi", kind: "execute", status: "in_progress", rawInput: { CommandLine: "echo hi" } });
      update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "call_1", status: "completed", content: [{ type: "content", content: { type: "text", text: "hi\r\n" } }] });
      update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } });
      return reply({ stopReason: "end_turn", usage: { totalTokens: 10 } });
    }
    default:
      return send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "unknown" } });
  }
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    if (message.method === "session/cancel") {
      log({ method: message.method, params: message.params });
      if (cancelled) cancelled();
      continue;
    }
    if (!message.method && waiting.has(message.id)) {
      waiting.get(message.id)(message.result?.outcome || null);
      waiting.delete(message.id);
      continue;
    }
    handle(message);
  }
});
process.stdin.on("end", () => process.exit(0));
