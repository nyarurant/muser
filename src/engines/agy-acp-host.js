'use strict';
// Copied from gpt-accounts-dashboard lib/agy-acp-host.js (2026-12-08, the dashboard merge:
// ~/handoff/muser-merge-2026-12-08/PLAN.md). muser runs as the signed-in Windows user, who
// holds agy's Google login in the Credential Manager, so it calls this directly; the
// dashboard ran it inside its interactive user agent for the same reason. Each operation
// starts a short-lived `agy acp` (Agent Client Protocol, JSON-RPC over stdio),
// does one job, and exits; the conversation itself lives in agy's own store
// (~/.gemini/antigravity-cli), so nothing here has to survive a restart.
const fs = require("fs");
const path = require("path");
const { spawn, execFile } = require("child_process");

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CONFIG_VALUE_RE = /^[a-zA-Z0-9._-]{1,128}$/;
const AGY_MODES = new Set(["default", "accept-edits", "auto", "plan"]);
const MAX_STRING_CHARS = 24 * 1024;
const MAX_PROMPT_CHARS = 200_000;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_LIST_PAGES = 10;
const IMAGE_TYPES = new Map([
  [".png", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"],
  [".gif", "image/gif"], [".webp", "image/webp"],
]);

function resolveAgyBinary(runtime) {
  const candidate = path.join(runtime.localAppData, "agy", "bin", "agy.exe");
  return fs.existsSync(candidate) ? candidate : "agy";
}

// Keeps one streamed event well under the agent pipe's per-line limit: tool
// output and diffs can be megabytes, the phone only needs the start of them.
function trimStrings(value, limit = MAX_STRING_CHARS, depth = 0) {
  if (typeof value === "string") {
    return value.length <= limit ? value : `${value.slice(0, limit)}\n… truncated …`;
  }
  if (depth > 12 || value == null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.slice(0, 200).map((entry) => trimStrings(entry, limit, depth + 1));
  const result = {};
  for (const [key, entry] of Object.entries(value)) result[key] = trimStrings(entry, limit, depth + 1);
  return result;
}

// The phone never needs agy's full command catalog or model menu on every
// update; drop the bulky, purely informational updates before forwarding.
function forwardableUpdate(update) {
  const kind = update?.sessionUpdate;
  if (kind === "available_commands_update") return null;
  if (kind === "config_option_update") return null;
  return trimStrings(update);
}

class AcpProcess {
  constructor({ command, args = ["acp"], cwd, env, spawnProcess = spawn }) {
    this.nextId = 1;
    this.pending = new Map();
    this.notificationHandler = () => {};
    this.requestHandler = null;
    this.stderr = "";
    this.exited = false;
    this.child = spawnProcess(command, args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let buffer = "";
    this.child.stdout?.setEncoding("utf8");
    this.child.stderr?.setEncoding("utf8");
    this.child.stdout?.on("data", (chunk) => {
      buffer += chunk;
      while (true) {
        const newline = buffer.indexOf("\n");
        if (newline < 0) break;
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        this.handleLine(line);
      }
    });
    this.child.stderr?.on("data", (chunk) => { this.stderr = (this.stderr + chunk).slice(-4000); });
    this.closed = new Promise((resolve) => {
      const done = (code) => {
        if (this.exited) return;
        this.exited = true;
        const error = new Error(this.stderr.trim().split(/\r?\n/).pop() || `agy acp exited with ${code}`);
        for (const entry of this.pending.values()) entry.reject(error);
        this.pending.clear();
        resolve(code);
      };
      this.child.once("error", (error) => {
        this.stderr += `\n${error?.message || error}`;
        done(-1);
      });
      this.child.once("close", (code) => done(code));
    });
  }

  handleLine(line) {
    if (!line.trim()) return;
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message.method && message.id != null) {
      this.handleRequest(message);
      return;
    }
    if (message.method) {
      try { this.notificationHandler(message.method, message.params || {}); } catch {}
      return;
    }
    const entry = this.pending.get(message.id);
    if (!entry) return;
    this.pending.delete(message.id);
    if (message.error) {
      const error = new Error(String(message.error.message || "agy request failed").slice(0, 2000));
      error.code = message.error.code;
      entry.reject(error);
    } else {
      entry.resolve(message.result ?? {});
    }
  }

  handleRequest(message) {
    if (message.method === "session/request_permission" && typeof this.requestHandler === "function") {
      try { this.requestHandler(message); return; } catch {}
    }
    // fs/* and terminal/* are not offered in clientCapabilities; refuse anything else.
    this.write({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "method not supported by this client" } });
  }

  write(value) {
    if (this.exited || !this.child.stdin || this.child.stdin.destroyed) return false;
    try {
      this.child.stdin.write(`${JSON.stringify(value)}\n`, "utf8");
      return true;
    } catch {
      return false;
    }
  }

  call(method, params = {}) {
    if (this.exited) return Promise.reject(new Error("agy acp is not running"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      if (!this.write({ jsonrpc: "2.0", id, method, params })) {
        this.pending.delete(id);
        reject(new Error("agy acp input is closed"));
      }
    });
  }

  notify(method, params = {}) {
    return this.write({ jsonrpc: "2.0", method, params });
  }

  respond(id, result) {
    return this.write({ jsonrpc: "2.0", id, result });
  }

  onNotification(handler) { this.notificationHandler = handler; }
  onRequest(handler) { this.requestHandler = handler; }

  async initialize() {
    return this.call("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "muser", version: "1" },
    });
  }

  close() {
    if (this.exited) return this.closed;
    try { this.child.stdin?.end(); } catch {}
    const timer = setTimeout(() => {
      try { this.child.kill(); } catch {}
    }, 1500);
    timer.unref?.();
    return this.closed;
  }

  kill() {
    try { this.child.kill(); } catch {}
  }
}

function validSessionId(value) {
  const id = String(value || "");
  if (!UUID_RE.test(id)) throw new Error("invalid agy session id");
  return id;
}

function validCwd(value) {
  const cwd = typeof value === "string" ? value.trim() : "";
  if (!cwd || !path.isAbsolute(cwd)) throw new Error("agy working directory is unavailable");
  if (!fs.existsSync(cwd)) throw new Error("agy working directory does not exist");
  return cwd;
}

function promptBlocks(input) {
  const blocks = [];
  let chars = 0;
  for (const item of Array.isArray(input) ? input.slice(0, 32) : []) {
    if (item?.type === "text" && typeof item.text === "string" && item.text) {
      const text = item.text.slice(0, Math.max(0, MAX_PROMPT_CHARS - chars));
      chars += text.length;
      if (text) blocks.push({ type: "text", text });
    } else if (item?.type === "localImage" && typeof item.path === "string" && path.isAbsolute(item.path)) {
      const mimeType = IMAGE_TYPES.get(path.extname(item.path).toLowerCase());
      let stat = null;
      try { stat = fs.statSync(item.path); } catch {}
      if (mimeType && stat?.isFile() && stat.size <= MAX_IMAGE_BYTES) {
        blocks.push({ type: "image", mimeType, data: fs.readFileSync(item.path).toString("base64") });
      } else {
        blocks.push({ type: "text", text: `添付ファイルを確認してください: ${item.path}` });
      }
    } else if (item?.type === "localAudio" && typeof item.path === "string") {
      blocks.push({ type: "text", text: `添付ファイルを確認してください: ${item.path}` });
    }
  }
  if (!blocks.length) throw new Error("agy prompt is empty");
  return blocks;
}

function permissionOption(options, kinds) {
  const list = Array.isArray(options) ? options : [];
  for (const kind of kinds) {
    const found = list.find((option) => option?.kind === kind);
    if (found) return found;
  }
  return null;
}

// agy keeps its Google sign-in only in the Windows Credential Manager
// ("gemini:antigravity"). When it is missing, `agy -p` / `agy models` start
// an interactive OAuth flow and open a browser login page; the usage poll runs
// every few minutes, so a signed-out agy put a login page on the screen again
// and again. Background calls check for the sign-in first and skip agy without
// it. Only presence is checked: the secret is never read.
const AGY_CREDENTIAL_TARGET = "gemini:antigravity";
const AGY_LOGIN_CHECK_SCRIPT = `
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class AgyLoginCheck {
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CredRead(string target, int type, int flags, out IntPtr cred);
  [DllImport("advapi32.dll")] public static extern void CredFree(IntPtr cred);
}
'@
$p = [IntPtr]::Zero
if ([AgyLoginCheck]::CredRead('${AGY_CREDENTIAL_TARGET}', 1, 0, [ref]$p)) { [AgyLoginCheck]::CredFree($p); [Console]::Out.Write('yes') } else { [Console]::Out.Write('no') }
`;

function agyCredentialPresent({ execFileFn = execFile, platform = process.platform } = {}) {
  if (platform !== "win32") return Promise.resolve(true);
  const encoded = Buffer.from(AGY_LOGIN_CHECK_SCRIPT, "utf16le").toString("base64");
  return new Promise((resolve) => {
    execFileFn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
      { windowsHide: true, timeout: 20_000, maxBuffer: 64 * 1024 },
      (error, stdout) => {
        const answer = String(stdout || "").trim();
        // If the check itself fails, do not block agy: only a clear "no" skips it.
        resolve(error ? true : answer !== "no");
      });
  });
}

const AGY_SIGNED_OUT_MESSAGE = "agy is not signed in (no Antigravity login in Credential Manager); skipped so no login page opens";

class AgyAcpHost {
  constructor({ runtime, buildEnv, spawnProcess = spawn, execFileFn = execFile, resolveAgy = resolveAgyBinary, hasLogin }) {
    this.runtime = runtime;
    this.buildEnv = buildEnv;
    this.spawnProcess = spawnProcess;
    this.execFileFn = execFileFn;
    // Tests that stub execFileFn get no real Credential Manager check.
    this.hasLogin = hasLogin || (execFileFn === execFile ? () => agyCredentialPresent() : async () => true);
    this.resolveAgy = resolveAgy;
    this.turns = new Map();
    // agy 1.5.x keeps conversations in one local store; two processes that
    // create a conversation at the same moment collide there ("created
    // trajectory ... want trajectory ID ..." → "Failed to start Antigravity
    // conversation"). Running turns in parallel is fine, so only session/new
    // is serialized, across every agy process this agent starts.
    this.createChain = Promise.resolve();
  }

  serializeCreate(task) {
    const run = this.createChain.then(task, task);
    this.createChain = run.then(() => {}, () => {});
    return run;
  }

  available() {
    const binary = this.resolveAgy(this.runtime);
    return binary !== "agy" || fs.existsSync(path.join(this.runtime.userHome, ".gemini", "antigravity-cli"));
  }

  open(cwd, { dangerouslySkipPermissions = false } = {}) {
    const args = ["acp"];
    if (dangerouslySkipPermissions === true) args.push("--dangerously-skip-permissions");
    return new AcpProcess({
      command: this.resolveAgy(this.runtime),
      args,
      cwd: cwd || this.runtime.userHome,
      env: this.buildEnv(),
      spawnProcess: this.spawnProcess,
    });
  }

  async applySettings(acp, sessionId, settings = {}) {
    const result = {};
    const apply = async (configId, value) => {
      if (!value) return;
      if (!CONFIG_VALUE_RE.test(String(value))) throw new Error(`invalid agy ${configId}`);
      const response = await acp.call("session/set_config_option", { sessionId, configId, value: String(value) });
      if (Array.isArray(response?.configOptions)) result.configOptions = response.configOptions;
    };
    await apply("model", settings.model);
    await apply("thought_level", settings.effort);
    if (settings.mode) {
      if (!AGY_MODES.has(settings.mode)) throw new Error("invalid agy mode");
      await apply("mode", settings.mode);
    }
    return result;
  }

  // One streamed job: list / load / new / turn. `send(event)` forwards an event
  // to the dashboard; the returned value becomes the stream's final result.
  async stream(payload, send) {
    const op = payload?.op;
    if (op === "turn") return this.runTurn(payload, send);
    const acp = this.open(
      op === "list" ? this.runtime.userHome : validCwd(payload?.cwd),
      { dangerouslySkipPermissions: payload?.settings?.dangerouslySkipPermissions === true },
    );
    try {
      await acp.initialize();
      if (op === "list") {
        const sessions = [];
        let cursor;
        for (let page = 0; page < MAX_LIST_PAGES; page++) {
          const result = await acp.call("session/list", cursor ? { cursor } : {});
          if (Array.isArray(result?.sessions)) sessions.push(...result.sessions);
          cursor = typeof result?.nextCursor === "string" && result.nextCursor ? result.nextCursor : null;
          if (!cursor) break;
        }
        return { sessions: trimStrings(sessions, 2000) };
      }
      if (op === "load") {
        const sessionId = validSessionId(payload.sessionId);
        acp.onNotification((method, params) => {
          if (method !== "session/update" || params?.sessionId !== sessionId) return;
          const update = forwardableUpdate(params.update);
          if (update) send({ update });
        });
        const result = await acp.call("session/load", { sessionId, cwd: validCwd(payload.cwd), mcpServers: [] });
        return { sessionId, configOptions: trimStrings(result?.configOptions || [], 2000) };
      }
      if (op === "new") {
        const cwd = validCwd(payload.cwd);
        const create = () => acp.call("session/new", { cwd, mcpServers: [] });
        const result = await this.serializeCreate(async () => {
          try {
            return await create();
          } catch (error) {
            if (!/failed to start antigravity conversation/i.test(error?.message || "")) throw error;
            await new Promise((resolve) => setTimeout(resolve, 1500));
            return create();
          }
        });
        const sessionId = validSessionId(result?.sessionId);
        const applied = await this.applySettings(acp, sessionId, payload.settings || {});
        return {
          sessionId,
          // An empty list from set_config_option must not hide session/new's own menu.
          configOptions: trimStrings(applied.configOptions?.length ? applied.configOptions : result?.configOptions || [], 2000),
        };
      }
      throw new Error("unsupported agy operation");
    } finally {
      await acp.close();
    }
  }

  async runTurn(payload, send) {
    const sessionId = validSessionId(payload?.sessionId);
    const cwd = validCwd(payload?.cwd);
    if (this.turns.has(sessionId)) throw new Error("agy session already has a turn in progress");
    const prompt = promptBlocks(payload.input);
    const acp = this.open(cwd, {
      dangerouslySkipPermissions: payload?.settings?.dangerouslySkipPermissions === true,
    });
    const record = {
      acp,
      sessionId,
      autoApprove: payload.autoApprove !== false,
      pendingRequests: new Map(),
      cancelled: false,
    };
    this.turns.set(sessionId, record);
    let forwarding = false;
    acp.onNotification((method, params) => {
      if (!forwarding || method !== "session/update" || params?.sessionId !== sessionId) return;
      const update = forwardableUpdate(params.update);
      if (update) send({ update });
    });
    acp.onRequest((message) => {
      const params = message.params || {};
      if (params.sessionId !== sessionId) {
        acp.respond(message.id, { outcome: { outcome: "cancelled" } });
        return;
      }
      if (record.autoApprove) {
        const option = permissionOption(params.options, ["allow_once", "allow_always"]);
        acp.respond(message.id, option
          ? { outcome: { outcome: "selected", optionId: option.optionId } }
          : { outcome: { outcome: "cancelled" } });
        return;
      }
      const requestId = String(message.id);
      record.pendingRequests.set(requestId, { id: message.id, options: params.options || [] });
      send({ permission: { requestId, params: trimStrings(params, 8000) } });
    });
    try {
      await acp.initialize();
      try {
        await acp.call("session/resume", { sessionId, cwd, mcpServers: [] });
      } catch {
        // Older sessions or builds without resume: load replays history as
        // updates, which are not forwarded because forwarding is still off.
        await acp.call("session/load", { sessionId, cwd, mcpServers: [] });
      }
      await this.applySettings(acp, sessionId, payload.settings || {});
      forwarding = true;
      const result = await acp.call("session/prompt", { sessionId, prompt });
      return {
        sessionId,
        stopReason: record.cancelled ? "cancelled" : result?.stopReason || "end_turn",
        usage: result?.usage || null,
      };
    } finally {
      forwarding = false;
      record.pendingRequests.clear();
      if (this.turns.get(sessionId) === record) this.turns.delete(sessionId);
      await acp.close();
    }
  }

  stop(sessionId) {
    const id = validSessionId(sessionId);
    const record = this.turns.get(id);
    if (!record || record.acp.exited) return { stopped: false, reason: "not-running" };
    record.cancelled = true;
    for (const pending of record.pendingRequests.values()) {
      record.acp.respond(pending.id, { outcome: { outcome: "cancelled" } });
    }
    record.pendingRequests.clear();
    record.acp.notify("session/cancel", { sessionId: id });
    const timer = setTimeout(() => record.acp.kill(), 8000);
    timer.unref?.();
    return { stopped: true };
  }

  respond(payload) {
    const sessionId = validSessionId(payload?.sessionId);
    const requestId = String(payload?.requestId || "");
    const record = this.turns.get(sessionId);
    const pending = record?.pendingRequests.get(requestId);
    if (!record || !pending) throw new Error("agy permission request not found");
    let outcome;
    if (payload.decision === "cancel") {
      outcome = { outcome: "cancelled" };
    } else {
      const kinds = payload.decision === "accept" ? ["allow_once", "allow_always"]
        : payload.decision === "acceptForSession" ? ["allow_always", "allow_once"]
          : payload.decision === "decline" ? ["reject_once", "reject_always"]
            : null;
      if (!kinds) throw new Error("invalid agy permission decision");
      const option = permissionOption(pending.options, kinds);
      outcome = option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" };
    }
    if (!record.acp.respond(pending.id, { outcome })) throw new Error("agy permission response failed");
    record.pendingRequests.delete(requestId);
    return { sessionId, requestId, responded: true };
  }

  // `agy models`: one "<id>\t<label>" line per model (agy 1.5.x), after a "Fetching…" line.
  async models() {
    if (!(await this.hasLogin())) throw new Error(AGY_SIGNED_OUT_MESSAGE);
    return new Promise((resolve, reject) => {
      this.execFileFn(this.resolveAgy(this.runtime), ["models"], {
        cwd: this.runtime.userHome, env: this.buildEnv(), timeout: 45_000, windowsHide: true, maxBuffer: 1024 * 1024,
      }, (error, stdout) => {
        const list = String(stdout || "").split(/\r?\n/).map(l => l.split("\t")).filter(p => p.length >= 2 && p[0].trim() && !/\s/.test(p[0].trim())).map(p => ({ id: p[0].trim(), label: p[1].trim() || p[0].trim() }));
        if (!list.length) return reject(new Error(error?.message || "agy models listed nothing"));
        resolve(list);
      });
    });
  }

  async usage() {
    if (!(await this.hasLogin())) throw new Error(AGY_SIGNED_OUT_MESSAGE);
    return new Promise((resolve, reject) => {
      this.execFileFn(this.resolveAgy(this.runtime), ["-p", "/usage", "--output-format", "json"], {
        cwd: this.runtime.userHome,
        env: this.buildEnv(),
        timeout: 45_000,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      }, (error, stdout) => {
        let parsed = null;
        try { parsed = JSON.parse(String(stdout || "").trim()); } catch {}
        if (!parsed) return reject(new Error(error?.message || "agy /usage returned no JSON"));
        if (parsed.status && parsed.status !== "SUCCESS") {
          return reject(new Error(String(parsed.response || parsed.status).slice(0, 300)));
        }
        resolve({ data: trimStrings(parsed.command?.data || null, 4000) });
      });
    });
  }
}

module.exports = {
  AgyAcpHost,
  agyCredentialPresent,
  AcpProcess,
  resolveAgyBinary,
  trimStrings,
  forwardableUpdate,
  promptBlocks,
};
