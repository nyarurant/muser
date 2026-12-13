'use strict';

// This is an ordinary website. Browser CORS and forbidden-header rules still apply.
// Transport to the helper: a WebSocket to the relay (streams responses, carries wss:// bridges);
// if it cannot be opened, long polling (whole responses only), with a WebSocket retry every few minutes.
// Binary frames on the relay WebSocket are a 36-byte request/bridge id followed by data.
function page(secret) {
  return `<!doctype html><meta charset="utf-8"><title>Muser Browser Proxy</title><pre id="status">Connecting to Muser Browser Proxy...</pre><script>
const secret=${JSON.stringify(secret)},id=crypto.randomUUID(),status=document.getElementById('status'),base=location.origin,enc=new TextEncoder(),dec=new TextDecoder();
let stopped=false,failures=0,ws=null,wsFailures=0,pollingSince=0;const running=new Map(),sockets=new Map();
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const reader=(${require('./page-reader').installReader.toString()})(send);
function options(q,signal){const o={method:q.method,headers:q.headers||{},credentials:'omit',cache:'no-store',redirect:'follow',signal};if(q.body){const s=atob(q.body);o.body=Uint8Array.from(s,c=>c.charCodeAt(0));}return o;}
// Only the local timer proves a timeout. Before any response a failed CORS
// check is indistinguishable from a network error; after it, the body failed.
function failure(q,started,tooLarge,timedOut){
 const [code,message]=tooLarge?['response_too_large','Response exceeds the size limit']:
  timedOut?['browser_fetch_timeout','Browser request timed out']:
  started?['browser_body_failed','Could not read the entire response body']:
  ['browser_fetch_failed','Browser fetch failed (network or CORS)'];
 return {id:q.id,error:{code,message,outcome:'unknown',started}};
}
async function execute(q){const abort=new AbortController();running.set(q.id,abort);let started=false,tooLarge=false,timedOut=false;
const timer=setTimeout(()=>{timedOut=true;abort.abort();},q.timeoutMs||25000);try{
const limit=q.responseLimit||4194304;
const r=await fetch(q.url,options(q,abort.signal));started=true;
const chunks=[];let length=0;if(r.body){const reader=r.body.getReader();for(;;){const next=await reader.read();if(next.done)break;length+=next.value.length;if(length>limit){tooLarge=true;abort.abort();throw Error('too large');}chunks.push(next.value);}}const data=new Uint8Array(length);let offset=0;for(const chunk of chunks){data.set(chunk,offset);offset+=chunk.length;}
let s='';for(let i=0;i<data.length;i+=8192)s+=String.fromCharCode(...data.subarray(i,i+8192));
return {id:q.id,status:r.status,headers:Object.fromEntries(r.headers),body:btoa(s)};
}catch{return failure(q,started,tooLarge,timedOut);}finally{clearTimeout(timer);running.delete(q.id);}}
function send(value){if(ws&&ws.readyState===1)ws.send(JSON.stringify(value));}
function frame(key,data){const out=new Uint8Array(36+data.length);out.set(enc.encode(key),0);out.set(data,36);return out;}
// Aborting fetch does not wake a sender already holding a body chunk.
function waitForDrain(socket,signal){
 return new Promise(resolve=>{
  let timer;
  const finish=()=>{clearTimeout(timer);signal.removeEventListener('abort',finish);resolve();};
  const check=()=>{
   if(signal.aborted||ws!==socket||socket.readyState!==1||socket.bufferedAmount<=4194304)finish();
   else timer=setTimeout(check,20);
  };
  signal.addEventListener('abort',finish,{once:true});
  check();
 });
}
async function stream(q,socket){const abort=new AbortController();running.set(q.id,abort);
let timer,started=false,tooLarge=false,timedOut=false;
const checkActive=()=>{if(abort.signal.aborted||socket.readyState!==1||ws!==socket)throw Error('stream stopped');};
const idle=()=>{clearTimeout(timer);timer=setTimeout(()=>{timedOut=true;abort.abort();},q.timeoutMs||25000);};idle();try{
const r=await fetch(q.url,options(q,abort.signal));checkActive();send({type:'head',id:q.id,status:r.status,headers:Object.fromEntries(r.headers)});started=true;idle();
const limit=q.streamLimit||0;let length=0;if(r.body){const reader=r.body.getReader();for(;;){const next=await reader.read();checkActive();if(next.done)break;length+=next.value.length;if(limit&&length>limit){tooLarge=true;abort.abort();throw Error('too large');}idle();
if(socket.bufferedAmount>4194304){await waitForDrain(socket,abort.signal);checkActive();}
for(let i=0;i<next.value.length;i+=262144)socket.send(frame(q.id,next.value.subarray(i,i+262144)));}}
send({type:'end',id:q.id,length});
}catch{if(ws===socket&&(!abort.signal.aborted||timedOut||tooLarge))send({type:'error',id:q.id,error:failure(q,started,tooLarge,timedOut).error});}finally{clearTimeout(timer);running.delete(q.id);}}
function closeCode(c){return c===1000||c>=3000&&c<=4999?c:undefined;}
function bridge(q){let target,opened=false;try{target=new WebSocket(q.url,q.protocols&&q.protocols.length?q.protocols:undefined);}catch{send({type:'ws-close',id:q.id,code:1006,reason:'',opened:false});return;}
target.binaryType='arraybuffer';sockets.set(q.id,target);
target.onopen=()=>{opened=true;send({type:'ws-open',id:q.id,protocol:target.protocol});};
target.onmessage=e=>{if(typeof e.data==='string')send({type:'ws-message',id:q.id,text:e.data});else if(ws&&ws.readyState===1)ws.send(frame(q.id,new Uint8Array(e.data)));};
target.onclose=e=>{if(sockets.get(q.id)===target)sockets.delete(q.id);send({type:'ws-close',id:q.id,code:e.code,reason:e.reason,opened});};}
function stopAll(){reader.clear();for(const c of running.values())c.abort();for(const t of sockets.values())try{t.close();}catch{}sockets.clear();}
function handle(socket,data){
if(typeof data!=='string'){const b=new Uint8Array(data),t=sockets.get(dec.decode(b.subarray(0,36)));if(t&&t.readyState===1)t.send(b.subarray(36));return;}
const q=JSON.parse(data);if(!q)return;
if(q.action==='stop'){stopped=true;stopAll();status.textContent='Muser Browser Proxy stopped.';socket.close();return;}
if(q.action==='read-start')reader.start(q);
else if(q.action==='read-end')reader.clear(q.id);
else if(q.action==='fetch')stream(q,socket);
else if(q.action==='cancel'){const c=running.get(q.id);if(c)c.abort();}
else if(q.action==='ws-open')bridge(q);
else if(q.action==='ws-send'){const t=sockets.get(q.id);if(t&&t.readyState===1)t.send(q.text);}
else if(q.action==='ws-close'){const t=sockets.get(q.id);if(t){try{t.close(closeCode(q.code),closeCode(q.code)?String(q.reason||'').slice(0,100):undefined);}catch{t.close();}}}}
function connectSocket(){return new Promise(resolve=>{let socket,opened=false;try{socket=new WebSocket(base.replace(/^http/,'ws')+'/ws/'+secret+'?client='+id);}catch{resolve(false);return;}
socket.binaryType='arraybuffer';const timer=setTimeout(()=>{if(!opened)try{socket.close();}catch{}},10000);
socket.onopen=()=>{opened=true;clearTimeout(timer);ws=socket;wsFailures=0;failures=0;status.textContent='Connected (WebSocket). Keep this tab open while using Muser Browser Proxy.';};
socket.onmessage=e=>{try{handle(socket,e.data);}catch{}};
socket.onclose=()=>{clearTimeout(timer);if(ws===socket){ws=null;stopAll();}resolve(opened);};socket.onerror=()=>{};});}
async function sendResult(result){for(let n=0;n<3&&!stopped;n++){try{const r=await fetch(base+'/result/'+secret,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(result),signal:AbortSignal.timeout(15000)});if(r.ok)return;}catch{}await sleep(500*(n+1));}}
async function pollOnce(){const r=await fetch(base+'/poll/'+secret+'?client='+id,{cache:'no-store',signal:AbortSignal.timeout(35000)});if(!r.ok)throw Error('Relay unavailable');failures=0;status.textContent='Connected (polling). Keep this tab open while using Muser Browser Proxy.';const q=await r.json();if(!q)return;if(q.action==='stop'){stopped=true;stopAll();status.textContent='Muser Browser Proxy stopped.';return;}if(q.action==='fetch'){const result=await execute(q);await sendResult(result);}}
(async()=>{while(!stopped){
if(typeof WebSocket==='function'&&(wsFailures<3||Date.now()-pollingSince>300000)){if(wsFailures>=3)wsFailures=2;const had=await connectSocket();if(stopped)return;if(had){await sleep(500);continue;}if(++wsFailures<3){await sleep(1000*wsFailures);continue;}pollingSince=Date.now();}
try{await pollOnce();}catch(e){failures++;status.textContent='Reconnecting ('+failures+')...';if(failures>=8){status.textContent='Relay disconnected. Run museproxy recover.';return;}await sleep(Math.min(10000,500*2**Math.min(failures,4)));}}})();
</script>`;
}
module.exports={page};
