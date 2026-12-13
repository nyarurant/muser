'use strict';
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),tls=require('node:tls'),net=require('node:net'),crypto=require('node:crypto');
const {spawn}=require('node:child_process');
const {setTimeout:delay}=require('node:timers/promises');
const {page}=require('./page');
const {Tunnel}=require('./tunnel');
const {Certificates}=require('./certificates');
const {createBrowser}=require('./bootstrap');
const {fetchViaAgent}=require('./agent-fetch');
const {browserBusy,missingMessage,waitingForBrowser,noteBrowserResult}=require('./browser');
const selection=require('./selection');
const store=require('../secure-store');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function watchDisconnect(res,caller){
 if(res.destroyed)throw fail('client_closed','Client closed the connection');
 const onClose=()=>{if(!res.writableFinished){caller.closed=true;caller.cancel?.();}};
 res.on?.('close',onClose);
 return ()=>res.off?.('close',onClose);
}
// A local HTTP client may leave before a job exists, or between read attempts.
// Use the same cancel hook as pending jobs so the delay releases immediately.
function waitForRetry(ms,caller,pageWaiters){
 if(!caller&&!pageWaiters)return sleep(ms);
 if(caller?.closed)return Promise.resolve();
 return new Promise(resolve=>{
  const wake=()=>{
   clearTimeout(timer);
   pageWaiters?.delete(wake);
   if(caller)caller.cancel=null;
   resolve();
  };
  const timer=setTimeout(wake,ms);
  pageWaiters?.add(wake);
  if(caller)caller.cancel=wake;
 });
}
const SAFE_METHODS=new Set(['GET','HEAD']);
const RECOVERY_CODES=new Set(['browser_busy','no_browser','browser_not_connected','page_not_connected','relay_unreachable','relay_not_ready','relay_disconnected','recovery_limit','task_ended']);
const FORBIDDEN=/^(host|cookie|connection|origin|referer|user-agent|content-length|transfer-encoding|accept-encoding|sec-.+|proxy-.+)$/i;
const LIMIT_RE=/^(\d+(?:\.\d+)?)(k|ki|kb|m|mi|mib)?$/i;
// Browser recovery: after RECOVERY_ATTEMPTS failed attempts it pauses; each further pause without a helper-page
// connection doubles (1 min → 15 min) so a lasting failure does not keep taking over or creating browsers.
// A busy browser is not an attempt: it is only re-checked every BUSY_RECHECK_MS.
const RECOVERY_ATTEMPTS=3,RECOVERY_COOLDOWN_MS=60000,RECOVERY_COOLDOWN_MAX_MS=15*60000,BUSY_RECHECK_MS=30000;
// A Muse browser task ends at a fixed time (parked_expires_at_ms; 60 min after creation on one account, longer on another;
// activity does not extend it). Move to a fresh task this long before that, instead of failing requests after it.
const RENEW_LEAD_MS=4*60000,RENEW_RETRY_MS=10*60000;
// The helper also keeps the time it created each task (browser-tasks.json in the account folder; the API has no
// creation time). It is a record only: a "60 min after creation" rule was tried on 2026-12-12 and dropped the same
// evening, when a task created at 19:54 was still serving at 21:00 (its parked expiry said 21:53).
function parseLimit(value){if(value===undefined||value===null||value==='')return undefined;if(typeof value==='number'){if(Number.isInteger(value)&&value>=1024&&value<=512*1024*1024)return value;throw Error('Size limit must be 1024..536870912 bytes');}const match=String(value).trim().match(LIMIT_RE);if(!match)throw Error('Invalid size limit; use e.g. 8m, 512kb or 2097152');const unit=(match[2]||'').toLowerCase();const factor=unit?(/^m/.test(unit)?1024*1024:1024):1;const n=Math.round(Number(match[1])*factor);if(n<1024||n>512*1024*1024)throw Error('Size limit must be between 1k and 512m');return n;}
const nowIso=()=>new Date().toISOString();
// A failed relay health check as a short code for the log: DNS/socket code, HTTP status or error name. Never the URL or message.
function relayMissCode(e){const c=e?.cause?.code||e?.code;if(typeof c==='string'&&/^[A-Z_]{3,32}$/.test(c))return c;if(/^HTTP \d{3}$/.test(e?.message||''))return e.message.slice(5);return e?.name==='TimeoutError'||e?.name==='AbortError'?'timeout':'invalid_response';}
function stateDir(account){if(!/^[a-z0-9_-]+$/i.test(account))throw Error('Invalid account id');return path.join(store.DIR,'browser-proxy',account);}
function readState(account){try{return JSON.parse(fs.readFileSync(path.join(stateDir(account),'state.json'),'utf8'));}catch{return null;}}
function validUrl(value){const u=new URL(value);if(!['https:','http:'].includes(u.protocol)||u.username||u.password||u.port&&u.port!=='443'&&u.port!=='80'||!u.hostname.includes('.')||/^(?:localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.)/i.test(u.hostname)||/[^a-z0-9.-]/i.test(u.hostname))throw Error('A public HTTP(S) URL is required');return u;}
async function readBody(req,limit=1024*1024){const chunks=[];let size=0;for await(const b of req){size+=b.length;if(size>limit)throw Error('Request body too large');chunks.push(b);}return Buffer.concat(chunks);}
function json(res,status,value){if(res.destroyed||res.writableEnded)return;if(res.headersSent){res.destroy();return;}const body=JSON.stringify(value);res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store','Content-Length':Buffer.byteLength(body)});res.end(body);}
function fail(code,message,outcome='not_sent'){return Object.assign(Error(message),{code,outcome});}
function rejectUpgrade(socket,status,text){if(socket.destroyed)return;const body=text+'\n';socket.end('HTTP/1.1 '+status+'\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: '+Buffer.byteLength(body)+'\r\nConnection: close\r\n\r\n'+body);}
// Close codes a WebSocket endpoint may send; others (1005, 1006, 1015, ...) only describe a close.
const sendableClose=c=>Number.isInteger(c)&&(c>=1000&&c<=1003||c>=1007&&c<=1014||c>=3000&&c<=4999);
const RELAY_PING_MS=15000,MAX_BRIDGES=32,BRIDGE_OPEN_MS=20000;

class BrowserProxy {
 constructor({account,port=18891,socksPort,allow=[],limit,readFallback=false,readHosts=[]}={}){
  // A CLI status read needs the state helpers, not a WebSocket server.
  const {WebSocketServer}=require('ws');
  this.readFallback=readFallback;this.readChannel=null;
  this.readHosts=new Set(readHosts.map(host=>{
   if(typeof host!=='string'||!/^[a-z0-9.-]+$/i.test(host))throw Error('--read-host requires a public hostname');
   return validUrl('https://'+host).hostname;
  }));
  this.account=account;this.port=port;this.socksPort=socksPort===undefined?port+1:socksPort;this.socksAddress=null;this.allow=new Set(allow.length?[...allow,'ipinfo.io','api.ipify.org']:[]);this.dir=stateDir(account);this.runDir=path.join(this.dir,'run-'+crypto.randomUUID());fs.mkdirSync(this.runDir,{recursive:true,mode:0o700});
  const requestLimit=limit!==undefined?limit:1024*1024;this.responseLimit=parseLimit(requestLimit);this.requestLimit=this.responseLimit;
  this.token=crypto.randomBytes(32).toString('hex');this.relaySecret=crypto.randomBytes(32).toString('hex');this.pending=new Map();this.queue=[];this.poll=null;this.browserSeen=0;this.browserId=null;this.startedAt=new Date().toISOString();this.closing=false;this.client=null;this.taskId=null;this.pageUrl=null;this.origin=null;this.error=null;this.recovering=null;this.recoveryCount=0;this.egress=null;this.completed=0;this.failed=0;this.transportReconnects=0;this.tunnelAttempts=0;this.transportEvents=[{at:this.startedAt,type:'started'}];this.recoveryAttempts=0;this.recoveries=[{at:this.startedAt,type:'started'}];
  this.relayHealthy=null;this.relayCheckedAt=0;this.browserCreates=new Map();this.deadTasks=new Set();this.taskExpiresAt=null;this.renewFailedAt=0;this.stage=null;this.recoveryResumeAt=0;this.recoveryCooldowns=0;this.recoveryBusyAt=0;this.tcpTunnels=new Map();
  this.certificates=new Certificates(path.join(this.runDir,'certificates'));
  this.relay=http.createServer((req,res)=>this.relayRequest(req,res).catch(()=>json(res,500,{error:'Relay request failed'})));
  this.inner=http.createServer((req,res)=>this.proxyRequest(req,res).catch(e=>json(res,502,{error:e.message,code:e.code||'proxy_failed',outcome:e.outcome||'unknown'})));
  this.proxy=http.createServer((req,res)=>this.proxyRequest(req,res).catch(e=>json(res,502,{error:e.message,code:e.code||'proxy_failed',outcome:e.outcome||'unknown'})));
  this.proxy.on('connect',(req,socket,head)=>this.connectRequest(req,socket,head).catch(()=>{if(!socket.destroyed)socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');}));
  this.tlsServers=new Map();
  // Relay WebSocket from the helper page, and WebSocket clients bridged to wss:// targets through it.
  this.pageSocket=null;this.bridges=new Map();this.bridged=0;
  this.agentReads=0;this.agentQueue=Promise.resolve();
  this.pageWss=new WebSocketServer({noServer:true,perMessageDeflate:false,maxPayload:64*1024*1024});
  this.clientWss=new WebSocketServer({noServer:true,perMessageDeflate:false,maxPayload:64*1024*1024,handleProtocols:(protocols,req)=>req.muserProtocol&&protocols.has(req.muserProtocol)?req.muserProtocol:false});
  this.relay.on('upgrade',(req,socket,head)=>{try{this.relayUpgrade(req,socket,head);}catch{socket.destroy();}});
  this.inner.on('upgrade',(req,socket,head)=>{try{this.clientUpgrade(req,socket,head);}catch(e){rejectUpgrade(socket,'502 Bad Gateway',e.message);}});
  this.proxy.on('upgrade',(req,socket)=>rejectUpgrade(socket,'502 Bad Gateway','Only wss:// is supported (the browser page is HTTPS). Use wss:// through CONNECT or SOCKS5.'));
  this.socks=net.createServer(socket=>this.socksConnection(socket));
 }
 // Plain-text errors (including release failures) must replace, not inherit,
 // the previous localized recovery diagnosis. Keep error's string contract.
 get error(){return this._error;}
 set error(message){this._error=message;this.errorCode=null;}
 recordRecoveryError(e){
  // The disconnect handler owns this diagnosis. A delayed release must not
  // stamp the old page's error on a replacement relay or hide a release error.
  if(e.interruptedPageWait)return;
  this.error=e.message;
  if(RECOVERY_CODES.has(e.code))this.errorCode=e.code;
 }
 log(event,extra={}){process.stderr.write(JSON.stringify({at:new Date().toISOString(),event,...extra})+'\n');}
 transportEvent(type,detail={}){this.transportEvents.push({at:nowIso(),type,...detail});if(this.transportEvents.length>40)this.transportEvents.splice(0,this.transportEvents.length-40);}
 recoveryEvent(type,detail={}){this.recoveries.push({at:nowIso(),type,...detail});if(this.recoveries.length>20)this.recoveries.splice(0,this.recoveries.length-20);}
 fetchRelay(url,options){return fetch(url,options);}
 cancelRelayProbe(){
  const probe=this.relayChecking;
  this.relayChecking=null;
  probe?.controller.abort();
 }
 async probeRelay(){
  if(this.closing||!this.origin)return false;
  // Only coalesce checks for the same live tunnel. Otherwise a late result
  // can swallow the new ready event until the next maintenance tick.
  const {origin,relaySecret:secret,relayChecking:active}=this;
  if(active&&active.origin===origin&&active.secret===secret)return active.promise;
  this.cancelRelayProbe();
  const probe=this.relayChecking={origin,secret,controller:new AbortController()};
  const {signal}=probe.controller,nonce=crypto.randomUUID();
  const stale=()=>signal.aborted||this.closing||this.origin!==origin||this.relaySecret!==secret;
  probe.promise=(async()=>{try{
   let value;
   const first=!this.relayCheckedAt,warmUntil=this.tunnel?.provider==='cloudflare'&&first?Date.now()+60000:0;
   // Startup diagnosis: how long the first check after a new tunnel waited and on what (codes only, never the URL).
   const p0=Date.now(),misses=[];
   for(let attempt=0;;attempt++){
    try{const r=await this.fetchRelay(origin+'/health/'+secret+'?nonce='+nonce,{redirect:'error',cache:'no-store',signal:AbortSignal.any([signal,AbortSignal.timeout(8000)])});if(!r.ok)throw Error('HTTP '+r.status);value=await r.json();if(value.ok!==true||value.nonce!==nonce)throw Error('Relay response did not reach this helper');break;}
    catch(e){
     if(stale())return false;
     if(first&&misses.length<20)misses.push(relayMissCode(e));
     if(attempt>=2&&Date.now()>=warmUntil)throw e;
     await delay(2000,undefined,{signal});
     if(stale())return false;
    }
   }
   if(stale())return false;
   if(first)this.log('relay-ready',{provider:this.tunnel?.provider||null,ms:Date.now()-p0,attempts:misses.length+1,misses});
   this.relayHealthy=true;this.relayStrike=false;this.relayCheckedAt=Date.now();return true;
  }catch(e){
   if(stale())return false;
   // The page reached us through this relay within 30 s (WebSocket pong, result or poll): the relay works for the page,
   // whatever one public health check got (on 2026-12-12 localhost.run answered 502 right after a request had gone
   // through, and the teardown cost 2.5 min; whether that page connection would have lasted is not known). Let one
   // failed check pass while the page is fresh.
   // A dead mapping still reconnects, one check (~30 s) later than before.
   if(Date.now()-this.browserSeen<30000&&!this.relayStrike){this.relayStrike=true;this.relayCheckedAt=Date.now();const reason=/^HTTP \d{3}$/.test(e.message)?e.message:e.name||'invalid_response';this.log('relay-health-ignored',{reason,pageSeenMsAgo:Date.now()-this.browserSeen});return true;}
   this.relayStrike=false;this.relayHealthy=false;this.relayCheckedAt=Date.now();this.error='Public relay is unavailable; reconnecting.';
   const reason=/^HTTP \d{3}$/.test(e.message)?e.message:e.name||'invalid_response';
   this.transportEvent('health-failed',{code:'relay_unreachable',reason});this.log('relay-health-failed',{code:'relay_unreachable',reason});
   this.origin=null;this.browserSeen=0;this.tunnel?.reconnect({unhealthy:true});return false;
  }finally{
   if(this.relayChecking===probe){this.relayChecking=null;this.saveState();}
  }})();
  return probe.promise;
 }
 createBrowserTask(account,client,options={}){return createBrowser({account,client,...options});}
 async browserTasks(client,account,{create=true,force=false}={}){
  let context=await client.request('GET','/api/computer/context');let tasks=context.tasks;
  if(!Array.isArray(tasks))throw fail('browser_list_failed','Muse browser list unavailable');
  if(tasks.length)noteBrowserResult(account,tasks);
  // force: every listed task is known to have ended; a new one is due even though the list is not empty.
  if((tasks.length&&!force)||!create)return tasks;
  if(waitingForBrowser(account))throw fail('no_browser',missingMessage(account));
  const last=this.browserCreates.get(account)||0;
  if(Date.now()-last<(force?60000:300000))throw fail('no_browser','Muse has no available browser task; waiting before creating another.');
  const known=new Set(tasks.map(t=>t.browser_task_id));
  this.browserCreates.set(account,Date.now());this.recoveryEvent('creating-browser',{account});this.log('browser-create-started',{account});
  this.setStage('browser-create');
  await this.createBrowserTask(account,client);
  if(this.closing)throw fail('stopped','Proxy stopped');
  context=await client.request('GET','/api/computer/context');tasks=context.tasks;
  if(!Array.isArray(tasks))throw fail('browser_list_failed','Muse browser list unavailable');
  noteBrowserResult(account,tasks);
  if(!tasks.length)throw fail('no_browser',missingMessage(account));
  this.noteBorn(tasks.map(t=>t.browser_task_id).filter(id=>!known.has(id)),account);
  this.log('browser-created',{account});return tasks;
 }
 status(){const renewAt=this.renewDue(),busy=this.switching||this.preparingAccount||this.recovering||this.renewing;return {pid:process.pid,stage:busy?this.stage:null,browserRenewAt:renewAt?new Date(renewAt).toISOString():null,browserExpiresAt:this.taskExpiresAt?new Date(this.taskExpiresAt).toISOString():null,waitingForBrowser:waitingForBrowser(this.account),account:this.switching?this.switchPreviousAccount:this.account,switchingTo:this.switching?this.switchTarget:this.preparingAccount||null,vmFingerprint:!this.switching&&this.client?.socketVmId?crypto.createHash('sha256').update(this.client.socketVmId).digest('hex').slice(0,12):null,startedAt:this.startedAt,proxy:'http://127.0.0.1:'+this.port,caFile:this.certificates.caFile,ready:!this.switching&&this.relayHealthy!==false&&!!this.origin&&Date.now()-this.browserSeen<45000,socks:this.socksAddress,relayTransport:this.pageSocket?'websocket':this.lastPageTransport==='polling'&&this.browserSeen&&Date.now()-this.browserSeen<45000?'polling':null,bridges:this.bridges.size,tcpTunnels:[...this.tcpTunnels.values()].map(e=>({name:e.name,hostname:e.hostname,vmPort:e.vmPort,listenPort:e.listenPort})),tunnelConnected:!!this.origin,tunnelProvider:this.tunnel?.provider||null,relayHealthy:this.relayHealthy,relayCheckedAt:this.relayCheckedAt?new Date(this.relayCheckedAt).toISOString():null,browserLastSeen:this.browserSeen?new Date(this.browserSeen).toISOString():null,egress:this.egress,completed:this.completed,failed:this.failed,pending:this.pending.size,transportReconnects:this.transportReconnects,transport:this.transportEvents.slice(-20),recoveries:this.recoveries.slice(-10),error:this.error,errorCode:this.errorCode||null,limits:{request:this.requestLimit,response:this.responseLimit},capabilities:{transport:'browser-fetch',corsEnforced:true,corsFallback:'agent-read for GET when browser fetch cannot read the response (body only; status and headers unknown)',readFallback:this.readFallback,readHosts:[...this.readHosts],fastReadAvailable:!!require('./fast-read').available(this)&&this.responseLimit<=8*1024*1024,methods:'HTTP methods supported by browser fetch',streaming:'proxy responses stream without a size limit while the relay uses WebSocket',websocket:'wss:// targets only, through CONNECT or SOCKS5, while the relay uses WebSocket',socks5:'CONNECT to ports 443 and 80 through browser fetch; other ports through a started TCP tunnel (cloudflared access tcp)',arbitraryTcp:this.tcpTunnels.size>0,systemCertificateInstalled:false,responseLimit:this.responseLimit,requestLimit:this.requestLimit}};}
 saveState(){if(this.closing||this.switching)return;const file=path.join(this.dir,'state.json'),temp=file+'.tmp-'+process.pid;fs.writeFileSync(temp,JSON.stringify({...this.status(),token:this.token,relayPort:this.relayPort,runDir:this.runDir},null,2),{mode:0o600});store.renameRetry(temp,file);}
 async start(){
  const existing=readState(this.account);if(existing?.pid){try{process.kill(existing.pid,0);throw fail('already_running','A proxy already exists for this account. Use status or stop.');}catch(e){if(e.code==='already_running')throw e;if(e.code!=='ESRCH')throw Error('Cannot verify the previous proxy process');}}
  this.certificates.init();
  const listen=(server,port)=>new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',()=>{server.removeListener('error',reject);resolve(server.address().port);});});
  this.relayPort=await listen(this.relay,0);this.port=await listen(this.proxy,this.port);
  if(this.socksPort){try{this.socksAddress='127.0.0.1:'+await listen(this.socks,this.socksPort);}catch(e){this.socksAddress=null;this.log('socks-unavailable',{port:this.socksPort,code:e.code||'listen_failed'});}}
  this.saveState();
  this.tunnel=new Tunnel({port:this.relayPort,dir:this.runDir});
  this.tunnel.on('diagnostic',message=>this.log('tunnel-diagnostic',{message}));
  this.tunnel.on('ready',origin=>{this.log('tunnel-ready',{provider:this.tunnel.provider,ms:Date.now()-this.tunnel.startedAt,reconnects:this.transportReconnects});this.origin=origin;this.relayHealthy=null;this.relayCheckedAt=0;this.recoveryCount=0;this.recoveryResumeAt=0;this.error=null;this.transportEvent('connected',{attempts:this.tunnelAttempts});this.saveState();this.probeRelay().then(ok=>ok&&this.recoverBrowser()).catch(e=>{this.recordRecoveryError(e);this.log('browser-recovery-failed',{code:e.code||'browser_failed'});this.saveState();});});
  this.tunnel.on('disconnected',detail=>{this.cancelRelayProbe();this.transportEvent('disconnected',{...detail});this.tunnelAttempts=this.tunnel.attempt;this.origin=null;this.browserSeen=0;this.transportReconnects++;this.error='Relay disconnected; reconnecting';this.clearPoll();this.dropPageSocket();for(const p of [...this.pending.values()])if(p.dispatched)p.fail(fail('relay_disconnected','Relay disconnected','unknown'));this.saveState();});
  this.tunnel.start();
  this.tick=setInterval(()=>this.maintain().catch(e=>{if(this.switching||e.code==='account_switching')return;this.recordRecoveryError(e);this.saveState();}),10000);this.tick.unref();
  this.log('started',{account:this.account,port:this.port});
 }
 clearPoll(){if(this.poll){clearTimeout(this.poll.timer);json(this.poll.res,200,null);this.poll=null;}}
 async relayRequest(req,res){
  const reader=this.readChannel;
  if(reader?.route && (req.url===reader.route || req.url.startsWith(reader.route+'/')))return reader.handle(req,res);
  const u=new URL(req.url,'http://localhost');
  if(u.pathname==='/health/'+this.relaySecret&&req.method==='GET'){json(res,200,{ok:true,nonce:u.searchParams.get('nonce')});return;}
  if(u.pathname==='/view/'+this.relaySecret){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','Referrer-Policy':'no-referrer'});res.end(page(this.relaySecret));return;}
  if(u.pathname==='/poll/'+this.relaySecret&&req.method==='GET'){
   const id=u.searchParams.get('client');if(!id||id.length>64){json(res,400,{});return;}
   if(this.browserId&&this.browserId!==id&&Date.now()-this.browserSeen<30000){json(res,409,{error:'Another helper page is connected'});return;}
   this.pageSeen(id,'polling');this.clearPoll();
   const job=this.queue.shift();if(job){this.sendJob(res,job);return;}
   const timer=setTimeout(()=>{if(this.poll?.res===res)this.poll=null;json(res,200,null);},20000);this.poll={res,timer};res.on('close',()=>{if(this.poll?.res===res){clearTimeout(timer);this.poll=null;}});this.saveState();return;
  }
  if(u.pathname==='/result/'+this.relaySecret&&req.method==='POST'){
   const value=JSON.parse((await readBody(req,Math.max(6*1024*1024,Math.ceil(this.responseLimit*1.45)))).toString('utf8'));const p=this.pending.get(value.id);if(p){this.browserSeen=Date.now();if(value.error)p.error(value.error);else{if(!Number.isInteger(value.status)||value.status<100||value.status>599||typeof value.body!=='string'){p.fail(fail('invalid_response','Invalid browser response','unknown'));throw Error('Invalid browser response');}p.resolve(value);}}json(res,204,null);return;
  }
  json(res,404,{});
 }
 sendJob(res,job){const p=this.pending.get(job.id);if(!p){json(res,200,null);return;}p.dispatched=true;p.via='polling';json(res,200,job);}
 pageSeen(id,transport){
  const reconnected=this.browserId!==id||Date.now()-this.browserSeen>=45000;
  this.browserId=id;this.browserSeen=Date.now();this.lastPageTransport=transport;this.error=null;
  this.recoveryCount=0;this.recoveryResumeAt=0;this.recoveryCooldowns=0;this.recoveryBusyAt=0;this.recoveryPaused=false;
  if(reconnected)this.recoveryEvent('connected',{transport});
  // Wake the readiness check, not dispatch itself. An account change, client
  // disconnect or shutdown still needs to be checked before any new job.
  if(this.pageWaiters)for(const wake of this.pageWaiters)wake();
 }
 pageSend(value){const ws=this.pageSocket;if(!ws||ws.readyState!==1)return false;ws.send(Buffer.isBuffer(value)?value:JSON.stringify(value));return true;}
 dispatch(job){const p=this.pending.get(job.id);if(!p)return;
  if(this.pageSocket?.readyState===1){p.dispatched=true;p.via='websocket';this.pageSend(job);return;}
  if(this.poll){const poll=this.poll;this.poll=null;clearTimeout(poll.timer);this.sendJob(poll.res,job);return;}
  this.queue.push(job);
 }
 relayUpgrade(req,socket,head){
  const u=new URL(req.url,'http://localhost');if(u.pathname!=='/ws/'+this.relaySecret||this.closing){socket.destroy();return;}
  const id=u.searchParams.get('client');if(!id||id.length>64){rejectUpgrade(socket,'400 Bad Request','client is required');return;}
  if(this.browserId&&this.browserId!==id&&Date.now()-this.browserSeen<30000){rejectUpgrade(socket,'409 Conflict','Another helper page is connected');return;}
  const secret=this.relaySecret;this.pageWss.handleUpgrade(req,socket,head,ws=>{if(this.relaySecret!==secret||this.closing){ws.close(1000);return;}this.attachPage(ws,id);});
 }
 attachPage(ws,id){
  if(this.pageSocket&&this.pageSocket!==ws)this.dropPageSocket();
  this.pageSocket=ws;this.clearPoll();this.pageSeen(id,'websocket');
  const ping=setInterval(()=>{if(ws.readyState===1)ws.ping();},RELAY_PING_MS);ping.unref?.();
  ws.on('pong',()=>{if(this.pageSocket===ws)this.browserSeen=Date.now();});
  ws.on('message',(data,isBinary)=>{if(this.pageSocket===ws)this.pageMessage(data,isBinary);});
  ws.on('close',()=>{clearInterval(ping);if(this.pageSocket===ws)this.dropPageSocket();});ws.on('error',()=>{});
  for(const job of this.queue.splice(0))this.dispatch(job);
  this.saveState();
 }
 // graceful: let a queued stop message reach the page before closing.
 dropPageSocket({graceful=false}={}){
  const ws=this.pageSocket;if(!ws)return;this.readChannel?.cancel?.();this.pageSocket=null;try{graceful?ws.close(1000):ws.terminate();}catch{}
  for(const p of [...this.pending.values()])if(p.via==='websocket')p.fail(fail('relay_disconnected','Relay WebSocket closed','unknown'));
  for(const b of [...this.bridges.values()])this.closeBridge(b,1001,'Relay closed');
  this.saveState();
 }
 stopPage(){if(this.poll){clearTimeout(this.poll.timer);json(this.poll.res,200,{action:'stop'});this.poll=null;}if(this.pageSocket){this.pageSend({action:'stop'});this.dropPageSocket({graceful:true});}}
 pageMessage(data,isBinary){
  this.browserSeen=Date.now();
  if(isBinary){if(data.length<36)return;const key=data.subarray(0,36).toString('latin1'),chunk=data.subarray(36),p=this.pending.get(key);if(p){p.chunk(chunk);return;}const b=this.bridges.get(key);if(b)this.bridgeToClient(b,chunk,true);return;}
  let m;try{m=JSON.parse(data.toString('utf8'));}catch{return;}if(!m||typeof m.id!=='string')return;
  if(m.type==='read-event'){this.readChannel?.receive?.(m);return;}
  const p=this.pending.get(m.id);if(p){if(m.type==='head')p.head(m);else if(m.type==='end')p.end();else if(m.type==='error')p.error(m.error||{});return;}
  const b=this.bridges.get(m.id);if(!b)return;
  if(m.type==='ws-open')this.bridgeOpened(b,m);else if(m.type==='ws-message')this.bridgeToClient(b,String(m.text??''),false);else if(m.type==='ws-close')this.closeBridge(b,m.code,m.reason,true);
 }
 // A WebSocket client (after CONNECT or SOCKS5 TLS termination) asked for a wss:// target: the helper page opens it.
 clientUpgrade(req,socket,head){
  socket.on('error',()=>{});
  if(!req.socket.encrypted){rejectUpgrade(socket,'502 Bad Gateway','Only wss:// is supported (the browser page is HTTPS).');return;}
  if(String(req.headers.upgrade||'').toLowerCase()!=='websocket'||!req.headers['sec-websocket-key']||req.headers['sec-websocket-version']!=='13'){rejectUpgrade(socket,'400 Bad Request','Not a WebSocket handshake');return;}
  if(this.switching){rejectUpgrade(socket,'503 Service Unavailable','Account switch is in progress. Retry after it completes.');return;}
  if(this.pageSocket?.readyState!==1){rejectUpgrade(socket,'503 Service Unavailable','WebSocket forwarding needs the helper page on the WebSocket relay (museproxy status: relayTransport).');return;}
  const u=validUrl('https://'+req.headers.host+req.url);
  if(this.allow.size&&!this.allow.has(u.hostname)){rejectUpgrade(socket,'403 Forbidden','Destination is outside --allow');return;}
  if(this.bridges.size>=MAX_BRIDGES){rejectUpgrade(socket,'503 Service Unavailable','Too many WebSocket connections');return;}
  const protocols=String(req.headers['sec-websocket-protocol']||'').split(',').map(s=>s.trim()).filter(Boolean);
  const id=crypto.randomUUID(),b={id,req,socket,head,client:null,state:'opening',early:[]};
  b.timer=setTimeout(()=>this.closeBridge(b,1006,'Browser WebSocket did not open in time'),BRIDGE_OPEN_MS);b.timer.unref?.();
  socket.on('close',()=>{if(b.state==='opening')this.closeBridge(b,1001,'Client went away');});
  this.bridges.set(id,b);this.pageSend({action:'ws-open',id,url:'wss://'+u.host+u.pathname+u.search,protocols});this.saveState();
 }
 bridgeOpened(b,m){
  if(b.state!=='opening')return;clearTimeout(b.timer);b.state='open';b.req.muserProtocol=typeof m.protocol==='string'&&m.protocol?m.protocol:null;
  if(b.socket.destroyed){this.closeBridge(b,1001,'Client went away');return;}
  this.clientWss.handleUpgrade(b.req,b.socket,b.head,client=>{
   b.client=client;this.bridged++;
   client.on('message',(data,isBinary)=>{if(this.bridges.get(b.id)!==b)return;if(isBinary)this.pageSend(Buffer.concat([Buffer.from(b.id,'latin1'),data]));else this.pageSend({action:'ws-send',id:b.id,text:data.toString('utf8')});});
   client.on('close',(code,reason)=>{if(this.bridges.get(b.id)!==b)return;this.bridges.delete(b.id);clearTimeout(b.timer);this.pageSend({action:'ws-close',id:b.id,code,reason:reason.toString('utf8')});this.saveState();});
   client.on('error',()=>{});
   for(const x of b.early.splice(0))client.send(x.data,{binary:x.binary});
  });
  if(!b.client)this.closeBridge(b,1002,'Client handshake was rejected');
 }
 bridgeToClient(b,data,binary){if(b.client?.readyState===1)b.client.send(data,{binary});else if(!b.client&&b.early.length<1000)b.early.push({data,binary});}
 closeBridge(b,code,reason,fromPage=false){
  if(this.bridges.get(b.id)!==b)return;this.bridges.delete(b.id);clearTimeout(b.timer);
  if(!fromPage)this.pageSend({action:'ws-close',id:b.id,code:sendableClose(code)?code:1000,reason:''});
  if(b.client){if(b.client.readyState<=1){try{if(sendableClose(code))b.client.close(code,String(reason||'').slice(0,60));else b.client.close();}catch{b.client.terminate();}}}
  else if(b.socket&&!b.socket.destroyed)rejectUpgrade(b.socket,'502 Bad Gateway',fromPage?'The browser could not open the WebSocket (close code '+(code??'none')+')':String(reason||'WebSocket bridge closed'));
  this.saveState();
 }
 tlsServerFor(hostname){let server=this.tlsServers.get(hostname);if(!server){const cert=this.certificates.leaf(hostname);server=tls.createServer({...cert,ALPNProtocols:['http/1.1']},s=>this.inner.emit('connection',s));server.on('tlsClientError',()=>{});this.tlsServers.set(hostname,server);}return server;}
 // SOCKS5 without authentication (loopback only). CONNECT to 443/80 becomes the same browser-fetch path as HTTP
 // CONNECT. Any other port is forwarded through the TCP tunnel entries opened with `tunnel start` (a local
 // `cloudflared access tcp` listener), so one SOCKS5 entry carries both HTTP(S) and arbitrary TCP.
 socksConnection(socket){
  let buf=Buffer.alloc(0),stage='greeting';socket.on('error',()=>{});socket.setTimeout(20000,()=>socket.destroy());
  const reply=code=>Buffer.from([5,code,0,1,0,0,0,0,0,0]);
  const onData=chunk=>{
   buf=Buffer.concat([buf,chunk]);if(buf.length>600){socket.destroy();return;}
   if(stage==='greeting'){if(buf.length<2)return;if(buf[0]!==5){socket.destroy();return;}const n=buf[1];if(buf.length<2+n)return;const methods=buf.subarray(2,2+n);buf=buf.subarray(2+n);if(!methods.includes(0)){socket.end(Buffer.from([5,0xff]));return;}socket.write(Buffer.from([5,0]));stage='request';}
   if(stage!=='request'||buf.length<5)return;if(buf[0]!==5){socket.destroy();return;}
   const cmd=buf[1],atyp=buf[3];let host,off;
   if(atyp===1){if(buf.length<10)return;host=[...buf.subarray(4,8)].join('.');off=8;}
   else if(atyp===3){const len=buf[4];if(buf.length<5+len+2)return;host=buf.subarray(5,5+len).toString('latin1').toLowerCase();off=5+len;}
   else{stage='done';socket.removeListener('data',onData);socket.end(reply(8));return;}
   const port=buf.readUInt16BE(off),rest=buf.subarray(off+2);stage='done';socket.removeListener('data',onData);socket.setTimeout(0);
   if(cmd!==1){socket.end(reply(7));return;}
   try{this.socksOpen(socket,host,port,rest,reply);}catch{if(!socket.destroyed)socket.end(reply(1));}
  };
  socket.on('data',onData);
 }
 socksOpen(socket,host,port,rest,reply){
  if(this.closing){socket.end(reply(2));return;}
  if(port===443||port===80){
   let u;try{u=validUrl((port===443?'https://':'http://')+host+'/');}catch{socket.end(reply(2));return;}
   if(this.allow.size&&!this.allow.has(u.hostname)){socket.end(reply(2));return;}
   const server=port===443?this.tlsServerFor(u.hostname):this.inner;
   socket.write(reply(0));if(rest.length)socket.unshift(rest);server.emit('connection',socket);return;
  }
  // Arbitrary TCP: forward through the tunnel entry for this port (set by `tunnel start`).
  const entry=this.tcpTunnels.get(String(port))||this.tcpTunnels.get('*:'+port);
  if(!entry){socket.end(reply(2));return;}
  const upstream=entry.connect();
  if(!upstream){socket.end(reply(4));return;}
  upstream.on('error',()=>{if(!socket.destroyed)socket.end();});
  socket.on('error',()=>{try{upstream.destroy();}catch{}});
  socket.write(reply(0));if(rest.length)upstream.write(rest);
  // Both directions, with backpressure: the client's bytes after the handshake used to be dropped.
  socket.pipe(upstream);upstream.pipe(socket);
  socket.on('close',()=>{try{upstream.destroy();}catch{}});
  upstream.on('close',()=>{if(!socket.destroyed)socket.destroy();});
 }
 tunnelTarget(name){
  if(!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(String(name||'')))throw Error('Tunnel name must be 1..64 letters, digits, _ or -');
  return String(name).toLowerCase();
 }
 async tunnelStart(name,{port=22,host,listen,account,spawnProcess=spawn}={}){
  const target=this.tunnelTarget(name);
  if(this.tcpTunnels.has(target))throw fail('tunnel_exists','A TCP tunnel named '+target+' is already started. Stop it first.');
  const cloudflared=this.cloudflaredPath();
  if(!cloudflared)throw fail('tunnel_no_cloudflared','cloudflared was not found. Set MUSER_CLOUDFLARED to its path.');
  const remoteHost=host||this.account+'.vm.ts.example'; // replaced by the tunnel hostname below
  const listenPort=listen!==undefined?listen:0;
  const dir=path.join(this.runDir,'tcp-tunnel-'+target);fs.mkdirSync(dir,{recursive:true,mode:0o700});
  // VM side: cloudflared tunnel --url ssh://localhost:<port> (Quick Tunnel, TCP service).
  const tunnelArgs=['tunnel','--no-autoupdate','--url','ssh://localhost:'+port];
  const tunnelLog=fs.openSync(path.join(dir,'vm.log'),'a',0o600);
  let vm;
  try{vm=spawnProcess(cloudflared,tunnelArgs,{cwd:dir,windowsHide:true,stdio:['ignore',tunnelLog,tunnelLog],detached:true});}
  finally{fs.closeSync(tunnelLog);}
  vm.on('error',()=>{});
  const publicUrl=await this.tunnelPublicUrl(vm,dir,spawnProcess,120000);
  const hostname=new URL(publicUrl).hostname;
  // PC side: cloudflared access tcp --hostname <hostname> --url 127.0.0.1:<listenPort>.
  const accessLog=fs.openSync(path.join(dir,'access.log'),'a',0o600);
  const accessArgs=['access','tcp','--hostname',hostname,'--url','127.0.0.1:'+listenPort];
  let access;
  try{access=spawnProcess(cloudflared,accessArgs,{cwd:dir,windowsHide:true,stdio:['ignore',accessLog,accessLog],detached:true});}
  finally{fs.closeSync(accessLog);}
  access.on('error',()=>{});
  const address=await this.tunnelAccessReady(access,dir,listenPort,60000);
  const entry={name:target,hostname,vmPort:port,listenPort:address.port,publicUrl,vm,access,dir};
 entry.connect=()=>{const s=net.connect(address.port,'127.0.0.1');s.setTimeout(20000,()=>s.destroy());return s;};
  this.tcpTunnels.set(String(port),entry);this.tcpTunnels.set('*:'+port,entry);this.saveState();
 this.log('tcp-tunnel-started',{tunnel:target,hostname,listenPort:address.port});
 return {name:target,hostname,vmPort:port,listenPort:address.port,publicUrl};
 }
 cloudflaredPath(){
  if(process.env.MUSER_CLOUDFLARED)return process.env.MUSER_CLOUDFLARED;
  for(const candidate of [process.env.CLOUDFLARED,path.join(process.env['ProgramFiles(x86)']||'C:/Program Files (x86)','cloudflared/cloudflared.exe'),'C:/Program Files/cloudflared/cloudflared.exe','/usr/local/bin/cloudflared','/usr/bin/cloudflared']){
   if(candidate&&fs.existsSync(candidate))return candidate;
  }
  return null;
 }
 tunnelPublicUrl(vm,dir,spawnProcess,timeoutMs){
  return new Promise((resolve,reject)=>{
   const logFile=path.join(dir,'vm.log');let buffer='',settled=false;
   const finish=err=>{if(settled)return;settled=true;clearInterval(poll);clearTimeout(timer);if(err)reject(err);};
   const poll=setInterval(()=>{try{buffer=fs.readFileSync(logFile,'utf8');}catch{return;}
    const m=buffer.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
    if(m){resolve(m[0]);}} ,1000);
   const timer=setTimeout(()=>finish(fail('tunnel_url_timeout','cloudflared did not print a public URL in time.')),timeoutMs);
   poll.unref?.();timer.unref?.();
  });
 }
 tunnelAccessReady(access,dir,listenPort,timeoutMs){
  return new Promise((resolve,reject)=>{
   const start=Date.now();let settled=false;
   const finish=err=>{if(settled)return;settled=true;clearInterval(poll);clearTimeout(timer);if(err)reject(err);};
   const probe=()=>{const c=net.connect(listenPort,'127.0.0.1');c.setTimeout(1500,()=>c.destroy());c.on('connect',()=>{c.end();resolve({port:listenPort});});c.on('error',()=>{});};
   const poll=setInterval(probe,500);probe();
   const timer=setTimeout(()=>finish(fail('tunnel_access_timeout','cloudflared access tcp did not open its local listener in time.')),timeoutMs);
   poll.unref?.();timer.unref?.();
  });
 }
 tunnelStop(name){
  const target=this.tunnelTarget(name),entry=this.tcpTunnels.get(target)||this.tcpTunnels.get('*:'+target);
  if(!entry)return false;
  for(const key of [...this.tcpTunnels.keys()])if(this.tcpTunnels.get(key)===entry)this.tcpTunnels.delete(key);
  for(const proc of [entry.access,entry.vm])if(proc){try{proc.kill();}catch{}}
  this.saveState();this.log('tcp-tunnel-stopped',{tunnel:target});return true;
 }
 async fetchOne(input,{duringSwitch=false,sink=null,caller=sink}={}){
  const requestAccount=this.account;if(this.switching&&!duringSwitch)throw fail('account_switching','Account switch is in progress. Retry after it completes.');
  const u=validUrl(input.url),method=String(input.method||'GET').toUpperCase();if(!/^[A-Z]+$/.test(method)||['CONNECT','TRACE','TRACK'].includes(method))throw fail('unsupported_method','Unsupported HTTP method');
  if(this.allow.size&&!this.allow.has(u.hostname))throw fail('destination_not_allowed','Destination is outside --allow');
  const headers=input.headers||{};for(const k of Object.keys(headers))if(FORBIDDEN.test(k))throw fail('unsupported_header','Browser fetch cannot preserve header: '+k);
  if(input.body&&SAFE_METHODS.has(method))throw fail('unsupported_body','GET/HEAD cannot carry a body in browser fetch');
  const bodyBytes=input.body?Buffer.byteLength(input.body,'base64'):0;if(bodyBytes>this.requestLimit)throw fail('body_too_large','Request body exceeds '+Math.floor(this.requestLimit/1024)+' KiB');
  let timeoutMs=input.timeoutMs!==undefined?input.timeoutMs:25000;if(!Number.isInteger(timeoutMs)||timeoutMs<1000||timeoutMs>300000)throw fail('invalid_timeout','--timeout must be 1000..300000 milliseconds');
  const responseLimit=input.responseLimit!==undefined?parseLimit(input.responseLimit):this.responseLimit;
  const waitMs=timeoutMs+15000,deadline=Date.now()+waitMs;
  while((!this.origin||Date.now()-this.browserSeen>45000)&&!this.closing&&!caller?.closed){
   if(Date.now()>deadline)throw fail('browser_not_connected','Browser is not connected. Run museproxy recover.');
   await waitForRetry(250,caller,this.pageWaiters??=new Set());
  }
  if(caller?.closed)throw fail('client_closed','Client closed the connection');
  if(this.closing)throw fail('stopped','Proxy stopped');if(!duringSwitch&&(this.switching||this.account!==requestAccount))throw fail('account_switching','Account changed before dispatch. Retry after the switch completes.');if(this.pending.size>=16)throw fail('busy','Too many pending requests');
  // A sink (the proxy path) receives the response as it streams in, without a size limit on the WebSocket relay;
  // without one the body is collected up to responseLimit. Polling delivers whole responses either way.
  return new Promise((resolve,reject)=>{
   const id=crypto.randomUUID(),job={action:'fetch',id,url:u.href,method,headers,body:input.body||null,timeoutMs,responseLimit,streamLimit:sink?0:responseLimit};
   const chunks=[];let size=0,started=false,done=false;const p={dispatched:false,via:null,timer:null};
   const arm=ms=>{clearTimeout(p.timer);p.timer=setTimeout(()=>p.fail(fail('request_timeout','Browser request timed out',p.dispatched?'unknown':'not_sent')),ms);};
   const finish=()=>{done=true;clearTimeout(p.timer);if(caller)caller.cancel=null;this.pending.delete(id);this.queue=this.queue.filter(x=>x.id!==id);};
   p.fail=e=>{if(done)return;finish();if(p.via==='websocket')this.pageSend({action:'cancel',id});e.started=started;if(started)e.outcome='unknown';try{sink?.abort?.(e);}catch{}reject(e);};
   p.error=err=>p.fail(fail(err.code||'browser_fetch_failed',err.message||'Browser fetch failed',err.outcome||'unknown'));
   p.head=m=>{if(done||started)return;if(!Number.isInteger(m.status)||m.status<100||m.status>599){p.fail(fail('invalid_response','Invalid browser response','unknown'));return;}started=true;p.status=m.status;p.headers=m.headers&&typeof m.headers==='object'?m.headers:{};if(sink)try{sink.head(p.status,p.headers);}catch(e){p.fail(e);return;}arm(timeoutMs+20000);};
   p.chunk=b=>{if(done||!started||!b.length)return;if(sink)sink.data(b);else{size+=b.length;if(size>responseLimit){p.fail(fail('response_too_large','Response exceeds the size limit','unknown'));return;}chunks.push(b);}arm(timeoutMs+20000);};
   p.end=()=>{if(done||!started)return;finish();if(sink){sink.end();resolve({status:p.status,headers:p.headers,streamed:true});}else resolve({id,status:p.status,headers:p.headers,body:Buffer.concat(chunks).toString('base64')});};
   // A whole response (polling result) and a rejection, in one call each.
   p.resolve=value=>{p.head(value);p.chunk(Buffer.from(value.body||'','base64'));p.end();};p.reject=e=>p.fail(e);
   if(caller)caller.cancel=()=>{
    // Buffered API requests keep their real outcome once dispatched. A close
    // can retract a queued job, but cannot undo an already submitted write.
    if(!sink&&p.dispatched)return;
    p.fail(fail('client_closed','Client closed the connection',p.dispatched?'unknown':'not_sent'));
   };
   arm(waitMs+5000);this.pending.set(id,p);this.dispatch(job);
  });
 }
 // A GET the relay page's fetch cannot read (CORS, or a network failure before any
 // response head) is read by opening it in a new browser tab instead (agent-fetch.js).
 // Only GET: a write must never be re-sent by a fallback, and HEAD has no body to read.
 // Requests carrying credentials or custom headers are not silently downgraded to a
 // plain navigation either. The fallback is off unless the request asks for it
 // (input.agentFallback === true, `get --agent-fallback`): the body is a model's
 // transcription, a 404 comes back as 200, and it costs tens of seconds and Muse usage,
 // so a script must never get it silently. --via-agent (input.agentOnly) reads it directly.
 canAgentRead(input){const method=String(input.method||'GET').toUpperCase();if(method!=='GET'||input.body)return false;const meaningful=Object.keys(input.headers||{}).filter(k=>!/^(accept|accept-language|accept-charset|cache-control|pragma|dnt|upgrade-insecure-requests|priority)$/i.test(k));return !meaningful.length;}
 async agentFetch(input){
  const run=async()=>{this.agentReads++;try{const u=validUrl(input.url);if(this.allow.size&&!this.allow.has(u.hostname))throw fail('destination_not_allowed','Destination is outside --allow');const client=await this.getClient();const timeoutMs=Math.min(300000,Math.max(120000,input.timeoutMs||0));const responseLimit=input.responseLimit!==undefined?parseLimit(input.responseLimit):this.responseLimit;this.log('agent-read-started',{account:this.account});const v=await fetchViaAgent({account:this.account,client,url:u.href,timeoutMs,responseLimit});this.log('agent-read-finished',{account:this.account,bytes:Buffer.byteLength(v.body,'base64')});return v;}finally{this.agentReads--;}};
  const result=this.agentQueue.then(run,run);this.agentQueue=result.catch(()=>{});return result;
 }
 // Visible-text reads (read-text.js): readHosts go straight to a normal tab, and with
 // --read-fallback a GET the relay fetch cannot read is re-opened in a tab. This runs
 // before the agent-read fallback in fetch(); a failure here is marked so fetch() can
 // still offer the page to the agent instead of hiding the original CORS failure.
 async fetchWithText(input,options){
  const account=this.account,taskId=this.taskId;
  // A known text-only destination needs just one navigation.
  if(this.readHosts?.size&&!options.noRead&&input.readFallback!==false&&
     this.readHosts.has(validUrl(input.url).hostname)){
   const {readText,eligible}=require('./read-text');
   if(eligible(input)){
    await require('./fast-read').settled(this);
    if(this.closing||this.switching||this.preparingAccount||this.recovering||this.renewing||
       !taskId||!this.origin||(this.readChannel&&!this.readChannel.held&&!this.readChannel.unreleased)||options.sink?.closed)throw fail('busy','Browser is not ready for a text read.');
    return readText(input,{account,taskId,relay:this,allow:this.allow,limit:this.responseLimit,fastOnly:true});
   }
  }
  try{return await this.fetchOne(input,options);}
  catch(e){
   if(!this.readFallback||options.noRead||input.readFallback===false||e.code!=='browser_fetch_failed'||e.started||
      /timed out/i.test(e.message)||this.closing||this.switching||this.preparingAccount||
      this.recovering||this.renewing||this.account!==account||this.taskId!==taskId||!taskId||
      !this.origin||(this.readChannel&&!this.readChannel.releasing&&!this.readChannel.held&&!this.readChannel.unreleased)||options.sink?.closed)throw e;
   const {readText,eligible}=require('./read-text');
   if(!eligible(input))throw e;
   await require('./fast-read').settled(this);
   if((this.readChannel&&!this.readChannel.held&&!this.readChannel.unreleased)||this.account!==account||this.taskId!==taskId||this.closing||this.switching||this.preparingAccount||this.recovering||this.renewing||options.sink?.closed)throw e;
   try{return await readText(input,{account,taskId,relay:this,allow:this.allow,limit:this.responseLimit});}
   catch(readError){readError.browserFetchFailed=true;throw readError;}
  }
 }
 async fetch(input,options={}){
  if(input.agentOnly){try{if(!this.canAgentRead({...input,headers:{}}))throw fail('unsupported_method','--via-agent reads a GET page body only');const v=await this.agentFetch(input);this.completed++;this.saveState();return v;}catch(e){this.failed++;this.saveState();throw e;}}
  const account=this.account,taskId=this.taskId;
  const caller=options.caller??options.sink;
  let attempt=0;for(;;){try{const v=await this.fetchWithText(input,options);this.completed++;this.saveState();return v;}catch(e){
   if(!e.started&&SAFE_METHODS.has(String(input.method||'GET').toUpperCase())&&['relay_disconnected','request_timeout','browser_not_connected'].includes(e.code)&&attempt++<1&&!this.closing&&!caller?.closed){
    this.log('retry-read',{code:e.code});
    await waitForRetry(1000,caller);
    if(!caller?.closed&&!this.closing)continue;
   }
   if((e.code==='browser_fetch_failed'||e.browserFetchFailed)&&e.code!=='response_too_large'&&!e.started&&input.agentFallback===true&&!this.closing&&this.account===account&&this.taskId===taskId&&this.canAgentRead(input)){
    // A failed text read may still hold the browser controls; hand them back before
    // asking the agent to open the page, or it would fight our own lease.
    await require('./fast-read').dropHeld(this).catch(()=>{});
    try{const v=await this.agentFetch(input);this.completed++;this.saveState();return v;}
    catch(agentError){this.failed++;this.saveState();if(agentError.code==='response_too_large')throw agentError;throw Object.assign(agentError,{message:'Browser fetch could not read the response (network or CORS), and reading the page in a new tab also failed: '+agentError.message});}
   }
   this.failed++;this.saveState();throw e;}}
 }
 async proxyRequest(req,res){
  if(!req.socket?.encrypted&&req.headers.host==='127.0.0.1:'+this.port&&['/__muser/status','/__muser/stop','/__muser/recover','/__muser/fetch','/__muser/reconnect-tunnel','/__muser/check','/__muser/switch-account'].includes(req.url)){
   if(req.headers.authorization!=='Bearer '+this.token){json(res,401,{error:'Authentication required'});return;}
   const expectedAccount=req.headers['x-muser-account'];if(expectedAccount&&expectedAccount!==(this.switching?this.switchPreviousAccount:this.account)){json(res,409,{error:'Proxy is connected to a different account',code:'account_mismatch',outcome:'not_sent'});return;}
   if(req.url==='/__muser/status'){json(res,200,this.status());return;}
   if(req.url==='/__muser/switch-account'&&req.method==='POST'){const input=JSON.parse((await readBody(req)).toString('utf8'));json(res,200,await this.switchAccount(input.account));return;}
   if(req.url==='/__muser/check'&&req.method==='POST'){json(res,200,await this.measure());return;}
   if(req.url==='/__muser/stop'&&req.method==='POST'){if(this.readChannel)throw fail('busy','Wait for the active text read to finish.');json(res,200,{ok:true});setTimeout(()=>this.stop(),100);return;}
   if(req.url==='/__muser/recover'&&req.method==='POST'){this.recoveryCount=0;this.recoveryResumeAt=0;this.recoveryCooldowns=0;this.recoveryBusyAt=0;this.recoveryPaused=false;this.recoveryEvent('manual',{attempts:0});await this.recoverBrowser();json(res,200,this.status());return;}
   if(req.url==='/__muser/reconnect-tunnel'&&req.method==='POST'){if(this.readChannel)throw fail('busy','Wait for the active text read to finish.');this.tunnel.reconnect();json(res,202,{ok:true});return;}
   if(req.url==='/__muser/fetch'&&req.method==='POST'){
    const input=JSON.parse((await readBody(req,Math.max(2*1024*1024,Math.ceil(this.requestLimit*1.45)))).toString('utf8'));
    // Track the caller independently of a streaming sink: JSON remains buffered
    // and subject to its existing response size limit.
    const caller={},unwatch=watchDisconnect(res,caller);
    try{const result=await this.fetch(input,{caller});if(!caller.closed)json(res,200,result);}
    finally{unwatch();}
    return;
   }
   json(res,405,{});return;
  }
  if(!req.socket?.encrypted&&req.headers.host==='127.0.0.1:'+this.port&&req.url.startsWith('/__muser/tunnel/')){
   if(req.headers.authorization!=='Bearer '+this.token){json(res,401,{error:'Authentication required'});return;}
   const expectedAccount=req.headers['x-muser-account'];if(expectedAccount&&expectedAccount!==(this.switching?this.switchPreviousAccount:this.account)){json(res,409,{error:'Proxy is connected to a different account',code:'account_mismatch',outcome:'not_sent'});return;}
   const name=decodeURIComponent(req.url.slice('/__muser/tunnel/'.length));
   if(req.method==='POST'){const input=JSON.parse((await readBody(req)).toString('utf8'));const started=await this.tunnelStart(name,input);json(res,200,started);return;}
   if(req.method==='DELETE'){const stopped=this.tunnelStop(name);json(res,200,{ok:stopped,name});return;}
   if(req.method==='GET'){const entry=this.tcpTunnels.get(this.tunnelTarget(name));json(res,200,{name:this.tunnelTarget(name),started:!!entry,...(entry?{hostname:entry.hostname,vmPort:entry.vmPort,listenPort:entry.listenPort,publicUrl:entry.publicUrl}:{})});return;}
   json(res,405,{});return;
  }
  const url=req.url.startsWith('http://')||req.url.startsWith('https://')?req.url:(req.socket.encrypted?'https://':'http://')+req.headers.host+req.url;
  const headers=Object.fromEntries(Object.entries(req.headers).filter(([k])=>!FORBIDDEN.test(k)&&k!=='accept-charset'));
  const body=await readBody(req,this.requestLimit),isHead=req.method==='HEAD';
  const responseHeaders=headers=>{const out={};for(const[k,v]of Object.entries(headers||{}))if(!/^(content-length|content-encoding|transfer-encoding|connection|keep-alive|trailer|upgrade|proxy-authenticate)$/i.test(k))out[k]=v;if(isHead){const n=headers?.['content-length'];if(typeof n==='string'&&/^\d+$/.test(n))out['content-length']=n;}out['x-muser-transport']=out['x-muser-transport']||'browser-fetch';return out;};
  // The body is streamed (chunked) as the browser reads it; the browser has already decoded any content-encoding.
  const sink={head:(status,headers)=>res.writeHead(status,responseHeaders(headers)),data:b=>{if(!isHead&&!res.destroyed)res.write(b);},end:()=>res.end(),abort:()=>{if(res.headersSent)res.destroy();}};
  const unwatch=watchDisconnect(res,sink);
  let value;
  try{
   value=await this.fetch({url,method:req.method,headers,body:body.length?body.toString('base64'):null},{sink,noRead:!!(req.headers.origin||req.headers.cookie||req.headers.referer||req.headers['sec-fetch-mode'])});
  }finally{unwatch();}
  if(sink.closed||res.destroyed)return;
  if(value.streamed)return;
  if(value.transport==='browser-text'){
   const data=Buffer.from(value.body,'base64');
   res.writeHead(203,{'content-type':'text/plain; charset=utf-8','content-length':data.length,
    'cache-control':'no-store','x-content-type-options':'nosniff','x-muser-transport':'browser-text','x-muser-status':'unknown'});
   res.end(data);return;
  }
  const out=Buffer.from(value.body,'base64'),h=responseHeaders(value.headers);if(!isHead)h['content-length']=out.length;res.writeHead(value.status,h);res.end(out);
 }
 async connectRequest(req,socket,head){
  const u=validUrl('https://'+req.url);if(u.port&&u.port!=='443')throw Error('Only port 443 is supported');if(this.allow.size&&!this.allow.has(u.hostname)){socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');return;}
  const server=this.tlsServerFor(u.hostname);
  socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');if(head.length)socket.unshift(head);server.emit('connection',socket);
 }
 async getClient(){if(this.client?.status==='connected')return this.client;this.client?.disconnect();this.client=await this.museConnect(this.account,'client');return this.client;}
 // Every gateway connect goes through here so a slow one (over 5 s, or one that woke the VM) leaves a log line.
 async museConnect(account,purpose){const {connect}=require('./wire');try{const c=await connect(account);this.noteConnect(c.connectTrace,purpose);return c;}catch(e){this.noteConnect(e.connectTrace,purpose,e);throw e;}}
 noteConnect(trace,purpose,error){if(!trace||(trace.ms<5000&&!trace.wake&&!error))return;const vm=[...new Set(trace.vmStates||[])];this.log('muse-connect-slow',{purpose,account:trace.account,ms:trace.ms,opens:trace.opens,wake:trace.wake,vmStates:vm,failed:!!error});}
 connectAccount(account){return this.museConnect(account,'switch');}
 selectAccount(account){return selection.select(account);}
 clearOwnedState(account){const value=readState(account);if(value?.pid===process.pid)try{fs.unlinkSync(path.join(stateDir(account),'state.json'));}catch{}}
 async switchAccount(ref){
  const target=selection.resolve(ref);
  if(this.switching||this.preparingAccount)throw fail('busy','An account switch is already in progress.');
  if(target===this.account){this.selectAccount(target);return this.status();}
  if(this.recovering||this.pending.size||this.agentReads||this.readChannel)throw fail('busy','Wait for pending requests or browser recovery before switching accounts.');
  if(this.closing||!this.origin)throw fail('relay_not_ready','Wait for the relay connection before switching accounts.');
  const other=readState(target);if(other?.pid&&other.pid!==process.pid){try{process.kill(other.pid,0);throw fail('account_running','Target account already has a separate proxy. Stop it first.');}catch(e){if(e.code!=='ESRCH')throw e;}}
  const keys=['account','dir','client','taskId','relaySecret','pageUrl','pageTaskId','egress','error','errorCode','lastMeasure','lastTaskCheck','recoveryCount'];let previous=null;
  this.preparingAccount=target;let candidate=null,changed=false,committed=false;
  try{
   const st0=Date.now();this.setStage('muse-connect');candidate=await this.connectAccount(target);const stConnect=Date.now()-st0;const tasks=await this.browserTasks(candidate,target);const stTasks=Date.now()-st0-stConnect;
   if(!tasks.length)throw fail('no_browser','Open a cloud browser in Muse account '+target+' first. Previous account is unchanged.');
   if(browserBusy(tasks))throw fail('browser_busy','Target account browser is busy. Previous account is unchanged.');
   if(this.relayChecking)await this.relayChecking.promise;
   if(!this.origin)throw fail('relay_not_ready','Relay disconnected before account switch. Previous account is unchanged.');
   if(this.recovering||this.pending.size||this.agentReads||this.readChannel)throw fail('busy','Previous-account requests are still running. Retry the switch after they finish.');
   previous=Object.fromEntries(keys.map(k=>[k,this[k]]));this.switching=true;this.switchPreviousAccount=this.account;this.switchTarget=target;
   this.stopPage();
   this.viewerWire?.close();this.viewerClient?.disconnect();this.viewerWire=null;this.viewerClient=null;
   this.account=target;this.dir=stateDir(target);fs.mkdirSync(this.dir,{recursive:true,mode:0o700});this.client=candidate;candidate=null;this.taskId=tasks[Math.min(1,tasks.length-1)].browser_task_id;
   this.relaySecret=crypto.randomBytes(32).toString('hex');this.relayCheckedAt=0;this.pageUrl=null;this.browserSeen=0;this.browserId=null;this.egress=null;this.error=null;this.recoveryCount=0;this.recoveryResumeAt=0;this.recoveryCooldowns=0;this.recoveryBusyAt=0;this.recoveryPaused=false;this.lastTaskCheck=0;changed=true;
   const stOpen0=Date.now();await this.openBrowser().catch(e=>{if(!e.retryNow)throw e;return this.openBrowser();});const stOpen=Date.now()-stOpen0;this.setStage('egress-check');await this.measure({duringSwitch:true});this.switchTimes={connect:stConnect,tasks:stTasks,open:stOpen,measure:Date.now()-stOpen0-stOpen,total:Date.now()-st0,openStages:this.openTimes};
   this.switching=false;this.preparingAccount=null;this.saveState();this.selectAccount(target);committed=true;this.clearOwnedState(previous.account);previous.client?.disconnect();this.log('account-switched',{from:previous.account,to:target,ms:this.switchTimes});return this.status();
  }catch(error){
   candidate?.disconnect();
   if(changed){
    this.switching=true;this.stopPage();this.viewerWire?.close();this.viewerClient?.disconnect();this.client?.disconnect();this.clearOwnedState(target);
    for(const[k,v]of Object.entries(previous))this[k]=v;this.viewerWire=null;this.viewerClient=null;this.browserSeen=0;this.browserId=null;this.relaySecret=crypto.randomBytes(32).toString('hex');this.relayCheckedAt=0;this.recoveryCount=0;this.recoveryResumeAt=0;this.recoveryCooldowns=0;this.recoveryBusyAt=0;this.recoveryPaused=false;
    if(committed)this.selectAccount(previous.account);
    try{await this.openBrowser();await this.measure({duringSwitch:true});}catch(restoreError){this.error='Previous account selected; browser restoration needs recover.';this.log('account-rollback-needs-recovery',{code:restoreError.code||'browser_failed'});}
   }
   throw error;
  }finally{this.switching=false;this.preparingAccount=null;this.switchPreviousAccount=null;this.switchTarget=null;this.saveState();}
 }
 async recoverBrowser(){
  if(this.recovering)return this.recovering;if(this.closing||this.switching||this.readChannel||!this.origin)return;if(Date.now()-this.browserSeen<30000&&!this.error)return;
  if(this.recoveryCount>=RECOVERY_ATTEMPTS){
   if(!this.recoveryResumeAt){this.recoveryCooldownMs=Math.min(RECOVERY_COOLDOWN_MAX_MS,RECOVERY_COOLDOWN_MS*2**Math.min(this.recoveryCooldowns++,10));this.recoveryResumeAt=Date.now()+this.recoveryCooldownMs;}
   if(Date.now()<this.recoveryResumeAt){if(!this.recoveryPaused){this.recoveryPaused=true;this.recoveryEvent('paused',{attempts:this.recoveryCount,cooldownMs:this.recoveryCooldownMs,resumeAt:new Date(this.recoveryResumeAt).toISOString()});this.saveState();}throw fail('recovery_limit',this.error||'Browser recovery is cooling down; it will retry automatically.');}
   this.recoveryCount=0;this.recoveryResumeAt=0;
  }
  const waiting=this.recoveryBusyAt>0;if(!waiting)this.recoveryEvent('started',{attempts:this.recoveryCount+1});this.recoveryPaused=false;
  // A 409 marks the task as ended; the second try skips it and creates a fresh one in this same recovery.
  this.recovering=this.openBrowser().catch(e=>{if(!e.retryNow||this.closing)throw e;this.recoveryCount=Math.max(0,this.recoveryCount-1);return this.openBrowser();}).then(()=>{this.recoveryBusyAt=0;},e=>{
   if(e.interruptedPageWait){this.recoveryCount=Math.max(0,this.recoveryCount-1);throw e;}
   this.recordRecoveryError(e);
   // openBrowser counts the attempt before it can see that the user or a running Muse task holds the browser.
   // It did not touch the browser, so give the attempt back and wait instead of heading for a longer cooldown.
   if(e.code==='browser_busy'){this.recoveryCount=Math.max(0,this.recoveryCount-1);this.recoveryBusyAt=Date.now();if(!waiting)this.recoveryEvent('waiting',{code:'browser_busy'});}
   else{this.recoveryBusyAt=0;this.recoveryEvent('failed',{code:e.code||'browser_failed'});}
   throw e;
  }).finally(()=>{this.recovering=null;this.saveState();});return this.recovering;
 }
 async openBrowser(){
  const {BrowserWire}=require('./wire');
  // Stage timings (ms since the previous mark) for the switch log; diagnosis of slow account switches.
  const t0=Date.now();let mark=t0;const times=this.openTimes={};const lap=k=>{const n=Date.now();times[k]=n-mark;mark=n;};
  if(Date.now()-this.relayCheckedAt>10000&&!await this.probeRelay())throw fail('relay_unreachable','Public relay is unavailable; reconnecting.');
  lap('relay');this.recoveryCount++;if(!this.switching)this.setStage('muse-connect');const client=await this.getClient();
  // A task past its fixed expiry, or one Muse already answered 409 for, is gone: do not take it over again (that cost a whole
  // failed recovery attempt and ~45 s each hour). With none left, create a new one now.
  const live=list=>list.filter(t=>!this.deadTasks.has(t.browser_task_id)&&!(t.parked_expires_at_ms&&t.parked_expires_at_ms<=Date.now()));
  let tasks=live(await this.browserTasks(client,this.account));if(!tasks.length)tasks=live(await this.browserTasks(client,this.account,{force:true}));
  lap('tasks');this.setStage('page-open');const task=tasks.find(t=>t.browser_task_id===this.taskId)||tasks[Math.min(1,tasks.length-1)];if(!task)throw fail('no_browser','Muse has no available browser task.');
  if(browserBusy(tasks))throw fail('browser_busy','Muse browser is busy. Recovery will wait.');
  this.taskId=task.browser_task_id;this.taskExpiresAt=task.parked_expires_at_ms||null;const base='/api/browser-task/'+encodeURIComponent(this.taskId);
  const ended=e=>{if(/HTTP 409/.test(e?.message||'')){this.deadTasks.add(task.browser_task_id);this.log('browser-task-ended',{account:this.account});return Object.assign(fail('task_ended','The Muse browser task has ended.'),{retryNow:true});}return e;};
  let before;try{before=await client.request('GET',base);}catch(e){throw ended(e);}lap('taskInfo');if(before.lease?.control_owner==='user')throw fail('browser_busy','Browser is under user control.');
  this.viewerWire?.close();this.viewerClient?.disconnect();this.viewerWire=null;this.viewerClient=null;
  const relayOrigin=this.origin,relayEpoch=this.transportReconnects;
  const previousPage=this.pageUrl,url=relayOrigin+'/view/'+this.relaySecret;const currentUrl=String(before.task_context?.presentation?.current_site?.url||'');
  // Reuse the tab when it already shows a relay page, whatever relay host it came from (a helper restart gets a new
  // tunnel host), so restarts and switches do not pile up tabs.
  const reuse=(previousPage&&(this.pageTaskId===this.taskId||currentUrl===previousPage))||/^https:\/\/[^/]+\/view\/[0-9a-f]{64}$/.test(currentUrl)
   // current_site is what Muse itself last saw and misses our typing. step_count counts only Muse's own steps (our
   // takeover/release do not add to it): unchanged since we left our relay tab in front means Muse did nothing since.
   ||(Number.isInteger(task.step_count)&&this.relayTabs(this.account)[this.taskId]===task.step_count);const stream=await this.museConnect(this.account,'viewer'),wire=new BrowserWire(stream,this.taskId);let takeoverId=null,connected=false;
  try{try{await wire.open();}catch(e){throw ended(e);}lap('viewer');let v;try{v=await client.request('POST',base+'/takeover',{});}catch(e){throw ended(e);}takeoverId=v.lease?.takeover_id;if(!takeoverId)throw Error('Browser control was not granted');lap('takeover');
   const combo=async key=>{wire.key(0xffe3,true);await sleep(50);wire.key(key,true);await sleep(50);wire.key(key,false);await sleep(50);wire.key(0xffe3,false);await sleep(250);};
   // The URL goes in 16-key bursts (one key per 10 ms used to take ~1.2 s of the ~2.6 s typing stage of every switch/recovery).
   await combo(reuse?0x6c:0x74);for(let i=0;i<url.length;i+=16){wire.type(url.slice(i,i+16));await sleep(5);}await sleep(150);wire.key(0xff0d,true);wire.key(0xff0d,false);this.pageUrl=url;this.pageTaskId=this.taskId;lap('typed');
   // Give control back as soon as the page announces itself. Recheck freshness
   // after waking; a heartbeat without a page event still gets the timer path.
   // A page for a lost tunnel cannot satisfy this attempt. Wake only its
   // wait, then unwind through the usual release before recovery can finish.
   const deadline=Date.now()+35000,waiter={};
   const tunnel=this.switching||this.renewing?null:this.tunnel;
   const wake=()=>waiter.cancel?.();
   tunnel?.once?.('disconnected',wake);
   try{
    for(;;){
     if(tunnel&&(this.transportReconnects!==relayEpoch||this.origin!==relayOrigin))
      throw Object.assign(fail('relay_unreachable','Relay changed while waiting for the helper page.'),{interruptedPageWait:true});
     if(Date.now()-this.browserSeen<=5000)break;
     const remaining=deadline-Date.now();
     if(remaining<=0)throw fail('page_not_connected','Helper page did not connect. Run museproxy recover.');
     await waitForRetry(Math.min(250,remaining),waiter,this.pageWaiters??=new Set());
    }
   }finally{tunnel?.off?.('disconnected',wake);}
   lap('page');this.log('browser-connected',{account:this.account,ms:times,reused:!!reuse});this.error=null;connected=true;this.viewerWire=wire;this.viewerClient=stream;
  }finally{if(!connected){wire.close();stream.disconnect();}if(takeoverId){const r=await client.request('POST',base+'/release',{takeover_id:takeoverId});if(r.lease?.control_owner!=='agent')this.error='Browser control release could not be verified';
   if(connected)this.noteRelayTab(this.account,this.taskId,task.step_count);}this.saveState();}
 }
 maintain(){if(this.maintaining)return this.maintaining;this.maintaining=this.maintenance().finally(()=>{this.maintaining=null;});return this.maintaining;}
 async maintenance(){
  if(this.closing||this.switching||this.readChannel)return;
  if(this.origin&&Date.now()-this.relayCheckedAt>30000&&!await this.probeRelay())return;
  if(this.closing||this.switching)return;
  if(this.origin&&Date.now()-this.browserSeen>45000&&!this.recovering){
   if(Date.now()-(this.lastTaskCheck||0)>30000){
    this.lastTaskCheck=Date.now();const account=this.account,c=await this.getClient(),tasks=await this.browserTasks(c,account,{create:false});
    if(account!==this.account||this.switching||this.closing)return;
    const available=tasks.find(t=>t.browser_task_id===this.taskId)||tasks[Math.min(1,tasks.length-1)];
    if(available&&available.browser_task_id!==this.taskId){this.taskId=available.browser_task_id;this.recoveryCount=0;this.recoveryResumeAt=0;this.recoveryCooldowns=0;this.recoveryBusyAt=0;this.recoveryPaused=false;this.error=null;this.log('browser-task-reacquired');}
   }
   if(waitingForBrowser(this.account))return; // discovery above still runs while awaiting an owner-opened task
   const due=this.recoveryCount<RECOVERY_ATTEMPTS||!this.recoveryResumeAt||Date.now()>=this.recoveryResumeAt;
   if(due&&Date.now()-this.recoveryBusyAt>=BUSY_RECHECK_MS)try{await this.recoverBrowser();}catch(e){if(e.code!=='recovery_limit')throw e;}
  }
  {const due=this.renewDue();if(this.origin&&due&&Date.now()-this.browserSeen<30000&&!this.recovering&&!this.renewing&&Date.now()>=due&&Date.now()-this.renewFailedAt>RENEW_RETRY_MS)await this.renewBrowser();}
  if(this.origin&&Date.now()-this.browserSeen<30000&&!this.pending.size&&Date.now()-(this.lastMeasure||0)>120000){this.lastMeasure=Date.now();await this.measure();}
  this.saveState();
 }
 // What a start, switch, recovery or renewal is doing right now, for the CLI's progress lines (status.stage).
 setStage(code){this.stage=code?{code,since:new Date().toISOString()}:null;}
 bornFile(account=this.account){return path.join(stateDir(account),'browser-tasks.json');}
 bornAll(account=this.account){try{return JSON.parse(fs.readFileSync(this.bornFile(account),'utf8'))||{};}catch{return {};}}
 noteBorn(ids,account=this.account){if(!ids.length)return;const all=this.bornAll(account),now=Date.now();for(const id of ids)all[id]=now;for(const [id,at] of Object.entries(all))if(now-at>6*3600000)delete all[id];try{fs.mkdirSync(stateDir(account),{recursive:true,mode:0o700});fs.writeFileSync(this.bornFile(account),JSON.stringify(all),{mode:0o600});}catch{}}
 relayTabs(account){try{return JSON.parse(fs.readFileSync(path.join(stateDir(account),'relay-tabs.json'),'utf8'))||{};}catch{return {};}}
 noteRelayTab(account,taskId,actionId){if(actionId===undefined)return;const all=this.relayTabs(account);all[taskId]=actionId;const keep=Object.fromEntries(Object.entries(all).slice(-20));try{fs.mkdirSync(stateDir(account),{recursive:true,mode:0o700});fs.writeFileSync(path.join(stateDir(account),'relay-tabs.json'),JSON.stringify(keep),{mode:0o600});}catch{}}
 renewDue(){return this.taskExpiresAt?this.taskExpiresAt-RENEW_LEAD_MS:null;}
 // Before the fixed expiry: open a second browser task, then move the relay page to it between requests.
 // Requests that arrive during the move wait for the page as in any recovery (fetchOne). If Muse does not give a
 // second task, nothing changes and the normal recovery after the expiry still applies.
 async renewBrowser(){
  if(this.readChannel)return;
  if(this.renewing||this.closing||this.switching||this.recovering)return;
  this.renewing=true;const account=this.account,oldTask=this.taskId;
  try{this.setStage('renewing');
   this.log('browser-renew-started',{account,expiresInMs:this.taskExpiresAt?this.taskExpiresAt-Date.now():null,dueBy:new Date(this.renewDue()+RENEW_LEAD_MS).toISOString()});
   const client=await this.getClient();
   const before=new Set((await this.browserTasks(client,account,{create:false})).map(t=>t.browser_task_id));
   this.browserCreates.set(account,Date.now());
   await this.createBrowserTask(account,client,{fresh:true});
   if(this.closing||this.switching||account!==this.account)return;
   let fresh=null;
   for(let i=0;i<10&&!fresh;i++){const tasks=await this.browserTasks(client,account,{create:false});fresh=tasks.find(t=>!before.has(t.browser_task_id)&&!this.deadTasks.has(t.browser_task_id));if(!fresh)await sleep(2000);}
   if(!fresh)throw fail('renew_no_task','Muse did not open a second browser task.');
   this.noteBorn([fresh.browser_task_id],account);
   const idleBy=Date.now()+120000;while((this.pending.size||this.agentReads)&&Date.now()<idleBy)await sleep(250);
   if(this.closing||this.switching||account!==this.account)return;
   const move=(async()=>{
    this.stopPage();this.viewerWire?.close();this.viewerClient?.disconnect();this.viewerWire=null;this.viewerClient=null;
    this.relaySecret=crypto.randomBytes(32).toString('hex');this.relayCheckedAt=0;this.pageUrl=null;this.pageTaskId=null;this.browserSeen=0;this.browserId=null;
    this.taskId=fresh.browser_task_id;this.recoveryCount=0;
    await this.openBrowser();
   })();
   this.recovering=move.finally(()=>{this.recovering=null;});
   await this.recovering;
   if(oldTask&&oldTask!==this.taskId)this.deadTasks.add(oldTask);
   this.log('browser-renewed',{account,expiresInMs:this.taskExpiresAt?this.taskExpiresAt-Date.now():null});
  }catch(e){this.renewFailedAt=Date.now();this.log('browser-renew-failed',{account,code:e.code||'renew_failed'});}
  finally{this.renewing=false;this.setStage(null);this.saveState();}
 }
 async measure({duringSwitch=false}={}){const input={url:'https://ipinfo.io/json?muser_proxy_check='+crypto.randomUUID(),agentFallback:false};const r=duringSwitch?await this.fetchOne(input,{duringSwitch:true}):await this.fetch(input,{noRead:true});const v=JSON.parse(Buffer.from(r.body,'base64').toString('utf8'));if(typeof v.ip!=='string')throw Error('IP-check API did not return an IP');const changed=this.egress?.ip&&this.egress.ip!==v.ip;this.egress={ip:v.ip,org:v.org||null,checkedAt:new Date().toISOString()};fs.appendFileSync(path.join(this.runDir,'egress.jsonl'),JSON.stringify({...this.egress,account:this.account,browserPage:this.browserId?crypto.createHash('sha256').update(this.browserId).digest('hex').slice(0,12):null,task:this.taskId?crypto.createHash('sha256').update(this.taskId).digest('hex').slice(0,12):null,transportReconnects:this.transportReconnects})+'\n',{mode:0o600});this.saveState();if(changed)this.log('egress-changed',{org:this.egress.org});return this.egress;}
 async stop(){if(this.closing)return;this.closing=true;this.cancelRelayProbe();clearInterval(this.tick);this.stopPage();for(const p of [...this.pending.values()])p.fail(fail('stopped','Proxy stopped',p.dispatched?'unknown':'not_sent'));this.pending.clear();this.queue=[];for(const entry of this.tcpTunnels.values()){for(const proc of [entry.access,entry.vm])if(proc){try{proc.kill();}catch{}}}this.tcpTunnels.clear();this.tunnel?.stop();this.viewerWire?.close();this.viewerClient?.disconnect();this.client?.disconnect();this.proxy.closeAllConnections();this.proxy.close();this.socks.close();this.pageWss.close();this.clientWss.close();this.relay.closeAllConnections();this.relay.close();this.certificates.destroyKeys();const s=readState(this.account);if(s?.pid===process.pid)try{fs.unlinkSync(path.join(this.dir,'state.json'));}catch{}this.log('stopped');setTimeout(()=>process.exit(0),500).unref();}
}
module.exports={BrowserProxy,stateDir,readState,validUrl,parseLimit,SAFE_METHODS};
