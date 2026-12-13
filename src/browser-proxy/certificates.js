'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),tls=require('node:tls');
const {spawnSync}=require('node:child_process');

class Certificates {
  constructor(dir){this.dir=dir;this.cache=new Map();this.openssl=process.env.MUSER_OPENSSL||'C:/Program Files/Git/usr/bin/openssl.exe';this.caFile=path.join(dir,'ca.pem');this.caKey=path.join(dir,'ca-key.pem');}
  run(args){const r=spawnSync(this.openssl,args,{windowsHide:true,encoding:'utf8',timeout:20000});if(r.status!==0||r.error)throw Error('OpenSSL failed. Set MUSER_OPENSSL to an OpenSSL executable.');}
  init(){fs.mkdirSync(this.dir,{recursive:true,mode:0o700});this.run(['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256','-nodes','-keyout',this.caKey,'-out',this.caFile,'-days','2','-subj','/CN=Muser Browser Proxy Temporary CA','-addext','basicConstraints=critical,CA:TRUE','-addext','keyUsage=critical,keyCertSign,cRLSign']);}
  leaf(host){if(this.cache.has(host))return this.cache.get(host);if(!/^[a-z0-9.-]+$/i.test(host)||host.length>253)throw Error('Invalid TLS hostname');const name=crypto.createHash('sha256').update(host).digest('hex').slice(0,24),key=path.join(this.dir,name+'.key'),csr=path.join(this.dir,name+'.csr'),cert=path.join(this.dir,name+'.pem'),ext=path.join(this.dir,name+'.ext');
    fs.writeFileSync(ext,'subjectAltName='+(/^\d+\.\d+\.\d+\.\d+$/.test(host)?'IP:':'DNS:')+host+'\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\n',{mode:0o600});
    this.run(['req','-new','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256','-nodes','-keyout',key,'-out',csr,'-subj','/CN='+host]);
    this.run(['x509','-req','-in',csr,'-CA',this.caFile,'-CAkey',this.caKey,'-set_serial','0x'+crypto.randomBytes(12).toString('hex'),'-out',cert,'-days','1','-extfile',ext]);
    const value={key:fs.readFileSync(key),cert:fs.readFileSync(cert)};value.context=tls.createSecureContext(value);this.cache.set(host,value);return value;
  }
  destroyKeys(){for(const f of fs.readdirSync(this.dir))if(f.endsWith('.key')||f==='ca-key.pem')try{fs.unlinkSync(path.join(this.dir,f));}catch{}}
}
module.exports={Certificates};
