'use strict';

const {randomUUID} = require('node:crypto');
const {setTimeout:sleep} = require('node:timers/promises');
const {browserBusy} = require('./browser');

function fail(code,message) { return Object.assign(Error(message),{code}); }
function channel(id, marker, limit) {
  const order = ['ready','navigated','visible','result'];
  const seen = new Set();
  let error, wake, result;
  function cancel(e=fail('read_disconnected','Text reader disconnected.')) {
    error = e;
    wake?.();
  }
  function receive(m) {
    if (m.id !== id || m.type !== 'read-event' || error) return;
    if (m.event === 'large') return cancel(fail('response_too_large','Response exceeds the size limit'));
    if (m.event === 'invalid') return cancel(fail('read_empty','No new text was copied in the browser.'));
    if (order[seen.size] !== m.event) return cancel(fail('read_focus','Unexpected tab or focus change.'));
    if (m.event === 'result') {
      if (typeof m.text !== 'string' || !m.text.trim() || m.text.includes(marker))
        return cancel(fail('read_empty','No new text was copied in the browser.'));
      if (Buffer.byteLength(m.text) > limit) return cancel(fail('response_too_large','Response exceeds the size limit'));
      result = Buffer.from(m.text).toString('base64');
    }
    seen.add(m.event);
    wake?.();
  }
  async function wait(event) {
    if (!error && !seen.has(event)) {
      await new Promise(resolve=>{
        const timer=setTimeout(()=>cancel(fail('read_timeout','Text read timed out ('+event+').')),event==='navigated'?15000:6000);
        wake=()=>{clearTimeout(timer);wake=null;resolve();};
      });
    }
    if (error) throw error;
    if (!seen.has(event)) throw fail('read_focus','Unexpected browser event.');
    return result;
  }
  return {receive,wait,cancel,seen,check(){if(error)throw error;}};
}

function available(relay) {
  return relay.pageSocket?.readyState === 1 && relay.viewerWire?.taskId === relay.taskId &&
    !relay.viewerWire?.error && relay.viewerClient?.status === 'connected';
}

// After a successful read the text goes back at once and control is held for a short while
// (readHoldMs, default 1.5 s): a read arriving in that window reuses the lease and skips the
// busy check, takeover and release (~1 s). Then the slot stays taken until Muse confirms the
// release (~0.5 s); the next read waits for that instead of failing as busy.
const HOLD_MS=1500;
async function freshClient(relay, client, account) {
  if (client?.status==='connected') return client;
  if (account && relay.account && account!==relay.account) return client;
  if (relay.client?.status==='connected') return relay.client;
  if (relay.getClient) return relay.getClient();
  return client;
}
async function release(relay, {client,base,lease,account}) {
  const fresh=await freshClient(relay,client,account).catch(()=>null);
  // Confirm ownership first: a delayed or retried release must never hand back
  // a takeover that has since moved to someone else. Already back with the
  // agent, or held under a different id, means our lease is over either way.
  const info=fresh && await fresh.request('GET',base).catch(()=>null);
  if (info?.lease?.control_owner==='agent') return;
  if (typeof info?.lease?.takeover_id==='string' && info.lease.takeover_id!==lease) return;
  if (!fresh || info?.lease?.takeover_id!==lease)
    throw fail('read_release','Could not verify browser control release.');
  const reply=fresh && await fresh.request('POST',base+'/release',{takeover_id:lease}).catch(()=>null);
  if (reply?.lease?.control_owner!=='agent') throw fail('read_release','Could not verify browser control release.');
}
function keepUnreleased(relay, pending) {
  const retryMs=Math.min(pending.retryMs||5000,60000);
  const slot={unreleased:true,...pending,retryMs,receive(){},check(){},
    cancel(){clearTimeout(slot.timer);if(relay.readChannel===slot)letGo(relay,slot);}};
  slot.timer=setTimeout(()=>{if(relay.readChannel===slot){slot.retryMs=retryMs*2;letGo(relay,slot);}},retryMs);
  slot.timer.unref?.();
  relay.readChannel=slot;
  return slot;
}
function letGo(relay, held) {
  // One retry, then keep the lease as unreleased: the next read retries the release
  // (with a fresh client if this one disconnected) instead of seeing a busy browser
  // forever with no way back. The slot also keeps stop/switch/recovery waiting.
  const {client,base,lease,account,taskId,retryMs,settledRetryAt,replace}=held;
  const ownsSlot=!relay.readChannel || relay.readChannel===held || (replace && relay.readChannel===replace);
  const slot={releasing:true,client,base,lease,account,taskId,retryMs,settledRetryAt,receive(){},cancel(){},check(){}};
  let failed=false;
  slot.done=release(relay,slot)
    .catch(()=>sleep(1000).then(()=>release(relay,slot)))
    .catch(e=>{failed=true;relay.error='Browser control release could not be verified';relay.log?.('read-release-failed',{code:e.code});})
    .finally(()=>{
      if (!ownsSlot || relay.readChannel!==slot) return;
      if (!failed) { relay.readChannel=null; return; }
      keepUnreleased(relay,{client,base,lease,account,taskId,retryMs,settledRetryAt});
    });
  if (ownsSlot) relay.readChannel=slot;
  return slot.done;
}
async function settled(relay) {
  let retried=false;
  for (;;) {
    const slot=relay.readChannel;
    if (slot?.releasing) { await slot.done; continue; }
    if (slot?.unreleased && !retried && Date.now()-(slot.settledRetryAt||0)>2000) {
      retried=true;clearTimeout(slot.timer);slot.settledRetryAt=Date.now();
      await letGo(relay,slot);continue;
    }
    return;
  }
}
// Release a held lease before a path that cannot reuse it (the slow reader), so the
// slow path never overwrites the held slot and orphans the lease.
async function dropHeld(relay) {
  await settled(relay);
  const held=relay.readChannel?.held ? relay.readChannel : null;
  if (!held) return false;
  clearTimeout(held.timer);
  await letGo(relay,held);
  return true;
}
function hold(relay, lease) {
  const slot={held:true,...lease,receive(){},check(){},cancel(){if(relay.readChannel===slot)letGo(relay,slot);}};
  slot.timer=setTimeout(()=>{if(relay.readChannel===slot)letGo(relay,slot);},relay.readHoldMs??HOLD_MS);
  slot.timer.unref?.();
  relay.readChannel=slot;
}
// Our takeover still in force: not handed back to the agent and the same takeover id.
// A missing id proves nothing: our lease and a manual takeover both read as 'user',
// so without an exact match the held lease is never reused.
function ours(lease, id) {
  return !!lease && lease.control_owner!=='agent' && typeof lease.takeover_id==='string' && lease.takeover_id===id;
}

async function fastRead(input, {relay,url,limit,waitMs}) {
  await settled(relay);
  let held=relay.readChannel?.held ? relay.readChannel : null;
  if (held) {
    clearTimeout(held.timer);
    if (held.account!==relay.account || held.taskId!==relay.taskId || held.pageSocket!==relay.pageSocket ||
        held.wire!==relay.viewerWire || !available(relay)) { await letGo(relay,held); held=null; }
    else relay.readChannel=null;
  }
  if (relay.readChannel || !available(relay)) throw fail('browser_busy','Browser is not ready for a text read.');
  const {account,taskId,pageSocket,viewerWire:wire} = relay;
  const id=randomUUID(),marker=randomUUID(),ch=channel(id,marker,limit);
  const base='/api/browser-task/'+encodeURIComponent(taskId);
  let client,lease,sent=false,done=false;
  relay.readChannel=ch;
  function check() {
    ch.check();
    if (relay.closing || relay.account !== account || relay.taskId !== taskId ||
        pageSocket !== relay.pageSocket || wire !== relay.viewerWire || !available(relay))
      throw fail('read_disconnected','Browser or relay changed during text read.');
  }
  async function chord(key) {
    check();
    wire.combo(0xffe3,key);
    await sleep(20);
  }
  try {
    if (held) {
      lease=held.lease;
      client=await freshClient(relay,held.client,held.account);held.client=client;
      sent=relay.pageSend({action:'read-start',id,marker,url:url.href,limit});
      if (!sent) throw fail('read_disconnected','Cannot reach the browser tab.');
      const info=await client.request('GET',base);
      if (!ours(info.lease,lease)) {
        // A missing id may still be our lease: keep it so the finally parks it
        // as unreleased and retries the ownership check, instead of orphaning it.
        if (info.lease?.control_owner==='agent' || typeof info.lease?.takeover_id==='string') lease=null;
        throw fail('browser_busy','Browser control changed hands.');
      }
      check();
    } else {
    client=relay.client?.status==='connected' ? relay.client : await relay.getClient();
    const [{tasks},info]=await Promise.all([client.request('GET','/api/computer/context'),client.request('GET',base)]);
    if (!Array.isArray(tasks) || !tasks.some(t=>t.browser_task_id===taskId) ||
        browserBusy(tasks) || info.lease?.control_owner==='user') throw fail('browser_busy','Browser is in use.');
    check();
    // Prepare the already authenticated relay while obtaining control. No keys before grant.
    sent=relay.pageSend({action:'read-start',id,marker,url:url.href,limit});
    if (!sent) throw fail('read_disconnected','Cannot reach the browser tab.');
    lease=(await client.request('POST',base+'/takeover',{})).lease?.takeover_id;
    if (!lease) throw fail('browser_busy','Browser control unavailable.');
    check();
    }
    // Muse restores its previous tab when the lease ends. Select the last
    // proxy tab, then require its independent foreground acknowledgement.
    wire.combo(0xffe3,0x39);
    await ch.wait('ready');
    await chord(0x63); // copy and verify a new marker before navigating
    await chord(0x76);
    check();
    wire.key(0xffc6,true);wire.key(0xffc6,false);
    await ch.wait('navigated');
    await sleep(waitMs);
    for (const key of [0x61,0x63,0x77]) {
      if (ch.seen.has('visible')) throw fail('read_focus','Target tab was closed early.');
      await chord(key);
    }
    // Paste early: the relay tab can accept it before visible crosses the relay.
    // If no result arrived by visible, paste again; an early paste that landed
    // before focus returned is ignored by the reader and the clipboard still
    // holds the text. The clearing copy waits until the result is in, so it can
    // never overwrite the clipboard before the resend. Note the early paste can
    // land in the closing target tab if its close is slow; that is the price of
    // not waiting for visible.
    await sleep(relay.readPasteDelayMs ?? 120);
    if (!ch.seen.has('result')) await chord(0x76);
    await ch.wait('visible');
    if (!ch.seen.has('result')) await chord(0x76);
    const body=await ch.wait('result');
    try { await chord(0x63); } catch {} // clear the text from the clipboard
    done=true;
    return {transport:'browser-text',statusKnown:false,status:null,headers:{},body};
  } finally {
    try {
      // On failure after navigation the clipboard may still hold the text:
      // try the clearing copy before the reader is torn down.
      if (!done && sent && lease && ch.seen.has('navigated') && relay.pageSocket===pageSocket && wire===relay.viewerWire) {
        try { wire.combo(0xffe3,0x63); await sleep(20); } catch {}
      }
      if (sent && relay.pageSocket===pageSocket) relay.pageSend({action:'read-end',id});
    } finally {
      if (lease && done) {
        if (relay.readChannel===ch) hold(relay,{client,base,lease,account,taskId,pageSocket,wire});
        else letGo(relay,{client,base,lease,account,taskId});
      } else if (lease) {
        // A failed release must not replace the original error or orphan the
        // lease: keep it unreleased so the next read retries the release.
        const pending={client,base,lease,account,taskId};
        if (relay.readChannel===ch) await letGo(relay,{...pending,replace:ch});
        else await letGo(relay,pending);
      } else if (relay.readChannel===ch) {
        relay.readChannel=null;
      }
    }
  }
}
module.exports={available,fastRead,settled,dropHeld,keepUnreleased};
