'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm');
const {Readable}=require('node:stream');
const {readText,eligible,channel,returnPage}=require('../src/browser-proxy/read-text');

function req(method,url,body='') { const r=Readable.from([Buffer.from(body)]); r.method=method; r.url=url; return r; }
function res() { return {headers:{},status:0,body:undefined,setHeader(k,v){this.headers[k]=v;},writeHead(c,h={}){this.status=c;Object.assign(this.headers,h);return this;},end(b){this.body=b;}}; }
async function post(ch,key,body='') { const out=res(); await ch.handle(req('POST',ch.route+'/'+key,body),out); return out; }

test('text mode eligibility only allows safe GETs',()=>{
  assert.equal(eligible({url:'https://example.com'}),true);
  assert.equal(eligible({method:'get',headers:{Accept:'text/plain'}}),true);
  for (const input of [{method:'POST'},{method:'GET',body:'x'},
    {method:'GET',headers:{Authorization:'x'}},{method:'GET',headers:{Cookie:'x'}},
    {method:'GET',headers:{'X-Test':'x'}}]) assert.equal(eligible(input),false);
});

test('rendered reader script is valid and guards trusted sentinel and visibility',()=>{
  const html=returnPage('https://example.com/?x=<tag>','marker',1);
  const script=html.match(/<script>([\s\S]*?)<\/script>/)[1];
  assert.doesNotThrow(()=>new vm.Script(script));
  assert.match(html,/\\u003ctag/);
  for (const pattern of [/!e\.isTrusted/,/text===box\.value/,/!document\.hasFocus\(\)/,
    /document\.hidden/,/text\.includes\(box\.value\)/,
    /new TextEncoder\(\)\.encode\(text\)\.length>1/]) assert.match(script,pattern);
});

test('readText rejects unsafe or malformed options before transport work',async()=>{
  await assert.rejects(readText({url:'https://example.com',method:'POST'}),e=>e.code==='read_options');
  await assert.rejects(readText({url:'https://example.com',headers:{cookie:'x'}}),e=>e.code==='read_options');
  await assert.rejects(readText({url:'https://example.com',waitMs:999}),e=>e.code==='read_wait');
});

test('channel serves only its route and requires back before result',async()=>{
  const ch=channel('https://example.com/',10),page=res();
  await ch.handle(req('GET',ch.route),page);
  assert.equal(page.status,200); assert.match(page.body,/Muse text reader/);
  assert.equal((await post(ch,'nope')).status,404);
  assert.equal((await post(ch,'result','ok')).status,409);
});

test('channel rejects oversized results and exposes the size error through wait',async()=>{
  const ch=channel('https://example.com/',3);
  assert.equal((await post(ch,'back')).status,204);
  assert.equal((await post(ch,'result','four')).status,413);
  await assert.rejects(ch.wait('result',20),e=>e.code==='response_too_large');
});

const {BrowserProxy}=require('../src/browser-proxy/server');
function failingProxy(options={}) {
  const p=Object.create(BrowserProxy.prototype);
  Object.assign(p,{taskId:'active',origin:'https://relay.invalid',readFallback:true,allow:new Set(),...options});
  p.fetchOne=async()=>{throw Object.assign(Error('CORS'),{code:'browser_fetch_failed'});};
  return p;
}
test('only opt-in, idle, pre-response GET errors may open a new tab',async t=>{
  const read=t.mock.method(require('../src/browser-proxy/read-text'),'readText',async()=>({transport:'browser-text'}));
  const input={url:'https://example.com/'};
  for(const state of [{readFallback:false},{switching:true},{renewing:true},{readChannel:{}},{closing:true},{preparingAccount:'other'}]){
    await assert.rejects(failingProxy(state).fetchWithText(input,{}),/CORS/);
  }
  const p=failingProxy();
  for(const args of [{method:'HEAD'},{method:'POST'},{headers:{Authorization:'x'}},{body:'eA=='}]){
    await assert.rejects(p.fetchWithText({...input,...args},{}),/CORS/);
  }
  for(const opts of [{noRead:true},{sink:{closed:true}}])await assert.rejects(p.fetchWithText(input,opts),/CORS/);
  for(const err of [{started:true},{code:'response_too_large'},{message:'Browser request timed out'}]){
    const q=failingProxy();
    q.fetchOne=async()=>{throw Object.assign(Error('CORS'),{code:'browser_fetch_failed'},err);};
    await assert.rejects(q.fetchWithText(input,{}));
  }
  assert.equal(read.mock.callCount(),0);
  assert.equal((await p.fetchWithText(input,{})).transport,'browser-text');
  assert.equal(read.mock.callCount(),1);
});

test('proxy identifies a synthesized text response and excludes requests with ambient credentials',async t=>{
  const p=failingProxy({completed:0,failed:0,saveState:()=>{}});
  const body=Buffer.from('東京');
  t.mock.method(require('../src/browser-proxy/read-text'),'readText',async()=>({status:null,transport:'browser-text',body:body.toString('base64')}));
  function get(headers) {
    const r=req('GET','http://example.com/');r.socket={};r.headers={host:'example.com',...headers};return r;
  }
  for(const headers of [{cookie:'x'},{origin:'https://example.org'},{'sec-fetch-mode':'cors'}]){
    await assert.rejects(p.proxyRequest(get(headers),res()),/CORS/);
  }
  const out=res();await p.proxyRequest(get({}),out);
  assert.equal(out.status,203);assert.equal(out.headers['x-muser-status'],'unknown');
  assert.equal(out.headers['x-muser-transport'],'browser-text');assert.deepEqual(out.body,body);
});
test('reader ignores early and repeat pastes instead of failing',()=>{
  const {installReader}=require('../src/browser-proxy/page-reader');
  const listeners={},sent=[];
  let focused=true;
  const box={readOnly:false,value:'',focus(){},select(){},remove(){}};
  const childListeners={};
  const child={closed:false,opener:{},location:{replace(){}},
    addEventListener(name,fn){childListeners[name]=fn;}};
  global.document={hidden:false,body:{append(){}},createElement:()=>box,
    hasFocus:()=>focused,addEventListener:(name,fn)=>{listeners[name]=fn;}};
  global.window={addEventListener:(name,fn)=>{listeners['window:'+name]=fn;},open:()=>child};
  try {
    const reader=installReader(m=>sent.push(m));
    reader.start({id:'job',marker:'MARKER',url:'https://example.com/',limit:1024});
    const paste=text=>listeners.paste({isTrusted:true,preventDefault(){},
      clipboardData:{getData:()=>text}});
    listeners.copy({isTrusted:true,preventDefault(){},clipboardData:{setData(){}}});
    paste('MARKER');
    listeners.keydown({isTrusted:true,key:'F9'});
    focused=false;document.hidden=true;childListeners.pagehide();
    focused=true;document.hidden=false;
    paste('本文'); // early paste before visible: ignored, not invalid
    listeners.visibilitychange();
    let prevented=false,copied=null;
    listeners.copy({isTrusted:true,preventDefault(){prevented=true;},
      clipboardData:{setData:(type,text)=>{copied=text;}}});
    assert.equal(prevented,true);
    assert.equal(copied,null,'copy before the result must not overwrite the clipboard');
    paste('本文');
    paste('本文'); // repeat paste after the result: ignored, not invalid
    assert.deepEqual(sent.map(m=>m.event),['ready','navigated','visible','result']);
    assert.equal(sent[3].text,'本文');
    reader.clear();
  } finally { delete global.document;delete global.window; }
});
