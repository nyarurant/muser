'use strict';

// Explicit, visible-text reads. No model, script injection into the destination,
// or access to the viewer clipboard. Only the short-lived return tab handles paste.
const crypto = require('node:crypto');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const {setTimeout: sleep} = require('node:timers/promises');
const {BrowserWire, connect} = require('./wire');
const {browserBusy} = require('./browser');
const {Tunnel} = require('./tunnel');
const {validUrl, parseLimit, stateDir, readState} = require('./server');

function fail(code, message) { return Object.assign(Error(message), {code}); }
function eligible(input) {
  return (input.method || 'GET').toUpperCase() === 'GET' && !input.body &&
    Object.keys(input.headers || {}).every(k => /^(accept|accept-language|cache-control|pragma|priority|dnt|upgrade-insecure-requests)$/i.test(k));
}

function returnPage(url, marker, limit) {
  const target = JSON.stringify(url).replace(/</g, '\\u003c');
  return `<!doctype html><meta charset="utf-8"><title>Muse text reader</title>
<textarea readonly>${marker}</textarea><a target="_blank" rel="noopener noreferrer">Open</a>
<script>
const box=document.querySelector('textarea'), link=document.querySelector('a');
link.href=${target};
const notify=(key,body='')=>fetch(location.pathname+'/'+key,{method:'POST',body,credentials:'omit',redirect:'error'});
let checked=false, opened=false, hidden=false, armed=false;
document.addEventListener('copy',e=>{
  if(!e.isTrusted)return;
  e.preventDefault();e.clipboardData.setData('text/plain',box.value);notify('copy');
});
document.addEventListener('paste',e=>{
  e.preventDefault();
  if(!e.isTrusted||!document.hasFocus()||!armed)return;
  armed=false;
  const text=e.clipboardData.getData('text/plain');
  if(!opened){
    checked=text===box.value;notify(checked?'verified':'invalid');return;
  }
  if(!hidden||!text.trim()||text.includes(box.value)){notify('invalid');return;}
  if(new TextEncoder().encode(text).length>${limit}){notify('large');return;}
  notify('result',text);
});
document.addEventListener('visibilitychange',()=>{
  if(opened&&document.hidden){hidden=true;notify('hidden')}
  else if(hidden&&!document.hidden)notify('visible');
});
document.addEventListener('keydown',e=>{
  if(!e.isTrusted||!document.hasFocus()||document.hidden)return;
  if(e.key==='F8'){armed=true;box.focus();box.select();notify(opened?'back':'focused')}
  if(e.key==='F9'&&checked&&!opened){opened=true;armed=false;link.click()}
});
box.focus();box.select();notify('ready');
</script>`;
}

function channel(url, limit) {
  const route = '/read/' + crypto.randomBytes(24).toString('hex');
  const html = returnPage(url, crypto.randomUUID(), limit);
  const seen = new Set();
  let result, error;
  async function handle(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'");
    if (req.url === route && req.method === 'GET') {
      res.writeHead(200, {'Content-Type':'text/html; charset=utf-8'}).end(html);
      return;
    }
    const key = req.url.slice(route.length + 1);
    if (req.method !== 'POST' || !req.url.startsWith(route + '/') ||
        !/^(ready|focused|copy|verified|hidden|visible|back|invalid|large|result)$/.test(key)) {
      res.writeHead(404).end(); return;
    }
    if (key === 'invalid') error = fail('read_empty', 'No new text was copied in the browser.');
    if (key === 'large') error = fail('response_too_large', 'Response exceeds the size limit');
    if (key === 'result') {
      if (!seen.has('back') || result) { res.writeHead(409).end(); return; }
      let length = 0;
      const chunks = [];
      for await (const chunk of req) {
        if ((length += chunk.length) > limit) {
          error = fail('response_too_large', 'Response exceeds the size limit');
          res.writeHead(413).end(); return;
        }
        chunks.push(chunk);
      }
      result = Buffer.concat(chunks);
      if (!result.length) error = fail('read_empty', 'No text was returned.');
    }
    seen.add(key);
    res.writeHead(204).end();
  }
  async function wait(key, ms = 7000) {
    const until = Date.now() + ms;
    while (!seen.has(key)) {
      if (error) throw error;
      if (Date.now() >= until) throw fail('read_timeout', 'Browser text read timed out (' + key + ').');
      await sleep(100);
    }
    if (error) throw error;
    return result;
  }
  return {route, handle, wait, seen};
}

// A dedicated control connection holds the ordinary Muse lease only during the
// interaction. The existing relay tab and its WebSocket stay open.
async function navigate(account, taskId, origin, ch, waitMs, relay) {
  const client = await connect(account);
  let viewer, wire, lease, base, id, closeReturn = false;
  const chord = async key => { wire.combo(0xffe3, key); await sleep(450); };
  const key = async k => { wire.key(k,true); wire.key(k,false); await sleep(250); };
  try {
    const {tasks} = await client.request('GET','/api/computer/context');
    if (!Array.isArray(tasks) || browserBusy(tasks)) throw fail('browser_busy','Muse browser is busy.');
    // After renewal current_site may still describe the previous tab. Match
    // the live helper's expiry and its recorded browser step in that case.
    const state = readState(account);
    let tabs = {};
    try { tabs = JSON.parse(fs.readFileSync(path.join(stateDir(account),'relay-tabs.json'),'utf8')); } catch {}
    const expiry = state?.ready && Date.parse(state.browserExpiresAt);
    const candidates = tasks.filter(t => {
      if (taskId) return t.browser_task_id === taskId;
      const relay = /^https:\/\/[^/]+\/view\/[a-f0-9]{64}$/.test(t.current_site?.url || '');
      if (!expiry) return relay;
      return t.parked_expires_at_ms === expiry &&
        (relay || (Number.isInteger(t.step_count) && tabs[t.browser_task_id] === t.step_count));
    });
    if (candidates.length !== 1) throw fail('read_no_tab','No unique idle proxy tab. Run museproxy start first.');
    id = candidates[0].browser_task_id;
    base = '/api/browser-task/' + encodeURIComponent(id);
    const before = await client.request('GET',base);
    if (before.lease?.control_owner === 'user') throw fail('browser_busy','Muse browser is busy.');
    viewer = await connect(account);
    wire = new BrowserWire(viewer,id);
    await wire.open();
    lease = (await client.request('POST',base+'/takeover',{})).lease?.takeover_id;
    if (!lease) throw fail('browser_busy','Browser control unavailable.');
    await chord(0x74); // new return tab
    for (const part of (origin+ch.route).match(/.{1,12}/g)) { wire.type(part); await sleep(30); }
    await sleep(200); await key(0xff0d);
    await ch.wait('ready',30000);
    await key(0xffc5); await ch.wait('focused');
    closeReturn = true;
    // A failed selection must never return whatever happened to be on the clipboard.
    await chord(0x63); await ch.wait('copy');
    await chord(0x76); await ch.wait('verified');
    closeReturn = false;
    await key(0xffc6); await ch.wait('hidden');
    await sleep(waitMs);
    for (const k of [0x61,0x63,0x77]) {
      if (ch.seen.has('visible')) throw fail('read_focus','Browser focus changed.');
      await chord(k);
    }
    await key(0xffc5); await ch.wait('back');
    closeReturn = true;
    await chord(0x76);
    const body = await ch.wait('result',15000);
    return {transport:'browser-text',statusKnown:false,status:null,headers:{},body:body.toString('base64')};
  } finally {
    try {
      if (closeReturn) {
        await chord(0x63).catch(()=>{}); // replace the selection with the disposable marker
        await chord(0x77).catch(()=>{});
      }
      if (lease) {
        const info = await client.request('GET',base).catch(()=>null);
        const ours = info?.lease?.takeover_id === lease;
        const over = info?.lease?.control_owner === 'agent' ||
          (typeof info?.lease?.takeover_id === 'string' && !ours);
        const reply = ours && await client.request('POST',base+'/release',{takeover_id:lease}).catch(()=>null);
        if (!over && reply?.lease?.control_owner !== 'agent') {
          // Keep the lease tracked for a later release retry instead of
          // orphaning it; the original result or error stands.
          if (relay && relay.readChannel === ch)
            require('./fast-read').keepUnreleased(relay,{client,base,lease,account,taskId:id});
          else throw fail('read_release','Could not verify browser control release.');
        }
      }
    } finally { wire?.close(); viewer?.disconnect(); client.disconnect(); }
  }
}

async function readText(input, {account, taskId, relay, allow, fastOnly = false, limit = 1048576} = {}) {
  if (!eligible(input)) throw fail('read_options','Text mode accepts a GET without a body or custom headers.');
  const url = validUrl(input.url);
  if (allow?.size && !allow.has(url.hostname)) throw fail('destination_not_allowed','Destination is outside --allow');
  const waitMs = input.waitMs ?? 4500;
  if (!Number.isInteger(waitMs) || waitMs < 1000 || waitMs > 30000) throw fail('read_wait','--wait must be 1000..30000 ms');
  const maxBytes = Math.min(parseLimit(input.responseLimit) || limit,limit);
  // The relay accepts 64 MiB frames. JSON string escaping may expand UTF-8 by 6x.
  const fast = require('./fast-read');
  if (relay && fast.available(relay) && maxBytes <= 8 * 1024 * 1024) {
    return fast.fastRead(input, {relay,url,limit:maxBytes,waitMs:input.waitMs ?? 300});
  }
  if (fastOnly) throw fail('read_unavailable','--read-host requires a connected WebSocket viewer and a response limit of 8 MiB or less.');
  const ch = channel(url.href, maxBytes);
  if (relay) {
    // The slow path cannot reuse a held lease: release it first, and never
    // overwrite a slot that is still taken (that would orphan the lease).
    await fast.dropHeld(relay);
    if (relay.readChannel) throw fail('browser_busy','Browser is not ready for a text read.');
    relay.readChannel = ch;
    try { return await navigate(account,taskId,relay.origin,ch,waitMs,relay); }
    finally { if (relay.readChannel === ch) relay.readChannel = null; }
  }

  // Standalone "read" can coexist with an older helper without restarting it.
  const server = http.createServer((req,res)=>ch.handle(req,res).catch(()=>res.destroy()));
  const dir = path.join(stateDir(account),'read-'+crypto.randomUUID());
  let tunnel;
  try {
    await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
    tunnel = new Tunnel({port:server.address().port,dir});
    const origin = await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(fail('read_tunnel','Could not start the return page.')),60000);
      tunnel.once('ready',o=>{clearTimeout(timer);resolve(o);});
      tunnel.start();
    });
    const end = Date.now()+30000;
    for (;;) {
      const ok = await fetch(origin+ch.route,{redirect:'error',signal:AbortSignal.timeout(4000)})
        .then(async r=>r.ok && (await r.text()).includes('Muse text reader')).catch(()=>false);
      if (ok) break;
      if (Date.now()>end) throw fail('read_tunnel','Return page unavailable.');
      await sleep(800);
    }
    return await navigate(account,taskId,origin,ch,waitMs);
  } finally {
    tunnel?.stop(); server.closeAllConnections(); server.close();
    for (const f of ['quick-tunnel.yml','known-hosts','known-hosts.old']) {
      try { fs.unlinkSync(path.join(dir,f)); } catch {}
    }
    try { fs.rmdirSync(dir); } catch {}
  }
}
module.exports={readText, eligible, channel, returnPage};
