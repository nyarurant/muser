'use strict';
const fs=require('node:fs'),path=require('node:path');
const accounts=require('../accounts'),store=require('../secure-store');
function file(){return path.join(store.DIR,'browser-proxy','selection.json');}
function selected(){try{const value=JSON.parse(fs.readFileSync(file(),'utf8'));if(accounts.get(value.account))return value.account;}catch{}return accounts.activeId();}
function resolve(ref){const result=accounts.resolveDetailed(ref);if(result.status!=='found')throw Error('Muse account not found or ambiguous: '+ref);return result.account.id;}
function select(ref){const account=resolve(ref),target=file();fs.mkdirSync(path.dirname(target),{recursive:true,mode:0o700});const temp=target+'.tmp-'+process.pid;fs.writeFileSync(temp,JSON.stringify({account,updatedAt:new Date().toISOString()},null,2),{mode:0o600});store.renameRetry(temp,target);return account;}
module.exports={selected,select,resolve};
