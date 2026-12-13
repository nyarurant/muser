"use strict";

// muser (the Muse CLI, ~/muser) as a Remote provider next to Codex, Claude and
// agy. muser keeps its own resident Muser Server (docs/gui-protocol.md in the
// muser repository): one HTTP+SSE server on 127.0.0.1 that holds every open
// conversation. It writes ~/.muser/server.json ({pid, port, token}); every call
// carries that token as a Bearer header. This provider maps the server's
// conversations, entries and live state onto the same thread/turn/item events
// the Codex App Server sends, so the phone renders muser with its existing code.
//
// Which process serves: the user's own Muser Server when it is running (the
// usual case, started at sign-in). When none answers — nobody signed in — the
// MuserServerLauncher below starts one in this service process; muser reads
// its logins in the shared form (`muser server share-login`).

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { readJsonWithBackup, writeJsonAtomic } = require("./atomic-json");
const { pathReachableSync } = require("./bounded-path");

const MUSER_ACCOUNT = "muser";
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AP_REQUEST_RE = /^muser-ap:([0-9a-f-]{36}):([A-Za-z0-9._:-]{1,128})$/i;
const ASK_REQUEST_RE = /^muser-ask:([0-9a-f-]{36}):([A-Za-z0-9._:-]{1,128})$/i;
const MUSER_MODES = ["default", "auto-edit", "plan", "bypass"];
const MAX_TEXT_CHARS = 128 * 1024;
const MAX_INSTRUCTION_BYTES = 128 * 1024;
const INSTRUCTION_FILES = ["AGENTS.md", "CLAUDE.md", "MUSE.md", path.join(".muser", "instructions.md")];
const IDLE_WATCH_MS = 10 * 60 * 1000;
const LIST_TTL_MS = 10_000;

function cleanText(value, limit = MAX_TEXT_CHARS) {
  const text = typeof value === "string" ? value : "";
  return text.length <= limit ? text : `${text.slice(0, Math.max(0, limit - 18))}\n… truncated …`;
}

function oneLine(value, limit = 100) {
  const text = cleanText(String(value ?? ""), limit * 4).replace(/\s+/g, " ").trim();
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

// The phone and the dashboard accept model ids matching [a-zA-Z0-9._-]; muser's
// model keys look like "muse:default" or "colab".
function modelIdForKey(key) { return String(key || "").replace(/:/g, "--"); }

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

// ---------------------------------------------------------------------------
// Talking to a Muser Server

class MuserServerClient {
  constructor({ userHome, fetchImpl = globalThis.fetch, timeoutMs = 30_000 }) {
    this.discoveryPath = path.join(userHome, ".muser", "server.json");
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  discovery() {
    try {
      const value = JSON.parse(fs.readFileSync(this.discoveryPath, "utf8"));
      if (!value || !Number.isInteger(value.port) || typeof value.token !== "string" || !value.token) return null;
      return value;
    } catch {
      return null;
    }
  }

  async request(method, route, body, { timeoutMs = this.timeoutMs } = {}) {
    const info = this.discovery();
    if (!info) throw httpError(503, "muser のサーバーが動いていません");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    let response;
    try {
      response = await this.fetch(`http://127.0.0.1:${info.port}${route}`, {
        method,
        headers: { authorization: `Bearer ${info.token}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
      throw httpError(503, `muser のサーバーにつながりません: ${error.name === "AbortError" ? "時間切れ" : error.message}`);
    } finally {
      clearTimeout(timer);
    }
    const text = await response.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch {}
    if (!response.ok) throw httpError(response.status, (json && json.error) || `muser: HTTP ${response.status}`);
    return json;
  }

  async alive() {
    const info = this.discovery();
    if (!info) return null;
    try {
      const server = await this.request("GET", "/api/server", undefined, { timeoutMs: 4000 });
      return server && Array.isArray(server.sessions) ? server : null;
    } catch {
      return null;
    }
  }

  // Server-sent events: {kind: state | entry | entries-reset | event | server}.
  events(route, onEvent, onClose) {
    const info = this.discovery();
    const controller = new AbortController();
    let closed = false;
    const finish = (error) => {
      if (closed) return;
      closed = true;
      try { onClose?.(error); } catch {}
    };
    if (!info) {
      setImmediate(() => finish(new Error("muser のサーバーが動いていません")));
      return () => {};
    }
    (async () => {
      const response = await this.fetch(`http://127.0.0.1:${info.port}${route}`, {
        headers: { authorization: `Bearer ${info.token}`, accept: "text/event-stream" },
        signal: controller.signal,
      });
      if (!response.ok || !response.body) throw new Error(`muser events: HTTP ${response.status}`);
      const decoder = new TextDecoder();
      let buffer = "";
      for await (const chunk of response.body) {
        buffer += decoder.decode(chunk, { stream: true });
        let index;
        while ((index = buffer.indexOf("\n\n")) >= 0) {
          const frame = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          const data = frame.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
          if (!data) continue;
          let event;
          try { event = JSON.parse(data); } catch { continue; }
          try { onEvent(event); } catch {}
        }
      }
      finish(null);
    })().catch((error) => finish(error));
    return () => {
      controller.abort();
      finish(null);
    };
  }
}

// ---------------------------------------------------------------------------
// Making sure a Muser Server runs

// The user's own server is preferred. When the signed-in user agent answers,
// it is asked to start muser in the user's session (as the sign-in would).
// When nobody is signed in, a server is started here, in the service account,
// on the user's profile; it is stopped again once the user is back and it has
// nothing in progress, and the user's own server is started in its place.
class MuserServerLauncher {
  constructor({ client, userHome, muserBin, userAgent = null, log = () => {}, spawnProcess = spawn, logPath = "" }) {
    this.client = client;
    this.userHome = userHome;
    this.muserBin = muserBin;
    this.userAgent = userAgent;
    this.log = log;
    this.spawnProcess = spawnProcess;
    this.logPath = logPath;
    this.child = null;
    this.starting = null;
    this.handoverTimer = null;
  }

  installed() { return fs.existsSync(this.muserBin); }

  async userAgentAvailable() {
    if (!this.userAgent || typeof this.userAgent.probe !== "function") return false;
    try {
      const result = await this.userAgent.probe();
      return !!(result && result.ok && result.available);
    } catch {
      return false;
    }
  }

  ensure() {
    if (this.starting) return this.starting;
    this.starting = this.ensureNow().finally(() => { this.starting = null; });
    return this.starting;
  }

  async ensureNow() {
    if (await this.client.alive()) return true;
    if (!this.installed()) throw httpError(503, "この PC に muser が見つかりません");
    if (await this.userAgentAvailable() && typeof this.userAgent.startMuserServer === "function") {
      try {
        await this.userAgent.startMuserServer();
        if (await this.waitAlive(30_000)) {
          this.log("[muser] started the user's Muser Server through the interactive agent");
          return true;
        }
      } catch (error) {
        this.log(`[muser] user-side start failed: ${error.message || error}`);
      }
    }
    this.startHere();
    if (await this.waitAlive(45_000)) {
      this.log(`[muser] Muser Server started in the service account (pid ${this.child?.pid || "?"})`);
      this.scheduleHandover();
      return true;
    }
    throw httpError(503, "muser のサーバーを起動できませんでした");
  }

  startHere() {
    if (this.child && this.child.exitCode === null) return;
    const home = this.userHome;
    const env = {
      ...process.env,
      USERPROFILE: home,
      HOME: home,
      LOCALAPPDATA: path.join(home, "AppData", "Local"),
      APPDATA: path.join(home, "AppData", "Roaming"),
      MUSER_BACKGROUND: "1",
    };
    let out = "ignore";
    if (this.logPath) {
      try { out = fs.openSync(this.logPath, "a"); } catch { out = "ignore"; }
    }
    this.child = this.spawnProcess(process.execPath, [this.muserBin, "serve", "--no-link"], {
      cwd: home,
      env,
      windowsHide: true,
      stdio: ["ignore", out, out],
    });
    if (typeof out === "number") { try { fs.closeSync(out); } catch {} }
    const child = this.child;
    child.on?.("exit", (code) => {
      this.log(`[muser] service-account Muser Server exited (${code})`);
      if (this.child === child) this.child = null;
    });
    child.on?.("error", (error) => this.log(`[muser] service-account Muser Server failed: ${error.message}`));
  }

  async waitAlive(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await this.client.alive()) return true;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    return false;
  }

  ownsServer() {
    const info = this.client.discovery();
    return !!(this.child && this.child.exitCode === null && info && info.pid === this.child.pid);
  }

  scheduleHandover() {
    if (this.handoverTimer) return;
    this.handoverTimer = setInterval(() => {
      this.handover().catch((error) => this.log(`[muser] handover check failed: ${error.message || error}`));
    }, 60_000);
    this.handoverTimer.unref?.();
  }

  async handover() {
    if (!this.child || this.child.exitCode !== null) {
      clearInterval(this.handoverTimer);
      this.handoverTimer = null;
      return;
    }
    if (!(await this.userAgentAvailable())) return;
    const server = await this.client.alive();
    if (server && server.sessions.some((session) => session.busy || session.approval)) return;
    this.log("[muser] user signed in: stopping the service-account Muser Server");
    try { await this.client.request("POST", "/api/server/stop", {}, { timeoutMs: 10_000 }); } catch {}
    const child = this.child;
    await new Promise((resolve) => {
      if (!child || child.exitCode !== null) return resolve();
      const timer = setTimeout(() => { try { child.kill(); } catch {} resolve(); }, 15_000);
      child.once("exit", () => { clearTimeout(timer); resolve(); });
    });
    this.child = null;
    clearInterval(this.handoverTimer);
    this.handoverTimer = null;
    if (typeof this.userAgent.startMuserServer === "function") {
      try { await this.userAgent.startMuserServer(); } catch (error) {
        this.log(`[muser] user-side start after handover failed: ${error.message || error}`);
      }
    }
  }

  dispose() {
    clearInterval(this.handoverTimer);
    this.handoverTimer = null;
    // The service-side server is this process's child; it ends with it.
  }
}

// ---------------------------------------------------------------------------
// muser entries -> Codex-shaped items

function toolLabel(call) {
  const command = oneLine(call?.command || "tool", 80);
  const summary = oneLine(call?.summary || "", 300);
  return summary ? `${command} ${summary}` : command;
}

function toolItem(call, idPrefix, status) {
  const tail = Array.isArray(call?.view?.tail) ? call.view.tail.join("\n") : "";
  const failed = call?.ok === false;
  const output = [tail, failed && call?.error ? String(call.error) : ""].filter(Boolean).join("\n");
  return {
    id: `${idPrefix}tool-${String(call?.id || crypto.randomUUID()).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 100)}`,
    type: "dynamicToolCall",
    tool: toolLabel(call),
    arguments: call?.params && typeof call.params === "object" && !Array.isArray(call.params) ? call.params : {},
    status: status || (failed ? "failed" : "completed"),
    output: cleanText(output, 64 * 1024),
  };
}

function messageItem(id, text, phase) {
  const clean = cleanText(text);
  return { id, type: "agentMessage", phase, text: clean, content: [{ type: "text", text: clean }] };
}

function userItem(id, text) {
  const clean = cleanText(String(text || ""));
  return { id, type: "userMessage", text: clean, content: [{ type: "text", text: clean }] };
}

// One conversation's entries (oldest first) -> turns. A user entry opens a
// turn; md entries make one message until a gap / tool / user / end; the
// turn's last message after its last tool is the final answer.
function entriesToTurns(entries, { sessionId = "", busy = false } = {}) {
  const prefix = `muser-${sessionId.slice(0, 8)}-`;
  const turns = [];
  let turn = null;
  let message = null;
  let title = "";
  let preview = "";
  const ensureTurn = (entryId) => {
    if (!turn) {
      turn = { id: `${prefix}turn-${entryId}`, status: "completed", items: [] };
      turns.push(turn);
    }
    return turn;
  };
  const closeMessage = () => {
    if (message && message.text.trim()) turn.items.push(messageItem(message.id, message.text, "commentary"));
    message = null;
  };
  for (const entry of Array.isArray(entries) ? entries : []) {
    const type = entry?.type;
    const entryId = entry?.id ?? turns.length;
    if (type === "user") {
      if (turn) closeMessage();
      turn = null;
      ensureTurn(entryId).items.push(userItem(`${prefix}user-${entryId}`, entry.text));
      if (!title) title = oneLine(entry.text, 80);
      continue;
    }
    if (type === "md") {
      ensureTurn(entryId);
      const src = String(entry.src || "");
      if (message && entry.first === false) message.text += `\n${src}`;
      else { closeMessage(); message = { id: `${prefix}msg-${entryId}`, text: src }; }
      continue;
    }
    if (type === "gap") { if (turn) closeMessage(); continue; }
    if (type === "tool" && entry.call) {
      ensureTurn(entryId);
      closeMessage();
      turn.items.push(toolItem(entry.call, prefix));
      continue;
    }
    if (type === "past") {
      ensureTurn(entryId);
      closeMessage();
      const tools = Array.isArray(entry.tools) ? entry.tools : [];
      tools.slice(0, 200).forEach((tool, index) => {
        turn.items.push({
          id: `${prefix}past-${entryId}-${index}`,
          type: "dynamicToolCall",
          tool: oneLine(typeof tool === "string" ? tool : toolLabel(tool), 300),
          arguments: {},
          status: tool && tool.ok === false ? "failed" : "completed",
          output: "",
        });
      });
      continue;
    }
    if (type === "agent" && entry.snap) {
      ensureTurn(entryId);
      closeMessage();
      turn.items.push({
        id: `${prefix}agent-${entryId}`,
        type: "dynamicToolCall",
        tool: oneLine(`agent ${entry.snap.tag || ""} ${entry.snap.task || entry.snap.title || ""}`, 300),
        arguments: {},
        status: entry.snap.state === "failed" ? "failed" : "completed",
        output: cleanText(String(entry.snap.result || entry.snap.summary || ""), 16 * 1024),
      });
      continue;
    }
    if (type === "end") {
      if (!turn) continue;
      closeMessage();
      if (entry.ok === false && entry.error) {
        turn.items.push(messageItem(`${prefix}err-${entryId}`, `⚠ ${String(entry.error)}`, "commentary"));
        turn.status = "failed";
      }
      turn = null;
      continue;
    }
  }
  if (turn) closeMessage();
  for (const entry of turns) {
    let lastMessage = -1;
    let lastTool = -1;
    entry.items.forEach((item, index) => {
      if (item.type === "agentMessage") lastMessage = index;
      if (item.type === "dynamicToolCall") lastTool = index;
    });
    if (lastMessage >= 0 && lastMessage > lastTool && !entry.items[lastMessage].id.includes("-err-")) {
      entry.items[lastMessage].phase = "final_answer";
      preview = oneLine(entry.items[lastMessage].text, 120);
    }
  }
  if (busy && turns.length) turns[turns.length - 1].status = "inProgress";
  return { turns, title, preview };
}

function questionsFrom(question) {
  const list = Array.isArray(question?.questions) ? question.questions : [];
  return list.slice(0, 16).map((entry, index) => ({
    id: `question-${index + 1}`,
    header: oneLine(entry?.header || "質問", 60),
    question: cleanText(String(entry?.question ?? ""), 8 * 1024),
    options: (Array.isArray(entry?.options) ? entry.options : []).slice(0, 32)
      .map((option) => ({
        label: oneLine(typeof option === "string" ? option : option?.label, 500),
        ...(option && typeof option === "object" && option.description ? { description: oneLine(option.description, 500) } : {}),
      }))
      .filter((option) => option.label),
    isOther: true,
    multiSelect: entry?.multiSelect === true || entry?.multi_select === true,
  })).filter((entry) => entry.question || entry.options.length);
}

function answerText(questions, answers) {
  const values = questions.map((question) => {
    const raw = answers?.[question.id];
    const list = raw && typeof raw === "object" && !Array.isArray(raw) && Array.isArray(raw.answers) ? raw.answers
      : Array.isArray(raw) ? raw : [raw];
    return { question, value: list.map((value) => String(value ?? "").trim()).filter(Boolean).join(", ").slice(0, 4000) };
  }).filter((entry) => entry.value);
  if (!values.length) return "";
  if (questions.length === 1) return values[0].value;
  return values.map(({ question, value }) => `${oneLine(question.question, 300)}: ${value}`).join("\n");
}

// Remote settings -> muser's own modes. Like Claude and agy, the phone's
// default (no approvals, full access) runs without asking. The phone's
// `permissionMode` carries muser's own mode names; its `mode` is Codex's
// collaboration mode ("default" / "plan"), so only "plan" counts there.
function muserMode(settings = {}) {
  if (MUSER_MODES.includes(String(settings.permissionMode || ""))) return String(settings.permissionMode);
  if (settings.mode === "plan") return "plan";
  if (settings.mode === "auto-edit" || settings.mode === "bypass") return settings.mode;
  if (settings.approvalPolicy === "on-request" || settings.approvalPolicy === "untrusted") return "default";
  return "bypass";
}

// ---------------------------------------------------------------------------

class MuserRemoteProvider {
  constructor({ userHome, dashboardRoot, client, launcher, listTtlMs = LIST_TTL_MS, log = () => {} }) {
    this.userHome = path.resolve(userHome);
    this.metadataPath = path.join(dashboardRoot, "runtime", "muser-remote-sessions.json");
    this.client = client;
    this.launcher = launcher;
    this.listTtlMs = listTtlMs;
    this.log = log;
    this.eventSink = () => {};
    this.watches = new Map(); // sessionId -> live watch over the server's SSE
    this.modelKeys = new Map(); // phone model id -> muser model key
    this.modelCache = null;
    this.listCache = null;
  }

  setEventSink(sink) { this.eventSink = typeof sink === "function" ? sink : () => {}; }

  available() { return !!this.launcher && this.launcher.installed(); }

  accountIds() { return [MUSER_ACCOUNT]; }

  account(usage = {}, id = MUSER_ACCOUNT) {
    const busy = [...this.watches.values()].some((watch) => watch.active);
    return {
      id,
      label: "muser",
      provider: "muser",
      email: null,
      plan: usage.plan || null,
      primary: usage.primary?.remainPercent ?? null,
      secondary: usage.secondary?.remainPercent ?? null,
      primaryResetsAt: usage.primary?.resetsAt || null,
      secondaryResetsAt: usage.secondary?.resetsAt || null,
      quotaGroups: null,
      usage: null,
      error: usage.error || null,
      updatedAt: usage.updatedAt || null,
      executionMode: busy ? "interactive" : "idle",
      executionUser: null,
    };
  }

  emitRpc(method, params) { this.eventSink({ type: "rpc", account: MUSER_ACCOUNT, method, params }); }

  async api(method, route, body, options) {
    await this.launcher.ensure();
    return this.client.request(method, route, body, options);
  }

  loadMetadata() {
    const value = readJsonWithBackup(this.metadataPath, { version: 1, sessions: {} });
    return value && value.version === 1 && value.sessions && typeof value.sessions === "object" ? value : { version: 1, sessions: {} };
  }

  saveMetadata(value) { writeJsonAtomic(this.metadataPath, value); }

  updateMeta(sessionId, patch) {
    const metadata = this.loadMetadata();
    metadata.sessions[sessionId] = { ...(metadata.sessions[sessionId] || {}), ...patch, updatedAt: new Date().toISOString() };
    this.saveMetadata(metadata);
  }

  validSession(sessionId) {
    const id = String(sessionId || "");
    if (!SESSION_ID_RE.test(id)) throw httpError(400, "invalid muser session id");
    return id;
  }

  // ---- models ----

  async models() {
    if (this.modelCache && Date.now() - this.modelCache.at < 60_000) return { data: this.modelCache.data };
    const server = await this.api("GET", "/api/server");
    const sessionId = server.sessions[0]?.id;
    let models = [];
    if (sessionId) {
      try { models = (await this.client.request("GET", `/api/s/${sessionId}/models?engines=1`))?.models || []; } catch {}
    }
    const data = models.filter((model) => model && typeof model.key === "string").map((model) => {
      const id = modelIdForKey(model.key);
      this.modelKeys.set(id, model.key);
      return {
        id,
        model: id,
        displayName: oneLine(model.label || model.key, 120),
        group: model.kind === "local" ? "local" : "muse",
        supportedReasoningEfforts: [],
        defaultReasoningEffort: null,
        isDefault: model.current === true,
      };
    });
    this.modelCache = { at: Date.now(), data };
    return { data };
  }

  async modelKeyFor(id) {
    if (!id) return "";
    if (!this.modelKeys.has(id)) { this.modelCache = null; await this.models(); }
    return this.modelKeys.get(id) || "";
  }

  // ---- threads ----

  async listThreads() {
    if (this.listCache && Date.now() - this.listCache.at < this.listTtlMs) return { data: this.listCache.data };
    const result = await this.api("GET", "/api/sessions?limit=100");
    const metadata = this.loadMetadata();
    const data = [];
    for (const session of Array.isArray(result?.sessions) ? result.sessions : []) {
      const id = String(session?.id || "");
      if (!SESSION_ID_RE.test(id)) continue;
      const meta = metadata.sessions[id] || {};
      if (meta.hidden === true) continue;
      const title = meta.name || (typeof session.title === "string" && session.title.trim()) || meta.firstText || "muser の会話";
      data.push({
        id,
        title,
        name: meta.name || null,
        preview: meta.lastText || "",
        cwd: session.cwd || meta.cwd || "",
        updatedAt: new Date(Number(session.updated || session.created || 0) || Date.parse(meta.updatedAt || 0) || 0).toISOString(),
      });
    }
    data.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    this.listCache = { at: Date.now(), data };
    return { data };
  }

  async searchThreads(query) {
    const needle = String(query || "").trim().toLowerCase();
    const data = (await this.listThreads()).data.filter((thread) => !needle
      || `${thread.title || ""}\n${thread.preview || ""}\n${thread.cwd || ""}`.toLowerCase().includes(needle));
    return { data };
  }

  async createThread(options = {}) {
    const cwd = options.cwd;
    const mode = muserMode(options);
    const created = await this.api("POST", "/api/sessions", { cwd, mode });
    const id = String(created?.id || "");
    if (!SESSION_ID_RE.test(id)) throw new Error("muser did not return a session id");
    const key = await this.modelKeyFor(options.model);
    if (key) {
      try { await this.client.request("POST", `/api/s/${id}/model`, { key, engines: true }); } catch (error) {
        this.log(`[muser] model switch on new session failed: ${error.message}`);
      }
    }
    this.updateMeta(id, { cwd, mode, createdHere: true });
    this.listCache = null;
    this.eventSink({ type: "sessionsChanged", account: MUSER_ACCOUNT, at: Date.now() });
    return { thread: { id, title: "新しい muser の会話", cwd, turns: [] } };
  }

  async openSession(sessionId) {
    const server = await this.api("GET", "/api/server");
    if (!server.sessions.some((session) => session.id === sessionId)) {
      await this.client.request("POST", `/api/sessions/${sessionId}/open`, {});
    }
  }

  async readThread(sessionId, historyLimit = 80) {
    const id = this.validSession(sessionId);
    await this.openSession(id);
    const state = await this.client.request("GET", `/api/s/${id}/state`);
    this.watch(id);
    const parsed = entriesToTurns(state?.entries || [], { sessionId: id, busy: state?.busy === true });
    let turns = parsed.turns;
    const all = turns.reduce((sum, turn) => sum + turn.items.length, 0);
    let truncated = false;
    if (historyLimit > 0 && all > historyLimit) {
      truncated = true;
      let remaining = historyLimit;
      const kept = [];
      for (let index = turns.length - 1; index >= 0 && remaining > 0; index--) {
        const items = turns[index].items.slice(Math.max(0, turns[index].items.length - remaining));
        remaining -= items.length;
        kept.unshift({ ...turns[index], items });
      }
      turns = kept;
    }
    const meta = this.loadMetadata().sessions[id] || {};
    const watch = this.watches.get(id);
    if (watch?.active && turns.length) turns[turns.length - 1].id = watch.active.turnId;
    const thread = {
      id,
      title: meta.name || state?.session?.title || parsed.title || "muser の会話",
      name: meta.name || null,
      preview: parsed.preview,
      cwd: state?.cwd || meta.cwd || "",
      updatedAt: meta.updatedAt || new Date().toISOString(),
      turns,
      remoteHistory: { totalItems: all, returnedItems: turns.reduce((sum, turn) => sum + turn.items.length, 0), truncated },
      muserSettings: { mode: state?.mode || "", provider: state?.provider || null },
    };
    return { thread, account: MUSER_ACCOUNT, historySource: "muser-server" };
  }

  async updateSettings(sessionId, settings = {}) {
    const id = this.validSession(sessionId);
    const patch = {};
    const hasMode = MUSER_MODES.includes(String(settings.permissionMode || ""))
      || ["plan", "auto-edit", "bypass"].includes(String(settings.mode || ""))
      || settings.approvalPolicy !== undefined;
    if (hasMode) {
      const mode = muserMode(settings);
      await this.openSession(id);
      await this.client.request("POST", `/api/s/${id}/mode`, { mode });
      patch.mode = mode;
    }
    const key = await this.modelKeyFor(settings.model);
    if (key) {
      await this.openSession(id);
      await this.client.request("POST", `/api/s/${id}/model`, { key, engines: true });
      patch.model = settings.model;
    }
    this.updateMeta(id, patch);
    return { threadId: id };
  }

  renameThread(sessionId, name) {
    const id = this.validSession(sessionId);
    this.updateMeta(id, { name: oneLine(name, 200) });
    this.listCache = null;
    return { threadId: id, name: oneLine(name, 200) };
  }

  hideThread(sessionId) {
    const id = this.validSession(sessionId);
    this.updateMeta(id, { hidden: true });
    this.listCache = null;
    return { threadId: id, hidden: true };
  }

  agentInstructions(cwd) {
    if (!pathReachableSync(cwd)) throw new Error("working directory is unreachable");
    const resolvedCwd = fs.realpathSync(cwd);
    const candidates = [path.join(this.userHome, ".muser", "AGENTS.md")];
    const ancestors = [];
    let current = resolvedCwd;
    for (let depth = 0; depth < 6; depth++) {
      ancestors.unshift(current);
      if (fs.existsSync(path.join(current, ".git")) || current.toLowerCase() === this.userHome.toLowerCase()) break;
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
    for (const directory of ancestors) for (const name of INSTRUCTION_FILES) candidates.push(path.join(directory, name));
    const sources = [];
    const seen = new Set();
    for (const candidate of candidates) {
      let real;
      let stat;
      try { real = fs.realpathSync(candidate); stat = fs.statSync(real); } catch { continue; }
      if (!stat.isFile() || seen.has(real.toLowerCase())) continue;
      seen.add(real.toLowerCase());
      const length = Math.min(stat.size, MAX_INSTRUCTION_BYTES);
      const bytes = Buffer.alloc(length);
      const fd = fs.openSync(real, "r");
      try { fs.readSync(fd, bytes, 0, length, 0); } finally { fs.closeSync(fd); }
      sources.push({
        order: sources.length + 1,
        scope: real.toLowerCase().startsWith(path.join(this.userHome, ".muser").toLowerCase()) ? "global" : "project",
        fileName: path.basename(real),
        path: real,
        modifiedAt: stat.mtime.toISOString(),
        content: bytes.toString("utf8"),
        truncated: stat.size > length,
      });
    }
    const effectiveContent = sources.map((source) => `# ${source.path}\n\n${source.content}`).join("\n\n");
    return {
      account: MUSER_ACCOUNT,
      provider: "muser",
      cwd: resolvedCwd,
      projectRoot: ancestors.find((directory) => fs.existsSync(path.join(directory, ".git"))) || resolvedCwd,
      sources,
      effectiveContent,
      revision: crypto.createHash("sha256").update(effectiveContent, "utf8").digest("hex").slice(0, 16),
    };
  }

  // ---- turns ----

  async startTurn(sessionId, input, requested = {}) {
    const id = this.validSession(sessionId);
    const { account = MUSER_ACCOUNT, ...overrides } = requested;
    if (account !== MUSER_ACCOUNT) throw new Error("invalid muser account");
    const texts = [];
    const attachments = [];
    for (const item of Array.isArray(input) ? input : []) {
      if (item?.type === "text" && item.text) texts.push(item.text);
      else if (item?.type === "localImage" && item.path) {
        const type = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" }[path.extname(item.path).toLowerCase()];
        if (type && attachments.length < 8) {
          attachments.push({ name: path.basename(item.path), type, data: fs.readFileSync(item.path).toString("base64") });
        } else texts.push(`添付ファイルを確認してください: ${item.path}`);
      } else if (item?.path) texts.push(`添付ファイルを確認してください: ${item.path}`);
    }
    const text = texts.join("\n\n");
    if (!text.trim() && !attachments.length) throw new Error("muser prompt is empty");
    await this.openSession(id);
    const watch = this.watch(id);
    if (watch.active) throw new Error("muser の会話はまだ作業中です。終わってから送ってください");
    // Settings the phone sent with this message (mode / model) apply first.
    const hasSettings = overrides.permissionMode !== undefined || overrides.mode !== undefined || overrides.model !== undefined;
    if (hasSettings) {
      try { await this.updateSettings(id, overrides); } catch (error) { this.log(`[muser] settings before turn failed: ${error.message}`); }
    }
    const active = this.beginTurn(watch, text);
    try {
      await this.client.request("POST", `/api/s/${id}/send`, attachments.length ? { text, attachments } : { text });
    } catch (error) {
      this.finishTurn(watch, "failed", error.message);
      throw error;
    }
    if (!this.loadMetadata().sessions[id]?.firstText) this.updateMeta(id, { firstText: oneLine(text, 80) });
    return { turn: { id: active.turnId, status: "inProgress" } };
  }

  beginTurn(watch, text = "") {
    const active = {
      turnId: crypto.randomUUID(),
      message: null,
      tools: new Map(),
      lastFinalText: "",
      ownText: text,
      sawBusy: false,
    };
    watch.active = active;
    this.emitRpc("turn/started", { threadId: watch.sessionId, turn: { id: active.turnId, status: "inProgress" }, text: oneLine(text, 100) });
    if (text) {
      this.emitRpc("item/completed", { threadId: watch.sessionId, item: userItem(`muser-user-${active.turnId}`, text) });
    }
    return active;
  }

  closeMessage(watch, phase = "commentary") {
    const active = watch.active;
    if (!active?.message) return;
    const { id, text } = active.message;
    active.message = null;
    if (!text.trim()) return;
    if (phase === "final_answer") active.lastFinalText = oneLine(text, 140);
    this.emitRpc("item/completed", { threadId: watch.sessionId, item: messageItem(id, text, phase) });
  }

  finishTurn(watch, status, error = "") {
    const active = watch.active;
    if (!active) return;
    this.closeMessage(watch, "final_answer");
    for (const item of active.tools.values()) {
      this.emitRpc("item/completed", { threadId: watch.sessionId, item: { ...item, status: "completed" } });
    }
    this.resolveRequests(watch, "turn-ended");
    watch.active = null;
    if (status === "failed") {
      const turn = { id: active.turnId, status: "failed", error: { message: cleanText(error || "muser のターンが失敗しました", 8 * 1024) } };
      this.emitRpc("turn/failed", { threadId: watch.sessionId, turn, error: turn.error });
      this.emitRpc("error", { threadId: watch.sessionId, error: turn.error, message: turn.error.message });
    } else {
      this.emitRpc("turn/completed", { threadId: watch.sessionId, turn: { id: active.turnId, status }, text: active.lastFinalText });
    }
    if (active.lastFinalText) this.updateMeta(watch.sessionId, { lastText: active.lastFinalText });
    this.listCache = null;
    this.eventSink({ type: "sessionsChanged", account: MUSER_ACCOUNT, at: Date.now() });
    this.touchWatch(watch);
  }

  // ---- the server's live stream for one conversation ----

  watch(sessionId) {
    let watch = this.watches.get(sessionId);
    if (watch && !watch.closed) { this.touchWatch(watch); return watch; }
    watch = {
      sessionId,
      active: null,
      approval: null, // {requestId, approvalId}
      question: null, // {requestId, questionId, questions}
      close: null,
      closed: false,
      idleTimer: null,
      initial: true,
    };
    this.watches.set(sessionId, watch);
    watch.close = this.client.events(`/api/s/${sessionId}/events`, (event) => this.onServerEvent(watch, event), (error) => {
      watch.closed = true;
      clearTimeout(watch.idleTimer);
      if (this.watches.get(sessionId) === watch) this.watches.delete(sessionId);
      if (watch.active) this.finishTurn(watch, "failed", `muser のサーバーとの接続が切れました${error ? `: ${error.message}` : ""}`);
      else this.resolveRequests(watch, "disconnected");
    });
    this.touchWatch(watch);
    return watch;
  }

  touchWatch(watch) {
    clearTimeout(watch.idleTimer);
    watch.idleTimer = setTimeout(() => {
      if (watch.active || watch.approval || watch.question) return this.touchWatch(watch);
      watch.close?.();
    }, IDLE_WATCH_MS);
    watch.idleTimer.unref?.();
  }

  onServerEvent(watch, event) {
    if (event?.kind === "entry" && event.entry) return this.onEntry(watch, event.entry);
    if (event?.kind === "state" && event.state) return this.onState(watch, event.state);
  }

  onEntry(watch, entry) {
    const type = entry.type;
    if (type === "user") {
      // A message typed on another client (muser on the PC) opens a turn here.
      if (!watch.active) this.beginTurn(watch, String(entry.text || ""));
      return;
    }
    const active = watch.active;
    if (!active) return;
    if (type === "md") {
      const src = String(entry.src || "");
      if (active.message && entry.first === false) {
        active.message.text += `\n${src}`;
        this.emitRpc("item/agentMessage/delta", { threadId: watch.sessionId, itemId: active.message.id, delta: `\n${src}` });
        return;
      }
      this.closeMessage(watch);
      active.message = { id: `muser-${active.turnId}-msg-${entry.id}`, text: src };
      this.emitRpc("item/started", { threadId: watch.sessionId, item: { id: active.message.id, type: "agentMessage", text: "", content: [] } });
      this.emitRpc("item/agentMessage/delta", { threadId: watch.sessionId, itemId: active.message.id, delta: src });
      return;
    }
    if (type === "gap") return;
    if (type === "tool" && entry.call) {
      this.closeMessage(watch);
      const prefix = `muser-${active.turnId}-`;
      const item = toolItem(entry.call, prefix);
      active.tools.delete(item.id);
      this.emitRpc("item/completed", { threadId: watch.sessionId, item });
      return;
    }
    if (type === "agent" && entry.snap) {
      this.closeMessage(watch);
      this.emitRpc("item/completed", {
        threadId: watch.sessionId,
        item: {
          id: `muser-${active.turnId}-agent-${entry.id}`,
          type: "dynamicToolCall",
          tool: oneLine(`agent ${entry.snap.tag || ""} ${entry.snap.task || entry.snap.title || ""}`, 300),
          arguments: {},
          status: entry.snap.state === "failed" ? "failed" : "completed",
          output: cleanText(String(entry.snap.result || entry.snap.summary || ""), 16 * 1024),
        },
      });
      return;
    }
    if (type === "end") {
      if (entry.ok === false) this.finishTurn(watch, entry.error === "interrupted" ? "interrupted" : "failed", String(entry.error || ""));
      else this.finishTurn(watch, "completed");
    }
  }

  onState(watch, state) {
    const id = watch.sessionId;
    // A turn started on another client while nobody here was watching.
    if (state.busy === true && !watch.active && !watch.initial) this.beginTurn(watch, "");
    if (state.busy === true && watch.active) watch.active.sawBusy = true;
    watch.initial = false;
    // Tool start: live.running is the main agent's call in progress.
    const running = state.live?.running;
    if (watch.active && running && typeof running === "object" && running.id) {
      const item = toolItem(running, `muser-${watch.active.turnId}-`, "inProgress");
      if (!watch.active.tools.has(item.id)) {
        this.closeMessage(watch);
        watch.active.tools.set(item.id, item);
        this.emitRpc("item/started", { threadId: id, item });
      }
    }
    this.syncApproval(watch, state.approval);
    this.syncQuestion(watch, state.question);
    // The server went idle without an end entry (a refused send, a slash command).
    if (state.busy === false && watch.active && watch.active.sawBusy) {
      setTimeout(() => { if (watch.active && watch.active.sawBusy) this.finishTurn(watch, "completed"); }, 1500).unref?.();
    }
  }

  syncApproval(watch, approval) {
    const approvalId = approval && typeof approval === "object" && approval.id ? String(approval.id) : "";
    if (watch.approval && watch.approval.approvalId === approvalId) return;
    if (watch.approval) {
      this.eventSink({ type: "requestResolved", account: MUSER_ACCOUNT, requestId: watch.approval.requestId });
      watch.approval = null;
    }
    if (!approvalId) return;
    const call = approval.call || {};
    const exec = call.kind === "exec" || call.command === "system.run";
    const requestId = `muser-ap:${watch.sessionId}:${approvalId.replace(/[^A-Za-z0-9._:-]/g, "_").slice(0, 120)}`;
    const request = {
      type: "request",
      requestId,
      account: MUSER_ACCOUNT,
      method: exec ? "item/commandExecution/requestApproval" : "item/fileChange/requestApproval",
      params: {
        threadId: watch.sessionId,
        turnId: watch.active?.turnId || "",
        toolName: toolLabel(call),
        arguments: call.params && typeof call.params === "object" ? call.params : {},
        ...(exec && typeof call.params?.command === "string" ? { command: call.params.command } : {}),
        ...(approval.preview ? { reason: cleanText(typeof approval.preview === "string" ? approval.preview : JSON.stringify(approval.preview), 8 * 1024) } : {}),
        options: (Array.isArray(approval.options) ? approval.options : []).map((option) => ({
          name: oneLine(option?.label || "", 120),
          kind: option?.always ? "allow_always" : option?.allow === false ? "reject_once" : "allow_once",
        })),
      },
      createdAt: Date.now(),
    };
    watch.approval = { requestId, approvalId, request, hasAlways: (approval.options || []).some((option) => option && (option.always || option.autoEdit)) };
    this.eventSink(request);
  }

  syncQuestion(watch, question) {
    const questionId = question && typeof question === "object" && question.id ? String(question.id) : "";
    if (watch.question && watch.question.questionId === questionId) return;
    if (watch.question) {
      this.eventSink({ type: "requestResolved", account: MUSER_ACCOUNT, requestId: watch.question.requestId });
      watch.question = null;
    }
    if (!questionId) return;
    const questions = questionsFrom(question);
    if (!questions.length) return;
    const requestId = `muser-ask:${watch.sessionId}:${questionId.replace(/[^A-Za-z0-9._:-]/g, "_").slice(0, 120)}`;
    const request = {
      type: "request",
      requestId,
      account: MUSER_ACCOUNT,
      method: "item/tool/requestUserInput",
      params: { threadId: watch.sessionId, turnId: watch.active?.turnId || "", toolName: "ask_user", arguments: {}, questions },
      createdAt: Date.now(),
    };
    watch.question = { requestId, questionId, questions, request };
    this.eventSink(request);
  }

  resolveRequests(watch, reason) {
    for (const key of ["approval", "question"]) {
      if (!watch[key]) continue;
      this.eventSink({ type: "requestResolved", account: MUSER_ACCOUNT, requestId: watch[key].requestId, reason });
      watch[key] = null;
    }
  }

  pendingRequests(sessionId = "") {
    const out = [];
    for (const watch of this.watches.values()) {
      if (sessionId && watch.sessionId !== sessionId) continue;
      if (watch.approval) out.push(watch.approval.request);
      if (watch.question) out.push(watch.question.request);
    }
    return out;
  }

  async respondToRequest(body = {}) {
    if (body.account != null && body.account !== MUSER_ACCOUNT) throw new Error("invalid muser account");
    const requestId = typeof body.requestId === "string" ? body.requestId : "";
    let match = ASK_REQUEST_RE.exec(requestId);
    if (match) {
      const watch = this.watches.get(match[1]);
      if (!watch?.question || watch.question.requestId !== requestId) throw new Error("muser question not found");
      const text = body.decision === "cancel" || body.decision === "decline" ? "" : answerText(watch.question.questions, body.answers);
      if (!text) return { requestId, sessionId: watch.sessionId, answered: false };
      const { questionId } = watch.question;
      if (!watch.active) this.beginTurn(watch, text);
      await this.client.request("POST", `/api/s/${watch.sessionId}/send`, { text, questionId });
      return { requestId, sessionId: watch.sessionId, answered: true };
    }
    match = AP_REQUEST_RE.exec(requestId);
    if (!match) throw new Error("invalid muser request id");
    const watch = this.watches.get(match[1]);
    if (!watch?.approval || watch.approval.requestId !== requestId) throw new Error("muser approval not found");
    const decision = body.decision;
    if (!["accept", "acceptForSession", "decline", "cancel"].includes(decision)) throw new Error("invalid muser approval decision");
    const payload = decision === "accept" ? { allow: true }
      : decision === "acceptForSession" ? (watch.approval.hasAlways ? { allow: true, always: true } : { allow: true })
        : { allow: false };
    await this.client.request("POST", `/api/s/${watch.sessionId}/approval`, { decision: payload, approvalId: watch.approval.approvalId });
    if (decision === "cancel") {
      try { await this.client.request("POST", `/api/s/${watch.sessionId}/interrupt`, {}); } catch {}
    }
    return { requestId, sessionId: watch.sessionId };
  }

  async interrupt(sessionId) {
    const id = this.validSession(sessionId);
    const watch = this.watches.get(id);
    await this.client.request("POST", `/api/s/${id}/interrupt`, { target: "all" });
    if (watch?.active) {
      const active = watch.active;
      setTimeout(() => { if (watch.active === active) this.finishTurn(watch, "interrupted"); }, 5000).unref?.();
    }
    return { stopped: true };
  }

  dispose() {
    for (const watch of this.watches.values()) watch.close?.();
    this.watches.clear();
    this.launcher?.dispose();
  }
}

function createMuserRemoteProvider({ userHome, dashboardRoot, userAgent = null, log = () => {}, muserBin } = {}) {
  const client = new MuserServerClient({ userHome });
  const launcher = new MuserServerLauncher({
    client,
    userHome,
    muserBin: muserBin || path.join(userHome, "muser", "bin", "muser.js"),
    userAgent,
    log,
    logPath: path.join(dashboardRoot, "runtime", "muser-service-server.log"),
  });
  return new MuserRemoteProvider({ userHome, dashboardRoot, client, launcher, log });
}

module.exports = {
  MUSER_ACCOUNT,
  MuserServerClient,
  MuserServerLauncher,
  MuserRemoteProvider,
  createMuserRemoteProvider,
  entriesToTurns,
  questionsFrom,
  answerText,
  muserMode,
  modelIdForKey,
};
