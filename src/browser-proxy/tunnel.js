'use strict';
const {EventEmitter}=require('node:events');
const {spawn}=require('node:child_process');
const path=require('node:path'),fs=require('node:fs');

class Tunnel extends EventEmitter {
 constructor({port,dir,provider=process.env.MUSER_TUNNEL||'auto'}){
  super();this.port=port;this.dir=dir;this.child=null;this.stopped=false;this.attempt=0;this.timer=null;this.origin=null;this.startedAt=0;this.spawn=spawn;
  this.cloudflared=process.env.MUSER_CLOUDFLARED||['C:/Program Files (x86)/cloudflared/cloudflared.exe','C:/Program Files/cloudflared/cloudflared.exe','/usr/bin/cloudflared'].find(p=>fs.existsSync(p));
  if(!['auto','cloudflare','localhost.run'].includes(provider))throw Error('MUSER_TUNNEL must be auto, cloudflare or localhost.run');
  this.autoProvider=provider==='auto';this.provider=provider==='auto'?(this.cloudflared?'cloudflare':'localhost.run'):provider;this.providerFailures=0;
 }
 start(){
  if(this.stopped)return;this.startedAt=Date.now();let output='',announced=false,ended=false;
  let exe,args;
  if(this.provider==='cloudflare'){
   const config=path.join(this.dir,'quick-tunnel.yml');fs.mkdirSync(this.dir,{recursive:true,mode:0o700});fs.writeFileSync(config,'{}\n',{mode:0o600});
   exe=this.cloudflared||'cloudflared';args=['tunnel','--config',config,'--no-autoupdate','--url','http://127.0.0.1:'+this.port,'--protocol','http2'];
  }else{
   exe=process.env.MUSER_SSH||'C:/Windows/System32/OpenSSH/ssh.exe';args=['-T','-o','ExitOnForwardFailure=yes','-o','ConnectTimeout=15','-o','ServerAliveInterval=15','-o','ServerAliveCountMax=2','-o','StrictHostKeyChecking=accept-new','-o','UserKnownHostsFile='+path.join(this.dir,'known-hosts'),'-o','BatchMode=yes','-o','IdentitiesOnly=yes','-o','IdentityFile=none','-R','80:127.0.0.1:'+this.port,'nokey@localhost.run'];
  }
  const child=this.spawn(exe,args,{windowsHide:true,stdio:['ignore','pipe','pipe']});this.child=child;
  const deadline=setTimeout(()=>{if(!announced){this.emit('diagnostic','Relay did not announce a URL in time');child.kill();}},this.provider==='cloudflare'?60000:30000);deadline.unref();
  const read=b=>{output=(output+b.toString().replace(/\x1b\[[0-9;]*m/g,'')).slice(-16000);const match=[...output.matchAll(/https:\/\/[a-z0-9.-]+/g)].find(x=>this.provider==='cloudflare'?/^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/.test(x[0]):x[0].endsWith('.lhr.life'));if(match&&!announced){announced=true;clearTimeout(deadline);this.attempt=0;this.origin=match[0];this.emit('ready',this.origin);}};
  const finish=(code,signal)=>{
   if(ended)return;ended=true;clearTimeout(deadline);if(this.child===child)this.child=null;this.origin=null;if(this.stopped)return;
   const uptime=Date.now()-this.startedAt;this.emit('disconnected',{uptimeMs:uptime,code,signal});
   if(this.unhealthyExit||!announced||uptime<30000)this.providerFailures++;else this.providerFailures=0;this.unhealthyExit=false;
   if(this.autoProvider&&this.provider==='cloudflare'&&this.providerFailures>=3){this.provider='localhost.run';this.providerFailures=0;this.fellBackAt=Date.now();this.emit('diagnostic','Quick Tunnel unavailable; falling back to localhost.run');}
   // The fallback used to last for the helper's whole life. Ten minutes on, a reconnect tries the Quick Tunnel first again.
   else if(this.autoProvider&&this.provider==='localhost.run'&&this.cloudflared&&Date.now()-(this.fellBackAt||0)>=600000){this.provider='cloudflare';this.providerFailures=0;this.emit('diagnostic','Trying the Quick Tunnel again');}
   if(uptime>600000){this.attempt=0;this.emit('diagnostic','Relay stayed connected over 10 minutes; reconnect backoff reset');}
   const delay=Math.min(30000,1000*2**Math.min(this.attempt++,5));this.emit('diagnostic','Relay reconnect scheduled in '+Math.round(delay/1000)+'s (attempt '+this.attempt+')');this.timer=setTimeout(()=>this.start(),delay);this.timer.unref();
  };
  child.stdout.on('data',read);child.stderr.on('data',read);child.on('error',()=>{this.emit('diagnostic','Relay process could not start');finish(null,'spawn_error');});child.on('exit',finish);
 }
 reconnect({unhealthy=false}={}){this.unhealthyExit=unhealthy;if(this.child)this.child.kill();else if(!this.stopped){clearTimeout(this.timer);this.start();}}
 stop(){this.stopped=true;clearTimeout(this.timer);this.child?.kill();}
}
module.exports={Tunnel};
