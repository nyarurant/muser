'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {createBrowser} = require('./bootstrap');
const store = require('../secure-store');

function consentFile(account) {
  if (!/^[a-z0-9_-]+$/i.test(account)) throw Error('Invalid account');
  return path.join(store.DIR, 'browser-proxy', account, 'browser-consent.json');
}

function hasConsent(account) {
  try {
    const v = JSON.parse(fs.readFileSync(consentFile(account), 'utf8'));
    return v.account === account && v.scope === 'proxy-browser-create-v1';
  } catch { return false; }
}

// The CLI and a detached helper may observe the same account at different times.
// Never store the model's reply, a task URL, or a session token in this marker.
function waitFile(account) {
  return path.join(path.dirname(consentFile(account)), 'browser-wait');
}

function waitingForBrowser(account) {
  return fs.existsSync(waitFile(account));
}

function noteBrowserResult(account, tasks) {
  const file = waitFile(account);
  if (tasks.length) {
    if (fs.existsSync(file)) fs.rmSync(file, {force: true});
  } else {
    fs.mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
    fs.writeFileSync(file, new Date().toISOString(), {mode: 0o600});
  }
}

function setConsent(account, enabled) {
  const file = consentFile(account);
  if (!enabled) return fs.rmSync(file, {force: true});
  fs.mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify({account, scope: 'proxy-browser-create-v1', at: new Date().toISOString()}), {mode: 0o600});
  store.renameRetry(tmp, file);
}

function browserBusy(tasks) {
  return tasks.some(t => t.control_owner === 'user' || !['Completed','Stopped','Failed','Unknown'].includes(t.status || 'Unknown'));
}

async function inspectBrowser(account, request, open = require('./wire').connect, create = createBrowser) {
  const client = await open(account);
  try {
    const read = async () => {
      const context = await client.request('GET', '/api/computer/context');
      if (!Array.isArray(context?.tasks)) throw Error('Muse browser list unavailable');
      return context.tasks;
    };
    let tasks = await read();
    const requested = request && !tasks.length;
    if (requested) {
      await create({account, client});
      tasks = await read();
    }
    if (requested || tasks.length) noteBrowserResult(account, tasks);
    const state = !tasks.length ? 'missing' : browserBusy(tasks) ? 'busy' : 'available';
    return {account, state, requested, autoConsent: hasConsent(account), waitingForBrowser: waitingForBrowser(account)};
  } finally { client.disconnect(); }
}

function missingMessage(account) {
  return 'アカウント ' + account + ' にブラウザが見つかりません。Museのチャットで「クラウドブラウザで example.com を開き、閉じずに残して」と直接依頼し、操作終了後に muser proxy browser --account ' + account + ' で確認してください。';
}

async function browserCommand(args, parse) {
  const flags = [], actions = [];
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--account' && !flags.length && args[i+1] && !args[i+1].startsWith('-')) flags.push(a, args[++i]);
    else if (a === '--json') json = true;
    else if (['--request','--allow-auto','--clear-auto'].includes(a) && !actions.length) actions.push(a);
    else throw Error('Usage: muser proxy browser [--account <name>] [--request | --allow-auto | --clear-auto] [--json]');
  }
  const {account} = parse(['browser', ...flags]);
  const [action] = actions;
  if (action === '--allow-auto' || action === '--clear-auto') {
    setConsent(account, action === '--allow-auto');
    const autoConsent = hasConsent(account);
    console.log(json ? JSON.stringify({account, autoConsent}) : 'account ' + account + ' / ブラウザ自動作成への承諾 ' + (autoConsent ? '記録済み' : '記録なし'));
    return;
  }
  const result = await inspectBrowser(account, action === '--request');
  const message = result.state === 'missing' ? missingMessage(account)
    : result.state === 'busy' ? 'ブラウザは使用中です。操作の終了を待ってください。' : '待機中のブラウザがあります。';
  console.log(json ? JSON.stringify(result) : 'account ' + account + ' / ' + message);
  if (result.state !== 'available') process.exitCode = 2;
}

module.exports = {browserCommand, browserBusy, inspectBrowser, hasConsent, missingMessage, waitingForBrowser, noteBrowserResult};
