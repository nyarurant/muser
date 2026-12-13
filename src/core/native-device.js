'use strict';

const crypto = require('node:crypto');
const {EventEmitter} = require('node:events');
const WebSocket = require('ws');
const {
  NoiseXX,
  Transport,
  fields,
  first,
  uint,
  bytes,
  str,
  cat,
} = require('./noise');

const NOISE_URL_PREFIX = 'wss://hatch.metaaivm.com/v1/noise?vm_id=';
const CONTROL_PATH = '/link-control';
const CHAT_PATH = '/chat/stream';
const APP_ID = 'musegadget';
const MAX_INBOUND_MESSAGE = 4 * 1024 * 1024;
const MAX_OUTBOUND_MESSAGE = 256 * 1024;
const MAX_CONCURRENT_INVOKES = 6;
const MAX_CHAT_MESSAGE = 16 * 1024 * 1024 - 65536;
const MAX_PENDING_REQUESTS = 64;
const MAX_COMPLETED_INVOKES = 128;
const MAX_REQUEST_TIMEOUT_MS = 600_000;
// Tombstones for completed invoke ids whose payloads were evicted from the
// 128-entry result cache (audit #131): the id stays known long after its
// result is gone, so a re-send is answered, never re-executed.
const MAX_SEEN_INVOKES = 8192;
const CONNECT_TIMEOUT_MS = 25_000;
const REQUEST_TIMEOUT_MS = 60_000;
const PING_INTERVAL_MS = 20_000;
const OPEN = 1;
// Pre-encoded link.result buffers from _executeInvoke's size validation so
// _sendResult reuses the Buffer instead of stringifying the payload twice.
const encodedResultBuffers = new WeakMap();

function safeError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asBinary(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  return Buffer.from(value);
}

function encodeControlMessage(message) {
  let raw;
  try {
    raw = Buffer.from(JSON.stringify(message));
  } catch {
    throw safeError('outbound_invalid');
  }
  if (raw.length > MAX_OUTBOUND_MESSAGE) throw safeError('outbound_too_large');
  const prefix = Buffer.allocUnsafe(4);
  prefix.writeUInt32LE(raw.length, 0);
  return Buffer.concat([prefix, raw]);
}

class ControlMessageDecoder {
  constructor(maxMessageBytes = MAX_INBOUND_MESSAGE) {
    this.maxMessageBytes = maxMessageBytes;
    // Fix (c7 #5): keep the not-yet-parsed bytes as a queue of chunks
    // instead of one buffer re-concatenated on every feed(). Concatenating
    // the whole accumulation per chunk made a fragmented (legal, up to
    // 4 MB) control message cost quadratic copying and could stall the
    // event loop; with a queue each byte is copied only when its message
    // is taken out, so the total work stays linear in the message size.
    this._chunks = [];
    this._buffered = 0;
  }

  _peekLength() {
    const head = Buffer.allocUnsafe(4);
    let copied = 0;
    for (const chunk of this._chunks) {
      const take = Math.min(chunk.length, 4 - copied);
      chunk.copy(head, copied, 0, take);
      copied += take;
      if (copied === 4) break;
    }
    return head.readUInt32LE(0);
  }

  _take(count) {
    const firstChunk = this._chunks[0];
    if (firstChunk.length >= count) {
      if (firstChunk.length === count) this._chunks.shift();
      else this._chunks[0] = firstChunk.subarray(count);
      this._buffered -= count;
      return firstChunk.subarray(0, count);
    }
    const parts = [];
    let remaining = count;
    while (remaining > 0) {
      const chunk = this._chunks[0];
      if (chunk.length <= remaining) {
        parts.push(chunk);
        this._chunks.shift();
        remaining -= chunk.length;
      } else {
        parts.push(chunk.subarray(0, remaining));
        this._chunks[0] = chunk.subarray(remaining);
        remaining = 0;
      }
    }
    this._buffered -= count;
    return Buffer.concat(parts, count);
  }

  feed(chunk) {
    const data = asBinary(chunk);
    if (data.length) {
      this._chunks.push(data);
      this._buffered += data.length;
    }
    const messages = [];
    while (this._buffered >= 4) {
      const length = this._peekLength();
      if (length > this.maxMessageBytes) throw safeError('inbound_too_large');
      if (this._buffered < length + 4) break;
      const raw = this._take(length + 4).subarray(4);
      if (length === 0) continue;
      // Audit #135: a corrupt payload used to be silently skipped, so a
      // damaged registration response vanished and connect() hung for its
      // full 25 s timeout. Corruption is a protocol error: fail at once and
      // let the caller reconnect, instead of swallowing this message (and,
      // when the length prefix itself is garbage, every message after it).
      let message;
      try {
        message = JSON.parse(raw.toString('utf8'));
      } catch {
        throw safeError('protocol_error');
      }
      if (!isRecord(message)) throw safeError('protocol_error');
      messages.push(message);
    }
    if (this._buffered > this.maxMessageBytes + 4) {
      throw safeError('inbound_too_large');
    }
    return messages;
  }
}

function responseError(value) {
  if(typeof value==='string')return value.replace(/[\u0000-\u001f\u007f]/g,' ').slice(0,2000)||'command_failed';
  if (value && typeof value === 'object' && typeof value.code === 'string' &&
      /^[A-Za-z0-9_-]{1,80}$/.test(value.code)) {
    return value.code;
  }
  if (typeof value === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(value)) {
    return value;
  }
  return 'command_failed';
}

function statusMessage(code) {
  switch (code) {
    case 'connecting': return 'connecting';
    case 'connected': return 'connected';
    case 'connection_timeout': return 'connection timed out';
    case 'connection_closed': return 'connection closed';
    case 'connection_failed': return 'connection failed';
    case 'registration_failed': return 'registration failed';
    case 'device_unpaired': return 'device unpaired';
    case 'protocol_error': return 'protocol error';
    case 'socket_error': return 'connection failed';
    default: return 'disconnected';
  }
}

class NativeDevice extends EventEmitter {
  constructor({
    execute,
    commands,
    displayName,
    WebSocket: WebSocketImpl,
    socketFactory,
    noiseFactory,
    transportFactory,
    invokes,
  } = {}) {
    super();
    if (typeof execute !== 'function') throw new TypeError('execute is required');
    this._execute = execute;
    this._commands = commands === undefined ? {} : commands;
    this._displayName = typeof displayName === 'string' ? displayName : '';
    this._WebSocket = WebSocketImpl || WebSocket;
    this._socketFactory = socketFactory;
    this._noiseFactory = noiseFactory || (() => new NoiseXX());
    this._transportFactory = transportFactory || ((tx, rx) => new Transport(tx, rx));

    this._ws = null;
    this._noise = null;
    this._transport = null;
    this._phase = 'idle';
    this._connected = false;
    this._nodeId = null;
    this._vmId = null;
    this._vmToken = null;
    this._controlStreamId = null;
    this._registerId = null;
    this._controlDecoder = null;
    this._pending = new Map();
    // muser: shared across reconnects (invokes), so an invoke Muse re-sends to the new
    // connection is answered from the record instead of running a second time.
    this._inflightInvokes = invokes?.inflight || new Map();
    this._completedInvokes = invokes?.completed || new Map();
    // Shared alongside the invoke maps: ids whose result was already sent once
    // for the in-flight completion (audit #130), and tombstone ids of every
    // completed invoke, kept after payload eviction (audit #131).
    this._sentInvokeResults = invokes?.sent || new Set();
    if (invokes && !invokes.sent) invokes.sent = this._sentInvokeResults;
    this._seenInvokeIds = invokes?.seen || new Set();
    if (invokes && !invokes.seen) invokes.seen = this._seenInvokeIds;
    // Shared alongside the invoke maps: the one in-flight result send per
    // invoke id, so senders on different instances coordinate (see
    // _sendResultShared).
    this._sendingResults = invokes?.sending || new Map();
    if (invokes && !invokes.sending) invokes.sending = this._sendingResults;
    this._lastInboundAt = 0;
    this._invokeBusy = false;
    this._streamFallback = 1n;
    this._sendQueue = Promise.resolve();
    this._connectPromise = null;
    this._connectTarget = null;
    this._connectWait = null;
    this._connectTimer = null;
    this._registerWait = null;
    this._pingTimer = null;
    this._watchdogGraceMs = 30000; // extra time past an invoke's own timeout before the watchdog answers for it
    this._zombieTimeoutMs = 120000; // extra time past the watchdog before a never-settling invoke's slot is freed anyway (c7 #1)
  }

  get connected() {
    // muser: a socket being torn down is not connected even before its close event arrives.
    return this._connected &&
      !(this._ws && this._ws.readyState !== undefined && this._ws.readyState !== OPEN);
  }

  get nodeId() {
    return this._nodeId;
  }

  _emitStatus(connected, message) {
    this._connected = Boolean(connected);
    this.emit('status', {connected: this._connected, message});
  }

  _clearConnectTimer() {
    if (this._connectTimer !== null) {
      clearTimeout(this._connectTimer);
      this._connectTimer = null;
    }
  }

  _isCurrent(ws) {
    return this._ws === ws;
  }

  _makeSocket(url, options) {
    if (this._socketFactory) return this._socketFactory(url, options);
    return new this._WebSocket(url, options);
  }

  connect({vm, nodeId} = {}) {
    if (!vm || typeof vm.vm_id !== 'string' || !vm.vm_id ||
        typeof vm.vm_auth_token !== 'string' || !vm.vm_auth_token) {
      return Promise.reject(safeError('credentials_required'));
    }
    if (typeof nodeId !== 'string' || !nodeId) {
      return Promise.reject(safeError('node_id_required'));
    }
    // Audit #127: the same nodeId with NEW credentials (a different VM or a
    // rotated token) is not the connection we already have — falling through
    // reconnects with the new ones instead of silently keeping the old VM.
    if (this.connected && this._nodeId === nodeId && this._vmId === vm.vm_id && this._vmToken === vm.vm_auth_token) return Promise.resolve();
    if (this._connectPromise) {
      const target = this._connectTarget;
      if (target && target.nodeId === nodeId && target.vmId === vm.vm_id && target.token === vm.vm_auth_token) {
        return this._connectPromise;
      }
      // Fix (c7 #2): a connect() during an in-flight attempt used to return
      // the old attempt's promise without looking at its arguments, so new
      // credentials/nodeId were silently ignored and the caller believed
      // it had connected to the new VM. Supersede the old attempt instead:
      // it is rejected as closed and the new target is connected below.
      this.disconnect();
    }
    if (this._ws || this._transport) this.disconnect();

    this._nodeId = nodeId;
    this._vmId = vm.vm_id;
    this._vmToken = vm.vm_auth_token;
    this._connectTarget = {nodeId, vmId: vm.vm_id, token: vm.vm_auth_token};
    this._phase = 'opening';
    this._emitStatus(false, statusMessage('connecting'));

    let resolveConnect;
    let rejectConnect;
    this._connectPromise = new Promise((resolve, reject) => {
      resolveConnect = resolve;
      rejectConnect = reject;
    });
    this._connectWait = {resolve: resolveConnect, reject: rejectConnect};
    const completion = this._connectPromise;
    this._connectTimer = setTimeout(
      () => this._failConnection('connection_timeout'),
      CONNECT_TIMEOUT_MS,
    );
    this._connectTimer.unref?.();

    const url = NOISE_URL_PREFIX + encodeURIComponent(vm.vm_id);
    const options = {
      headers: {Authorization: 'Bearer ' + vm.vm_auth_token},
      handshakeTimeout: CONNECT_TIMEOUT_MS,
      maxPayload: MAX_INBOUND_MESSAGE,
    };
    try {
      const ws = this._makeSocket(url, options);
      this._ws = ws;
      this._wireSocket(ws);
    } catch {
      this._failConnection('connection_failed');
    }
    return completion.finally(() => {
      if (this._connectPromise === completion) this._connectPromise = null;
    });
  }

  _wireSocket(ws) {
    if (!ws || typeof ws.on !== 'function') throw safeError('connection_failed');
    ws.on('open', () => this._onOpen(ws));
    ws.on('message', (data, isBinary) => this._onMessage(ws, data, isBinary));
    ws.on('error', () => this._onSocketError(ws));
    ws.on('close', () => this._onSocketClose(ws));
  }

  _onOpen(ws) {
    if (!this._isCurrent(ws)) return;
    try {
      this._phase = 'handshake';
      this._noise = this._noiseFactory();
      this._sendRaw(ws, this._noise.message1());
      this._startPing(ws);
    } catch {
      this._failConnection('connection_failed');
    }
  }

  _startPing(ws) {
    if (this._pingTimer !== null) clearInterval(this._pingTimer);
    // muser: a socket that went half-open (PC sleep, network change) never closes by itself;
    // treat missing pongs as a drop so the agent reconnects.
    let lastPong = Date.now();
    this._lastInboundAt = Date.now();
    ws.on?.('pong', () => { lastPong = Date.now(); });
    this._pingTimer = setInterval(() => {
      if (!this._isCurrent(ws)) return;
      if (ws.readyState !== undefined && ws.readyState !== OPEN) return;
      // Audit #129: any inbound frame is proof of life too. A peer that never
      // answers pings but keeps sending normal frames used to be cut every
      // ~45-65 s; only total silence (no pong AND no frame) is a drop.
      if (Date.now() - Math.max(lastPong, this._lastInboundAt || 0) > PING_INTERVAL_MS * 2 + 5000) {
        this._failConnection('connection_timeout');
        return;
      }
      try {
        if (typeof ws.ping === 'function') ws.ping();
      } catch {
        this._failConnection('socket_error');
      }
    }, PING_INTERVAL_MS);
    this._pingTimer.unref?.();
  }

  _sendRaw(ws, frame) {
    if (!this._isCurrent(ws)) throw safeError('connection_closed');
    if (ws.readyState !== undefined && ws.readyState !== OPEN) {
      throw safeError('connection_closed');
    }
    ws.send(frame);
  }

  _onMessage(ws, data) {
    if (!this._isCurrent(ws)) return;
    this._lastInboundAt = Date.now(); // any inbound frame feeds the #129 watchdog
    try {
      if (this._phase === 'handshake') {
        if (typeof data === 'string') throw safeError('protocol_error');
        const payload = this._noise.message2(asBinary(data));
        let handshakeFields;
        try {
          handshakeFields = fields(payload);
        } catch {
          handshakeFields = null;
        }
        if (handshakeFields &&
            [1n, 2n].includes(first(handshakeFields, 2)) &&
            first(handshakeFields, 3)?.length === 32) {
          throw safeError('confidential_vm_unsupported');
        }
        const keys = this._noise.message3();
        this._transport = this._transportFactory(keys.tx, keys.rx);
        this._phase = 'control';
        this._openControl(ws).catch(() => this._failConnection('connection_failed'));
        this._sendRaw(ws, keys.message);
        return;
      }
      if (this._phase !== 'control' && this._phase !== 'connected') return;
      if (typeof data === 'string') throw safeError('protocol_error');
      if (asBinary(data).length > MAX_INBOUND_MESSAGE + 64 * 1024) {
        throw safeError('inbound_too_large');
      }
      const frame = this._transport.decode(asBinary(data));
      if (frame) this._handleFrame(frame);
    } catch (error) {
      const code = error && error.code === 'inbound_too_large'
        ? 'protocol_error'
        : 'connection_failed';
      this._failConnection(code);
    }
  }

  _onSocketError(ws) {
    if (this._isCurrent(ws)) this._failConnection('socket_error');
  }

  _onSocketClose(ws) {
    if (this._isCurrent(ws)) this._failConnection('connection_closed');
  }

  _nextStreamId() {
    if (this._transport && typeof this._transport.next === 'bigint') {
      const id = this._transport.next;
      this._transport.next += 1n;
      return id;
    }
    if (this._transport && typeof this._transport.next === 'number') {
      const id = this._transport.next;
      this._transport.next += 1;
      return id;
    }
    return this._streamFallback++;
  }

  _encodeControlStreamRequest(streamId) {
    const request = cat(
      str(1, 'POST'),
      str(2, CONTROL_PATH),
      uint(5, 0),
    );
    return this._transport.encode(
      0,
      cat(uint(1, streamId), bytes(2, request)),
    );
  }

  _encodeBodyChunk(streamId, body, endBody = false) {
    const chunk = cat(
      bytes(1, body),
      uint(2, endBody ? 1 : 0),
    );
    return this._transport.encode(
      0,
      cat(uint(1, streamId), bytes(4, chunk)),
    );
  }

  async _openControl(ws) {
    if (!this._isCurrent(ws)) throw safeError('connection_closed');
    this._controlDecoder = new ControlMessageDecoder();
    this._controlStreamId = this._nextStreamId();
    this._registerId = crypto.randomUUID();
    this._registerWait = {
      resolve: () => {},
      reject: () => {},
    };
    const streamFrames = this._encodeControlStreamRequest(this._controlStreamId);
    await this._sendFrames(streamFrames, ws);
    const register = {
      type: 'req',
      id: this._registerId,
      method: 'link.register',
      params: {
        node_id: this._nodeId,
        display_name: this._displayName,
        platform: 'windows',
        version: '0.5.0',
        device_family: 'homehub',
        model_id: 'windows',
        is_wakeup_supported: false,
        commands_v2: this._commands,
      },
    };
    await this._sendControlMessage(register, ws);
  }

  _sendFrames(frames, ws = this._ws) {
    const task = this._sendQueue.then(() => {
      if (!this._isCurrent(ws)) throw safeError('connection_closed');
      for (const frame of frames) this._sendRaw(ws, frame);
    });
    this._sendQueue = task.catch(() => {});
    return task;
  }

  _sendControlMessage(message, ws = this._ws) {
    const body = Buffer.isBuffer(message) ? message : encodeControlMessage(message);
    if (this._controlStreamId === null) throw safeError('connection_closed');
    const frames = this._encodeBodyChunk(this._controlStreamId, body, false);
    return this._sendFrames(frames, ws);
  }

  // Audit #134: a chat request given up on locally (timeout, oversized
  // response) must also be reset on the gateway, or the stream lives on
  // server-side and a re-send can enter the user's message twice.
  _resetStream(id) {
    try {
      if (!this._transport || !this._ws) return;
      const frames = this._transport.reset(BigInt(id));
      this._sendFrames(frames).catch(() => {});
    } catch {}
  }

  _handleFrame(frame) {
    const id = String(frame.id);
    if (id === String(this._controlStreamId)) {
      if (frame.type === 'reset') {
        this._failConnection('protocol_error');
        return;
      }
      if (frame.type === 'response' && (frame.status < 200 || frame.status >= 300)) {
        this._failConnection('connection_failed');
        return;
      }
      if (frame.body?.length) {
        for (const message of this._controlDecoder.feed(frame.body)) {
          this._handleControlMessage(message);
        }
      }
      if (frame.end) this._failConnection('connection_closed');
      return;
    }
    const pending = this._pending.get(id);
    if (!pending) return;
    if (frame.type === 'reset') {
      this._settlePending(id, safeError('request_reset'));
      return;
    }
    if (frame.type === 'response') {
      pending.status = Number(frame.status) || 0;
      pending.headers = frame.headers || [];
    }
    if (frame.body?.length) {
      pending.size += frame.body.length;
      if (pending.size > MAX_INBOUND_MESSAGE) {
        this._resetStream(id); // #134: cancel it server-side too
        this._settlePending(id, safeError('response_too_large'));
        return;
      }
      pending.body.push(Buffer.from(frame.body));
    }
    if (frame.end) this._settlePending(id);
  }

  _handleControlMessage(message) {
    if (message.id === this._registerId && message.method == null) {
      if (message.error || message.ok === false || message.status === 'err') {
        this._failConnection('registration_failed');
        return;
      }
      this._clearConnectTimer();
      this._phase = 'connected';
      const wait = this._connectWait;
      this._connectWait = null;
      this._registerWait = null;
      this._emitStatus(true, statusMessage('connected'));
      wait?.resolve();
      return;
    }
    if (message.event === 'link.unpaired' || message.event === 'node.unpaired') {
      this._failConnection('device_unpaired');
      return;
    }
    if (message.method === 'link.invoke' && this.connected) {
      this._dispatchInvoke(message);
    }
  }

  _dispatchInvoke(message) {
    const invokeId = message.id === undefined || message.id === null
      ? ''
      : String(message.id);
    if (!invokeId || invokeId.length > 256) return;
    if (this._completedInvokes.has(invokeId)) {
      const result = this._completedInvokes.get(invokeId);
      // Fix (c7 #4): go through the shared send coordination instead of
      // _sendResult directly. If the original completion's send is still
      // in flight this duplicate waits for it and does not deliver the
      // same result a second time; if no send is in flight (e.g. a re-ask
      // on a reconnected device) the cached result is sent as before.
      this._sendResultShared(invokeId, result).catch(() => {});
      return;
    }
    // Audit #131: the result payload was evicted from the 128-entry cache,
    // but the id is still tombstoned — answer that it already completed
    // instead of running a non-idempotent command a second time.
    if (this._seenInvokeIds.has(invokeId)) {
      this._sendResultShared(invokeId, {ok: false, error: 'already_completed'}).catch(() => {});
      return;
    }
    const prior = this._inflightInvokes.get(invokeId);
    if (prior) {
      // Audit #130: the original task's completion handler sends the result;
      // a duplicate waiter must not send it a second time. _sendResultOnce
      // still lets this waiter deliver it if the original's send failed
      // (e.g. that connection died and this duplicate arrived on the new one).
      prior.then((result) => this._sendResultOnce(invokeId, result)).catch(() => {});
      return;
    }
    const command = typeof message.command === 'string' ? message.command : '';
    const params = isRecord(message.params) ? message.params : {};
    // muser: parallel agents call tools at the same time; allow a few concurrent invokes.
    // 'busy' is not remembered as the call's result: a re-send of the same id (Muse re-sends after
    // a reconnect) must run once a slot is free, not get 'busy' from the record forever.
    if (this._inflightInvokes.size >= MAX_CONCURRENT_INVOKES) {
      this._sendResult(invokeId, {ok: false, error: 'busy'}).catch(() => {});
      return;
    }
    const timeoutMs = Number.isFinite(message.timeout_ms) && message.timeout_ms > 0
      ? Math.min(600000, message.timeout_ms)
      : null;
    const executed = this._executeInvoke(invokeId, command, params, timeoutMs);
    // Watchdog: an execute() that never settles would otherwise leak this inflight
    // slot forever (counting against MAX_CONCURRENT_INVOKES) and leave the
    // duplicate-dedupe waiters above, which hold this same promise, unanswered.
    // Race it against a timeout result so the slot frees and every waiter is
    // answered once with that result. Promise.race settles exactly once, so a
    // late real completion after the watchdog fires cannot double-answer the
    // original waiter — but it does replace the remembered timeout (below), so
    // a duplicate re-sent after the command actually finished is answered from
    // the real result instead of getting 'invoke_timeout' from the record forever.
    let watchdog = null;
    let zombieTimer = null;
    let timedOut = false;
    const task = Promise.race([
      executed,
      new Promise((resolve) => {
        watchdog = setTimeout(
          () => {
            timedOut = true;
            resolve({ok: false, error: 'invoke_timeout'});
            // Fix (c7 #1): the watchdog answers the caller, but #132 keeps
            // the concurrency slot while the command still runs as a
            // zombie. An execute() that NEVER settles kept that slot
            // forever, so six hangs permanently filled
            // MAX_CONCURRENT_INVOKES and every later invoke was answered
            // 'busy' until restart. Bound the zombie: if the command
            // still has not settled after the extra zombie timeout, free
            // the slot anyway. A late settlement still replaces the
            // remembered timeout result (the executed handlers below),
            // and a duplicate re-send is answered from the completed
            // cache, so freeing the slot cannot re-run the command.
            zombieTimer = setTimeout(() => {
              zombieTimer = null;
              if (this._inflightInvokes.get(invokeId) === task) this._inflightInvokes.delete(invokeId);
            }, this._zombieTimeoutMs);
            zombieTimer.unref?.();
          },
          (timeoutMs || 120000) + this._watchdogGraceMs,
        );
        watchdog.unref?.();
      }),
    ]);
    const clearWatchdog = () => {
      if (watchdog !== null) {
        clearTimeout(watchdog);
        watchdog = null;
      }
      if (zombieTimer !== null) {
        clearTimeout(zombieTimer);
        zombieTimer = null;
      }
    };
    let executedSettled = false;
    executed.then((result) => {
      executedSettled = true;
      clearWatchdog();
      if (timedOut) this._rememberCompleted(invokeId, result);
      // Audit #132: if the watchdog already answered, the concurrency slot is
      // released only now — while the command was still running as a zombie
      // it kept counting against MAX_CONCURRENT_INVOKES.
      if (this._inflightInvokes.get(invokeId) === task) this._inflightInvokes.delete(invokeId);
    }, () => {
      executedSettled = true;
      clearWatchdog();
      if (this._inflightInvokes.get(invokeId) === task) this._inflightInvokes.delete(invokeId);
    });
    this._inflightInvokes.set(invokeId, task);
    task.then((result) => {
      this._rememberCompleted(invokeId, result);
      return this._sendResultOnce(invokeId, result);
    }).catch(() => {
      // _executeInvoke converts command failures to structured results. This
      // catch only prevents a transport failure from becoming unhandled.
    }).finally(() => {
      // Normally the slot frees when the (possibly watchdog-raced) task
      // settles; if the execute itself is still running, its own settlement
      // above frees it instead (#132).
      if (executedSettled && this._inflightInvokes.get(invokeId) === task) this._inflightInvokes.delete(invokeId);
    });
  }

  async _executeInvoke(id, command, params, timeoutMs) {
    this.emit('invoke', {phase: 'running', id, command, params});
    let result;
    try {
      const value = await this._execute(command, params, timeoutMs, id);
      if (value && value.ok === true) {
        result = {ok: true, payload: value.payload};
      } else {
        result = {ok: false, error: responseError(value?.error)};
      }
    } catch {
      result = {ok: false, error: 'command_failed'};
    }
    try {
      const encoded = encodeControlMessage({method: 'link.result', id, ...result});
      encodedResultBuffers.set(result, {id, body: encoded});
    } catch {
      result = {ok: false, error: 'result_too_large'};
    }
    this.emit('invoke', {phase: 'complete', id, command, params, result});
    return result;
  }

  _rememberCompleted(id, result) {
    this._completedInvokes.delete(id);
    this._completedInvokes.set(id, result);
    while (this._completedInvokes.size > MAX_COMPLETED_INVOKES) {
      this._completedInvokes.delete(this._completedInvokes.keys().next().value);
    }
    // Tombstone (#131): the id outlives its evicted payload.
    this._seenInvokeIds.delete(id);
    this._seenInvokeIds.add(id);
    while (this._seenInvokeIds.size > MAX_SEEN_INVOKES) {
      this._seenInvokeIds.delete(this._seenInvokeIds.values().next().value);
    }
  }

  // Returns true when a result (or its too-large fallback) was handed to the
  // transport, false when the send failed.
  async _sendResult(id, result) {
    const cached = result && typeof result === 'object' ? encodedResultBuffers.get(result) : null;
    const message = cached && cached.id === id ? cached.body : {method: 'link.result', id, ...result};
    try {
      await this._sendControlMessage(message);
      return true;
    } catch (error) {
      if (error?.code !== 'outbound_too_large') return false;
      try {
        await this._sendControlMessage({
          method: 'link.result',
          id,
          ok: false,
          error: 'result_too_large',
        });
        return true;
      } catch {
        // The connection cleanup path will reject all outstanding work.
        return false;
      }
    }
  }

  // Audit #130: an in-flight invoke can gain several senders (the original
  // task plus one waiter per duplicate re-send, possibly on different device
  // instances sharing the invoke maps). Exactly one of them delivers the
  // result; the claim is released when the send fails so another waiter on a
  // live connection can still deliver it.
  // Fix (first audit #15): a waiter that arrived while the original send
  // was still in flight used to return at once; when that send then failed
  // and released the claim, nobody retried and the result was lost. Waiters
  // now await the in-flight attempt and, if it failed, claim the send
  // themselves (see _sendResultShared).
  async _sendResultOnce(id, result) {
    if (this._sentInvokeResults.has(id)) return true;
    return this._sendResultShared(id, result);
  }

  // Coordinates the one in-flight result send per invoke id across every
  // device instance sharing the invoke maps: concurrent callers await the
  // current attempt instead of sending in parallel, and a caller whose
  // awaited attempt failed loops and becomes the sender itself. A
  // successful delivery is remembered in _sentInvokeResults so later
  // _sendResultOnce callers for the same dispatch skip. The
  // completed-cache path uses this directly (not the _sentInvokeResults
  // check), so a duplicate arriving while the original send is queued
  // cannot double-deliver (c7 #4), while a re-ask after delivery still
  // re-sends on its own connection because nothing is in flight then.
  async _sendResultShared(id, result) {
    while (true) {
      const inflight = this._sendingResults.get(id);
      if (inflight) {
        if (await inflight) return true;
        continue;
      }
      let settleAttempt;
      const attempt = new Promise((resolve) => { settleAttempt = resolve; });
      this._sendingResults.set(id, attempt);
      let ok = false;
      try {
        ok = await this._sendResult(id, result);
      } catch {
        ok = false;
      }
      if (this._sendingResults.get(id) === attempt) this._sendingResults.delete(id);
      if (ok) {
        this._sentInvokeResults.add(id);
        while (this._sentInvokeResults.size > MAX_SEEN_INVOKES) {
          this._sentInvokeResults.delete(this._sentInvokeResults.values().next().value);
        }
      }
      settleAttempt(ok);
      return ok;
    }
  }

  send(text, sessionId = '', extra = {}) {
    if (!this.connected || !this._transport || !this._ws) {
      return Promise.reject(safeError('not_connected'));
    }
    if (typeof text !== 'string') return Promise.reject(safeError('message_required'));
    if (!isRecord(extra)) extra = {};
    const attachments = Array.isArray(extra.attachments) ? extra.attachments : [];
    const content = attachments.length
      ? {items: [...(text ? [{type: 'text', text}] : []), ...attachments]}
      : {message: text};
    const bodyObject = {
      ...content,
      output_modality: 'text',
      device_id: this._nodeId,
    };
    if (sessionId) bodyObject.session_id = sessionId;
    if (extra.replyTo) bodyObject.in_reply_to = extra.replyTo;
    // A chat command ("/usage on") travels as its own message kind: Muse
    // acts on it account-wide instead of answering it as a prompt.
    if (extra.command) bodyObject.message_kind = 'chat_command';
    let body;
    try {
      body = Buffer.from(JSON.stringify(bodyObject));
    } catch {
      return Promise.reject(safeError('message_invalid'));
    }
    if (body.length > MAX_CHAT_MESSAGE) {
      return Promise.reject(safeError('message_too_large'));
    }
    return this._request(body, extra.timeoutMs);
  }

  _request(body, timeoutMs) {
    if (this._pending.size >= MAX_PENDING_REQUESTS) {
      return Promise.reject(safeError('busy'));
    }
    let request;
    try {
      request = this._transport.request(
        'POST',
        CHAT_PATH,
        body,
        [
          ['x-app-id', APP_ID],
          ['Content-Type', 'application/json'],
          ['Accept-Encoding', 'identity'],
        ],
        0,
      );
    } catch {
      return Promise.reject(safeError('connection_failed'));
    }
    const id = String(request.id);
    let resolveRequest;
    let rejectRequest;
    const promise = new Promise((resolve, reject) => {
      resolveRequest = resolve;
      rejectRequest = reject;
    });
    // Audit #133: null/0 are "no timeout given", not a 1 ms timeout
    // (Number(null) is 0 and finite, so the old parse turned both into
    // Math.max(1, 0)); and a request may ask for up to MAX_REQUEST_TIMEOUT_MS
    // instead of being silently rounded down to the 60 s default.
    const requestedTimeout = Number(timeoutMs);
    const waitMs = Number.isFinite(requestedTimeout) && requestedTimeout > 0
      ? Math.min(MAX_REQUEST_TIMEOUT_MS, requestedTimeout)
      : REQUEST_TIMEOUT_MS;
    const pending = {
      resolve: resolveRequest,
      reject: rejectRequest,
      timer: null,
      status: 0,
      headers: [],
      body: [],
      size: 0,
    };
    pending.timer = setTimeout(() => {
      this._resetStream(id); // #134: cancel it server-side too
      this._settlePending(id, safeError('request_timeout'));
    }, waitMs);
    pending.timer.unref?.();
    this._pending.set(id, pending);
    this._sendFrames(request.frames).catch(() => {
      this._settlePending(id, safeError('connection_closed'));
    });
    return promise;
  }

  _settlePending(id, error) {
    const pending = this._pending.get(String(id));
    if (!pending) return;
    this._pending.delete(String(id));
    clearTimeout(pending.timer);
    if (error) {
      pending.reject(error);
      return;
    }
    if (pending.status < 200 || pending.status >= 300) {
      pending.reject(safeError('request_failed'));
      return;
    }
    const raw = Buffer.concat(pending.body).toString('utf8');
    if (!raw) {
      pending.resolve({});
      return;
    }
    let value;
    try {
      value = JSON.parse(raw);
    } catch {
      pending.reject(safeError('invalid_response'));
      return;
    }
    if (value && typeof value === 'object' &&
        (value.ok === false || value.error || value.status === 'err')) {
      pending.reject(safeError('request_failed'));
      return;
    }
    pending.resolve(value?.ok===true&&'result' in value?value.result:value?.type==='res'&&value.status==='ok'?value.payload:value);
  }

  disconnect() {
    const wait = this._connectWait;
    this._connectWait = null;
    this._cleanup('connection_closed', true);
    wait?.reject(safeError('connection_closed'));
  }

  _failConnection(code) {
    const wait = this._connectWait;
    this._connectWait = null;
    this._cleanup(code, true);
    wait?.reject(safeError(code));
  }

  _cleanup(code, announce) {
    const ws = this._ws;
    const wasActive = Boolean(ws || this._transport || this._phase !== 'idle' || this._connected);
    this._ws = null;
    // Fix (c7 #3): clear the connect promise synchronously here instead of
    // leaving it to connect()'s .finally() microtask: a connect() issued
    // in the same tick right after disconnect()/_failConnection used to
    // get the old, already-rejected promise back and never opened a new
    // socket.
    this._connectPromise = null;
    this._connectTarget = null;
    this._phase = 'idle';
    this._connected = false;
    this._clearConnectTimer();
    if (this._pingTimer !== null) {
      clearInterval(this._pingTimer);
      this._pingTimer = null;
    }
    const pendingError = safeError(code === 'connection_closed' ? 'connection_closed' : 'connection_failed');
    for (const [id, pending] of this._pending) {
      this._pending.delete(id);
      clearTimeout(pending.timer);
      pending.reject(pendingError);
    }
    if (this._registerWait) {
      this._registerWait.reject(pendingError);
      this._registerWait = null;
    }
    try {
      this._transport?.destroy?.();
    } catch {
      // Key material cleanup is best effort.
    }
    this._transport = null;
    this._noise = null;
    this._controlStreamId = null;
    this._registerId = null;
    this._controlDecoder = null;
    this._vmToken = null;
    if (ws) {
      try {
        ws.on?.('error', () => {});
        if (ws.readyState === 0 && typeof ws.terminate === 'function') ws.terminate();
        else {
          ws.close?.();
          // Audit #128: a half-open peer may never answer the close
          // handshake, leaving the socket alive until the OS gives up.
          // Terminate it if it is still not closed after ~2 s (mirrors
          // muse-client's disconnect()).
          if (typeof ws.terminate === 'function') {
            const timer = setTimeout(() => { try { if (ws.readyState !== 3) ws.terminate(); } catch {} }, 2000);
            timer.unref?.();
            try { ws.once?.('close', () => clearTimeout(timer)); } catch {}
          }
        }
      } catch {
        // Closing an already-closed socket is harmless.
      }
    }
    if (announce && wasActive) this._emitStatus(false, statusMessage(code));
  }
}

module.exports = {
  NativeDevice,
  ControlMessageDecoder,
  encodeControlMessage,
  MAX_INBOUND_MESSAGE,
  MAX_OUTBOUND_MESSAGE,
  MAX_CHAT_MESSAGE,
};
