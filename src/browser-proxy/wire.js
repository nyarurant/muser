'use strict';
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const root=path.resolve(__dirname,'../..');
const store=require(root+'/src/secure-store');
const accounts=require(root+'/src/accounts');
const {createWeb,loadJar}=require(root+'/src/web');
const {MuseClient}=require(root+'/src/core/muse-client');
const {cat,uint,bytes,str}=require(root+'/src/core/noise');
const log=x=>{};
class BrowserWire {
  constructor(client,taskId){this.client=client;this.taskId=taskId;this.buffer=Buffer.alloc(0);this.waiters=[];this.error=null;}
  async open({present=true}={}){
    const c=this.client;
    const presented=await c.request(present?'POST':'GET','/api/browser-task/'+encodeURIComponent(this.taskId)+(present?'/present':''),{}, {timeout:30000});
    if(presented.presented_task_id!==this.taskId)throw Error('Presentation target mismatch');
    log({stage:'presented',keys:Object.keys(presented),status:presented.status});
    this.id=c.transport.next++;
    const original=c.onFrame.bind(c);
    c.onFrame=f=>{
      if(!f||f.id!==this.id)return original(f);
      if(f.type==='reset'){this.fail(Error('Browser stream reset'));return;}
      if(f.type==='response'){log({stage:'stream-response',status:f.status});if(f.status!==200){this.fail(Error('Browser stream HTTP '+f.status));return;}}
      if(f.body?.length){this.buffer=Buffer.concat([this.buffer,f.body]);if(this.buffer.length>24*1024*1024){this.fail(Error('Browser frame buffer limit'));return;}this.pump();}
      if(f.end)this.fail(Error('Browser stream ended'));
    };
    const request=cat(str(1,'POST'),str(2,'/api/browser-task/'+encodeURIComponent(this.taskId)+'/websockify?mode=attach'),bytes(3,cat(str(1,'x-app-id'),str(2,c.credentials.appId))),bytes(3,cat(str(1,'Content-Type'),str(2,'application/octet-stream'))),bytes(4,Buffer.alloc(0)),uint(5,0));
    for(const f of c.transport.encode(0,cat(uint(1,this.id),bytes(2,request))))c.ws.send(f);
    const greeting=await this.read(12);if(!greeting.toString().startsWith('RFB '))throw Error('Not an RFB stream');
    log({stage:'rfb',version:greeting.toString().trim()});this.send(Buffer.from('RFB 003.008\n'));
    const count=(await this.read(1))[0];if(!count)throw Error('RFB server refused connection');
    const types=await this.read(count);if(!types.includes(1))throw Error('RFB requires unsupported authentication');this.send(Buffer.from([1]));
    if((await this.read(4)).readUInt32BE(0)!==0)throw Error('RFB authentication failed');
    this.send(Buffer.from([1]));const init=await this.read(24);
    this.width=init.readUInt16BE(0);this.height=init.readUInt16BE(2);
    const nameLen=init.readUInt32BE(20);if(nameLen>4096)throw Error('RFB name length');await this.read(nameLen);
    const pf=Buffer.alloc(20);pf[4]=32;pf[5]=24;pf[7]=1;pf.writeUInt16BE(255,8);pf.writeUInt16BE(255,10);pf.writeUInt16BE(255,12);pf[14]=16;pf[15]=8;this.send(pf);
    const enc=Buffer.alloc(12);enc[0]=2;enc.writeUInt16BE(2,2);enc.writeInt32BE(0,4);enc.writeInt32BE(-223,8);this.send(enc);
    log({stage:'vnc-ready',width:this.width,height:this.height});
  }
  send(data){for(const f of this.client.transport.encode(0,cat(uint(1,this.id),bytes(4,cat(bytes(1,data),uint(2,0))))))this.client.ws.send(f);}
  fail(e){this.error=e;for(const w of this.waiters.splice(0)){clearTimeout(w.timer);w.reject(e);}}
  pump(){while(this.waiters.length&&this.buffer.length>=this.waiters[0].n){const w=this.waiters.shift();clearTimeout(w.timer);const b=this.buffer.subarray(0,w.n);this.buffer=this.buffer.subarray(w.n);w.resolve(b);}}
  read(n){if(this.error)return Promise.reject(this.error);if(n<0||n>24*1024*1024)return Promise.reject(Error('Invalid read length'));return new Promise((resolve,reject)=>{const w={n,resolve,reject};w.timer=setTimeout(()=>{this.waiters=this.waiters.filter(x=>x!==w);reject(Error('Browser read timeout'));},20000);this.waiters.push(w);this.pump();});}
  key(sym,down){const b=Buffer.alloc(8);b[0]=4;b[1]=down?1:0;b.writeUInt32BE(sym,4);this.send(b);}
  combo(mod,key){this.key(mod,true);this.key(key,true);this.key(key,false);this.key(mod,false);}
  type(text){for(const char of text){const code=char.codePointAt(0);this.key(code<=255?code:0x01000000+code,true);this.key(code<=255?code:0x01000000+code,false);}}
  async screenshot(file){
    const request=Buffer.alloc(10);request[0]=3;request.writeUInt16BE(this.width,6);request.writeUInt16BE(this.height,8);this.send(request);
    const pixels=Buffer.alloc(this.width*this.height*4);let rects=0;
    for(;;){const type=(await this.read(1))[0];if(type===2)continue;
      if(type===3){const h=await this.read(7),n=h.readUInt32BE(3);if(n>1024*1024)throw Error('Large clipboard update');await this.read(n);continue;}
      if(type!==0)throw Error('Unexpected RFB message '+type);
      const h=await this.read(3),count=h.readUInt16BE(1);
      for(let i=0;i<count;i++){const r=await this.read(12),x=r.readUInt16BE(0),y=r.readUInt16BE(2),w=r.readUInt16BE(4),h=r.readUInt16BE(6),enc=r.readInt32BE(8);if(enc===-223){this.width=w;this.height=h;throw Error('VNC desktop resized; reconnect for capture');}if(enc!==0)throw Error('Unexpected RFB encoding '+enc);const data=await this.read(w*h*4);for(let row=0;row<h;row++)data.copy(pixels,((y+row)*this.width+x)*4,row*w*4,(row+1)*w*4);rects++;}
      if(rects){fs.writeFileSync(file,pixels);fs.writeFileSync(file+'.json',JSON.stringify({width:this.width,height:this.height,format:'BGRX'}));log({stage:'frame',width:this.width,height:this.height,rects,file});return;}
    }
  }
  close(){try{this.client._resetQuiet(this.id);}catch{}this.fail(Error('Closed'));}
}
async function connect(accountId){
  const files=accounts.filesFor(accountId||accounts.activeId());store.preload([files.web,files.session]);
  const web=createWeb(loadJar(files.web),{file:files.web,persist:false});
  // client.connectTrace: how this connect went (each gateway open, and the VM wake if one ran), so the helper can log
  // a slow connect. Seen 2026-12-12: two switches spent ~71 s here, which matches a 502 followed by the 60 s wake wait.
  const t0=Date.now(),trace={account:accountId||accounts.activeId(),opens:[],wake:null,vmStates:[]};
  const fetchJson=web.fetchJson;web.fetchJson=async(u,...a)=>{const v=await fetchJson(u,...a);if(String(u).includes('vm_state')&&trace.vmStates.length<30)trace.vmStates.push(v?.vm_state||null);return v;};
  const client=new MuseClient({credentials:store.load(files.session),fetchJson:web.fetchJson,requireLogin:true,wakeVm:async()=>{const w0=Date.now();let woke=false;try{woke=await require('../session').wakeVm(web);return woke;}finally{trace.wake={ms:Date.now()-w0,woke};}}});
  const open=client.open.bind(client);client.open=async()=>{const o0=Date.now();try{const r=await open();trace.opens.push({ms:Date.now()-o0,ok:true});return r;}catch(e){trace.opens.push({ms:Date.now()-o0,status:e?.status||null});throw e;}};
  client.on('error',()=>{});
  try{await client.connect();}catch(e){trace.ms=Date.now()-t0;e.connectTrace=trace;throw e;}
  trace.ms=Date.now()-t0;client.connectTrace=trace;return client;
}

module.exports={BrowserWire,connect};
