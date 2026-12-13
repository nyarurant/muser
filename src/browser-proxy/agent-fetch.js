'use strict';
const crypto = require('node:crypto');
const {waitForReply} = require('../core/agent-reply');

// Reading a CORS-noncompliant site: the relay page's fetch cannot read it, and the
// browser offers no mechanical way in (address-bar javascript: does not execute,
// DevTools is policy-blocked, extension installation is disabled, clipboard does
// not come back over the viewer stream; all measured 2026-12-12). What does work
// is the ordinary one: open the URL in a new tab of the account's cloud browser
// and read the page. So the fallback asks that account's Muse, in a plain chat
// request like browser creation (bootstrap.js), to open the URL and return the
// body verbatim between nonce markers. This is a body read, not an HTTP
// transport: status and response headers are unknown, the text passes through
// the model (a label line was dropped and a hash lost a character in the
// 2026-12-12 probe, while a JSON body matched exactly), and it spends Muse
// usage and takes tens of seconds. Callers mark the result transport
// 'agent-read' so nobody mistakes it for a faithful fetch.
function agentFetchPrompt(url, nonce) {
  return [
    'クラウドブラウザで次のURLを新しいタブで開いてください。',
    url,
    '開いたページの本文を、要約や整形をせず、そのまま次の2行の間に貼って返してください。本文が長い場合は先頭から可能な範囲で構いません。',
    '<<<MUSERPROXY-BEGIN-' + nonce + '>>>',
    '<<<MUSERPROXY-END-' + nonce + '>>>',
    '開けなかった場合は、その理由だけを返してください。開いたタブは閉じてください。今ある他のタブはそのままにしてください。',
  ].join('\n');
}
function parseAgentBody(text, nonce) {
  const begin = '<<<MUSERPROXY-BEGIN-' + nonce + '>>>';
  const end = '<<<MUSERPROXY-END-' + nonce + '>>>';
  const s = String(text || '');
  const i = s.indexOf(begin);
  if (i < 0) return null;
  const j = s.indexOf(end, i + begin.length);
  if (j < 0) return null;
  let body = s.slice(i + begin.length, j);
  if (body.startsWith('\r\n')) body = body.slice(2);
  else if (body.startsWith('\n')) body = body.slice(1);
  if (body.endsWith('\r\n')) body = body.slice(0, -2);
  else if (body.endsWith('\n')) body = body.slice(0, -1);
  return body;
}
// client: a gateway connection already pinned to `account` (the proxy's own).
// Without one, connect to that account here and close it again, like bootstrap.
async function fetchViaAgent({account, client, connectAccount, url, timeoutMs = 180000, responseLimit, waitReply = waitForReply, sessionId = crypto.randomUUID(), nonce = crypto.randomBytes(8).toString('hex')}) {
  const ownClient = !client;
  let c = client, waiting = null, scope = null, sent = false;
  try {
    if (!c) c = await (connectAccount || require('./wire').connect)(account);
    waiting = waitReply({client: c, sessionId, baseline: new Set(), timeoutMs, pollMs: 2000});
    scope = 'museproxy-agent-read-' + sessionId;
    try { const subscribed = c.subscribeAgent?.(sessionId, scope); subscribed?.catch?.(() => {}); } catch {}
    const ack = await c.send(agentFetchPrompt(url, nonce), sessionId);
    sent = true;
    waiting.accept(ack?.message_id || null);
    const reply = await waiting.promise;
    const body = parseAgentBody(reply?.text, nonce);
    if (body === null) {
      throw Object.assign(Error('The page could not be read in the browser: ' + String(reply?.text || '(empty reply)').slice(0, 300)), {code: 'agent_read_failed', outcome: 'unknown'});
    }
    const bytes = Buffer.from(body, 'utf8');
    if (responseLimit && bytes.length > responseLimit) {
      throw Object.assign(Error('Response exceeds the size limit'), {code: 'response_too_large', outcome: 'unknown'});
    }
    return {
      status: 200,
      statusKnown: false,
      transport: 'agent-read',
      headers: {'x-muser-transport': 'agent-read', 'x-muser-status': 'unknown'},
      body: bytes.toString('base64'),
    };
  } catch (error) {
    if (error?.code) throw error;
    throw Object.assign(error instanceof Error ? error : Error('Agent read failed'), {code: 'agent_read_failed', outcome: sent ? 'unknown' : 'not_sent'});
  } finally {
    waiting?.cancel();
    if (c && scope) try { c.closeAgentSubscription?.(scope); } catch {}
    if (ownClient && c) try { c.disconnect(); } catch {}
  }
}
module.exports = {agentFetchPrompt, parseAgentBody, fetchViaAgent};
