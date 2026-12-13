'use strict';
const fs=require('node:fs'),path=require('node:path');
const {spawn,spawnSync}=require('node:child_process');
const {setTimeout:delay}=require('node:timers/promises');
const accounts=require('../accounts');
const selection=require('./selection');
const {browserCommand,waitingForBrowser,inspectBrowser,missingMessage}=require('./browser');
const {BrowserProxy,stateDir,readState,validUrl,parseLimit}=require('./server');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const ui=require('./ui');
const {t}=require('../i18n');
const coded=(code,fields={})=>Object.assign(Error(ui.errorText({code,...fields})),{code,...fields});
let cliName='museproxy';
// While a start, switch or recovery runs, print the helper's stage as it changes (and a hint when waking the VM is slow).
function stageReporter(){
 let last=null,since=0,hinted=false;
 return s=>{
  const code=s?.stage?.code||null;
  if(code&&code!==last){process.stderr.write('  · '+ui.stageText(code)+'\n');last=code;since=Date.now();hinted=false;}
  if(code==='muse-connect'&&!hinted&&Date.now()-since>6000){process.stderr.write(ui.SLOW_CONNECT_HINT()+'\n');hinted=true;}
  if(!code)last=null;
 };
}
// A separate watcher is useful only while a long-running POST blocks the CLI.
function watchStages(account,report=stageReporter()){
 const controller=new AbortController(),{signal}=controller;
 (async()=>{while(!signal.aborted){
  const s=await status(account,signal);
  if(signal.aborted)return; // A status reply can arrive after the operation ended.
  report(s);
  await delay(700,undefined,{signal,ref:false});
 }})().catch(()=>{});
 return ()=>controller.abort();
}
// The previous error may still be present while a new attempt is in progress.
const waitingOnBusyBrowser=s=>s?.ready===false&&!s.stage&&!s.switchingTo&&s.errorCode==='browser_busy';
async function waitForReady(account,timeout,report,failed){
 const start=Date.now(),deadline=start+timeout;
 let s,wait=125,busyReported=false;
 while(Date.now()<deadline){
  // Probe at 125 ms, then rejoin the usual 500 ms cadence. The same status
  // response supplies both readiness and progress, with no second poller.
  await sleep(wait);
  s=await status(account);
  if(s?.ready)break;
  if(s?.waitingForBrowser)throw Error(missingMessage(account));
  if(failed?.())return null;
  if(s&&s.errorCode!=='browser_busy')busyReported=false;
  if(!busyReported&&Date.now()<deadline&&waitingOnBusyBrowser(s)){
   process.stderr.write('  · '+ui.errorText({code:'browser_busy'},cliName)+'\n');
   busyReported=true;
  }
  report(s);
  // Skip missed slots rather than accumulating the time spent reading status.
  wait=500-(Date.now()-start)%500;
 }
 return s;
}
// Only omission selects the default. An explicit but empty --account must
// not turn "stop --account" into a request to stop the selected helper.
function accountValue(value){
 if(typeof value!=='string'||!value.trim()||value.startsWith('-'))throw coded('proxy_account_required');
 return value;
}
// A trailing --method must not turn into GET, or --data into a missing
// POST body. An explicitly empty body is valid, as is one starting with "-".
function requestValue(command,flag,value){
 if((command==='get'||command==='fetch')&&(value===undefined||flag==='--method'&&!value.trim()))throw coded('proxy_request_value_required',{flag});
 return value;
}
// Distinguish an ambiguous prefix from an unknown account using the same
// lookup. Never print the supplied value or candidate names in an error.
function cliAccount(ref){
 const result=accounts.resolveDetailed(ref);
 if(result.status!=='found')throw Error(ui.accountLookupText(result.status,cliName));
 return result.account.id;
}
function parse(args){const o={command:args.shift()||'help',headers:{},allow:[],rest:[],accountArgs:[]};while(args.length){const a=args.shift();if(a==='--'){o.rest.push(...args);break;}if(a==='--account')o.account=accountValue(args.shift());else if(a==='--port')o.port=Number(args.shift());else if(a==='--socks-port')o.socksPort=Number(args.shift());else if(a==='--read-host'){const host=String(args.shift()||'').toLowerCase();if(!['start','serve'].includes(o.command)||!/^[a-z0-9.-]+$/.test(host))throw Error('Usage: start --read-host example.com');(o.readHosts??=[]).push(validUrl('https://'+host).hostname);}else if(a==='--read-fallback')o.readFallback=true;else if(a==='--wait')o.waitMs=Number(args.shift());else if(a==='--limit')o.limit=args.shift();else if(a==='--allow')o.allow.push(...String(args.shift()||'').split(',').filter(Boolean));else if(a==='--method')o.method=requestValue(o.command,a,args.shift());else if(a==='--data')o.data=requestValue(o.command,a,args.shift());else if(a==='--timeout')o.timeout=args.shift();else if(a==='--header'||a==='-H'){const value=args.shift()||'',i=value.indexOf(':');if(i<1)throw Error('--header requires Name: Value');o.headers[value.slice(0,i)]=value.slice(i+1).trim();}else if(a==='--listen')o.listen=Number(args.shift());else if(a==='--vm-port')o.vmPort=Number(args.shift());else if(a==='--host')o.host=args.shift();else if(a==='--json')o.json=true;else if(a==='--foreground')o.foreground=true;else if(a==='--via-agent')o.viaAgent=true;else if(a==='--agent-fallback')o.agentFallback=true;else if(a==='--no-agent-fallback')o.noAgentFallback=true;else if(o.command==='account'&&!a.startsWith('-'))o.accountArgs.push(a);else if(!o.url&&!a.startsWith('-'))o.url=a;else throw Error('Unknown option: '+a);}if(o.readFallback&&!['start','serve'].includes(o.command))throw Error('--read-fallback is a start option');if(o.waitMs!==undefined&&o.command!=='read')throw Error('--wait is a read option');o.account=cliAccount(o.account||selection.selected());if(o.port!==undefined&&(!Number.isInteger(o.port)||o.port<1024||o.port>65535))throw Error('--port must be 1024..65535');if(o.socksPort!==undefined&&o.socksPort!==0&&(!Number.isInteger(o.socksPort)||o.socksPort<1024||o.socksPort>65535))throw Error('--socks-port must be 1024..65535, or 0 to turn SOCKS5 off');if(o.listen!==undefined&&(!Number.isInteger(o.listen)||o.listen<1024||o.listen>65535))throw Error('--listen must be 1024..65535');if(o.vmPort!==undefined&&(!Number.isInteger(o.vmPort)||o.vmPort<1||o.vmPort>65535))throw Error('--vm-port must be 1..65535');if(o.limit!==undefined)o.limit=parseLimit(o.limit);if(o.timeout!==undefined){o.timeout=Number(o.timeout);if(!Number.isInteger(o.timeout)||o.timeout<1000||o.timeout>300000)throw Error('--timeout must be 1000..300000 milliseconds');}return o;}
async function api(account,route,{method='GET',body,timeout=60000,signal,statusPort,expectedPid}={}){
 const state=readState(account);
 // Check the same state snapshot that supplies the endpoint. A later helper
 // for the account must not receive a previous command's switch or cleanup.
 if(expectedPid!==undefined&&state?.pid!==expectedPid)throw coded('proxy_status_unavailable');
 if(!state?.token)throw coded('proxy_not_running');
 const u=new URL(state.proxy);
 if(u.protocol!=='http:'||u.hostname!=='127.0.0.1'||u.username||u.password)throw Error('Invalid local proxy state');
 // Only a helper listening on the requested port can own it. Never treat a
 // matching state file alone as proof: a defunct helper may have left it behind.
 if(route==='status'&&statusPort!==undefined&&Number(u.port)!==statusPort)return null;
 const options={method,redirect:'error',headers:{Authorization:'Bearer '+state.token,'X-Muser-Account':account,'Content-Type':'application/json'},...(body!==undefined?{body:JSON.stringify(body)}:{}),signal:signal?AbortSignal.any([signal,AbortSignal.timeout(timeout)]):AbortSignal.timeout(timeout)};
 const requestMethod=String(body?.method||'GET').toUpperCase();
 let r,v;
 try{
  r=await fetch(u.origin+'/__muser/'+route,options);
  v=await r.json();
  if(route==='fetch'){
   const valid=r.ok?typeof v?.body==='string':v&&typeof v==='object'&&!Array.isArray(v);
   if(!valid)throw Error('Invalid helper response');
  }
 }catch(e){
  if(route!=='fetch')throw e;
  // Losing the local reply cannot establish whether the destination received
  // a write. Never echo raw parse errors, which may quote the response body.
  throw coded('proxy_response_unavailable',{outcome:'unknown',requestMethod});
 }
 if(!r.ok)throw Object.assign(Error(v.error||'Local proxy request failed'),{code:v.code,outcome:v.outcome,requestMethod});
 return v;
}
async function status(account,signal,statusPort){try{return await api(account,'status',{timeout:2000,signal,statusPort});}catch{return null;}}
// Discovery and progress polling are best-effort. Explicit status/stop must
// distinguish a missing listener from one whose reply we could not read.
async function reportedStatus(account,timeout=2000){
 let s;
 try{s=await api(account,'status',{timeout});}
 catch(e){
  if(e.code==='proxy_not_running'||e.cause?.code==='ECONNREFUSED')return null;
  if(e.code==='account_mismatch')throw e;
  throw coded('proxy_status_unavailable');
 }
 if(s?.account!==account||typeof s.ready!=='boolean'||typeof s.proxy!=='string')throw coded('proxy_status_unavailable');
 return s;
}
async function stop(account){
 if(!await reportedStatus(account))return;
 try{await api(account,'stop',{method:'POST',timeout:5000});}
 catch(e){
  if(['busy','account_mismatch','proxy_not_running'].includes(e.code))throw e;
  throw coded('proxy_status_unavailable');
 }
 const until=Date.now()+5000;
 let uncertain;
 for(;;){
  const left=until-Date.now();
  if(left<=0)throw uncertain||Error('Proxy has not stopped yet');
  try{
   if(!await reportedStatus(account,Math.min(2000,left)))return;
   uncertain=null;
  }catch(e){
   // Shutdown itself can interrupt a final GET. Recheck once, never re-POST.
   if(uncertain||e.code!=='proxy_status_unavailable')throw e;
   uncertain=e;
  }
  if(Date.now()<until)await sleep(Math.min(100,until-Date.now()));
 }
}
function helpAll(name){process.stdout.write(`Muse Browser Proxy（ブラウザのCORS制約あり）\n\n  museproxy get https://ipinfo.io/json\n  museproxy curl https://api.ipify.org?format=json\n  museproxy accounts\n  museproxy use 2\n  museproxy account\n  museproxy start --account 3\n  museproxy status\n  museproxy env            （各言語SDK向け: proxyとCAのJSON。必要なら起動）\n  museproxy sdk            （各言語SDKの置き場所と入れ方）\n  museproxy install [言語]  （今のフォルダーのプロジェクトへSDKを足す）\n  muser proxy run -- python script.py\n  muser proxy browser [--account 3] [--json]  ブラウザの有無を確認（作成依頼なし）\n  muser proxy browser --request  今回のみ本人の承諾を伝えて1件の作成を依頼（タスクがない場合）\n  muser proxy browser --allow-auto / --clear-auto  選択中のアカウントの自動作成への承諾を記録 / 消去\n  museproxy check\n  museproxy recover\n  museproxy stop\n  museproxy tunnel start ssh [--vm-port 22] [--listen 12222]\n  museproxy tunnel status [name]\n  museproxy tunnel stop [name]\n\nget/curl は必要なら自動起動します。use で選択を保存。未選択ならmuserで使っているアカウント。loopbackのみ。\naccount list / account use 2 も使えます。muserチャット側の選択は変更しません。\n-H / --header Name: Value でヘッダーを指定。--timeout <ms>（1000..300000）でget/fetch要求のタイムアウトを変更。\n--limit <size>（1k..512m、既定1m）で要求・応答本文の上限を変更。start に付けると起動プロセス全体、get/fetch に付けるとその要求の応答上限に適用（startより大きい値は自動再起動しない）。\ncurl にはリダイレクト追従（--location）を渡します。\nHTTP fetchの中継です。SOCKS5入口（既定 待受ポート+1）は443/80への接続を同じHTTP中継に変換します。\nwss:// のWebSocketはCONNECTかSOCKS5経由で中継します（ページとの中継がWebSocketのとき）。\nSSH等の任意TCPは tunnel start でVM側のcloudflared TCP tunnel（ssh service）を張り、SOCKS5入口の非443/80ポートをそこへ流します。--listen でPC側のcloudflared access tcpの接続先ポートを指定（既定0=自動）。\nws://は通せません。CORS 非対応サイトの表示本文は read <URL> [--wait 4500]。start --read-host example.com は指定ホストの GET を最初から通常タブで読みます。start --read-fallback は GET 失敗時に通常のタブで再度開きます（Cookie 適用あり、HTTP 状態不明）。モデルに別タブで開いて本文を書き写してもらう読取り（agent-read）は既定では使いません（status・応答ヘッダーは不明、404も200、転記ミスあり、数十秒かかりMuseの使用量を消費）。get --agent-fallback でfetchが読めないGETだけその経路へ、--via-agentで最初からその経路。proxy経由のScriptでは使われません。--socks-port 0 でSOCKS5を無効化。\n証明書はcurlに個別指定し、OSには登録しません。\n`.replace(/museproxy/g,name));}
async function start(o,{onSpawn}={}){
 // A cold "use" may only check and select the child it starts. If a helper
 // appeared since discovery, don't recover it or take it over.
 let s=onSpawn?await reportedStatus(o.account):await status(o.account);
 if(onSpawn&&s)throw coded('proxy_status_unavailable');
 // Only an explicit start requests a particular listener. Don't recover an
 // existing helper on another port or claim it fulfilled that request.
 if(o.command==='start'&&o.port!==undefined&&s?.proxy){
  let activePort;
  try{activePort=Number(new URL(s.proxy).port);}catch{} // Legacy replies may omit a usable address.
  if(activePort&&activePort!==o.port)throw coded('proxy_port_mismatch',{requestedPort:o.port,activePort});
 }
 if(s&&o.readHosts?.some(host=>!s.capabilities?.readHosts?.includes(host)))throw Error('Running proxy does not have the requested --read-host. Stop it before changing hosts.');if(s&&o.readFallback&&!s.capabilities?.readFallback)throw Error('Running proxy does not have --read-fallback enabled. Stop it before starting with this flag.');if(s?.ready){
  // get/fetch pass --limit as a per-response limit. It isn't ignored just
  // because it's higher than the running helper's request-body limit.
  if(o.command!=='get'&&o.command!=='fetch'&&o.limit!==undefined&&s.limits&&s.limits.request<o.limit)process.stderr.write('--limit は '+s.limits.request+' B で起動済みのため無視されました。start --limit で起動時に指定するか、stop 後に再実行してください。\n');
  return s;
 }
 if(s){
  process.stderr.write(t('Museブラウザの接続を復旧しています...')+'\n');
  const report=stageReporter(),unwatch=watchStages(o.account,report);
  try{
   s=await api(o.account,'recover',{method:'POST',timeout:240000});
   if(s.ready)return s;
  }catch(e){
   // Some transient Muse API errors have no code. The helper retries them itself.
   if(e.code==='no_browser'&&waitingForBrowser(o.account))throw Error(missingMessage(o.account));
   if(e.code&&!['relay_unreachable','page_not_connected','recovery_limit','no_browser','browser_busy'].includes(e.code))throw e;
   process.stderr.write(t('復旧を待っています。接続状態を定期的に確認します...')+'\n');
  }finally{unwatch();}
  s=await waitForReady(o.account,180000,report);
  if(s?.ready)return s;
  const browserBusy=waitingOnBusyBrowser(s);
  throw coded('recovery_not_ready',{browserBusy,detail:browserBusy?'browser_busy':s?.error||'status'});
 }
 // One helper owns the port; starting another account there only ends in EADDRINUSE. Name the running one instead.
 const port=o.port||18891;
 for(const a of accounts.list()){
  if(a.id===o.account)continue;
  const other=await status(a.id,undefined,port);
  if(other&&Number(new URL(other.proxy).port)===port)throw coded('proxy_other_account',{running:other.account,target:o.account,name:cliName});
 }
 const dir=stateDir(o.account);fs.mkdirSync(dir,{recursive:true,mode:0o700});const logFile=path.join(dir,'proxy.log'),fd=fs.openSync(logFile,'a',0o600);const args=[path.resolve(__dirname,'../../bin/museproxy.js'),'serve','--account',o.account];if(o.readFallback)args.push('--read-fallback');for(const host of o.readHosts||[])args.push('--read-host',host);if(o.port)args.push('--port',String(o.port));if(o.socksPort!==undefined)args.push('--socks-port',String(o.socksPort));if(o.allow.length)args.push('--allow',o.allow.join(','));if(o.limit!==undefined)args.push('--limit',String(o.limit));
 let child,spawnError;
 try{
  child=spawn(process.execPath,args,{cwd:path.resolve(__dirname,'../..'),detached:true,windowsHide:true,stdio:['ignore',fd,fd]});
  child.once('error',e=>{spawnError=e;});
  child.unref();
  onSpawn?.(child);
 }catch(e){
  throw coded('proxy_not_ready',{log:logFile,spawnCode:e.code});
 }finally{fs.closeSync(fd);}
 process.stderr.write(t('Museブラウザへ接続しています...')+'\n');
 // A failed spawn or a signal can leave exitCode null indefinitely.
 s=await waitForReady(o.account,240000,stageReporter(),()=>spawnError||child.exitCode!==null||child.signalCode);
 if(s?.ready)return s;
 throw coded('proxy_not_ready',{log:logFile,spawnCode:spawnError?.code,exitCode:child.exitCode,signal:child.signalCode,browserBusy:waitingOnBusyBrowser(s)});
}
async function serve(o){const server=new BrowserProxy({account:o.account,port:o.port||18891,socksPort:o.socksPort,allow:o.allow,limit:o.limit,readFallback:o.readFallback,readHosts:o.readHosts});process.on('SIGINT',()=>server.stop());process.on('SIGTERM',()=>server.stop());try{await server.start();}catch(e){await server.stop();throw e;}}
function show(s,jsonMode){if(jsonMode){process.stdout.write(JSON.stringify(s,null,2)+'\n');return;}process.stdout.write(ui.statusText(s,cliName));return;if(!s){process.stdout.write('停止中\n');return;}process.stdout.write((s.ready?'接続済み':'接続を準備中')+' / account '+s.account+' / '+s.proxy+(s.socks?' / socks5://'+s.socks:'')+(s.relayTransport?' / 中継 '+s.relayTransport:'')+'\n');if(s.switchingTo)process.stdout.write('切替先を準備中: '+s.switchingTo+'\n');if(s.egress)process.stdout.write(s.egress.ip+' / '+(s.egress.org||'ASN未取得')+'\n');if(s.error)process.stdout.write(s.error+'\n');const events=(s.transport||[]).slice(-5);if(events.length)process.stdout.write('中継: '+events.map(e=>e.type+(e.attempts!==undefined?'('+e.attempts+')':'')+'@'+e.at.slice(11,19)).join(' → ')+'\n');}
async function listAccounts(jsonMode){
 const current=selection.selected();
 const rows=await Promise.all(accounts.list().map(async a=>{
  // Keep the legacy boolean JSON contract. In the human list, an unreadable
  // reply is distinct from a stopped helper and affects only this row.
  let s,unknown=false;
  if(jsonMode)s=await status(a.id);
  else{
   try{s=await reportedStatus(a.id);}
   catch(e){
    if(e.code!=='proxy_status_unavailable'&&e.code!=='account_mismatch')throw e;
    unknown=true;
   }
  }
  const row={id:a.id,label:a.label,selected:a.id===current,loginPresent:accounts.hasLogin(a.id),running:!!s,ready:!!s?.ready};
  return jsonMode?row:ui.accountRowText(row,unknown,s);
 }));
 if(jsonMode)process.stdout.write(JSON.stringify({selected:current,accounts:rows},null,2)+'\n');
 else for(const text of rows)process.stdout.write(text);
}
async function useAccount(ref,o){if(!ref)throw Error('Account name or id is required');const target=cliAccount(ref);let current=selection.selected(),running=await reportedStatus(current);
 // `start --account X` does not change the selection; switch the helper that is actually running.
 if(!running)for(const a of accounts.list()){
  if(a.id===current)continue;
  let s;
  try{s=await reportedStatus(a.id);}
  catch(e){
   // Discovery of other accounts is best-effort. Never switch a helper
   // whose status is unclear, or proceed past an unknown target.
   if(a.id===target)throw e;
   continue;
  }
  if(s){current=a.id;running=s;break;}
 }
 // Older running helpers lack the waiting marker check. Keep the current account
 // connected when the target is still waiting for a browser.
 if(target!==current&&waitingForBrowser(target)){
  const check=await inspectBrowser(target,false);
  if(check.state==='missing')throw Error(missingMessage(target));
  if(check.state==='busy')throw Error('Target account browser is busy. Previous account is unchanged.');
 }
 if(running){
  // Right after a recovery the helper is still measuring the exit and says busy; that clears in seconds.
  const unwatch=target!==current?watchStages(current):()=>{};
  let result;try{for(let i=0;;i++){try{result=await api(current,'switch-account',{method:'POST',body:{account:target},timeout:300000,expectedPid:running.pid??undefined});break;}catch(e){if(e.code!=='busy'||i>=15)throw e;await sleep(2000);}}}finally{unwatch();}
  show(result,o.json);return;
 }
 // Absence during discovery isn't ownership. Only a live child spawned by
 // this call may be rolled back, even if the target's state file changes.
 let child;
 const ownedPost=(route,options={})=>{
  if(!Number.isInteger(child?.pid)||child.pid<=0||child.exitCode!==null||child.signalCode)throw coded('proxy_status_unavailable');
  return api(target,route,{method:'POST',...options,expectedPid:child.pid});
 };
 try{
  const ready=await start({...o,account:target},{onSpawn:c=>{child=c;}});
  if(ready.pid!==child?.pid){child=null;throw coded('proxy_status_unavailable');}
  await ownedPost('check');
  const result=await ownedPost('switch-account',{body:{account:target}});
  show(result,o.json);
 }catch(e){
  if(child)try{await ownedPost('stop',{timeout:5000});}catch{}
  throw e;
 }
}
async function main(args=process.argv.slice(2)){
 if(!args.length||['help','--help','-h'].includes(args[0])){if(args[1]==='all')helpAll(cliName);else process.stdout.write(ui.help(cliName));return;}
 // Only a standalone command-help flag. Never scan values or child arguments.
 if(args.length===2&&['--help','-h'].includes(args[1])){
  const usage=ui.commandHelp(cliName,args[0]);
  if(usage){process.stdout.write(usage);return;}
 }
 if(args[0]==='browser')return browserCommand(args.slice(1),parse);
 if(args[0]==='install'){await installSdk(args.slice(1));return;}
 if(args[0]==='run'){
  if(['--help','-h'].includes(args[1])){process.stdout.write(ui.help(cliName));return;}
  const {parseRun,runScript}=require('./run');
  const job=parseRun(args.slice(1));
  const opts=parse(['run',...job.flags]);
  process.exitCode=await runScript(job,await start(opts),opts.account);
  return;
 }
 const o=parse([...args]);
 if(o.command==='read'){
  if(!o.url)throw coded('url_required',{name:cliName});
  if(o.method||o.data!==undefined||Object.keys(o.headers).length||o.rest.length||o.timeout!==undefined||o.viaAgent||o.agentFallback||o.noAgentFallback)throw Error('Usage: '+cliName+' read <URL> [--wait 4500] [--limit 1m] [--json] [--account ID]');
  const {readText}=require('./read-text');
  const v=await readText({url:o.url,waitMs:o.waitMs},{account:o.account,allow:new Set(o.allow),limit:o.limit});
  const body=Buffer.from(v.body,'base64');
  process.stdout.write(o.json?JSON.stringify({...v,body:body.toString('utf8')})+'\n':body);
  return;
 }
 if(o.command==='accounts'||o.command==='account'&&o.accountArgs[0]==='list'){await listAccounts(o.json);return;}
 if(o.command==='use'||o.command==='switch'){await useAccount(o.url,o);return;}
 if(o.command==='account'){
  if(!o.accountArgs.length||o.accountArgs[0]==='current'){
   // Another CLI may change the selection while the status read is pending.
   const selected=selection.selected(),s=await reportedStatus(selected);
   if(o.json)process.stdout.write(JSON.stringify({selected,status:s},null,2)+'\n');
   else{process.stdout.write('選択中: '+selected+'\n');show(s,false);}
   return;
  }
  if(o.accountArgs[0]==='use'&&o.accountArgs.length===2){await useAccount(o.accountArgs[1],o);return;}
  throw Error('Use account, account list, or account use <id>.');
 }
 if(o.command==='serve'||o.command==='start'&&o.foreground){await serve(o);return;}
 if(o.command==='start'){show(await start(o),o.json);return;}
 if(o.command==='sdk'){
  const root=sdkRoot(),fwd=(...p)=>'"'+path.join(root,...p).replace(/\\/g,'/')+'"';
  // Preview the same commands as install, including the active virtual
  // environment's interpreter even when pip on PATH belongs to another one.
  const rows=Object.fromEntries(['python','node','rust','go','csharp'].map(lang=>[lang,sdkSteps(lang).join('\n')]));
  rows.c='#include '+fwd('c','museproxy.h')+'  (after <curl/curl.h>)';
  rows.cpp='#include '+fwd('cpp','museproxy.hpp')+'  (after <curl/curl.h>)';
  if(o.json){process.stdout.write(JSON.stringify({root,install:rows},null,2)+'\n');return;}
  if(!fs.existsSync(root))throw Error('SDK folder not found: '+root);
  let hint='';
  if(process.platform==='win32'){
   // Reuse the exact cmd preview values. PowerShell treats curly single
   // quotes as delimiters too, so double them as well.
   const literal=value=>"'"+value.replace(/['\u2018-\u201b]/g,c=>c+c)+"'";
   // A quoted executable is a string in PowerShell unless invoked with &.
   const parts=process.env.VIRTUAL_ENV&&/^"([^"\r\n]+)"( -m pip install )"([^"\r\n]+)"$/.exec(rows.python);
   if(parts)hint=t('PowerShell で仮想環境に Python SDK を追加する場合:')+'\n  & '+literal(parts[1])+parts[2]+literal(parts[3])+'\n';
   // Quote the entire Go argument, not just its path: PowerShell splits
   // unquoted dotted module names after -require= and -replace=.
   const go=/^go mod edit (-require=[^\s"]+) (-replace=[^\s"]+=)"([^"\r\n]+)"$/.exec(rows.go);
   if(go)hint+=t('PowerShell で Go SDK を追加する場合:')+'\n  go mod edit '+literal(go[1])+' '+literal(go[2]+go[3])+'\n';
  }
  process.stdout.write('museproxy SDK: '+root+'\n'+Object.entries(rows).map(([k,v])=>'  '+k.padEnd(7)+v).join('\n')+'\n'+hint+'使い方: '+path.join(root,'README.md')+'\n');return;}
 if(o.command==='env'){const {checkedStatus}=require('./run');process.stdout.write(JSON.stringify(checkedStatus(await start(o),o.account))+'\n');return;}
 if(o.command==='status'){show(await reportedStatus(o.account),o.json);return;}
 if(o.command==='stop'){await stop(o.account);show(null,o.json);return;}
 if(o.command==='recover'){
  let result;
  try{result=await api(o.account,'recover',{method:'POST',timeout:240000});}
  catch(e){
   // The helper may already be recovering. Neither replay the command nor
   // print an unreadable reply; keep structured helper errors intact.
   if(['TypeError','SyntaxError','TimeoutError','AbortError'].includes(e.name))throw coded('proxy_response_unavailable');
   throw e;
  }
  // The helper returns its status with the recovery result. A redundant GET
  // can fail and misreport success as stopped. Still handle an ACK-only helper.
  const snapshot=result?.account===o.account&&typeof result.ready==='boolean'&&typeof result.proxy==='string';
  show(snapshot?result:await reportedStatus(o.account),o.json);
  return;
 }
 if(o.command==='reconnect-tunnel'){await api(o.account,'reconnect-tunnel',{method:'POST',timeout:5000});process.stdout.write('中継へ再接続しています。\n');return;}
 if(o.command==='tunnel'){
  const sub=o.accountArgs.shift()||'status',name=o.accountArgs.shift()||o.url||'ssh';
  if(sub==='start'){const v=await api(o.account,'tunnel/'+encodeURIComponent(name),{method:'POST',body:{port:o.vmPort||22,listen:o.listen||0,host:o.host},timeout:200000});process.stdout.write('TCP tunnel 起動: '+v.name+' → '+v.hostname+' (vm:'+v.vmPort+' / pc:'+v.listenPort+')\nSOCKS5入口の非443/80ポートがここを通過します。\n');return;}
  if(sub==='stop'){const v=await api(o.account,'tunnel/'+encodeURIComponent(name),{method:'DELETE',timeout:5000});process.stdout.write(v.ok?'TCP tunnel 停止: '+v.name+'\n':'停止済み: '+name+'\n');return;}
  if(sub==='status'){const v=await api(o.account,'tunnel/'+encodeURIComponent(name),{method:'GET',timeout:2000});process.stdout.write(v.started?'TCP tunnel: '+v.name+' → '+v.hostname+' (vm:'+v.vmPort+' / pc:'+v.listenPort+')\n':'TCP tunnel 未起動: '+v.name+'\n');return;}
  throw Error('Use tunnel start, tunnel status, or tunnel stop.');
 }
 if(o.command==='check'){await start(o);process.stdout.write(JSON.stringify(await api(o.account,'check',{method:'POST'}),null,2)+'\n');return;}
 if(['get','fetch','curl'].includes(o.command)){
  if(!o.url)throw coded('url_required',{name:cliName});validUrl(o.url);const s=await start(o);
  if(o.command==='curl'){const version=spawnSync('curl.exe',['--version'],{windowsHide:true,encoding:'utf8',timeout:5000});const revocation=/Schannel/i.test(version.stdout||'')?['--ssl-revoke-best-effort']:[];const r=spawnSync('curl.exe',[...o.rest,...revocation,'--location','--proxy',s.proxy,'--cacert',s.caFile,o.url],{stdio:'inherit',windowsHide:true});if(r.error)throw r.error;process.exitCode=r.status||0;return;}
  const v=await api(o.account,'fetch',{method:'POST',body:{url:o.url,method:o.method||'GET',headers:o.headers,body:o.data!==undefined?Buffer.from(o.data).toString('base64'):null,timeoutMs:o.timeout,responseLimit:o.limit,agentOnly:o.viaAgent||undefined,agentFallback:o.agentFallback&&!o.noAgentFallback?true:undefined},timeout:Math.max(!(o.agentFallback&&!o.noAgentFallback)?(o.timeout?Math.min(300000,o.timeout+80000):100000):360000,(s.capabilities?.readFallback||s.capabilities?.readHosts?.length)?(o.timeout||25000)+240000:0)});
  if(v.transport==='agent-read')process.stderr.write('（別タブで開いて本文だけを読み取りました。HTTP status・応答ヘッダーは不明です）\n');if(v.transport==='browser-text')process.stderr.write('Muse browser text only. HTTP status and headers unknown.\n');
  if(o.json)process.stdout.write(JSON.stringify({...v,body:Buffer.from(v.body,'base64').toString('utf8')},null,2)+'\n');else process.stdout.write(Buffer.from(v.body,'base64'));
  if(v.status>=400)process.exitCode=1;return;
 }
 throw Error('Unknown command: '+o.command);
}
// muser proxy install [python|node|rust|go|csharp|c|cpp ...]: add the bundled SDK to the project in the current
// folder with that language's own tool (shown before it runs). No language: the project files here decide.
function sdkRoot(){return path.resolve(__dirname,'../../tools/browser-proxy/sdk');}
function sdkSteps(lang){const root=sdkRoot(),q=(...p)=>'"'+path.join(root,...p)+'"',fwd=(...p)=>'"'+path.join(root,...p).replace(/\\/g,'/')+'"';
 // An active venv gets the install even when its Scripts folder is not first on PATH.
 const py=process.env.VIRTUAL_ENV?'"'+path.join(process.env.VIRTUAL_ENV,process.platform==='win32'?'Scripts\\python.exe':'bin/python')+'"':'python';
 return {python:[py+' -m pip install '+q('python')],node:['npm install --no-audit --no-fund '+q('node')],rust:['cargo add museproxy --path '+fwd('rust')+' --features blocking'],
  go:['go mod edit -require=museproxy.local/museproxy@v0.0.0 -replace=museproxy.local/museproxy='+fwd('go')],csharp:['dotnet add reference '+q('csharp','MuseProxy','MuseProxy.csproj')],c:[],cpp:[]}[lang];}
function detectSdkLangs(dir){const has=f=>fs.existsSync(path.join(dir,f)),langs=[];let names=[];try{names=fs.readdirSync(dir);}catch{}
 if(has('package.json'))langs.push('node');if(has('Cargo.toml'))langs.push('rust');if(has('go.mod'))langs.push('go');if(names.some(n=>/\.csproj$/i.test(n)))langs.push('csharp');
 if(has('pyproject.toml')||has('requirements.txt')||has('setup.py')||has('setup.cfg'))langs.push('python');return langs;}
async function installSdk(args){const known=['python','node','rust','go','csharp','c','cpp'],alias={py:'python',js:'node',ts:'node',cs:'csharp','c#':'csharp','c++':'cpp',golang:'go'};
 if(['help','--help','-h'].includes(args[0])){process.stdout.write(ui.installHelp(cliName,known)+'\n');return;}
 let langs=args.map(a=>alias[a.toLowerCase()]||a.toLowerCase());const bad=langs.filter(l=>!known.includes(l));if(bad.length)throw Error('Unknown language: '+bad.join(', ')+' (use '+known.join(', ')+')');
 if(!langs.length){langs=detectSdkLangs(process.cwd());if(!langs.length)throw Error(ui.noProject(cliName,known));process.stdout.write('このフォルダーのプロジェクト: '+langs.join(', ')+'\n');}
 if(!fs.existsSync(sdkRoot()))throw Error('SDK folder not found: '+sdkRoot());
 for(const lang of langs){
  if(lang==='c'||lang==='cpp'){const h=lang==='c'?['c','museproxy.h']:['cpp','museproxy.hpp'];process.stdout.write(lang+': 入れるものはありません。<curl/curl.h> の後に #include "'+path.join(sdkRoot(),...h).replace(/\\/g,'/')+'"（libcurl が必要）\n');continue;}
  for(const line of sdkSteps(lang)){process.stdout.write('> '+line+'\n');
   // Fixed words plus a quoted path inside muser's own folder; the shell finds npm.cmd and friends on Windows.
   const r=spawnSync(line,{stdio:'inherit',shell:true,windowsHide:true});
   if(r.error||r.status!==0)throw Error(lang+': '+(r.error?r.error.message:'exit '+r.status)+'. The command above can also be run by hand.');}
  process.stdout.write(lang+': 追加しました\n');
  if(lang==='node')process.stdout.write('  （このプロジェクトだけ。どのフォルダーのScriptでも使うなら: muser proxy run -- node script.js）\n');
 }
}
async function runCli(args,name){
 cliName=name;
 try{await main(args);}
 catch(e){
  // A bare status may check a different account. Only inspect the leading
  // status options, never echo the identifier or scan values and tails.
  const sameAccount=e.code==='proxy_status_unavailable'&&args?.[0]==='status'&&
   args.slice(1).find(arg=>arg!=='--json')==='--account';
  const message=sameAccount?t('ローカルヘルパーの状態を確認できませんでした。停止したとは限りません。少し待ってから、同じアカウントを指定して {name} status --account ID で確認してください。',{name}):ui.errorText(e,name,args?.[0]);
  process.stderr.write(name+': '+message+'\n');
  if(e.outcome==='unknown'&&!['GET','HEAD'].includes(e.requestMethod))process.stderr.write(ui.UNKNOWN_WRITE_HINT()+'\n');
  process.exitCode=1;
 }
}
module.exports={main,runCli,parse,api,status,start,listAccounts,useAccount};
