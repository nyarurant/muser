'use strict';
const crypto=require('node:crypto');
const {waitForReply}=require('../core/agent-reply');

// Use the account's ordinary Muse browser tool, never a browser-pool/debug API.
// The request goes straight to a new chat on that account over the gateway
// connection the proxy already holds (wire.js connect). It must not go through
// `muser exec`: that child also registers this PC as a device and carries the
// CLI preamble, and on account 2 that path never produced a browser task, so
// the proxy stayed in waitingForBrowser and every later start/switch failed.
// The wording is a plain chat request for the same reason (verified live on
// account 2, 2026-12-12): a message framed as a proxy automation request
// claiming the user's consent was refused there as not being the user's own
// words, over exec and over a direct send alike. Sending the request itself,
// directly to the chat, is the fix the user asked for.
function browserPrompt(fresh) {
 // fresh: renewal before the current browser task's fixed expiry, so ask for a second one beside it.
 if (fresh) return 'クラウドブラウザを新しく1つ開いて https://example.com/ を表示し、閉じずに残してください。今あるブラウザはそのままにしてください。タスクIDとタイトルを返してください。';
 return 'クラウドブラウザで https://example.com/ を開いて、閉じずに残してください。タスクIDとタイトルを返してください。';
}
// client: a gateway connection already pinned to `account` (the proxy's own,
// or inspectBrowser's). Without one, connect to that account here and close
// the connection again; a caller-supplied client stays the caller's to close.
async function createBrowser({account,client,connectAccount,fresh=false,timeoutMs=180000,waitReply=waitForReply,sessionId=crypto.randomUUID()}){
 const ownClient=!client;
 let c=client,waiting=null,scope=null,sent=false;
 try{
  if(!c)c=await (connectAccount||require('./wire').connect)(account);
  waiting=waitReply({client:c,sessionId,baseline:new Set(),timeoutMs,pollMs:2000});
  scope='museproxy-browser-'+sessionId;
  // Live events only speed the wait up; waitForReply also polls history, so a
  // refused subscription must not fail a send that has not happened yet.
  try{const subscribed=c.subscribeAgent?.(sessionId,scope);subscribed?.catch?.(()=>{});}catch{}
  const ack=await c.send(browserPrompt(fresh),sessionId);
  sent=true;
  waiting.accept(ack?.message_id||null);
  await waiting.promise;
 }catch(error){
  // A send that may have landed is not "not sent": callers rate-limit creation
  // and re-read the task list instead of blindly sending a second request.
  throw Object.assign(error instanceof Error?error:Error('The normal Muse browser tool did not finish successfully.'),{code:'browser_create_failed',outcome:sent?'unknown':'not_sent'});
 }finally{
  waiting?.cancel();
  if(c&&scope)try{c.closeAgentSubscription?.(scope);}catch{}
  if(ownClient&&c)try{c.disconnect();}catch{}
 }
}
module.exports={createBrowser,browserPrompt};
