'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {fastRead,settled,dropHeld}=require('../src/browser-proxy/fast-read');

function relayMock({busy=false,result='東京'}={}) {
  const taskId='task-fast-read',base='/api/browser-task/'+taskId,calls=[];
  const relay={account:'test-account',taskId,client:null,viewerClient:{status:'connected'},
    viewerWire:null,pageSocket:{readyState:1},readChannel:null,readId:null,visible:false,readHoldMs:0,
    sends:[],keys:[],combos:[],
    emit(event,text) {
      const ch=relay.readChannel,id=relay.readId;if(!ch)return;
      queueMicrotask(()=>ch.receive({type:'read-event',id:'wrong-id',event,text:'wrong'}));
      queueMicrotask(()=>ch.receive({type:'read-event',id,event,text}));
    },
    pageSend(message) {
      relay.sends.push(message);
      if(message.action==='read-start'){relay.readId=message.id;relay.emit('ready');}
      return true;
    }
  };
  relay.client={status:'connected',async request(method,path,body) {
    calls.push({method,path,body});
    if(path==='/api/computer/context') return {tasks:[{browser_task_id:taskId,
      status:'Completed',control_owner:busy?'user':'agent',current_site:{url:'https://relay.invalid/view/'+ 'a'.repeat(64)}}]};
    if(method==='GET'&&path===base)return {lease:relay.lease||{control_owner:busy?'user':'agent'}};
    if(method==='POST'&&path===base+'/takeover') {
      if(busy)throw Object.assign(Error('Browser is busy'),{code:'browser_busy'});
      relay.lease={control_owner:'user',takeover_id:'takeover-1'};
      return {lease:{takeover_id:'takeover-1'}};
    }
    if(method==='POST'&&path===base+'/release'){relay.lease=null;return {lease:{control_owner:'agent'}};}
    throw Error('unexpected browser request '+method+' '+path);
  }};
  relay.viewerWire={taskId,key(sym,down) {
    relay.keys.push({sym,down});
    if(sym===0xffc6&&!relay.hiddenSent){relay.hiddenSent=true;relay.emit('navigated');}
  },combo(mod,key) {
    relay.combos.push({mod,key});
    if(key===0x77){relay.visible=true;relay.emit('visible');}
    if(key===0x76&&relay.visible)relay.emit('result',result);
  }};
  relay.calls=calls;return relay;
}

function args(relay,target,limit=1024) {
  return [{url:target.href,method:'GET'},
    {relay,url:target,limit,waitMs:0}];
}
function released(relay) {
  return relay.calls.filter(c=>c.method==='POST'&&c.path.endsWith('/release'));
}

test('fastRead returns browser text, ignores mismatched events, and cleans up',async()=>{
  const relay=relayMock(),target=new URL('https://destination.invalid/article');
  const [input,options]=args(relay,target);const out=await fastRead(input,options);
  assert.equal(out.transport,'browser-text');assert.equal(out.status,null);
  assert.equal(out.statusKnown,false);assert.equal(out.body,Buffer.from('東京').toString('base64'));
  await new Promise(r=>setTimeout(r,5));await settled(relay);
  assert.equal(relay.readChannel,null);assert.equal(released(relay).length,1);
  assert.deepEqual(relay.sends.map(x=>x.action),['read-start','read-end']);assert.equal(relay.sends[0].action,'read-start');
  assert.equal(String(relay.sends[0].url),target.href);assert.equal(relay.sends[0].limit,1024);
  assert.ok(relay.keys.some(k=>k.sym===0xffc6));
  assert.ok(relay.combos.some(k=>k.key===0x77));assert.ok(relay.combos.some(k=>k.key===0x76));
});

test('fastRead does not take over a browser controlled by the user',async()=>{
  const relay=relayMock({busy:true}),target=new URL('https://destination.invalid/article');
  await assert.rejects(fastRead(...args(relay,target)),e=>e.code==='browser_busy'||/busy/i.test(e.message));
  assert.equal(relay.calls.filter(c=>c.method==='POST'&&c.path.endsWith('/takeover')).length,0);
  assert.equal(relay.sends.length,0);assert.equal(relay.readChannel,null);assert.equal(released(relay).length,0);
});

test('fastRead rejects a result larger than the byte limit and releases control',async()=>{
  const relay=relayMock({result:'東京'}),target=new URL('https://destination.invalid/article');
  await assert.rejects(fastRead(...args(relay,target,5)),e=>e.code==='response_too_large'||/size|large/i.test(e.message));
  assert.equal(relay.readChannel,null);assert.equal(released(relay).length,1);
});

test('stale selection, wrong event order and disconnect never return text or retry navigation', async()=>{
  for(const issue of ['marker','order','disconnect']){
    const relay=relayMock(),send=relay.pageSend;
    relay.pageSend=q=>{
      if(q.action!=='read-start')return send(q);
      relay.sends.push(q);relay.readId=q.id;
      if(issue==='disconnect')relay.readChannel.cancel();
      else if(issue==='order')relay.emit('result','wrong');
      else {
        const emit=relay.emit;
        relay.emit=(event,text)=>emit(event,event==='result'?q.marker:text);
        relay.emit('ready');
      }
      return true;
    };
    await assert.rejects(fastRead(...args(relay,new URL('https://destination.invalid/'))),
      e=>e.code===({marker:'read_empty',order:'read_focus',disconnect:'read_disconnected'})[issue]);
    assert.equal(released(relay).length,1);
    assert.equal(relay.readChannel,null);
    assert.equal(relay.sends.filter(x=>x.action==='read-start').length,1);
  }
});

test('direct host selection is exact and keeps ordinary fetch for other requests',async t=>{
  const {BrowserProxy}=require('../src/browser-proxy/server');
  const read=t.mock.method(require('../src/browser-proxy/read-text'),'readText',async()=>({transport:'browser-text'}));
  const p=Object.assign(Object.create(BrowserProxy.prototype),{
    account:'test',taskId:'task',origin:'https://relay.invalid',readHosts:new Set(['example.com']),
    fetchOne:t.mock.fn(async()=>({transport:'ordinary'}))
  });
  const input={url:'https://example.com/'};
  assert.equal((await p.fetchWithText(input,{})).transport,'browser-text');
  assert.equal(p.fetchOne.mock.callCount(),0);
  for(const patch of [{url:'https://sub.example.com/'},{method:'POST'},{method:'HEAD'},{body:'YQ=='},
    {headers:{Authorization:'x'}},{headers:{'x-api-key':'x'}},{readFallback:false}]){
    assert.equal((await p.fetchWithText({...input,...patch},{})).transport,'ordinary');
  }
  assert.equal((await p.fetchWithText(input,{noRead:true})).transport,'ordinary');
  assert.equal(read.mock.callCount(),1);
  p.readChannel={};
  await assert.rejects(p.fetchWithText(input,{}),e=>e.code==='busy');
});

test('a failed text-read fallback offers the page to the agent read only when asked',async t=>{
  const {BrowserProxy}=require('../src/browser-proxy/server');
  let readError=Object.assign(Error('empty'),{code:'read_empty'});
  t.mock.method(require('../src/browser-proxy/read-text'),'readText',async()=>{throw readError;});
  let agentReads=0;
  const p=Object.assign(Object.create(BrowserProxy.prototype),{
    account:'test',taskId:'task',origin:'https://relay.invalid',readHosts:new Set(),readFallback:true,
    allow:new Set(),responseLimit:1024*1024,readChannel:null,completed:0,failed:0,
    saveState(){},log(){},
    fetchOne:async()=>{throw Object.assign(Error('CORS'),{code:'browser_fetch_failed'});},
    agentFetch:async()=>{agentReads++;return {transport:'agent-read',body:'b2s='};}
  });
  // Off unless asked for: the text-read failure surfaces as it is.
  await assert.rejects(p.fetch({url:'https://example.com/'}),e=>e.code==='read_empty');
  assert.equal(agentReads,0);
  assert.equal((await p.fetch({url:'https://example.com/',agentFallback:true})).transport,'agent-read');
  assert.equal(agentReads,1);
  readError=Object.assign(Error('too large'),{code:'response_too_large'});
  await assert.rejects(p.fetch({url:'https://example.com/',agentFallback:true}),e=>e.code==='response_too_large');
  assert.equal(agentReads,1);
});

test('direct host honors allow-list and CLI rejects URL, credentials and private destinations',async()=>{
  const {readText}=require('../src/browser-proxy/read-text'),{parse}=require('../src/browser-proxy/cli');
  await assert.rejects(readText({url:'https://example.com/'},{allow:new Set(['example.org'])}),e=>e.code==='destination_not_allowed');
  for(const host of ['http://example.com','user@example.com','localhost','127.0.0.1','10.0.0.1','*.example.org']){
    assert.throws(()=>parse(['start','--read-host',host]),/public|read-host/);
  }
});

test('direct host refuses silent slow path when the WebSocket viewer is unavailable',async()=>{
  const {readText}=require('../src/browser-proxy/read-text');
  const input={url:'https://example.com/'};
  await assert.rejects(readText(input,{fastOnly:true,relay:{}}),e=>e.code==='read_unavailable');
  await assert.rejects(readText(input,{fastOnly:true,relay:relayMock(),limit:9*1024*1024}),e=>e.code==='read_unavailable');
});

test('relay preparation overlaps takeover but a refused lease never sends keys',async()=>{
  const relay=relayMock(),request=relay.client.request;
  let prepared=false;
  relay.client.request=async(method,path,body)=>{
    if(!path.endsWith('/takeover'))return request(method,path,body);
    prepared=relay.sends[0]?.action==='read-start';
    await new Promise(resolve=>setImmediate(resolve)); // even an early ready is not a lease
    return {lease:{}};
  };
  await assert.rejects(fastRead(...args(relay,new URL('https://destination.invalid/'))),e=>e.code==='browser_busy');
  assert.equal(prepared,true);
  assert.deepEqual(relay.keys,[]);
  assert.deepEqual(relay.combos,[]);
  assert.deepEqual(relay.sends.map(m=>m.action),['read-start','read-end']);
  assert.equal(released(relay).length,0);
  assert.equal(relay.readChannel,null);
});

const pause=ms=>new Promise(r=>setTimeout(r,ms));
function takeovers(relay){return relay.calls.filter(c=>c.path.endsWith('/takeover'));}
function again(relay){relay.hiddenSent=false;relay.visible=false;}

test('a read within the hold reuses control, and one release follows the last read',async()=>{
  const relay=relayMock(),target=new URL('https://destination.invalid/a');relay.readHoldMs=150;
  assert.equal((await fastRead(...args(relay,target))).transport,'browser-text');
  assert.equal(relay.readChannel?.held,true);assert.equal(released(relay).length,0);
  again(relay);
  assert.equal((await fastRead(...args(relay,target))).body,Buffer.from('東京').toString('base64'));
  assert.equal(takeovers(relay).length,1,'the held lease is reused');
  assert.equal(relay.calls.filter(c=>c.path==='/api/computer/context').length,1);
  assert.equal(released(relay).length,0);
  await pause(200);await settled(relay);
  assert.equal(released(relay).length,1);assert.equal(relay.readChannel,null);
});

test('a held lease that changed hands is neither used nor released',async()=>{
  const relay=relayMock(),target=new URL('https://destination.invalid/a');relay.readHoldMs=1000;
  await fastRead(...args(relay,target));again(relay);
  relay.lease={control_owner:'user',takeover_id:'someone-else'};
  const keys=relay.keys.length,combos=relay.combos.length;
  await assert.rejects(fastRead(...args(relay,target)),e=>e.code==='browser_busy');
  assert.equal(relay.keys.length,keys);assert.equal(relay.combos.length,combos);
  assert.equal(released(relay).length,0);assert.equal(relay.readChannel,null);
});

test('the text is not held back by the release; a failed release is retried once and reported',async()=>{
  const relay=relayMock(),target=new URL('https://destination.invalid/a');
  const request=relay.client.request;let replies=[];
  relay.client.request=async(method,path,body)=>{
    if(path.endsWith('/release')){relay.calls.push({method,path,body});return new Promise(r=>replies.push(r));}
    return request(method,path,body);
  };
  assert.equal((await fastRead(...args(relay,target))).transport,'browser-text');
  for(let i=0;i<50&&!replies.length;i++)await pause(5);
  assert.equal(relay.readChannel?.releasing,true);
  again(relay);
  const second=fastRead(...args(relay,target));
  await pause(20);
  assert.equal(relay.sends.filter(x=>x.action==='read-start').length,1,'the next read waits for the release');
  replies.shift()({lease:{control_owner:'user'}});
  for(let i=0;i<300&&!replies.length;i++)await pause(10);
  replies.shift()({lease:{control_owner:'user'}});
  // The waiting read retries the release (two more attempts); those also fail, so it
  // refuses instead of pressing keys and the lease stays unreleased for later.
  for(let i=0;i<300&&!replies.length;i++)await pause(10);
  replies.shift()({lease:{control_owner:'user'}});
  for(let i=0;i<300&&!replies.length;i++)await pause(10);
  replies.shift()({lease:{control_owner:'user'}});
  assert.match(relay.error,/release/);
  const keys=relay.keys.length;
  await assert.rejects(second,e=>e.code==='browser_busy');
  assert.equal(relay.keys.length,keys);assert.equal(relay.readChannel?.unreleased,true);
});
test('a held lease without a takeover_id is not used and stays tracked for recheck',async()=>{
  const relay=relayMock(),target=new URL('https://destination.invalid/a');relay.readHoldMs=1000;
  await fastRead(...args(relay,target));again(relay);
  relay.lease={control_owner:'user'};
  const keys=relay.keys.length,combos=relay.combos.length;
  await assert.rejects(fastRead(...args(relay,target)),e=>e.code==='browser_busy');
  assert.equal(relay.keys.length,keys);assert.equal(relay.combos.length,combos);
  assert.equal(released(relay).length,0,'no release is posted without ownership proof');
  assert.equal(relay.readChannel?.unreleased,true);
  clearTimeout(relay.readChannel.timer);
});

test('a held lease reuses a fresh client when the held client disconnected',async()=>{
  const relay=relayMock(),target=new URL('https://destination.invalid/a');relay.readHoldMs=1000;
  await fastRead(...args(relay,target));again(relay);
  const old=relay.client,request=old.request;old.status='disconnected';
  old.request=async()=>{throw Error('disconnected client must not be used');};
  relay.getClient=async()=>{relay.client={status:'connected',request};return relay.client;};
  assert.equal((await fastRead(...args(relay,target))).body,Buffer.from('東京').toString('base64'));
  assert.equal(takeovers(relay).length,1,'the held lease is reused');
  assert.equal(await dropHeld(relay),true);
  assert.equal(released(relay).length,1);assert.equal(relay.readChannel,null);
});

test('a failed release is retried by the next read and recovers',async()=>{
  const relay=relayMock(),target=new URL('https://destination.invalid/a');
  const request=relay.client.request;let failures=2;
  relay.client.request=async(method,path,body)=>{
    if(path.endsWith('/release')&&failures-->0){relay.calls.push({method,path,body});return {lease:{control_owner:'user'}};}
    return request(method,path,body);
  };
  await fastRead(...args(relay,target));
  await pause(1200);
  assert.equal(relay.readChannel?.unreleased,true);
  again(relay);
  assert.equal((await fastRead(...args(relay,target))).body,Buffer.from('東京').toString('base64'));
  assert.equal(takeovers(relay).length,2);
  await pause(10);await settled(relay);
  assert.equal(relay.readChannel,null);
});

test('dropHeld releases before the slow path and the slow path never overwrites a slot',async()=>{
  const relay=relayMock(),target=new URL('https://destination.invalid/a');relay.readHoldMs=1000;
  await fastRead(...args(relay,target));
  assert.equal(relay.readChannel?.held,true);
  assert.equal(await dropHeld(relay),true);
  assert.equal(released(relay).length,1);assert.equal(relay.readChannel,null);
  const {readText}=require('../src/browser-proxy/read-text');
  const slot={receive(){},cancel(){},check(){}};
  relay.readChannel=slot;relay.viewerWire.error=Error('viewer gone');
  await assert.rejects(readText({url:'https://example.com/'},
    {account:'test',taskId:relay.taskId,relay,limit:1024}),e=>e.code==='browser_busy');
  assert.equal(relay.readChannel,slot);
});

test('paste is sent before visible and resent after visible when it was too early',async()=>{
  const relay=relayMock(),target=new URL('https://destination.invalid/a');
  relay.readPasteDelayMs=30;
  relay.viewerWire.combo=(mod,key)=>{
    relay.combos.push({mod,key});
    if(key===0x77)setTimeout(()=>{relay.visible=true;relay.emit('visible');},120);
    if(key===0x76&&relay.visible)relay.emit('result','東京');
  };
  assert.equal((await fastRead(...args(relay,target))).body,Buffer.from('東京').toString('base64'));
  assert.ok(relay.combos.filter(c=>c.key===0x76).length>=3,'marker paste, early paste and resend');
});
test('dropHeld does not release a lease that moved to someone else',async()=>{
  const relay=relayMock(),target=new URL('https://destination.invalid/a');relay.readHoldMs=1000;
  await fastRead(...args(relay,target));
  relay.lease={control_owner:'user',takeover_id:'someone-else'};
  assert.equal(await dropHeld(relay),true);
  assert.equal(released(relay).length,0,'no release is posted for another takeover');
  assert.equal(relay.readChannel,null);
});
