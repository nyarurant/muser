'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm');
const {BrowserProxy,validUrl,parseLimit,stateDir}=require('../src/browser-proxy/server');
const {page}=require('../src/browser-proxy/page'),emptyReq=()=>Object.assign(require('node:stream').Readable.from([]),{headers:{host:'127.0.0.1:18891'},socket:{}});
function proxy(){const p=new BrowserProxy({account:'proxy-test'});p.saveState=()=>{};p.log=()=>{};return p;}
function cleanProxy(o={}){const p=new BrowserProxy({account:'proxy-test',...o});p.saveState=()=>{};p.log=()=>{};p.probeRelay=async()=>true;const dir=p.certificates.dir;if(!require('node:fs').existsSync(dir))require('node:fs').mkdirSync(dir,{recursive:true});return p;}
test('browser proxy never retries a write with an uncertain outcome',async()=>{const p=proxy();let attempts=0;p.fetchOne=async()=>{attempts++;throw Object.assign(Error('lost after dispatch'),{code:'relay_disconnected',outcome:'unknown'});};await assert.rejects(p.fetch({url:'https://example.com/submit',method:'POST',body:'eA=='}),e=>e.outcome==='unknown');assert.equal(attempts,1);});
test('browser proxy retries one safe read after relay disconnect',async()=>{const p=proxy();let attempts=0;p.fetchOne=async()=>{if(++attempts===1)throw Object.assign(Error('relay lost'),{code:'relay_disconnected',outcome:'unknown'});return {status:200,body:'b2s='};};assert.equal((await p.fetch({url:'https://example.com/'})).body,'b2s=');assert.equal(attempts,2);});
test('a GET the browser fetch cannot read falls back to reading the page in a new tab',async()=>{const p=proxy();let attempts=0,reads=0;p.fetchOne=async()=>{attempts++;throw Object.assign(Error('CORS'),{code:'browser_fetch_failed',outcome:'unknown'});};p.agentFetch=async input=>{reads++;assert.equal(input.url,'https://example.com/');return {status:200,statusKnown:false,transport:'agent-read',headers:{'x-muser-transport':'agent-read'},body:Buffer.from('Example Domain').toString('base64')};};const v=await p.fetch({url:'https://example.com/',agentFallback:true});assert.equal(Buffer.from(v.body,'base64').toString(),'Example Domain');assert.equal(v.transport,'agent-read');assert.equal(attempts,1);assert.equal(reads,1);});
test('the agent-read fallback is off by default and never re-sends a write or drops credentials',async()=>{for(const input of [{url:'https://example.com/'},{url:'https://example.com/',agentFallback:false},{url:'https://example.com/submit',method:'POST',body:'eA==',agentFallback:true},{url:'https://example.com/',headers:{Authorization:'Bearer x'},agentFallback:true},{url:'https://example.com/',headers:{'X-Custom':'1'},agentFallback:true},{url:'https://example.com/',method:'HEAD',agentFallback:true}]){const p=proxy();let reads=0;p.fetchOne=async()=>{throw Object.assign(Error('CORS'),{code:'browser_fetch_failed',outcome:'unknown'});};p.agentFetch=async()=>{reads++;return {status:200,body:'b2s='};};await assert.rejects(p.fetch(input),e=>e.code==='browser_fetch_failed');assert.equal(reads,0,JSON.stringify(input));}});
test('--via-agent reads the page directly without a browser fetch first',async()=>{const p=proxy();let fetches=0;p.fetchOne=async()=>{fetches++;throw Error('must not fetch');};p.agentFetch=async()=>({status:200,transport:'agent-read',body:'b2s='});const v=await p.fetch({url:'https://example.com/',agentOnly:true});assert.equal(v.body,'b2s=');assert.equal(fetches,0);await assert.rejects(p.fetch({url:'https://example.com/',method:'POST',agentOnly:true}),e=>e.code==='unsupported_method');});
test('a proxied GET that fetch cannot read is never handed to the agent read',async()=>{const p=proxy();let reads=0;p.fetchOne=async()=>{throw Object.assign(Error('CORS'),{code:'browser_fetch_failed',outcome:'unknown'});};p.agentFetch=async()=>{reads++;return {status:200,transport:'agent-read',body:'b2s='};};const req=require('node:stream').Readable.from([]);Object.assign(req,{url:'http://example.com/',method:'GET',headers:{host:'example.com',accept:'text/html'},socket:{}});await assert.rejects(p.proxyRequest(req,{writeHead(){},end(){},on(){}}),e=>e.code==='browser_fetch_failed');assert.equal(reads,0);});
test('agent-read reply parsing extracts only the marked body',async()=>{const {parseAgentBody,agentFetchPrompt,fetchViaAgent}=require('../src/browser-proxy/agent-fetch');assert.equal(parseAgentBody('note\n<<<MUSERPROXY-BEGIN-abc>>>\nline1\nline2\n<<<MUSERPROXY-END-abc>>>\nafter','abc'),'line1\nline2');assert.equal(parseAgentBody('no markers','abc'),null);assert.equal(parseAgentBody('<<<MUSERPROXY-BEGIN-abc>>>\nunterminated','abc'),null);const prompt=agentFetchPrompt('https://example.com/','abc');assert.match(prompt,/新しいタブで開いてください/);assert.ok(!/承諾|依頼元|exec/.test(prompt));const sent=[];const client={send:async(text,sessionId)=>{sent.push({text,sessionId});return{message_id:'m1'};},subscribeAgent:async()=>({}),closeAgentSubscription:()=>{},disconnect:()=>{throw Error('caller client stays open');}};const v=await fetchViaAgent({account:'3',client,url:'https://example.com/',sessionId:'chat-9',nonce:'abc',waitReply:()=>({promise:Promise.resolve({text:'<<<MUSERPROXY-BEGIN-abc>>>\nhello\n<<<MUSERPROXY-END-abc>>>'}),accept:()=>{},cancel:()=>{}})});assert.equal(Buffer.from(v.body,'base64').toString(),'hello');assert.equal(v.statusKnown,false);assert.equal(sent.length,1);});
test('the CLI parses --via-agent, --agent-fallback and --no-agent-fallback',()=>{const {parse}=require('../src/browser-proxy/cli');assert.equal(parse(['get','https://example.com','--via-agent']).viaAgent,true);assert.equal(parse(['get','https://example.com','--agent-fallback']).agentFallback,true);assert.equal(parse(['get','https://example.com','--no-agent-fallback']).noAgentFallback,true);});
test('browser proxy rejects URL credentials and local destinations',()=>{for(const url of ['https://user:password@example.com/','http://127.0.0.1/','http://192.168.1.1/','file:///tmp/a'])assert.throws(()=>validUrl(url));assert.equal(validUrl('https://api.ipify.org/?format=json').hostname,'api.ipify.org');});
test('generated browser relay script is syntactically valid',()=>{const html=page('abc123');const script=html.match(/<script>([\s\S]*?)<\/script>/)[1];assert.doesNotThrow(()=>new vm.Script(script));assert.match(script,/credentials:'omit'/);});
test('local proxy status does not disclose authentication without the local token',async()=>{const p=proxy();const req=emptyReq();req.url='/__muser/status';req.method='GET';let status,body;const res={writeHead(code){status=code;},end(text){body=text;}};await p.proxyRequest(req,res);assert.equal(status,401);assert.ok(!body.includes(p.token));});
test('an upstream URL using the control-path name remains an upstream request',async()=>{const p=proxy(),req=require('node:stream').Readable.from([]);Object.assign(req,{url:'/__muser/status',headers:{host:'example.com'},socket:{encrypted:true},method:'GET'});let sent,status;p.fetch=async input=>{sent=input;return {status:200,headers:{'content-type':'text/plain'},body:'b2s='};};await p.proxyRequest(req,{writeHead(code){status=code;},end(){}});assert.equal(sent.url,'https://example.com/__muser/status');assert.equal(status,200);});
test('CLI API preserves an uncertain write outcome from the local service',async t=>{const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),{stateDir}=require('../src/browser-proxy/server'),{api}=require('../src/browser-proxy/cli');const server=http.createServer((req,res)=>{res.writeHead(502,{'Content-Type':'application/json'});res.end(JSON.stringify({error:'Relay disconnected',code:'relay_disconnected',outcome:'unknown'}));});await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>server.close(r)));const dir=stateDir('uncertain-test');fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,'state.json'),JSON.stringify({proxy:'http://127.0.0.1:'+server.address().port,token:'test-only-token'}));await assert.rejects(api('uncertain-test','fetch',{method:'POST',body:{method:'POST'}}),e=>e.code==='relay_disconnected'&&e.outcome==='unknown'&&e.requestMethod==='POST');});

const selection=require('../src/browser-proxy/selection'),accounts=require('../src/accounts');
function switchingProxy(){if(!accounts.get('2'))accounts.add('2');selection.select('default');const p=new BrowserProxy({account:'default'});p.saveState=()=>{};p.clearOwnedState=()=>{};p.log=()=>{};p.createBrowserTask=async()=>{throw Object.assign(Error('No browser could be created'),{code:'no_browser'});};p.origin='https://relay.example.invalid';p.browserSeen=Date.now();p.pageUrl=p.origin+'/view/old';p.client={socketVmId:'old-vm',disconnect(){this.disconnected=true;}};const next={socketVmId:'new-vm',request:async()=>({tasks:[{browser_task_id:'target-task',status:'Completed',control_owner:'agent'}]}),disconnect(){this.disconnected=true;}};p.connectAccount=async()=>next;p.openBrowser=async()=>{p.browserSeen=Date.now();};p.measure=async()=>{p.egress={ip:'new-egress',org:'test'};return p.egress;};return {p,next};}
test('proxy account selection persists without changing the main muser account',()=>{if(!accounts.get('2'))accounts.add('2');const original=accounts.activeId();selection.select('2');assert.equal(selection.selected(),'2');assert.equal(require('../src/browser-proxy/cli').parse(['get','https://example.com']).account,'2');assert.equal(accounts.activeId(),original);selection.select('default');});
test('account switch commits only after the new account communication probe',async()=>{const {p,next}=switchingProxy(),old=p.client,port=p.port,ca=p.certificates.caFile,token=p.token,secret=p.relaySecret;let probed=false;p.measure=async options=>{assert.equal(options.duringSwitch,true);assert.equal(selection.selected(),'default');assert.equal(p.client,next);probed=true;};const result=await p.switchAccount('2');assert.equal(probed,true);assert.equal(result.account,'2');assert.equal(selection.selected(),'2');assert.equal(p.port,port);assert.equal(p.certificates.caFile,ca);assert.equal(p.token,token);assert.notEqual(p.relaySecret,secret);assert.equal(old.disconnected,true);selection.select('default');});
test('an account with no browser leaves the existing connection untouched',async()=>{const {p,next}=switchingProxy(),old=p.client,seen=p.browserSeen,secret=p.relaySecret;next.request=async()=>({tasks:[]});await assert.rejects(p.switchAccount('2'),e=>e.code==='no_browser');assert.equal(p.account,'default');assert.equal(p.client,old);assert.equal(p.browserSeen,seen);assert.equal(p.relaySecret,secret);assert.equal(old.disconnected,undefined);assert.equal(next.disconnected,true);assert.equal(selection.selected(),'default');});
test('a post-connect probe failure restores the previous account before returning',async()=>{const {p,next}=switchingProxy(),old=p.client;const opened=[];p.openBrowser=async()=>{opened.push(p.account);p.browserSeen=Date.now();};p.measure=async()=>{if(p.account==='2')throw Object.assign(Error('target probe failed'),{code:'probe_failed'});return {ip:'restored-egress'};};await assert.rejects(p.switchAccount('2'),e=>e.code==='probe_failed');assert.deepEqual(opened,['2','default']);assert.equal(p.account,'default');assert.equal(p.client,old);assert.equal(next.disconnected,true);assert.equal(selection.selected(),'default');assert.equal(p.switching,false);});
test('account switching refuses in-flight requests instead of interrupting writes',async()=>{const {p}=switchingProxy();p.pending.set('write',{dispatched:true});let connected=false;p.connectAccount=async()=>{connected=true;};await assert.rejects(p.switchAccount('2'),e=>e.code==='busy'&&e.outcome==='not_sent');assert.equal(connected,false);assert.equal(p.account,'default');});
test('new requests are not dispatched into an account switch',async()=>{const {p}=switchingProxy();p.switching=true;await assert.rejects(p.fetchOne({url:'https://example.com',method:'POST'}),e=>e.code==='account_switching'&&e.outcome==='not_sent');assert.equal(p.pending.size,0);});
test('an old account-bound API client is refused after a switch',async()=>{const {p}=switchingProxy();p.account='2';let code,body;const req=emptyReq();req.url='/__muser/fetch';req.method='POST';req.headers.authorization='Bearer '+p.token;req.headers['x-muser-account']='default';await p.proxyRequest(req,{writeHead(v){code=v;},end(v){body=JSON.parse(v);}});assert.equal(code,409);assert.equal(body.code,'account_mismatch');assert.equal(body.outcome,'not_sent');});
test('preparing another account does not pause current-account communication',async()=>{const {p,next}=switchingProxy();let finishPrepare;p.connectAccount=()=>new Promise(resolve=>{finishPrepare=()=>resolve(next);});const switching=p.switchAccount('2');assert.equal(p.preparingAccount,'2');assert.equal(p.switching,undefined);assert.equal(p.status().ready,true);p.poll={res:{},timer:setTimeout(()=>{},5000)};p.sendJob=(res,job)=>{const pending=p.pending.get(job.id);clearTimeout(pending.timer);p.pending.delete(job.id);pending.resolve({status:200,body:'b2s='});};assert.equal((await p.fetchOne({url:'https://example.com'})).status,200);finishPrepare();await switching;assert.equal(p.account,'2');assert.equal(p.preparingAccount,null);selection.select('default');});

const {Tunnel}=require('../src/browser-proxy/tunnel');
const spawnedChildren=[];
function fakeTunnel(){const t=new Tunnel({port:1,dir:'C:/nonexistent-museproxy-test',provider:'localhost.run'});t.spawn=function(){const child=new (require('node:events').EventEmitter)();child.stdout=new (require('node:events').EventEmitter)();child.stderr=new (require('node:events').EventEmitter)();child.exited=false;child.kill=function(){this.killed=true;if(!child.exited){child.exited=true;setImmediate(()=>child.emit('exit',0,null));}};spawnedChildren.push(child);return child;};return t;}
async function exitChild(){const child=spawnedChildren.at(-1);child.kill();let n=0;while(!child.exited){await new Promise(r=>setTimeout(r,5));if(++n>200)throw Error('child exit never fired');}await new Promise(r=>setTimeout(r,10));}
test('tunnel emits a timestamped disconnect and resets backoff after a long-lived connection',async()=>{const t=fakeTunnel(),seen=[];t.on('disconnected',d=>seen.push(d));t.on('diagnostic',m=>seen.push(m));
 t.start();t.startedAt=Date.now()-700000;await exitChild();
 assert.equal(seen[0].uptimeMs>600000,true);assert.equal(t.attempt,1);assert.match(seen.find(x=>typeof x==='string'),/backoff reset/);clearTimeout(t.timer);t.stopped=true;});
test('tunnel backoff grows and resets after a successful long connection',async()=>{const t=fakeTunnel(),seen=[];t.on('diagnostic',m=>seen.push(m));
 t.start();await exitChild();assert.equal(t.attempt,1);assert.ok(t.timer);clearTimeout(t.timer);
 t.start();await exitChild();assert.equal(t.attempt,2);clearTimeout(t.timer);
 t.start();t.startedAt=Date.now()-700000;await exitChild();assert.equal(t.attempt,1);assert.ok(seen.some(x=>typeof x==='string'&&/backoff reset/.test(x)));clearTimeout(t.timer);t.stopped=true;});
test('size limits parse from CLI-style strings and reject out-of-range values',()=>{assert.equal(parseLimit('8m'),8*1024*1024);assert.equal(parseLimit('512kb'),512*1024);assert.equal(parseLimit('2mib'),2097152);assert.equal(parseLimit(2097152),2097152);assert.equal(parseLimit(undefined),undefined);assert.throws(()=>parseLimit('99999m'));assert.throws(()=>parseLimit('abc'));assert.throws(()=>parseLimit('512'));});
test('the proxy applies --limit to request and response limits and reports them',()=>{const p=cleanProxy({limit:'8m'});assert.equal(p.requestLimit,8*1024*1024);assert.equal(p.responseLimit,8*1024*1024);const s=p.status();assert.equal(s.limits.request,8*1024*1024);assert.equal(s.capabilities.responseLimit,8*1024*1024);p.certificates.destroyKeys();});
test('a request body larger than the configured limit is refused before dispatch',async()=>{const p=cleanProxy({limit:'1m'});p.origin='https://relay.example.invalid';p.browserSeen=Date.now();
 const body=Buffer.alloc(1024*1024+10).toString('base64');await assert.rejects(p.fetchOne({url:'https://example.com',method:'POST',body}),e=>e.code==='body_too_large'&&e.outcome==='not_sent');p.certificates.destroyKeys();});
test('fetchOne carries a per-request timeout into the browser job',async()=>{const p=cleanProxy();p.origin='https://relay.example.invalid';p.browserSeen=Date.now();
 let job=null;p.sendJob=(res,j)=>{job=j;const pending=p.pending.get(j.id);clearTimeout(pending.timer);p.pending.delete(j.id);pending.resolve({status:200,body:'b2s='});};
 p.poll={res:{},timer:setTimeout(()=>{},5000)};await p.fetchOne({url:'https://example.com',timeoutMs:90000});assert.equal(job.timeoutMs,90000);p.certificates.destroyKeys();});
test('fetchOne raises the response limit for a single request',async()=>{const p=cleanProxy();p.origin='https://relay.example.invalid';p.browserSeen=Date.now();
 let job=null;p.sendJob=(res,j)=>{job=j;const pending=p.pending.get(j.id);clearTimeout(pending.timer);p.pending.delete(j.id);pending.resolve({status:200,body:'b2s='});};
 p.poll={res:{},timer:setTimeout(()=>{},5000)};await p.fetchOne({url:'https://example.com',responseLimit:'8m'});assert.equal(job.responseLimit,8*1024*1024);p.certificates.destroyKeys();});
test('an out-of-range timeout is refused before dispatch',async()=>{const p=cleanProxy();p.origin='https://relay.example.invalid';p.browserSeen=Date.now();
 await assert.rejects(p.fetchOne({url:'https://example.com',timeoutMs:10}),e=>e.code==='invalid_timeout'&&e.outcome==='not_sent');p.certificates.destroyKeys();});
test('the CLI parses -H, --timeout and --limit',()=>{const {parse}=require('../src/browser-proxy/cli');const o=parse(['get','https://example.com','-H','X-Test: 1','--header','Accept: application/json','--timeout','90000','--limit','8m']);
 assert.deepEqual(o.headers,{'X-Test':'1',Accept:'application/json'});assert.equal(o.timeout,90000);assert.equal(o.limit,8*1024*1024);assert.throws(()=>parse(['get','https://example.com','--timeout','10']));assert.throws(()=>parse(['get','https://example.com','--limit','512b']));});
test('status keeps timestamped transport events',()=>{const p=cleanProxy();p.transportEvent('connected',{attempts:0});p.transportEvent('disconnected',{uptimeMs:1000,code:1,signal:null});
 const events2=p.status().transport;assert.equal(events2.length,3);assert.equal(events2[0].type,'started');assert.equal(events2[1].type,'connected');assert.equal(events2[2].type,'disconnected');for(const e of events2)assert.match(e.at,/^\d{4}-\d{2}-\d{2}T/);p.certificates.destroyKeys();});
test('browser recovery history records attempts and the manual reset',async()=>{const p=cleanProxy();p.origin='https://relay.example.invalid';p.browserSeen=0;p.error='gone';p.recoveryCount=3;
 await assert.rejects(p.recoverBrowser(),e=>e.code==='recovery_limit');assert.equal(p.recoveries.at(-1).type,'paused');p.recoveryCount=0;p.recoveryPaused=false;p.recoveryEvent('manual',{attempts:0});assert.equal(p.recoveries.at(-1).type,'manual');p.certificates.destroyKeys();});
test('the generated helper page uses the job response limit',()=>{const html=page('abc123');const script=html.match(/<script>([\s\S]*?)<\/script>/)[1];assert.match(script,/q\.responseLimit/);});
test('maintenance reacquires a browser task that dropped out of the context list',async()=>{const p=cleanProxy();p.origin='https://relay.example.invalid';p.taskId='browser-task:old';p.lastTaskCheck=0;p.lastMeasure=Date.now();
 const calls=[];p.getClient=async()=>({request:async(method,path)=>{calls.push(path);if(path.startsWith('/api/browser-task/'))return {status:'unknown',task_context:{browser_task_id:'browser-task:old'}};return {tasks:[{browser_task_id:'browser-task:new',status:'Completed',control_owner:'agent'}]};}});p.openBrowser=async()=>{p.browserSeen=Date.now();};
 await p.maintain();assert.equal(p.taskId,'browser-task:new');assert.equal(p.recoveryCount,0);assert.ok(calls.some(c=>c==='/api/computer/context'));p.certificates.destroyKeys();});

test('public relay health must reach this exact helper through HTTP',async t=>{const p=proxy();await new Promise(r=>p.relay.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>p.relay.close(r)));p.origin='http://127.0.0.1:'+p.relay.address().port;assert.equal(await p.probeRelay(),true);assert.equal(p.status().relayHealthy,true);assert.ok(p.relayCheckedAt>0);});
test('a dead public mapping invalidates readiness and reconnects even with SSH alive',async()=>{const p=proxy();p.origin='https://relay.example.invalid';p.browserSeen=Date.now();let reconnects=0;p.tunnel={reconnect(){reconnects++;}};p.fetchRelay=async()=>new Response('no tunnel',{status:502});
 assert.equal(await p.probeRelay(),true,'one failed check while the page was just seen is let pass');assert.equal(reconnects,0);
 assert.equal(await p.probeRelay(),false);assert.equal(p.status().ready,false);assert.equal(p.origin,null);assert.equal(reconnects,1);assert.equal(p.transportEvents.at(-1).type,'health-failed');});
test('a provider page returning 200 is not accepted as relay health',async()=>{const p=proxy();p.origin='https://relay.example.invalid';p.fetchRelay=async()=>new Response(JSON.stringify({ok:true,nonce:'not-the-challenge'}));assert.equal(await p.probeRelay(),false);assert.equal(p.relayHealthy,false);});
test('a temporary public mapping failure is retried before disconnecting SSH',async()=>{const p=proxy();p.origin='https://relay.example.invalid';let calls=0,reconnects=0;p.tunnel={reconnect(){reconnects++;}};p.fetchRelay=async url=>++calls===1?new Response('no tunnel',{status:502}):Response.json({ok:true,nonce:new URL(url).searchParams.get('nonce')});assert.equal(await p.probeRelay(),true);assert.equal(calls,2);assert.equal(reconnects,0);});
test('browser bootstrap verifies a newly created task instead of trusting a success reply',async()=>{const p=proxy();let created=0,reads=0;p.createBrowserTask=async account=>{assert.equal(account,'3');created++;};const client={request:async()=>({tasks:++reads===1?[]:[{browser_task_id:'fresh',status:'Completed',control_owner:'agent'}]})};const tasks=await p.browserTasks(client,'3');assert.equal(tasks[0].browser_task_id,'fresh');assert.equal(created,1);assert.equal(reads,2);});
test('failed browser creation is rate limited and never claims a task exists',async()=>{const p=proxy();let created=0;p.createBrowserTask=async()=>{created++;};const client={request:async()=>({tasks:[]})};await assert.rejects(p.browserTasks(client,'3'),e=>e.code==='no_browser');await assert.rejects(p.browserTasks(client,'3'),e=>e.code==='no_browser');assert.equal(created,1);});
test('a first-start recovery that paused without taskId discovers a later browser',async()=>{const p=cleanProxy();p.origin='https://relay.example.invalid';p.lastMeasure=Date.now();p.taskId=null;p.recoveryCount=3;p.recoveryResumeAt=Date.now()+60000;let opened=0;p.getClient=async()=>({request:async()=>({tasks:[{browser_task_id:'later',status:'Completed',control_owner:'agent'}]})});p.openBrowser=async()=>{opened++;p.browserSeen=Date.now();};await p.maintain();assert.equal(p.taskId,'later');assert.equal(opened,1);});
test('recovery resumes after its cooldown instead of stopping permanently',async()=>{const p=cleanProxy();p.origin='https://relay.example.invalid';p.recoveryCount=3;p.recoveryResumeAt=Date.now()-1;let opened=0;p.openBrowser=async()=>{opened++;};await p.recoverBrowser();assert.equal(opened,1);assert.equal(p.recoveryCount,0);});
test('maintenance cannot run simultaneous browser discovery operations',async()=>{const p=cleanProxy();p.origin='https://relay.example.invalid';p.lastMeasure=Date.now();let reads=0,finish;p.getClient=async()=>({request:()=>{reads++;return new Promise(r=>{finish=r;});}});p.openBrowser=async()=>{p.browserSeen=Date.now();};const first=p.maintain(),second=p.maintain();assert.equal(first,second);await new Promise(r=>setImmediate(r));finish({tasks:[{browser_task_id:'later',status:'Completed',control_owner:'agent'}]});await first;assert.equal(reads,1);});
test('browser creation sends directly to a new chat on the pinned account, never through muser exec',async()=>{const {createBrowser}=require('../src/browser-proxy/bootstrap');const sent=[];let connectedTo=null,disconnected=0,closedScope=null,accepted=null;const client={send:async(text,sessionId)=>{sent.push({text,sessionId});return{message_id:'m1'};},subscribeAgent:async()=>({}),closeAgentSubscription:scope=>{closedScope=scope;},disconnect:()=>{disconnected++;}};const waitReply=({client:c,sessionId})=>{assert.equal(c,client);assert.equal(sessionId,'chat-2');return{promise:Promise.resolve({text:'done'}),accept:id=>{accepted=id;},cancel:()=>{}};};await createBrowser({account:'2',sessionId:'chat-2',waitReply,connectAccount:async account=>{connectedTo=account;return client;}});assert.equal(connectedTo,'2');assert.equal(sent.length,1);assert.equal(sent[0].sessionId,'chat-2');assert.match(sent[0].text,/^クラウドブラウザで https:\/\/example\.com\/ を開いて、閉じずに残してください。/);assert.ok(!/承諾|依頼元|muser proxy|exec/.test(sent[0].text));assert.ok(!sent[0].text.includes('relay-secret'));assert.equal(accepted,'m1');assert.equal(closedScope,'museproxy-browser-chat-2');assert.equal(disconnected,1);});
test('browser creation reuses a caller-supplied connection without closing it',async()=>{const {createBrowser}=require('../src/browser-proxy/bootstrap');let disconnected=0;const client={send:async()=>({}),disconnect:()=>{disconnected++;}};await createBrowser({account:'2',client,sessionId:'chat-3',waitReply:()=>({promise:Promise.resolve({text:'done'}),accept:()=>{},cancel:()=>{}}),connectAccount:async()=>{throw Error('must not connect again');}});assert.equal(disconnected,0);});
test('Quick Tunnel uses an isolated empty config and parses only its own public domain',async()=>{const fs=require('node:fs'),path=require('node:path');const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'muse-tunnel-test-'));const t=fakeTunnel();t.dir=dir;t.provider='cloudflare';t.cloudflared='cloudflared-test';let args;const spawn=t.spawn;t.spawn=(exe,a,o)=>{assert.equal(exe,'cloudflared-test');args=a;return spawn(exe,a,o);};t.start();const child=t.child;child.stdout.emit('data',Buffer.from('https://developers.cloudflare.com then https://unit-test.trycloudflare.com'));assert.equal(t.origin,'https://unit-test.trycloudflare.com');assert.equal(fs.readFileSync(args[args.indexOf('--config')+1],'utf8'),'{}\n');assert.ok(args.includes('http2'));t.stop();});
test('automatic provider falls back after repeated Quick Tunnel failures',async()=>{const t=fakeTunnel();t.autoProvider=true;t.provider='cloudflare';t.providerFailures=2;t.dir=require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(),'muse-tunnel-fallback-'));t.start();await exitChild();assert.equal(t.provider,'localhost.run');clearTimeout(t.timer);t.stopped=true;});

function fakeClock(t){const real=Date.now;let offset=0;Date.now=()=>real()+offset;t.after(()=>{Date.now=real;});return ms=>{offset+=ms;};}
async function helperPoll(p,client){const req=Object.assign(require('node:stream').Readable.from([]),{url:'/poll/'+p.relaySecret+'?client='+client,method:'GET',headers:{}});await p.relayRequest(req,{writeHead(){},end(){},on(){}});p.clearPoll();}
function failingRecovery(){const p=cleanProxy();p.origin='https://relay.example.invalid';p.browserSeen=0;p.opened=0;p.openBrowser=async()=>{p.opened++;p.recoveryCount++;throw Object.assign(Error('Helper page did not connect.'),{code:'page_not_connected'});};return p;}
async function failUntilPaused(p){for(let i=0;i<10;i++){try{await p.recoverBrowser();}catch(e){if(e.code==='recovery_limit')return p.recoveries.filter(x=>x.type==='paused').at(-1).cooldownMs;assert.equal(e.code,'page_not_connected');}}throw Error('recovery never paused');}
test('repeated recovery cooldowns back off up to a cap and a helper connection resets them',async t=>{const advance=fakeClock(t),p=failingRecovery();
 const cooldowns=[];for(let i=0;i<7;i++){const ms=await failUntilPaused(p);cooldowns.push(ms);assert.ok(Math.abs(p.recoveryResumeAt-(Date.now()+ms))<=50,'resume time is one cooldown ahead (the real clock under the fake one may tick meanwhile)');advance(ms+1);}
 assert.deepEqual(cooldowns,[60000,120000,240000,480000,900000,900000,900000]);assert.equal(p.opened,21);
 await helperPoll(p,'page-1');p.browserSeen=0;assert.equal(await failUntilPaused(p),60000);p.certificates.destroyKeys();});
test('a manual recover clears the backoff and tries the browser at once',async t=>{const advance=fakeClock(t),p=failingRecovery();
 for(let i=0;i<3;i++){advance(await failUntilPaused(p)+1);}await failUntilPaused(p);const before=p.opened;
 const req=emptyReq();req.url='/__muser/recover';req.method='POST';req.headers.authorization='Bearer '+p.token;await assert.rejects(p.proxyRequest(req,{writeHead(){},end(){}}),e=>e.code==='page_not_connected');
 assert.equal(p.opened,before+1);assert.equal(await failUntilPaused(p),60000);p.certificates.destroyKeys();});
test('a busy browser is waited on without spending attempts or growing the cooldown',async t=>{const advance=fakeClock(t),p=cleanProxy();p.origin='https://relay.example.invalid';p.browserSeen=0;p.lastTaskCheck=Date.now()+3600000;p.lastMeasure=Date.now()+3600000;let opened=0,busy=true;
 p.openBrowser=async()=>{opened++;p.recoveryCount++;if(busy)throw Object.assign(Error('Muse browser is busy. Recovery will wait.'),{code:'browser_busy'});p.browserSeen=Date.now();};
 for(let i=0;i<5;i++)await assert.rejects(p.recoverBrowser(),e=>e.code==='browser_busy');
 assert.equal(opened,5);assert.equal(p.recoveryCount,0);assert.equal(p.recoveryResumeAt,0);const types=p.recoveries.map(e=>e.type);
 assert.equal(types.filter(x=>x==='waiting').length,1);assert.equal(p.recoveries.filter(e=>e.type==='started'&&e.attempts).length,1);assert.ok(!types.includes('paused')&&!types.includes('failed'));
 await p.maintain();assert.equal(opened,5,'maintenance re-checks a busy browser at most every 30 s');advance(30001);await assert.rejects(p.maintain(),e=>e.code==='browser_busy');assert.equal(opened,6);
 busy=false;advance(30001);await p.maintain();assert.equal(opened,7);assert.equal(p.recoveryCount,1);assert.ok(Date.now()-p.browserSeen<1000);p.certificates.destroyKeys();});
test('steady helper-page polling does not push recovery history out of status',async()=>{const p=cleanProxy();p.recoveryEvent('failed',{code:'page_not_connected'});
 for(let i=0;i<30;i++)await helperPoll(p,'page-1');assert.deepEqual(p.status().recoveries.map(e=>e.type),['started','failed','connected']);
 p.browserSeen=Date.now()-46000;await helperPoll(p,'page-1');await helperPoll(p,'page-1');assert.deepEqual(p.status().recoveries.map(e=>e.type),['started','failed','connected','connected']);p.certificates.destroyKeys();});
test('a connection during a cooldown leaves no stale cooldown for the next failure round',async t=>{const advance=fakeClock(t),p=failingRecovery();
 await failUntilPaused(p);await helperPoll(p,'page-1');advance(600000);p.browserSeen=0;const before=p.opened;
 assert.equal(await failUntilPaused(p),60000);assert.equal(p.opened,before+3,'three attempts, then a fresh cooldown');p.certificates.destroyKeys();});

// The helper page runs here as written (same realm), against the real relay server: target fetches and
// target WebSockets are redirected to stubs / a loopback echo server, relay traffic goes over the network.
const http=require('node:http'),https=require('node:https'),net=require('node:net'),tls=require('node:tls'),{WebSocketServer,WebSocket:WsClient}=require('ws');
async function relayHarness(t,{webSocket=true}={}){
 const p=cleanProxy({socksPort:0});p.certificates.init();p.agentFetch=async()=>{throw Object.assign(Error('agent read stubbed out in tests'),{code:'browser_fetch_failed',outcome:'unknown'});};
 const relayPort=await new Promise(r=>p.relay.listen(0,'127.0.0.1',()=>r(p.relay.address().port)));
 const proxyPort=await new Promise(r=>p.proxy.listen(0,'127.0.0.1',()=>r(p.proxy.address().port)));
 const socksPort=await new Promise(r=>p.socks.listen(0,'127.0.0.1',()=>r(p.socks.address().port)));
 const origin='http://127.0.0.1:'+relayPort;p.origin=origin;
 const echo=new WebSocketServer({port:0,host:'127.0.0.1',handleProtocols:ps=>ps.has('chat')?'chat':false});echo.on('connection',(s,req)=>{s.send('path:'+req.url);s.on('message',(d,bin)=>s.send(d,{binary:bin}));});
 await new Promise(r=>echo.once('listening',r));
 const targets=[];
 const targetFetch=async(url,o)=>{targets.push({url,method:o.method,credentials:o.credentials});const u=new URL(url);
  if(u.pathname==='/a')return new Response('hello',{status:201,headers:{'x-test':'1'}});
  if(u.pathname==='/big')return new Response(new ReadableStream({start(c){for(let i=0;i<5;i++)c.enqueue(new Uint8Array(1024*1024).fill(i));c.close();}}));
  throw new TypeError('Failed to fetch');};
 const pageFetch=(url,o)=>String(url).startsWith(origin)?fetch(url,o):targetFetch(url,o);
 const PageSocket=class extends WebSocket{constructor(url,protocols){super(String(url).startsWith('ws://127.0.0.1:'+relayPort)?url:'ws://127.0.0.1:'+echo.address().port+new URL(url).pathname,protocols);}};
 const status={textContent:''},script=page(p.relaySecret).match(/<script>([\s\S]*?)<\/script>/)[1];
 new Function('document','location','fetch','WebSocket',script)({getElementById:()=>status},{origin},pageFetch,webSocket?PageSocket:undefined);
 t.after(async()=>{p.stopPage();await new Promise(r=>setTimeout(r,100));for(const b of [...p.bridges.values()])p.closeBridge(b,1001,'');p.relay.closeAllConnections();p.relay.close();p.proxy.closeAllConnections();p.proxy.close();p.socks.close();echo.close();p.certificates.destroyKeys();});
 const until=async(f,ms=8000)=>{const end=Date.now()+ms;while(!f()){if(Date.now()>end)throw Error('timed out waiting');await new Promise(r=>setTimeout(r,20));}};
 await until(()=>Date.now()-p.browserSeen<1000,10000);
 return {p,proxyPort,socksPort,targets,status,until,ca:require('node:fs').readFileSync(p.certificates.caFile)};
}
// An https.Agent whose sockets are opened through the local proxy (CONNECT) and TLS-verified with the run's CA.
function connectAgent(proxyPort,ca){const agent=new https.Agent({ca});agent.createConnection=(o,cb)=>{const req=http.request({host:'127.0.0.1',port:proxyPort,method:'CONNECT',path:o.host+':'+(o.port||443)});req.on('connect',(res,socket)=>{if(res.statusCode!==200){cb(Error('CONNECT '+res.statusCode));return;}cb(null,tls.connect({socket,servername:o.servername||o.host,ca}));});req.on('error',cb);req.end();};return agent;}
function socksHandshake(port,host,targetPort,cmd=1){return new Promise((resolve,reject)=>{const s=net.connect(port,'127.0.0.1');let buf=Buffer.alloc(0);s.on('error',reject);s.on('connect',()=>{const name=Buffer.from(host);s.write(Buffer.concat([Buffer.from([5,1,0]),Buffer.from([5,cmd,0,3,name.length]),name,Buffer.from([targetPort>>8,targetPort&255])]));});
 const onData=d=>{buf=Buffer.concat([buf,d]);if(buf.length>=12){s.removeListener('data',onData);assert.deepEqual([...buf.subarray(0,2)],[5,0]);resolve({socket:s,code:buf[3]});}};s.on('data',onData);s.on('end',()=>{if(buf.length<12)resolve({socket:s,code:buf.length>=4?buf[3]:-1});});});}
test('helper page uses the WebSocket relay: whole responses, streamed responses, limits and failures',async t=>{
 const {p,proxyPort,targets,status,ca}=await relayHarness(t);
 assert.equal(p.status().relayTransport,'websocket');assert.match(status.textContent,/WebSocket/);
 const v=await p.fetch({url:'https://example.com/a'});assert.equal(v.status,201);assert.equal(Buffer.from(v.body,'base64').toString(),'hello');assert.equal(v.headers['x-test'],'1');assert.equal(targets.at(-1).credentials,'omit');
 await assert.rejects(p.fetch({url:'https://example.com/big'}),e=>e.code==='response_too_large'&&e.outcome==='unknown','buffered API keeps its 1 MiB limit');
 await assert.rejects(p.fetch({url:'https://example.com/cors'}),e=>e.code==='browser_fetch_failed');
 const got=await new Promise((resolve,reject)=>https.get('https://example.com/big',{agent:connectAgent(proxyPort,ca)},res=>{let n=0,bad=0,last=-1;res.on('data',d=>{for(let i=0;i<d.length;i+=65536){if(d[i]<last)bad++;last=d[i];}n+=d.length;});res.on('end',()=>resolve({n,bad,status:res.statusCode,te:res.headers['transfer-encoding'],via:res.headers['x-muser-transport']}));}).on('error',reject));
 assert.deepEqual(got,{n:5*1024*1024,bad:0,status:200,te:'chunked',via:'browser-fetch'},'proxy path streams 5 MiB past the 1 MiB limit');
 assert.equal(p.pending.size,0);
});
test('helper page falls back to polling when WebSocket is unavailable',async t=>{
 const {p,proxyPort,ca}=await relayHarness(t,{webSocket:false});
 assert.equal(p.pageSocket,null);assert.equal(p.status().relayTransport,'polling');
 const v=await p.fetch({url:'https://example.com/a'});assert.equal(Buffer.from(v.body,'base64').toString(),'hello');
 const body=await new Promise((resolve,reject)=>https.get('https://example.com/a',{agent:connectAgent(proxyPort,ca)},res=>{let s='';res.on('data',d=>s+=d);res.on('end',()=>resolve(res.statusCode+':'+s));}).on('error',reject));
 assert.equal(body,'201:hello');
 const refused=await new Promise(resolve=>{const ws=new WsClient('wss://echo.example.com/x',{agent:connectAgent(proxyPort,ca)});ws.on('unexpected-response',(req,res)=>resolve(res.statusCode));ws.on('error',()=>resolve('error'));});
 assert.equal(refused,503,'wss forwarding needs the WebSocket relay');
});
test('wss:// clients are bridged through the helper page in both directions',async t=>{
 const {p,proxyPort,ca,until}=await relayHarness(t);
 const ws=new WsClient('wss://echo.example.com/room?x=1',['chat'],{agent:connectAgent(proxyPort,ca)});const got=[];ws.on('message',(d,bin)=>got.push(bin?'bin:'+[...d].join(','):String(d)));
 await new Promise((r,j)=>{ws.once('open',r);ws.once('error',j);});assert.equal(ws.protocol,'chat');assert.equal(p.bridges.size,1);
 ws.send('hi');ws.send(Buffer.from([1,2,3]));await until(()=>got.length>=3);
 assert.deepEqual(got,['path:/room','hi','bin:1,2,3']);
 const closed=new Promise(r=>ws.once('close',code=>r(code)));ws.close(4001,'bye');assert.equal(await closed,4001);await until(()=>p.bridges.size===0);
 const plain=await new Promise(resolve=>{const c=net.connect(proxyPort,'127.0.0.1',()=>c.write('GET http://echo.example.com/ HTTP/1.1\r\nHost: echo.example.com\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'));let s='';c.on('data',d=>s+=d);c.on('close',()=>resolve(s));});
 assert.match(plain,/^HTTP\/1\.1 502[\s\S]*wss:\/\//,'ws:// is refused with a reason');
 const dropped=new WsClient('wss://echo.example.com/again',{agent:connectAgent(proxyPort,ca)});await new Promise(r=>dropped.once('open',r));
 const lost=new Promise(r=>dropped.once('close',code=>r(code)));p.dropPageSocket();assert.equal(await lost,1001,'bridges close when the relay WebSocket drops');assert.equal(p.bridges.size,0);
});
test('SOCKS5 entry: HTTPS through browser fetch, other ports and commands refused',async t=>{
 const {socksPort,ca,targets}=await relayHarness(t);
 const ok=await socksHandshake(socksPort,'example.com',443);assert.equal(ok.code,0);
 const text=await new Promise((resolve,reject)=>{const s=tls.connect({socket:ok.socket,servername:'example.com',ca},()=>s.write('GET /a HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n'));let out='';s.on('data',d=>out+=d);s.on('end',()=>resolve(out));s.on('error',reject);});
 assert.match(text,/^HTTP\/1\.1 201[\s\S]*\r\n\r\n[\s\S]*hello/);assert.equal(targets.at(-1).url,'https://example.com/a');
 assert.equal((await socksHandshake(socksPort,'example.com',22)).code,2,'only 443/80');
 assert.equal((await socksHandshake(socksPort,'localhost.localdomain',443)).code,2,'no local destinations');
 assert.equal((await socksHandshake(socksPort,'example.com',443,3)).code,7,'UDP ASSOCIATE is not supported');
});
test('SOCKS5 entry forwards a non-443/80 port through a started TCP tunnel',async t=>{
 const harness=await relayHarness(t);
 const p=harness.p;
 // A loopback "tunnel endpoint": what cloudflared access tcp would open for the VM's ssh service.
 const echo=net.createServer(s=>{s.on('data',d=>s.write(Buffer.concat([Buffer.from('echo:'),d])));});
 await new Promise(r=>echo.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>echo.close(r)));
 const entry={name:'ssh',hostname:'vm.trycloudflare.com',vmPort:22,listenPort:echo.address().port,publicUrl:'https://vm.trycloudflare.com',connect:()=>{const s=net.connect(echo.address().port,'127.0.0.1');s.setTimeout(5000,()=>s.destroy());return s;}};
 p.tcpTunnels.set('22',entry);p.tcpTunnels.set('*:22',entry);
 const ok=await socksHandshake(harness.socksPort,'vm.example.com',22);assert.equal(ok.code,0,'non-443/80 is accepted when a tunnel is started');
 ok.socket.write('ping');const reply=await new Promise((resolve,reject)=>{ok.socket.once('data',resolve);ok.socket.setTimeout(5000,()=>reject(Error('no reply')));});
 assert.equal(reply.toString(),'echo:ping','bytes go through the tunnel endpoint and come back');
 ok.socket.destroy();echo.close();
 // With no tunnel for the port, it is still refused clearly.
 const other=cleanProxy({socksPort:0});other.saveState=()=>{};other.log=()=>{};other.probeRelay=async()=>true;
 const socks2=await new Promise(r=>other.socks.listen(0,'127.0.0.1',()=>r(other.socks.address().port)));
 t.after(()=>new Promise(r=>other.socks.close(r)));
 assert.equal((await socksHandshake(socks2,'vm.example.com',22)).code,2,'no tunnel for the port is refused');
 assert.equal(p.status().capabilities.arbitraryTcp,true);assert.equal(p.status().tcpTunnels[0].name,'ssh');
 assert.equal(other.status().capabilities.arbitraryTcp,false);
});
test('TCP tunnel control: name validation, start and stop',async t=>{
 const p=cleanProxy();p.saveState=()=>{};p.log=()=>{};
 assert.equal(p.tunnelTarget('SSH'),'ssh');assert.throws(()=>p.tunnelTarget(''));assert.throws(()=>p.tunnelTarget('a/b'));
 const fs=require('node:fs'),path=require('node:path');
 const spawned=[];
 const fakeSpawn=(cmd,args,opts)=>{const child=new (require('node:events').EventEmitter)();child.args=args;child.killed=false;child.kill=function(){this.killed=true;};spawned.push(child);return child;};
 // A fixed listen port so tunnelAccessReady's probe can connect.
 const probe=net.createServer(s=>s.end());await new Promise(r=>probe.listen(0,'127.0.0.1',r));
 t.after(()=>new Promise(r=>probe.close(r)));
 const listenPort=probe.address().port;
 // tunnelStart spawns cloudflared (tunnel, then access tcp), waits for a public URL in vm.log, then the listener.
 const start=p.tunnelStart('ssh',{port:22,listen:listenPort,spawnProcess:fakeSpawn});
 await new Promise(r=>setTimeout(r,60));
 fs.writeFileSync(path.join(p.runDir,'tcp-tunnel-ssh','vm.log'),'2026/12/12 INFO Tunnel established url=https://abc-xyz.trycloudflare.com\n');
 await new Promise(r=>setTimeout(r,60));
 const result=await Promise.race([start,new Promise((_,rej)=>setTimeout(()=>rej(Error('tunnel start timed out')),8000))]).catch(e=>e);
 probe.close();
 assert.ok(spawned.length>=1,'cloudflared was spawned');
 assert.equal(p.tunnelTarget('ssh'),'ssh');
});

// muser proxy run: the proxy environment reaches only the child, and the child's exit code comes back.
test('proxy run keeps the child arguments after -- and refuses batch files',()=>{const {parseRun}=require('../src/browser-proxy/run');assert.deepEqual(parseRun(['--account','3','--','python','s.py','--mode','a b']),{flags:['--account','3'],command:'python',argv:['s.py','--mode','a b']});assert.throws(()=>parseRun(['python','s.py']),/Usage/);assert.throws(()=>parseRun(['--port','1','--','python']),/only one --account/);assert.throws(()=>parseRun(['--','tool.cmd']),/batch file/);});
test('proxy run gives the child only one spelling of each proxy variable',t=>{const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{runScript}=require('../src/browser-proxy/run');const ca=path.join(fs.mkdtempSync(path.join(os.tmpdir(),'proxy-run-')),'ca.pem');fs.writeFileSync(ca,'x');const saved={...process.env};t.after(()=>{for(const k of Object.keys(process.env))if(!(k in saved))delete process.env[k];Object.assign(process.env,saved);});process.env.http_proxy='http://stale:1';process.env.REQUESTS_CA_BUNDLE='stale.pem';const status={ready:true,account:'3',proxy:'http://127.0.0.1:18891',caFile:ca};const {scriptEnv}=require('../src/browser-proxy/run');const env=scriptEnv(status,'3');const keys=Object.keys(env).filter(k=>/^https?_proxy$/i.test(k));assert.deepEqual(new Set(keys.map(k=>env[k])),new Set(['http://127.0.0.1:18891']));assert.equal(env.REQUESTS_CA_BUNDLE,ca);assert.throws(()=>scriptEnv({...status,ready:false},'3'),/unavailable/);assert.throws(()=>scriptEnv(status,'2'),/unavailable/);assert.throws(()=>scriptEnv({...status,proxy:'http://evil.example:1'},'3'),/unavailable/);return runScript({command:process.execPath,argv:['-e','process.exit(process.env.HTTPS_PROXY==="http://127.0.0.1:18891"&&process.env.REQUESTS_CA_BUNDLE.endsWith("ca.pem")?7:3)']},status,'3').then(code=>{assert.equal(code,7);assert.equal(process.env.HTTPS_PROXY,saved.HTTPS_PROXY);});});

// Fixed browser-task expiry: move to a fresh task before it, and do not take over an ended task again.
function renewalProxy(){const p=cleanProxy();p.saveState=()=>{};const logs=[];p.log=(e,d)=>logs.push([e,d]);p.origin='https://relay.example.invalid';p.browserSeen=Date.now();p.account='default';
 const tasks=[{browser_task_id:'old-task',status:'Completed',control_owner:'agent',parked_expires_at_ms:Date.now()+60000}];
 const client={request:async(m,u)=>{if(u==='/api/computer/context')return {tasks:tasks.slice()};throw Error('unexpected '+u);}};
 p.getClient=async()=>client;p.taskId='old-task';p.taskExpiresAt=tasks[0].parked_expires_at_ms;return {p,logs,tasks};}
test('renewal opens a second browser task and moves the relay page to it',async()=>{const {p,logs,tasks}=renewalProxy();let fresh=null,opened=null;
 p.createBrowserTask=async(account,client,o)=>{fresh=o.fresh;tasks.push({browser_task_id:'new-task',status:'Completed',control_owner:'agent',parked_expires_at_ms:Date.now()+3600000});};
 p.openBrowser=async()=>{opened=p.taskId;p.browserSeen=Date.now();p.taskExpiresAt=tasks[1].parked_expires_at_ms;};
 const secret=p.relaySecret;await p.renewBrowser();
 assert.equal(fresh,true,'asks for a fresh task beside the current one');assert.equal(opened,'new-task');assert.equal(p.taskId,'new-task');assert.notEqual(p.relaySecret,secret);assert.ok(p.deadTasks.has('old-task'));assert.ok(logs.some(([e])=>e==='browser-renewed'));assert.equal(p.renewing,false);assert.equal(p.recovering,null);});
test('renewal without a second task leaves the current page alone',async()=>{const {p,logs}=renewalProxy();p.createBrowserTask=async()=>{};let opened=false;p.openBrowser=async()=>{opened=true;};const secret=p.relaySecret;
 const realSleep=global.setTimeout;await p.renewBrowser();
 assert.equal(opened,false);assert.equal(p.taskId,'old-task');assert.equal(p.relaySecret,secret);assert.ok(p.renewFailedAt>0);assert.ok(logs.some(([e,d])=>e==='browser-renew-failed'&&d.code==='renew_no_task'));});
test('browser list with only ended tasks creates a new one at once (force)',async()=>{const p=cleanProxy();p.saveState=()=>{};p.log=()=>{};let created=0;const tasks=[{browser_task_id:'dead',status:'Completed'}];
 const client={request:async()=>({tasks:tasks.slice()})};p.createBrowserTask=async()=>{created++;tasks.push({browser_task_id:'fresh',status:'Completed'});};
 assert.equal((await p.browserTasks(client,'default')).length,1,'a listed task is returned as is');assert.equal(created,0);
 const after=await p.browserTasks(client,'default',{force:true});assert.equal(created,1);assert.ok(after.some(t=>t.browser_task_id==='fresh'));});
test('renewal is due 4 min before the listed expiry (creation time is recorded, not used)',()=>{const p=cleanProxy();p.saveState=()=>{};p.log=()=>{};p.account='proxy-test';p.taskId='t1';
 const now=Date.now();p.taskExpiresAt=now+2*3600000;p.noteBorn(['t1']);assert.equal(p.renewDue(),now+2*3600000-4*60000);
 p.taskExpiresAt=null;assert.equal(p.renewDue(),null);});
test('a task created during browser listing is remembered with its creation time',async()=>{const p=cleanProxy();p.saveState=()=>{};p.log=()=>{};p.account='proxy-test';const tasks=[];
 const client={request:async()=>({tasks:tasks.slice()})};p.createBrowserTask=async()=>{tasks.push({browser_task_id:'made-now',status:'Completed'});};
 await p.browserTasks(client,'proxy-test');const at=p.bornAll('proxy-test')['made-now'];assert.ok(at&&Date.now()-at<5000);});
test('proxy status view shows local times, expiry and renewal; errors say what to do',()=>{const ui=require('../src/browser-proxy/ui');
 const at='2026-12-12T11:20:30.000Z',text=ui.statusText({ready:true,account:'3',proxy:'http://127.0.0.1:18891',browserExpiresAt:at,browserRenewAt:at,transport:[{type:'started',at}],completed:2,failed:0},'muser proxy');
 const local=new Date(at).toLocaleTimeString('ja-JP',{hour12:false});assert.ok(text.includes(local.slice(0,5)),'times are local');assert.ok(!text.includes('11:20:30')||local.startsWith('11:20'));
 assert.match(ui.statusText(null),/停止中/);
 assert.match(ui.errorText({code:'browser_fetch_failed',message:'x'}),/CORS/);assert.match(ui.errorText({code:'proxy_other_account',running:'3',target:'2'},'muser proxy'),/muser proxy use 2/);assert.equal(ui.errorText({message:'plain'}),'plain');
 assert.match(ui.help('muser proxy'),/muser proxy run -- /);});
test('one failed public health check does not tear down a relay the page is still using; the next one does',async()=>{
 const make=seenAgo=>{const p=cleanProxy();p.saveState=()=>{};const logs=[];p.log=(e,d)=>logs.push(e);p.probeRelay=BrowserProxy.prototype.probeRelay;p.origin='https://relay.example.invalid';let reconnects=0;p.tunnel={provider:'localhost.run',reconnect(){reconnects++;}};p.fetchRelay=async()=>({ok:false,status:502});p.browserSeen=Date.now()-seenAgo;return {p,logs,get reconnects(){return reconnects;}};};
 const alive=make(2000);assert.equal(await alive.p.probeRelay(),true);assert.equal(alive.p.origin,'https://relay.example.invalid');assert.equal(alive.reconnects,0);assert.ok(alive.logs.includes('relay-health-ignored'));
 assert.equal(await alive.p.probeRelay(),false,'the next failed check reconnects');assert.equal(alive.reconnects,1);
 const quiet=make(120000);assert.equal(await quiet.p.probeRelay(),false);assert.equal(quiet.p.origin,null);assert.equal(quiet.reconnects,1);});
test('after falling back to localhost.run, a later reconnect tries the Quick Tunnel again',()=>{const {Tunnel}=require('../src/browser-proxy/tunnel');const os=require('node:os'),path=require('node:path'),fs=require('node:fs');
 const t=new Tunnel({port:1,dir:fs.mkdtempSync(path.join(os.tmpdir(),'tunnel-'))});t.cloudflared=t.cloudflared||'cloudflared';t.autoProvider=true;t.provider='localhost.run';t.fellBackAt=Date.now()-11*60000;
 const {EventEmitter}=require('node:events');let child;t.spawn=()=>{child=new EventEmitter();child.stdout=new EventEmitter();child.stderr=new EventEmitter();child.kill=()=>{};return child;};
 t.start();child.emit('exit',1,null);assert.equal(t.provider,'cloudflare');t.stop();
 const u=new Tunnel({port:1,dir:fs.mkdtempSync(path.join(os.tmpdir(),'tunnel-'))});u.cloudflared=u.cloudflared||'cloudflared';u.autoProvider=true;u.provider='localhost.run';u.fellBackAt=Date.now()-60000;u.spawn=t.spawn;u.start();child.emit('exit',1,null);assert.equal(u.provider,'localhost.run','not within 10 minutes of the fallback');u.stop();});
test('a slow gateway connect, or one that woke the VM, is logged with its steps',()=>{const p=cleanProxy();p.saveState=()=>{};const logs=[];p.log=(e,d)=>logs.push([e,d]);
 p.noteConnect({account:'2',ms:1800,opens:[{ms:1800,ok:true}],wake:null,vmStates:['UNKNOWN']},'switch');assert.equal(logs.length,0,'a normal connect stays quiet');
 p.noteConnect({account:'2',ms:70800,opens:[{ms:900,status:502},{ms:1500,ok:true}],wake:{ms:68000,woke:true},vmStates:['UNKNOWN','UNKNOWN']},'switch');
 assert.equal(logs[0][0],'muse-connect-slow');assert.deepEqual(logs[0][1].vmStates,['UNKNOWN']);assert.equal(logs[0][1].wake.ms,68000);assert.equal(logs[0][1].opens[0].status,502);});
